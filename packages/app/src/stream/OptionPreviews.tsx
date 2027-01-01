import { Button } from '@clowdy/components/Button';
import { useDarkTheme } from '@clowdy/components/hooks';
import {
    beginDrawerDrag,
    Dialog,
    finishDrawerDrag,
    hasScrolledVerticalAncestor,
    ModalContext,
    resetDrawerDrag,
    shouldCloseDrawerPull,
    updateDrawerDrag,
} from '@clowdy/components/Modal';
import { DialogLayout } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Expand, Play } from '@clowdy/icons/12';
import { ChevronLeft, ChevronRight } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { useCompactScreen } from '@clowdy/lib/compactScreen';
import { extractHtmlPreview } from '@clowdy/protocol';
import { PREVIEW_FRAME_SANDBOX } from '@clowdy/protocol/previewFrame';
import { type RefObject, use, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { getPreviewFramePath } from '../platform/mobileHooks';
import { Markdown } from './Markdown';
import { WidgetStreamingContext } from './markdown/widgetContext';
import styles from './OptionPreviews.module.css';
import {
    asciiPreview,
    DIALOG_KEYS,
    hasClasses,
    hasWidgetPreview,
    htmlPreviewPage,
    isInteractiveWidget,
    PREVIEW_COLORS,
    THUMBNAIL_VIEWPORT,
} from './optionPreview';

import type { LiveMessage } from './optionPreview';
import type { NormalizedOption } from './questionModel';

export type PreviewedOption = NormalizedOption & { preview: string };

/** The width an HTML preview is laid out at before it is made smaller to fit its card; `ask_user` names it for the agent. */
const HTML_WIDTH = 480;
/** Width for `clowdy-ui` (OpenDIL) thumbnails: above OpenDIL's 520px breakpoint so multi-column grids stay intact. */
const WIDGET_WIDTH = 560;
/** Hard upper bounds for thumbnail frames so viewport-relative elements cannot grow without limit. */
const MAX_THUMBNAIL_HEIGHT = 1200;
const MAX_THUMBNAIL_WIDTH = 1200;
/** The same for Markdown, whose text would be too small from there. A drawing is as wide as its lines. */
const TEXT_WIDTH = 360;
/** How much of the window's height the large view takes at most. */
const LARGE_SHARE = 0.7;

/** The picture of an option in its card: the whole preview made smaller, cut at the bottom when it is long. A press on it is the card's own. */
export function OptionPreview({ option, onOpen }: { option: PreviewedOption; onOpen: () => void }) {
    const { label, preview } = option;
    const html = extractHtmlPreview(preview);
    const isWidget = html === undefined && hasWidgetPreview(preview);
    const showRun = html !== undefined || (isWidget && isInteractiveWidget(preview));
    const view = useRef<HTMLDivElement>(null);
    const stage = useRef<HTMLDivElement>(null);
    const metrics = useRef<{ width?: number; height?: number }>({});
    const fit = useCallback(() => {
        if (view.current && stage.current) fitThumbnail(view.current, stage.current, metrics.current);
    }, []);
    const onMeasure = useCallback(
        (next: { width: number; height: number }) => {
            metrics.current = next;
            fit();
        },
        [fit]
    );

    useEffect(() => {
        metrics.current = {};
        fit();
    }, [preview, fit]);

    useFitToSize(view, stage, fit);

    return (
        <div className={styles.plate} data-slot="option-preview">
            <div ref={view} className={styles.view}>
                <div ref={stage} className={styles.stage} data-preview-kind={isWidget ? 'widget' : undefined} inert>
                    <PreviewContent
                        key={preview}
                        label={label}
                        preview={preview}
                        html={html}
                        viewport={THUMBNAIL_VIEWPORT}
                        onMeasure={onMeasure}
                    />
                </div>
            </div>
            {showRun ? (
                <Button
                    type="button"
                    size="xs"
                    color="contrast"
                    rounded
                    className={styles.open}
                    aria-label={m.desktop_conversation_option_preview_run({ label })}
                    onPress={onOpen}
                >
                    <Play />
                    {m.desktop_conversation_option_preview_run_short()}
                </Button>
            ) : (
                <Button
                    type="button"
                    size="xs"
                    variant="bordered"
                    iconOnly
                    className={cn(styles.open, styles.expand)}
                    aria-label={m.desktop_conversation_option_preview_open({ label })}
                    tooltip={m.desktop_conversation_option_preview_open_short()}
                    onPress={onOpen}
                >
                    <Expand />
                </Button>
            )}
        </div>
    );
}

/** A preview at the width of the window, where a mockup runs; the arrows go through the options. */
export function OptionPreviewDialog({
    options,
    openId,
    onOpenChange,
    onChoose,
    forceHtml = false,
}: {
    options: readonly PreviewedOption[];
    openId?: string;
    onOpenChange: (id: string | undefined) => void;
    /** Absent when the question is over. */
    onChoose?: (id: string) => void;
    /** Always render the preview as HTML even when its fragment starts with plain text. */
    forceHtml?: boolean;
}) {
    const index = options.findIndex(option => option.id === openId);
    const requested = options[index];
    const isOpen = index >= 0;
    const [visibleId, setVisibleId] = useState<string>();
    const visible = options.find(option => option.id === visibleId);
    // An HTML preview only knows its height after the frame loads. Keep it out of the dialog layout until then.
    const pending =
        requested &&
        visible &&
        requested.id !== visible.id &&
        (forceHtml || extractHtmlPreview(requested.preview) !== undefined)
            ? requested
            : undefined;
    // The dialog keeps its content while it goes away.
    const last = useRef(options[0]);
    const option = (pending ? visible : requested) ?? last.current;
    if (isOpen) last.current = option;
    const nextVisibleId = isOpen ? option?.id : undefined;
    if (visibleId !== nextVisibleId) setVisibleId(nextVisibleId);

    const mockup = useRef<HTMLDivElement>(null);
    const pendingId = pending?.id;
    const showPending = useCallback(() => {
        const container = mockup.current;
        if (container?.contains(document.activeElement)) container.focus({ preventScroll: true });
        setVisibleId(pendingId);
    }, [pendingId]);

    const step = (by: number) => onOpenChange(options[(index + by + options.length) % options.length]?.id);
    const stepRef = useRef(step);
    stepRef.current = step;
    const closeRef = useRef(() => onOpenChange(undefined));
    closeRef.current = () => onOpenChange(undefined);

    useEffect(() => {
        if (!isOpen) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
            // The dialog hears Escape only from inside, and the focus is lost with a mockup that had it (another theme draws a new one).
            if (event.key === 'Escape' && event.target === document.body) {
                event.stopPropagation();
                closeRef.current();
                return;
            }
            const by = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
            if (by === 0) return;
            event.preventDefault();
            event.stopPropagation();
            stepRef.current(by);
        };
        document.addEventListener('keydown', onKeyDown, true);
        return () => document.removeEventListener('keydown', onKeyDown, true);
    }, [isOpen]);

    if (!option) return null;
    const hasMultipleOptions = options.length > 1;

    return (
        <Dialog
            name="option-preview"
            width={1120}
            isOpen={isOpen}
            onOpenChange={open => {
                if (!open) onOpenChange(undefined);
            }}
            shadow
            closeButton
            closeOnEscape
            clickOut
        >
            <DialogLayout
                title={option.label}
                description={option.description}
                actions={
                    (hasMultipleOptions || onChoose) && (
                        <>
                            {hasMultipleOptions && (
                                <div className={styles.steps}>
                                    <Button
                                        size="sm"
                                        iconOnly
                                        aria-label={m.desktop_conversation_previous_option()}
                                        tooltip={m.desktop_conversation_previous_option()}
                                        onPress={() => step(-1)}
                                    >
                                        <ChevronLeft />
                                    </Button>
                                    <Button
                                        size="sm"
                                        iconOnly
                                        aria-label={m.desktop_conversation_next_option()}
                                        tooltip={m.desktop_conversation_next_option()}
                                        onPress={() => step(1)}
                                    >
                                        <ChevronRight />
                                    </Button>
                                    <Text variant="sm" className={styles.position} color="secondary" aria-live="polite">
                                        {m.desktop_conversation_option_number_of_total({
                                            number: options.indexOf(option) + 1,
                                            total: options.length,
                                        })}
                                    </Text>
                                </div>
                            )}
                            {onChoose && (
                                <Button
                                    size="sm"
                                    color="primary"
                                    onPress={() => {
                                        onChoose(option.id);
                                        onOpenChange(undefined);
                                    }}
                                >
                                    {m.desktop_conversation_choose_this_option()}
                                </Button>
                            )}
                        </>
                    )
                }
            >
                <div ref={mockup} tabIndex={-1} className={styles.mockup} data-slot="option-preview-large">
                    {(pending ? [option, pending] : [option]).map(preview => {
                        const preparing = preview === pending;
                        return (
                            <div key={preview.id} data-pending={preparing || undefined} inert={preparing}>
                                <LargePreview
                                    option={preview}
                                    forceHtml={forceHtml}
                                    dialogKeys={!preparing}
                                    onReady={preparing ? showPending : undefined}
                                />
                            </div>
                        );
                    })}
                </div>
            </DialogLayout>
        </Dialog>
    );
}

