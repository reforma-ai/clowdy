import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { onThemeChange, syncThemeToDocument } from '../theme';

import type { CSSProperties, ReactNode } from 'react';

/** Keep the layout anchor in the app while its contents are above native browser views. */
export function NativeSurface({
    children,
    clickThrough = false,
    width,
    maxHeight,
    coverBrowserOnFallback = false,
    focusOnShow = false,
    hidden = false,
    onSizeChange,
}: {
    children: ReactNode;
    clickThrough?: boolean;
    width?: number;
    maxHeight?: number;
    coverBrowserOnFallback?: boolean;
    focusOnShow?: boolean;
    hidden?: boolean;
    onSizeChange?: (size: { width: number; height: number }) => void;
}) {
    const anchor = useRef<HTMLDivElement>(null);
    const [child, setChild] = useState<Window | null>(null);
    const [started, setStarted] = useState(!hidden);
    const [size, setSize] = useState<{ width: number; height: number }>();
    const [ready, setReady] = useState(false);
    const onSize = useRef(onSizeChange);
    onSize.current = onSizeChange;
    useEffect(() => {
        if (size) onSize.current?.(size);
    }, [size]);
    const [failed, setFailed] = useState(false);
    const timeoutRef = useRef<number | undefined>(undefined);
    const id = useRef(crypto.randomUUID()).current;
    const bridge = window.desktop?.surfaceOverlay;
    useLayoutEffect(() => {
        const host = anchor.current;
        if (!host || (bridge && !failed) || !onSize.current) return;
        const report = () => {
            const { width, height } = host.getBoundingClientRect();
            if (width > 0 && height > 0) onSize.current?.({ width, height });
        };
        report();
        const observer = new ResizeObserver(report);
        observer.observe(host);
        return () => observer.disconnect();
    }, [bridge, failed]);
    useEffect(() => {
        if (!hidden) setStarted(true);
    }, [hidden]);
    useEffect(() => {
        if (!bridge || !started) return;
        let disposed = false;
        let timedOut = false;
        const popup = window.open('app://clowdy/ask-overlay.html', `clowdy-surface-${id}`, 'popup');
        if (!popup) {
            setFailed(true);
            return;
        }
        const timeout = window.setTimeout(() => {
            if (!disposed) {
                timedOut = true;
                setFailed(true);
                setReady(false);
                setChild(null);
                setSize(undefined);
                popup.close();
            }
        }, 10000);
        timeoutRef.current = timeout;
        const loaded = () => {
            if (disposed || timedOut) return;
            for (const node of document.head.querySelectorAll('link[rel="stylesheet"], style'))
                popup.document.head.append(node.cloneNode(true));
            const style = popup.document.createElement('style');
            style.textContent =
                'html,body{margin:0!important;background:transparent!important;overflow:hidden!important}' +
                '[data-native-surface-content]>img{width:100%!important;height:100%!important;max-height:none!important}';
            popup.document.head.append(style);
            syncThemeToDocument(popup.document);
            setChild(popup);
        };
        popup.addEventListener('load', loaded, { once: true });
        const closed = () => {
            window.setTimeout(() => {
                if (!disposed && popup.closed) {
                    setFailed(true);
                    setReady(false);
                    setChild(null);
                    setSize(undefined);
                }
            }, 0);
        };
        popup.addEventListener('unload', closed);
        const syncTheme = () => {
            if (!popup.closed) syncThemeToDocument(popup.document);
        };
        const theme = new MutationObserver(syncTheme);
        theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-color-scheme'] });
        const stopTheme = onThemeChange(syncTheme);
        return () => {
            disposed = true;
            window.clearTimeout(timeout);
            theme.disconnect();
            stopTheme();
            popup.removeEventListener('load', loaded);
            popup.removeEventListener('unload', closed);
            void bridge.setBounds(id, null).catch(console.error);
            if (!popup.closed) popup.close();
        };
    }, [bridge, id, started]);

    useEffect(() => {
        if (ready && timeoutRef.current !== undefined) {
            window.clearTimeout(timeoutRef.current);
            timeoutRef.current = undefined;
        }
    }, [ready]);

    useLayoutEffect(() => {
        if (!child || !bridge || !anchor.current) return;
        const host = anchor.current;
        let frame = 0;
        let disposed = false;
        let previous = '';
        let sequence = 0;
        let measured = false;
        const update = () => {
            frame = 0;
            if (child.closed || !host.isConnected) return;
            const rect = host.getBoundingClientRect();
            if (!measured && rect.width > 0 && rect.height > 0) {
                measured = true;
                setSize({ width: rect.width, height: rect.height });
            }
            const x = Math.max(0, Math.floor(rect.left));
            const y = Math.max(0, Math.floor(rect.top));
            const right = Math.min(window.innerWidth, Math.ceil(rect.right));
            const bottom = Math.min(window.innerHeight, Math.ceil(rect.bottom));
            const bounds =
                !hidden && document.visibilityState === 'visible' && right > x && bottom > y
                    ? { x, y, width: right - x, height: bottom - y }
                    : null;
            const next = JSON.stringify(bounds);
            if (next !== previous) {
                previous = next;
                const current = ++sequence;
                void bridge
                    .setBounds(id, bounds, { ignoreMouseEvents: clickThrough, ...(focusOnShow ? { focusOnShow } : {}) })
                    .then(
                        () => {
                            if (!disposed && sequence === current && (!hidden || bounds)) setReady(bounds !== null);
                        },
                        () => {
                            if (!disposed && sequence === current) {
                                setFailed(true);
                                setReady(false);
                                setChild(null);
                                setSize(undefined);
                                if (!child.closed) child.close();
                            }
                        }
                    );
            }
            for (let node: Element | null = host; node; node = node.parentElement) {
                if (node.getAnimations().some(animation => animation.playState === 'running')) {
                    schedule();
                    break;
                }
            }
        };
        const schedule = () => {
            if (!frame) frame = requestAnimationFrame(update);
        };
        const resize = new ResizeObserver(schedule);
        resize.observe(host);
        const mutations = new MutationObserver(schedule);
        mutations.observe(document.body, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ['class', 'style', 'hidden'],
        });
        window.addEventListener('resize', schedule);
        document.addEventListener('scroll', schedule, true);
        document.addEventListener('visibilitychange', schedule);
        document.addEventListener('animationstart', schedule, true);
        document.addEventListener('transitionrun', schedule, true);
        schedule();
        return () => {
            disposed = true;
            if (frame) cancelAnimationFrame(frame);
            resize.disconnect();
            mutations.disconnect();
            window.removeEventListener('resize', schedule);
            document.removeEventListener('scroll', schedule, true);
            document.removeEventListener('visibilitychange', schedule);
            document.removeEventListener('animationstart', schedule, true);
            document.removeEventListener('transitionrun', schedule, true);
        };
    }, [bridge, child, clickThrough, focusOnShow, hidden, id]);

    useLayoutEffect(() => {
        if (!child || !size || !ready || child.closed) return;
        const content = child.document.querySelector<HTMLElement>('[data-native-surface-content]');
        if (!content) return;
        const measure = () => {
            const height = content.getBoundingClientRect().height;
            if (height > 0)
                setSize(previous => (previous && previous.height !== height ? { ...previous, height } : previous));
        };
        // The portal belongs to another document. Observe its layout from that window;
        // input also measures on the opener's next frame, even if the child is throttled.
        const Resize = (child as Window & typeof globalThis).ResizeObserver;
        const resize = new Resize(measure);
        resize.observe(content);
        let frame = 0;
        const schedule = () => {
            if (!frame)
                frame = requestAnimationFrame(() => {
                    frame = 0;
                    measure();
                });
        };
        content.addEventListener('input', schedule);
        measure();
        return () => {
            resize.disconnect();
            content.removeEventListener('input', schedule);
            if (frame) cancelAnimationFrame(frame);
        };
    }, [child, !!size, ready]);

    return (
        <div
            ref={anchor}
            data-native-surface={bridge && !failed ? (ready ? 'ready' : 'pending') : undefined}
            data-browser-annotation-fallback={coverBrowserOnFallback && !hidden && (!bridge || failed) ? '' : undefined}
            style={{
                width: width ?? size?.width,
                height: size?.height,
                maxHeight,
                visibility: hidden ? 'hidden' : undefined,
            }}
        >
            {child && size && ready
                ? createPortal(
                      <div
                          data-native-surface-content=""
                          style={
                              {
                                  width: width ?? size.width,
                                  height: clickThrough ? size.height : undefined,
                                  '--clowdy-toast-max-width': `calc(${window.innerWidth}px - var(--spacing-24))`,
                              } as CSSProperties
                          }
                      >
                          {children}
                      </div>,
                      child.document.body
                  )
                : hidden
                  ? null
                  : children}
        </div>
    );
}
