import * as m from '@clowdy/i18n/messages';
import { Expand } from '@clowdy/icons/12';
import { observer } from 'mobx-react-lite';
import { type ReactNode, useEffect, useLayoutEffect, useState } from 'react';

import { Button } from '../Button';
import { CopyButton } from '../CopyButton';
import { useDarkTheme } from '../hooks/useDarkTheme';
import { Lightbox } from '../Lightbox';
import styles from './MermaidDiagram.module.css';

/** Room around the diagram in the viewer, in the units of the diagram. */
const VIEWER_PADDING = 24;
/** The viewer only scales an image down, so a small diagram gets a larger size of its own to fill the screen. */
const VIEWER_SIZE = 2400;
const VIEWER_MAX_SCALE = 3;

/** The inline image, and the one for the viewer, which brings its own background. */
type DiagramImages = { url: string; viewerUrl: string };

let sequence = 0;
let queue = Promise.resolve();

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

function svgUrl(image: Document) {
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(image))}`;
}

/** Turns the diagram into an opaque image with padding: the viewer shows a checkerboard through a transparent one. */
function prepareForViewer(root: Element, [x, y, width, height]: [number, number, number, number]) {
    const left = x - VIEWER_PADDING;
    const top = y - VIEWER_PADDING;
    const fullWidth = width + 2 * VIEWER_PADDING;
    const fullHeight = height + 2 * VIEWER_PADDING;
    const scale = Math.min(VIEWER_MAX_SCALE, Math.max(1, VIEWER_SIZE / Math.max(fullWidth, fullHeight)));
    const background = root.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'rect');
    // Past the edges of the view: a rounded image size leaves a hairline there otherwise.
    const attributes = {
        x: left - VIEWER_PADDING,
        y: top - VIEWER_PADDING,
        width: fullWidth + 2 * VIEWER_PADDING,
        height: fullHeight + 2 * VIEWER_PADDING,
    };
    for (const [name, value] of Object.entries(attributes)) background.setAttribute(name, String(value));
    // Inline style, so the diagram's own stylesheet cannot repaint it.
    background.setAttribute(
        'style',
        `fill: ${getComputedStyle(document.documentElement).getPropertyValue('--color-background').trim()}; stroke: none`
    );
    root.prepend(background);
    root.setAttribute('viewBox', `${left} ${top} ${fullWidth} ${fullHeight}`);
    root.setAttribute('width', String(Math.round(fullWidth * scale)));
    root.setAttribute('height', String(Math.round(fullHeight * scale)));
    // Mermaid caps the width of the image at the size of the diagram.
    root.removeAttribute('style');
}

function renderDiagram(source: string, dark: boolean, themed: boolean, signal: AbortSignal): Promise<DiagramImages> {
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
            ...(themed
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
        const [x, y, width, height] = (root.getAttribute('viewBox') ?? '').split(/\s+/).map(Number);
        const hasSize = [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0;
        if (hasSize) {
            root.setAttribute('width', String(width));
            root.setAttribute('height', String(height));
        }
        // In image context SVG cannot run scripts, navigate or load external resources.
        const url = svgUrl(image);
        if (hasSize) prepareForViewer(root, [x, y, width, height]);
        return { url, viewerUrl: svgUrl(image) };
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
    themed = false,
    onPreviewVisibilityChange,
}: {
    source: string;
    children?: ReactNode;
    forceSource?: boolean;
    /** Chat diagrams use the app palette. */
    themed?: boolean;
    /** Used by a ProseMirror node view, whose source DOM must remain outside React's ownership. */
    onPreviewVisibilityChange?: (visible: boolean) => void;
}) {
    const dark = useDarkTheme();
    const colorScheme = useColorSchemeSignature();
    const [showSource, setShowSource] = useState(false);
    const [result, setResult] = useState<
        { source: string; dark: boolean; colorScheme: string } & Partial<DiagramImages>
    >();
    const current =
        result?.source === source && result.dark === dark && result.colorScheme === colorScheme ? result : undefined;
    const visible = !showSource && !forceSource && !!current?.url;

    useLayoutEffect(() => {
        onPreviewVisibilityChange?.(visible);
    }, [visible, onPreviewVisibilityChange]);

    useEffect(() => {
        const controller = new AbortController();
        const timer = setTimeout(() => {
            void renderDiagram(source, dark, themed, controller.signal).then(
                images => {
                    if (!controller.signal.aborted) setResult({ source, dark, colorScheme, ...images });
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
    }, [source, dark, colorScheme, themed]);

    return (
        <div className={styles.root}>
            <div className={styles.toolbar} contentEditable={false}>
                {/* Mounted with the last drawn image: an open viewer stays while the diagram is drawn again. */}
                <Lightbox src={result?.viewerUrl} alt={m.common_mermaid_diagram()}>
                    {open =>
                        visible && (
                            <Button
                                size="xs"
                                variant="ghost"
                                iconOnly
                                className={styles.expand}
                                tooltip={m.common_open_full_screen()}
                                aria-label={m.common_open_full_screen()}
                                onPress={open}
                            >
                                <Expand />
                            </Button>
                        )
                    }
                </Lightbox>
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