function LargePreview({
    option,
    forceHtml,
    dialogKeys,
    onReady,
}: {
    option: PreviewedOption;
    forceHtml: boolean;
    dialogKeys: boolean;
    onReady?: () => void;
}) {
    const [viewport] = useState(() => Math.round(window.innerHeight * LARGE_SHARE));
    const html = forceHtml ? option.preview : extractHtmlPreview(option.preview);

    if (html !== undefined) {
        return (
            <LiveMockup
                label={option.label}
                preview={html}
                viewport={viewport}
                dialogKeys={dialogKeys}
                onReady={onReady}
            />
        );
    }

    return (
        <div className={styles.large} style={{ maxHeight: viewport }}>
            <WidgetStreamingContext value={false}>
                <TextPreview preview={option.preview} />
            </WidgetStreamingContext>
        </div>
    );
}

/**
 * An agent's HTML with its scripts, cut off from the app: the frame has an origin of its own and no network (`@clowdy/protocol/previewFrame`). This window cannot look into it,
 * so the page says how tall it is.
 */
export function LiveMockup({
    label,
    preview,
    viewport,
    initialHeight,
    dialogKeys = false,
    className,
    onReady,
}: {
    label: string;
    preview: string;
    viewport: number;
    initialHeight?: number;
    dialogKeys?: boolean;
    className?: string;
    onReady?: () => void;
}) {
    const frame = useRef<HTMLIFrameElement>(null);
    const modal = use(ModalContext)?.modal;
    const compact = useCompactScreen();
    const [height, setHeight] = useState<number>();
    const page = usePreviewPage(preview, viewport, true);
    const sent = useRef<string>(undefined);
    const pulling = useRef(false);
    const lastDrawerPull = useRef<boolean | undefined>(undefined);

    const canPullDrawer = useCallback(() => {
        const element = frame.current;
        if (!dialogKeys || !element || !modal?.isDrawer || !modal.dismissable || modal.disabled || modal.hidden) {
            return false;
        }
        return !modal.isClosing && !hasScrolledVerticalAncestor(element, modal.overlay);
    }, [dialogKeys, modal]);

    const syncDrawerPull = useCallback(
        (force = false) => {
            const target = frame.current?.contentWindow;
            if (!target || sent.current !== page) return;
            const enabled = canPullDrawer();
            if (!force && lastDrawerPull.current === enabled) return;
            lastDrawerPull.current = enabled;
            target.postMessage({ previewDrawerPull: enabled }, '*');
        },
        [canPullDrawer, page]
    );

    useEffect(() => {
        setHeight(undefined);
        lastDrawerPull.current = undefined;
    }, [page]);

    useEffect(() => {
        syncDrawerPull(true);
        const overlay = modal?.overlay;
        if (!dialogKeys || !overlay) return;
        const onScroll = () => syncDrawerPull();
        // Reset any unfinished iframe pull before parent overlay controls process a new touch or pointer press.
        const onOverlayInteraction = () => {
            if (!pulling.current || !modal) return;
            pulling.current = false;
            resetDrawerDrag(modal);
        };
        overlay.addEventListener('scroll', onScroll, { capture: true, passive: true });
        overlay.addEventListener('pointerdown', onOverlayInteraction, true);
        overlay.addEventListener('touchstart', onOverlayInteraction, { capture: true, passive: true });
        return () => {
            overlay.removeEventListener('scroll', onScroll, true);
            overlay.removeEventListener('pointerdown', onOverlayInteraction, true);
            overlay.removeEventListener('touchstart', onOverlayInteraction, true);
        };
    }, [dialogKeys, modal, compact, page, syncDrawerPull]);

    useEffect(() => {
        const onMessage = (event: MessageEvent<LiveMessage | null>) => {
            const element = frame.current;
            if (!element || event.source !== element.contentWindow) return;
            const { previewHeight, previewKey, previewPull } = event.data ?? {};
            if (typeof previewHeight === 'number') {
                setHeight(Math.min(Math.max(previewHeight, 0), viewport));
                syncDrawerPull();
                onReady?.();
            }
            // The frame is inside the dialog, which listens for its keys there.
            if (dialogKeys && previewKey && DIALOG_KEYS.includes(previewKey)) {
                // An arrow takes this frame away, and the focus must not go with it.
                element.closest<HTMLElement>('[data-slot="option-preview-large"]')?.focus({ preventScroll: true });
                element.dispatchEvent(
                    new KeyboardEvent('keydown', { key: previewKey, bubbles: true, cancelable: true })
                );
            }
            if (dialogKeys && modal?.isDrawer && previewPull && typeof previewPull === 'object') {
                if (previewPull.phase === 'start') {
                    if (!canPullDrawer()) return;
                    pulling.current = true;
                    beginDrawerDrag(modal);
                } else if (previewPull.phase === 'move') {
                    if (!pulling.current) return;
                    const distance =
                        typeof previewPull.distance === 'number' && Number.isFinite(previewPull.distance)
                            ? Math.min(Math.max(previewPull.distance, 0), window.innerHeight || 1000)
                            : 0;
                    updateDrawerDrag(modal, distance);
                } else if (previewPull.phase === 'end') {
                    if (!pulling.current) return;
                    pulling.current = false;
                    const distance =
                        typeof previewPull.distance === 'number' && Number.isFinite(previewPull.distance)
                            ? Math.max(0, previewPull.distance)
                            : 0;
                    const velocity =
                        typeof previewPull.velocity === 'number' && Number.isFinite(previewPull.velocity)
                            ? previewPull.velocity
                            : 0;
                    finishDrawerDrag(modal, shouldCloseDrawerPull(distance, velocity));
                } else if (previewPull.phase === 'cancel') {
                    if (!pulling.current) return;
                    pulling.current = false;
                    resetDrawerDrag(modal);
                }
            }
        };
        window.addEventListener('message', onMessage);
        return () => {
            window.removeEventListener('message', onMessage);
            if (pulling.current && modal) {
                pulling.current = false;
                resetDrawerDrag(modal);
            }
        };
    }, [viewport, dialogKeys, modal, canPullDrawer, syncDrawerPull, onReady]);

    if (page === undefined) return null;

    return (
        <iframe
            // The page takes a mockup once: another theme needs a new one.
            key={page}
            ref={frame}
            className={cn(styles.live, className)}
            data-ready={height !== undefined || undefined}
            style={{ height: height ?? initialHeight ?? viewport }}
            title={m.desktop_conversation_option_preview({ label })}
            sandbox={PREVIEW_FRAME_SANDBOX}
            src={getPreviewFramePath()}
            onLoad={event => {
                // Writing the mockup into the page loads it again; once loaded, sync drawer swipe eligibility.
                if (sent.current === page) {
                    syncDrawerPull(true);
                    return;
                }
                sent.current = page;
                event.currentTarget.contentWindow?.postMessage(page, '*');
            }}
        />
    );
}

