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
                      look: 'classic',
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
        if (chatLook === 'handDrawn') {
            const { drawByHand } = await import('./drawByHand');
            drawByHand(root);
        }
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

const readColorScheme = () =>
    typeof document === 'undefined' ? '' : (document.documentElement.getAttribute('data-color-scheme') ?? '');

function useColorSchemeSignature(): string {
    const [sig, setSig] = useState(readColorScheme);

    useEffect(() => {
        const observer = new MutationObserver(() => setSig(readColorScheme()));
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-color-scheme'] });
        return () => observer.disconnect();
    }, []);

    return sig;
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
    const colorScheme = useColorSchemeSignature();
    const [showSource, setShowSource] = useState(false);
    const [result, setResult] = useState<{ source: string; dark: boolean; colorScheme: string; url?: string }>();
    const current =
        result?.source === source && result.dark === dark && result.colorScheme === colorScheme ? result : undefined;
    const visible = !showSource && !forceSource && !!current?.url;

    useLayoutEffect(() => {
        onPreviewVisibilityChange?.(visible);
    }, [visible, onPreviewVisibilityChange]);

    useEffect(() => {
        const controller = new AbortController();
        const timer = setTimeout(() => {
            void renderDiagram(source, dark, chatLook, controller.signal).then(
                url => {
                    if (!controller.signal.aborted) setResult({ source, dark, colorScheme, url });
                },
                () => {
                    if (!controller.signal.aborted) setResult({ source, dark, colorScheme });
                }
            );
        }, 250);
        return () => {
            controller.abort();
            clearTimeout(timer);
        };
    }, [source, dark, colorScheme, chatLook]);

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
                    onError={() => setResult({ source, dark, colorScheme })}
                />
            )}
            {children && <div hidden={visible}>{children}</div>}
        </div>
    );
});
