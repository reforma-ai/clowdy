import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { type ReactNode, useEffect, useLayoutEffect, useState } from 'react';

import { Button } from '../Button';
import { CopyButton } from '../CopyButton';
import { useDarkTheme } from '../hooks/useDarkTheme';
import styles from './MermaidDiagram.module.css';

let sequence = 0;
let queue = Promise.resolve();

type ChatLook = 'classic' | 'handDrawn';

function chatTheme(dark: boolean) {
    const style = getComputedStyle(document.documentElement);
    const color = (name: string) => style.getPropertyValue(name).trim();
    const text = color('--color-text');
    return {
        darkMode: dark,
        background: color('--color-background'),
        primaryColor: color('--color-surface'),
        primaryTextColor: text,
        primaryBorderColor: text,
        secondaryColor: color('--color-secondary-light'),
        secondaryTextColor: text,
        secondaryBorderColor: color('--color-secondary-border-hover'),
        tertiaryColor: color('--color-surface-float'),
        tertiaryTextColor: text,
        tertiaryBorderColor: color('--color-secondary-border-hover'),
        lineColor: color('--color-secondary-content'),
        edgeLabelBackground: color('--color-background'),
        textColor: text,
        fontFamily: 'system-ui, sans-serif',
        fontSize: '13px',
    };
}

function applySketchFinish(root: Element) {
    const create = (tag: string) => root.ownerDocument.createElementNS(root.namespaceURI, tag);
    const ink = create('g');
    for (const child of [...root.children]) {
        if (!child.matches('style, defs, title, desc')) ink.append(child);
    }

    // Keep the label groups and transforms so Mermaid's scoped styles still apply.
    const labels = ink.cloneNode(true) as Element;
    for (const element of [...labels.querySelectorAll('*')].reverse()) {
        if (
            element.matches('defs, style, marker') ||
            (!element.closest('text, foreignObject') && !element.childElementCount)
        ) {
            element.remove();
        } else {
            element.removeAttribute('id');
        }
    }

    const defs = create('defs');
    defs.innerHTML = `<filter id="${root.id}-sketch-ink" x="-20%" y="-20%" width="140%" height="140%" color-interpolation-filters="sRGB">
        <feTurbulence baseFrequency="0.019" numOctaves="2" seed="4" result="paper"/>
        <feDisplacementMap in="SourceGraphic" in2="paper" scale="12" xChannelSelector="R" yChannelSelector="G"/>
    </filter>`;

    // Draw the geometry through one filter and overlay the original, undistorted labels.
    const labelStyle = create('style');
    labelStyle.textContent = '[data-sketch-ink] :is(text, foreignObject) { visibility: hidden !important; }';
    ink.setAttribute('data-sketch-ink', '');
    ink.setAttribute('filter', `url(#${root.id}-sketch-ink)`);
    root.append(defs, labelStyle, ink, labels);
}

function renderDiagram(
    source: string,
    dark: boolean,
    chatLook: ChatLook | undefined,
    signal: AbortSignal
): Promise<string> {
    // Do not let document-supplied settings override the application's render policy.
    if (source.length > 20_000 || /%%\s*\{|^\s*---\s*$/m.test(source)) {
        return Promise.reject(new Error(m.common_unsupported_diagram_configuration()));
    }

    const result = queue.then(async () => {
        signal.throwIfAborted();
        const { default: mermaid } = await import('mermaid');
        signal.throwIfAborted();
        mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            htmlLabels: false,
            ...(chatLook
                ? {
                      theme: 'base',
                      themeVariables: chatTheme(dark),
                      themeCSS: '.edgeLabel rect { opacity: 1; }',
                      look: chatLook,
                      handDrawnSeed: 1,
                      flowchart: { padding: 8, nodeSpacing: 24, rankSpacing: 24 },
                  }
                : { theme: dark ? 'dark' : 'default' }),
            suppressErrorRendering: true,
            maxTextSize: 20_000,
            maxEdges: 500,
        });
        const { svg } = await mermaid.render(`clowdy-mermaid-${++sequence}`, source);
        // The renderer emits a percentage width; give the image intrinsic dimensions so it only scales down.
        const image = new DOMParser().parseFromString(svg, 'image/svg+xml');
        const root = image.documentElement;
        if (root.localName !== 'svg') {
            throw new Error(m.common_invalid_diagram_image());
        }
        if (chatLook === 'handDrawn') applySketchFinish(root);
        const [, , width, height] = (root.getAttribute('viewBox') ?? '').split(/\s+/).map(Number);
        if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
            root.setAttribute('width', String(width));
            root.setAttribute('height', String(height));
        }
        // In image context SVG cannot run scripts, navigate or load external resources.
        return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(image))}`;
    });
    queue = result.then(
        () => undefined,
        () => undefined
    );
    return result;
}

export const MermaidDiagram = observer(function MermaidDiagram({
    source,
    children,
    forceSource = false,
    chatLook,
    onPreviewVisibilityChange,
}: {
    source: string;
    children?: ReactNode;
    forceSource?: boolean;
    /** Chat diagrams use the app palette and the selected look. */
    chatLook?: ChatLook;
    /** Used by a ProseMirror node view, whose source DOM must remain outside React's ownership. */
    onPreviewVisibilityChange?: (visible: boolean) => void;
}) {
    const dark = useDarkTheme();
    const [showSource, setShowSource] = useState(false);
    const [result, setResult] = useState<{ source: string; dark: boolean; url?: string }>();
    const current = result?.source === source && result.dark === dark ? result : undefined;
    const visible = !showSource && !forceSource && !!current?.url;

    useLayoutEffect(() => {
        onPreviewVisibilityChange?.(visible);
    }, [visible, onPreviewVisibilityChange]);

    useEffect(() => {
        const controller = new AbortController();
        const timer = setTimeout(() => {
            void renderDiagram(source, dark, chatLook, controller.signal).then(
                url => {
                    if (!controller.signal.aborted) setResult({ source, dark, url });
                },
                () => {
                    if (!controller.signal.aborted) setResult({ source, dark });
                }
            );
        }, 250);
        return () => {
            controller.abort();
            clearTimeout(timer);
        };
    }, [source, dark, chatLook]);

    return (
        <div className={styles.root}>
            <div className={styles.toolbar} contentEditable={false}>
                <Button size="xs" variant="ghost" onPress={() => setShowSource(visible)} isDisabled={!current?.url}>
                    {visible
                        ? m.common_show_source()
                        : current && !current.url
                          ? m.common_diagram_unavailable()
                          : !current
                            ? m.common_rendering_diagram()
                            : m.common_show_diagram()}
                </Button>
                <CopyButton
                    value={source}
                    size="xs"
                    variant="ghost"
                    tooltip={m.common_copy_code()}
                    aria-label={m.common_copy_code()}
                />
            </div>
            {visible && (
                <img
                    className={styles.image}
                    src={current.url}
                    alt={m.common_mermaid_diagram()}
                    contentEditable={false}
                    onError={() => setResult({ source, dark })}
                />
            )}
            {children && <div hidden={visible}>{children}</div>}
        </div>
    );
});