interface ContentProps {
    label: string;
    preview: string;
    /** Extracted HTML fragment when the preview is raw HTML or a standalone `clowdy-preview` fence. */
    html?: string;
    /** What `100vh` means in an HTML preview. */
    viewport: number;
    /** An HTML preview reported its rendered size so the thumbnail can scale to fit. */
    onMeasure: (size: { width: number; height: number }) => void;
}

function PreviewContent({ label, preview, html, viewport, onMeasure }: ContentProps) {
    if (html !== undefined)
        return <HtmlPicture label={label} preview={html} viewport={viewport} onMeasure={onMeasure} />;

    return (
        <WidgetStreamingContext value={false}>
            <TextPreview preview={preview} />
        </WidgetStreamingContext>
    );
}

function TextPreview({ preview }: { preview: string }) {
    const ascii = asciiPreview(preview);
    if (ascii !== undefined) return <pre className={styles.ascii}>{ascii}</pre>;

    return <Markdown text={preview} />;
}

/**
 * An agent's HTML thumbnail inside the same sandboxed live frame (`@clowdy/protocol/previewFrame`), so script-drawn
 * charts and heatmaps appear immediately while staying isolated and non-interactive under `[inert]`.
 */
function HtmlPicture({ label, preview, viewport, onMeasure }: ContentProps) {
    const frame = useRef<HTMLIFrameElement>(null);
    const [ready, setReady] = useState(false);
    const page = usePreviewPage(preview, viewport, true);
    const sent = useRef<string>(undefined);
    const onMeasureRef = useRef(onMeasure);
    onMeasureRef.current = onMeasure;

    useEffect(() => {
        setReady(false);
    }, [page]);

    useEffect(() => {
        const onMessage = (event: MessageEvent<LiveMessage | null>) => {
            const element = frame.current;
            if (!element || event.source !== element.contentWindow) return;
            const { previewHeight, previewWidth } = event.data ?? {};
            if (typeof previewHeight !== 'number' && typeof previewWidth !== 'number') return;
            setReady(true);
            onMeasureRef.current({
                width:
                    typeof previewWidth === 'number' && previewWidth > 0
                        ? Math.min(previewWidth, MAX_THUMBNAIL_WIDTH)
                        : 0,
                height:
                    typeof previewHeight === 'number'
                        ? Math.min(Math.max(previewHeight, 0), MAX_THUMBNAIL_HEIGHT)
                        : viewport,
            });
        };
        window.addEventListener('message', onMessage);
        return () => window.removeEventListener('message', onMessage);
    }, [viewport]);

    if (page === undefined) return null;

    return (
        <iframe
            key={page}
            ref={frame}
            className={styles.frame}
            data-html-preview=""
            data-ready={ready || undefined}
            title={m.desktop_conversation_option_preview({ label })}
            sandbox={PREVIEW_FRAME_SANDBOX}
            src={getPreviewFramePath()}
            onLoad={event => {
                if (sent.current === page) return;
                sent.current = page;
                event.currentTarget.contentWindow?.postMessage(page, '*');
            }}
        />
    );
}

