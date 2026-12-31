import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { hotkeys, installDispatcher } from '../../hotkeys';
import shellStyles from '../../shell/Shell.module.css';
import { onThemeChange, syncThemeToDocument } from '../../theme';

import type { RefObject } from 'react';

const INSET = 8;
const MODAL = '[data-modal-overlay], [data-modal-clickout-layer], [role="dialog"], [role="alertdialog"]';

/** Host the same React tree in a bounded native child while it crosses a browser view. */
export function useNativeAskOverlay(
    active: boolean,
    anchor: RefObject<HTMLElement | null>,
    width: number,
    height: number,
    onFailure: () => void
) {
    const [child, setChild] = useState<Window | null>(null);
    const bridge = window.desktop?.askOverlay;
    const failure = useRef(onFailure);
    failure.current = onFailure;
    useEffect(() => {
        if (!active) return;
        if (!bridge) {
            failure.current();
            return;
        }
        let disposed = false;
        let failed = false;
        let loadTimer: number | undefined;
        const fail = () => {
            if (disposed || failed) return;
            failed = true;
            if (loadTimer !== undefined) window.clearTimeout(loadTimer);
            setChild(null);
            failure.current();
        };
        let removeDispatcher: (() => void) | undefined;
        const popup = window.open('app://clowdy/ask-overlay.html', 'clowdy-ask-overlay', 'popup');
        if (!popup) {
            fail();
            return;
        }
        loadTimer = window.setTimeout(fail, 10000);
        const loaded = () => {
            if (disposed || failed) return;
            if (loadTimer !== undefined) window.clearTimeout(loadTimer);
            const doc = popup.document;
            for (const element of document.head.querySelectorAll('link[rel="stylesheet"], style'))
                doc.head.append(element.cloneNode(true));
            const style = doc.createElement('style');
            style.textContent =
                'html, body { margin: 0 !important; background: transparent !important; overflow: hidden !important; }';
            doc.head.append(style);
            syncThemeToDocument(doc);
            // Ask normally inherits the shell’s layout tokens; keep the same scope in its child document.
            doc.body.classList.add(shellStyles.shell);
            setChild(popup);
            removeDispatcher = installDispatcher(hotkeys, doc);
        };
        popup.addEventListener('load', loaded, { once: true });
        const onClose = () => {
            window.setTimeout(() => {
                if (popup.closed) fail();
            }, 0);
        };
        popup.addEventListener('unload', onClose);
        const syncTheme = () => {
            if (!popup.closed) syncThemeToDocument(popup.document);
        };
        const theme = new MutationObserver(syncTheme);
        theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-color-scheme'] });
        const stopTheme = onThemeChange(syncTheme);
        return () => {
            disposed = true;
            if (loadTimer !== undefined) window.clearTimeout(loadTimer);
            theme.disconnect();
            stopTheme();
            popup.removeEventListener('load', loaded);
            popup.removeEventListener('unload', onClose);
            removeDispatcher?.();
            void bridge.setBounds(null).catch(console.error);
            if (!popup.closed) popup.close();
            setChild(null);
        };
    }, [active, bridge]);
    useLayoutEffect(() => {
        if (!child || !bridge || !active) return;
        const update = () => {
            const rect = anchor.current?.getBoundingClientRect();
            if (!rect || document.visibilityState !== 'visible' || document.querySelector(MODAL)) {
                void bridge.setBounds(null).catch(console.error);
                return;
            }
            const x = Math.max(0, Math.floor(rect.left - INSET));
            const y = Math.max(0, Math.floor(rect.top - INSET));
            const right = Math.min(window.innerWidth, Math.ceil(rect.right + INSET));
            const bottom = Math.min(window.innerHeight, Math.ceil(rect.bottom + INSET));
            if (right <= x || bottom <= y) return;
            const style = child.document.documentElement.style;
            style.setProperty('--ask-inset-left', `${Math.max(0, rect.left - x)}px`);
            style.setProperty('--ask-inset-top', `${Math.max(0, rect.top - y)}px`);
            style.setProperty('--ask-inset-right', `${Math.max(0, right - rect.right)}px`);
            style.setProperty('--ask-inset-bottom', `${Math.max(0, bottom - rect.bottom)}px`);
            void bridge.setBounds({ x, y, width: right - x, height: bottom - y }).catch(console.error);
        };
        const observer = new MutationObserver(update);
        observer.observe(document.body, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ['role', 'class', 'data-modal-overlay', 'data-modal-clickout-layer'],
        });
        window.addEventListener('resize', update);
        document.addEventListener('visibilitychange', update);
        update();
        return () => {
            observer.disconnect();
            window.removeEventListener('resize', update);
            document.removeEventListener('visibilitychange', update);
        };
    }, [child, active, bridge, anchor, width, height]);
    return child;
}
