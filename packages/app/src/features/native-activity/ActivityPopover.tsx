import { PopoverScroll } from '@clowdy/components/Popover';
import { observer } from 'mobx-react-lite';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { parseNativeActivityPopoverSize } from '../../bridge/nativeActivity';
import { ActivityMenuBody } from '../../shell/ActivityStatus';
import { onThemeChange, syncThemeToDocument } from '../../theme';
import { isNativePlacement, notificationPreferences } from '../notifications/notificationPreferences';
import styles from './ActivityPopover.module.css';

const POPOVER_URL = 'app://clowdy/ask-overlay.html';
const POPOVER_NAME = 'clowdy-activity-popover';

/** Shared same-origin popover window opened on click from the tray icon or the macOS notch wing. */
export const NativeActivityPopover = observer(function NativeActivityPopover() {
    const bridge = window.desktop?.nativeActivity;
    const enabled = isNativePlacement(notificationPreferences.effectiveIndicator()) && !!bridge?.setPopoverSize;
    const nativeWindowShadow = window.desktop?.platform === 'darwin';
    const [child, setChild] = useState<Window | null>(null);
    const cardRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (!enabled || !bridge?.setPopoverSize) return;
        let disposed = false;
        let ready = false;
        const popup = window.open(POPOVER_URL, POPOVER_NAME, 'popup');
        if (!popup) return;

        const syncTheme = () => {
            if (popup.closed) return;
            syncThemeToDocument(popup.document);
        };
        const loaded = async () => {
            if (disposed || ready || popup.closed) return;
            ready = true;
            const stylesheets: Promise<void>[] = [];
            for (const node of document.head.querySelectorAll('link[rel="stylesheet"], style')) {
                const clone = node.cloneNode(true);
                if (node.tagName === 'LINK') {
                    stylesheets.push(
                        new Promise<void>(resolve => {
                            const settled = () => resolve();
                            clone.addEventListener('load', settled, { once: true });
                            clone.addEventListener('error', settled, { once: true });
                        })
                    );
                }
                popup.document.head.append(clone);
            }
            const style = popup.document.createElement('style');
            style.textContent =
                'html,body{margin:0!important;background:transparent!important;overflow:hidden!important}';
            popup.document.head.append(style);
            await Promise.all(stylesheets);
            if (disposed || popup.closed) return;
            syncTheme();
            setChild(popup);
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') void bridge.hidePopover?.();
        };
        const onUnload = () => {
            window.setTimeout(() => {
                if (!disposed && popup.closed) setChild(null);
            }, 0);
        };
        popup.addEventListener('load', loaded, { once: true });
        popup.addEventListener('keydown', onKeyDown);
        popup.addEventListener('unload', onUnload);
        if (popup.document?.readyState === 'complete' && popup.location?.href === POPOVER_URL) void loaded();

        const theme = new MutationObserver(syncTheme);
        theme.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['class', 'style', 'data-color-scheme'],
        });
        const stopTheme = onThemeChange(syncTheme);

        return () => {
            disposed = true;
            theme.disconnect();
            stopTheme();
            popup.removeEventListener('load', loaded);
            popup.removeEventListener('keydown', onKeyDown);
            popup.removeEventListener('unload', onUnload);
            void bridge.setPopoverSize?.(null).catch(() => {});
            if (!popup.closed) popup.close();
            setChild(null);
        };
    }, [bridge, enabled]);

    useLayoutEffect(() => {
        if (!child || !bridge?.setPopoverSize || !cardRef.current) return;
        const card = cardRef.current;
        let last = '';
        const report = () => {
            if (child.closed) return;
            const rect = card.getBoundingClientRect();
            const size = parseNativeActivityPopoverSize({
                width: Math.ceil(rect.width),
                height: Math.ceil(rect.height),
            });
            if (!size) return;
            const key = `${size.width}x${size.height}`;
            if (key === last) return;
            last = key;
            void bridge.setPopoverSize?.(size).catch(() => {});
        };
        report();
        const Observer = (child as Window & typeof globalThis).ResizeObserver ?? ResizeObserver;
        const observer = new Observer(report);
        observer.observe(card);
        return () => observer.disconnect();
    }, [bridge, child]);

    if (!child || child.closed) return null;

    return createPortal(
        <div className={nativeWindowShadow ? styles.viewportFlush : styles.viewportPadded}>
            <div ref={cardRef} className={nativeWindowShadow ? `${styles.card} ${styles.cardFlush}` : styles.card}>
                <PopoverScroll maxHeight="22rem">
                    <ActivityMenuBody
                        onSelect={() => {
                            void bridge?.openApp?.();
                        }}
                    />
                </PopoverScroll>
            </div>
        </div>,
        child.document.body
    );
});