/** The page of an HTML preview in the app's theme; `undefined` until the rules of its classes are there. */
function usePreviewPage(preview: string, viewport: number, live = false): string | undefined {
    const dark = useDarkTheme();
    const css = usePreviewCss(preview);

    return useMemo(() => {
        if (css === undefined) return undefined;
        const tokens = getComputedStyle(document.documentElement);
        const colors = PREVIEW_COLORS.map(([name, token]) => [name, tokens.getPropertyValue(token).trim()] as const);
        return htmlPreviewPage(preview, { colors, dark, css, viewport, live });
    }, [preview, dark, css, viewport, live]);
}

/** The rules of the classes in an HTML preview; `undefined` until they are there, so that it is not seen without them. */
function usePreviewCss(html: string): string | undefined {
    const styled = hasClasses(html);
    const [css, setCss] = useState<string>();

    useEffect(() => {
        if (!styled) return;
        let current = true;
        import('./previewTailwind')
            .then(({ previewCss }) => previewCss(html))
            .catch(() => '')
            .then(rules => {
                if (current) setCss(rules);
            });
        return () => {
            current = false;
        };
    }, [html, styled]);

    return styled ? css : '';
}

/** Runs `fit` when the card width or the stage's async content height changes (e.g. lazy OpenDIL widgets or Mermaid diagrams). */
function useFitToSize(view: RefObject<HTMLElement | null>, stage: RefObject<HTMLElement | null>, fit: () => void) {
    useEffect(() => {
        const viewEl = view.current;
        const stageEl = stage.current;
        if (!viewEl || !stageEl) return;
        let pending = 0;
        let fittedWidth = 0;
        let fittedHeight = 0;
        const observer = new ResizeObserver(() => {
            const { clientWidth } = viewEl;
            const { offsetHeight } = stageEl;
            if (clientWidth === fittedWidth && offsetHeight === fittedHeight) return;
            fittedWidth = clientWidth;
            fittedHeight = offsetHeight;
            cancelAnimationFrame(pending);
            pending = requestAnimationFrame(fit);
        });

        observer.observe(viewEl);
        observer.observe(stageEl);
        return () => {
            cancelAnimationFrame(pending);
            observer.disconnect();
        };
    }, [view, stage, fit]);
}

