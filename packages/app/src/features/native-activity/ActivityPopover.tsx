import { PopoverScroll } from '@clowdy/components/Popover';
import { observer } from 'mobx-react-lite';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { ActivityMenuBody } from '../../shell/ActivityStatus';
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
            popup.document.documentElement.className = document.documentElement.className;
            popup.document.documentElement.style.colorScheme = document.documentElement.style.colorScheme;
        };
        const loaded = () => {
            if (disposed || ready) return;
            ready = true;
            for (const node of document.head.querySelectorAll('link[rel="stylesheet"], style'))
                popup.document.head.append(node.cloneNode(true));
            const style = popup.document.createElement('style');
            style.textContent =
                'html,body{margin:0!important;background:transparent!important;overflow:hidden!important}';
            popup.document.head.append(style);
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
        if (popup.document?.readyState === 'complete' && popup.location?.href === POPOVER_URL) loaded();

        const theme = new MutationObserver(syncTheme);
        theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });

        return () => {
            disposed = true;
            theme.disconnect();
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
            const width = Math.ceil(rect.width);
            const height = Math.ceil(rect.height);
            if (width <= 0 || height <= 0) return;
            const key = `${width}x${height}`;
            if (key === last) return;
            last = key;
            void bridge.setPopoverSize?.({ width, height }).catch(() => {});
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
