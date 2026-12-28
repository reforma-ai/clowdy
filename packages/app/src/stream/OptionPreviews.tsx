import { For } from '@clowdy/components/For';
import { useDarkTheme } from '@clowdy/components/hooks';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { isHtmlPreview } from '@clowdy/protocol';
import { useEffect, useMemo, useRef } from 'react';

import { Markdown } from './Markdown';
import styles from './OptionPreviews.module.css';
import { asciiPreview, htmlPreviewPage, PREVIEW_COLORS, PREVIEW_VIEWPORT } from './optionPreview';

import type { NormalizedOption } from './questionModel';

/**
 * The previews of a question's options in one place: the option `shownId` names is seen, the others keep their room, so the place is as tall as the
 * tallest of them and nothing moves while the person goes from one option to another.
 */
export function OptionPreviews({
    options,
    shownId,
}: {
    options: readonly (NormalizedOption & { preview: string })[];
    shownId: string;
}) {
    return (
        <div className={styles.previews} data-slot="option-previews">
            <For each={options}>
                {option => (
                    <div
                        key={option.id}
                        className={styles.preview}
                        role="group"
                        aria-label={m.desktop_conversation_option_preview({ label: option.label })}
                        data-shown={option.id === shownId ? '' : undefined}
                    >
                        <Text variant="xs" color="secondary" className={styles.caption}>
                            {option.label}
                        </Text>
                        <OptionPreview label={option.label} preview={option.preview} />
                    </div>
                )}
            </For>
        </div>
    );
}

function OptionPreview({ label, preview }: { label: string; preview: string }) {
    if (isHtmlPreview(preview)) return <HtmlPreview label={label} html={preview} />;

    const ascii = asciiPreview(preview);
    if (ascii !== undefined) return <pre className={styles.ascii}>{ascii}</pre>;

    return <Markdown text={preview} />;
}

/** The lowest edge of what is seen of an element: its own, or that of a descendant it does not clip. */
function lowestEdge(element: Element): number {
    const own = element.getBoundingClientRect().bottom;
    const view = element.ownerDocument.defaultView;
    if (element !== element.ownerDocument.body && view?.getComputedStyle(element).overflowY !== 'visible') return own;

    return Math.max(own, ...[...element.children].map(lowestEdge));
}

/**
 * An agent's HTML in a frame of its own: no scripts (`sandbox`), nothing from the network (the page's own policy), no presses or focus (`inert`).
 * `allow-same-origin` only lets this window measure the content; without `allow-scripts` the content cannot use it.
 */
function HtmlPreview({ label, html }: { label: string; html: string }) {
    const frame = useRef<HTMLIFrameElement>(null);
    const dark = useDarkTheme();
    const page = useMemo(() => {
        const tokens = getComputedStyle(document.documentElement);
        const colors = PREVIEW_COLORS.map(([name, token]) => [name, tokens.getPropertyValue(token).trim()] as const);
        return htmlPreviewPage(html, colors, dark);
    }, [html, dark]);

    useEffect(() => {
        const element = frame.current;
        if (!element) return;

        let pending = 0;
        let fitted = 0;
        // The content cannot change by itself (no scripts), so its height depends on the page and on the width of the frame alone.
        const fit = () => {
            const content = element.contentDocument;
            if (!content?.body) return;
            element.style.minWidth = '';
            element.style.height = `${PREVIEW_VIEWPORT}px`;
            // A mockup wider than the card scrolls in its place instead of being cut.
            const { scrollWidth, clientWidth } = content.documentElement;
            if (scrollWidth > clientWidth) element.style.minWidth = `${scrollWidth}px`;
            // Positioned elements take no room in the body, so the lowest edge counts too.
            element.style.height = `${Math.ceil(lowestEdge(content.body))}px`;
            fitted = element.clientWidth;
        };
        const observer = new ResizeObserver(() => {
            if (element.clientWidth === fitted) return;
            cancelAnimationFrame(pending);
            pending = requestAnimationFrame(fit);
        });

        observer.observe(element);
        element.addEventListener('load', fit);
        return () => {
            element.removeEventListener('load', fit);
            cancelAnimationFrame(pending);
            observer.disconnect();
        };
    }, []);

    return (
        <iframe
            ref={frame}
            className={styles.frame}
            title={m.desktop_conversation_option_preview({ label })}
            sandbox="allow-same-origin"
            srcDoc={page}
            tabIndex={-1}
            inert
        />
    );
}