/** Lays the preview out at its own width, wider when it needs more, and makes it as small as the card is. */
function fitThumbnail(view: HTMLElement, stage: HTMLElement, measured?: { width?: number; height?: number }) {
    const room = view.clientWidth;
    const frame = stage.querySelector<HTMLIFrameElement>('iframe[data-html-preview]');
    if (room === 0) return;

    const widget = stage.dataset.previewKind === 'widget';
    const drawing = stage.firstElementChild?.tagName === 'PRE';
    let width = Math.max(
        room,
        frame ? Math.max(HTML_WIDTH, measured?.width ?? 0) : widget ? WIDGET_WIDTH : drawing ? 0 : TEXT_WIDTH
    );
    stage.style.width = `${width}px`;
    if (frame) {
        const frameHeight = measured?.height ?? THUMBNAIL_VIEWPORT;
        frame.style.height = `${frameHeight}px`;
    } else {
        width = Math.max(width, stage.scrollWidth);
        stage.style.width = `${width}px`;
    }

    const scale = room / width;
    const contentHeight = frame ? (measured?.height ?? THUMBNAIL_VIEWPORT) : stage.offsetHeight;
    stage.style.transform = `scale(${scale})`;
    // Keep the card's default min-height while an async widget or diagram has not measured yet.
    if (!frame && contentHeight === 0) return;
    const height = Math.ceil(contentHeight * scale);
    view.style.setProperty('--preview-height', `${height}px`);
    view.toggleAttribute('data-cut', height > view.clientHeight);
}
