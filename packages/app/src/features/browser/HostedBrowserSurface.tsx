import * as m from '@clowdy/i18n/messages';
import { useCallback, useEffect, useImperativeHandle, useRef } from 'react';

import { attachTouchWheel } from '../../gestures/touchWheel';
import styles from './BrowserTab.module.css';

import type { Ref } from 'react';
import type { HostedViewer } from './hostedViewer';

const EDITING_KEYS = new Set([
    'Enter',
    'Tab',
    'Escape',
    'Backspace',
    'Delete',
    'ArrowLeft',
    'ArrowRight',
    'ArrowUp',
    'ArrowDown',
    'Home',
    'End',
]);
const BUTTONS = ['left', 'middle', 'right'] as const;
const DOUBLE_CLICK_MS = 400;
const DOUBLE_CLICK_PX = 5;

function boundedScroll(delta: number): number {
    return Math.max(-1000, Math.min(1000, delta));
}

function modifiersOf(event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
    return Number(event.altKey) + Number(event.ctrlKey) * 2 + Number(event.metaKey) * 4 + Number(event.shiftKey) * 8;
}

function positionInFrame(image: HTMLImageElement, x: number, y: number) {
    // The remote viewport may have changed before the client decodes the replacement frame.
    if (image.currentSrc !== image.src) return;
    const bounds = image.getBoundingClientRect();
    let { left, top, width, height } = bounds;
    if (image.style.objectFit === 'contain' && image.naturalWidth && image.naturalHeight) {
        const scale = Math.min(width / image.naturalWidth, height / image.naturalHeight);
        const fittedWidth = image.naturalWidth * scale;
        const fittedHeight = image.naturalHeight * scale;
        left += (width - fittedWidth) / 2;
        top += (height - fittedHeight) / 2;
        width = fittedWidth;
        height = fittedHeight;
    }
    if (!bounds.width || !bounds.height || x < bounds.left || y < bounds.top || x > bounds.right || y > bounds.bottom)
        return;
    if (!width || !height || x < left || y < top || x > left + width || y > top + height) return;
    return { x: (x - left) / width, y: (y - top) / height };
}

export interface HostedSurface {
    /** Drops input the user began for a page that is gone. */
    disarm(): void;
}

/** The picture of the page and the input on it. The viewer paints it, so it does not render again for each picture. */
export function HostedBrowserSurface({
    ref,
    viewer,
    fitted,
    disabled,
}: {
    ref: Ref<HostedSurface>;
    viewer: HostedViewer;
    /** The page takes the size of the panel. */
    fitted: boolean;
    disabled: boolean;
}) {
    const image = useRef<HTMLImageElement>(null);
    const editor = useRef<HTMLTextAreaElement>(null);
    /** The user clicked into the page and did not leave it since. */
    const armed = useRef(false);
    const composing = useRef(false);
    const composed = useRef<string | undefined>(undefined);
    const held = useRef<number | null>(null);
    /** A mouse presses the page as it goes. A finger may be scrolling or swiping, so it presses once it has tapped. */
    const pressedBy = useRef('');
    const lastClick = useRef({ at: Number.NEGATIVE_INFINITY, x: 0, y: 0, button: 0, count: 1 as 1 | 2 });
    const hasPointer = !!viewer.pointer;
    const hasKeyboard = !!viewer.keyboard;

    const cancelGesture = useCallback(() => {
        held.current = null;
        viewer.pointer?.({ action: 'pointer', phase: 'cancel' });
    }, [viewer]);
    const clearInput = () => {
        armed.current = false;
        composing.current = false;
        composed.current = undefined;
        if (editor.current) editor.current.value = '';
    };
    useImperativeHandle(ref, () => ({
        disarm() {
            held.current = null;
            clearInput();
            editor.current?.blur();
        },
    }));

    useEffect(() => {
        viewer.surface(image.current);
        return () => viewer.surface(null);
    }, [viewer]);

    useEffect(() => {
        const hidden = () => {
            if (document.hidden) cancelGesture();
        };
        window.addEventListener('blur', cancelGesture);
        document.addEventListener('visibilitychange', hidden);
        return () => {
            window.removeEventListener('blur', cancelGesture);
            document.removeEventListener('visibilitychange', hidden);
        };
    }, [cancelGesture]);

    useEffect(() => (image.current ? attachTouchWheel(image.current) : undefined), []);

    useEffect(() => {
        const element = image.current;
        if (!element || !hasPointer) return;
        const preventWheel = (event: WheelEvent) => event.preventDefault();
        element.addEventListener('wheel', preventWheel, { passive: false });
        return () => element.removeEventListener('wheel', preventWheel);
    }, [hasPointer]);

    useEffect(() => {
        const input = editor.current;
        if (!input) return;
        const start = () => {
            if (armed.current && document.activeElement === input) composing.current = true;
        };
        const end = (event: CompositionEvent) => {
            if (!armed.current || document.activeElement !== input) return;
            composing.current = false;
            composed.current = event.data;
            setTimeout(() => {
                composed.current = undefined;
            }, 0);
            if (event.data) viewer.keyboard?.({ action: 'type', text: event.data });
            input.value = '';
        };
        input.addEventListener('compositionstart', start);
        input.addEventListener('compositionend', end);
        return () => {
            input.removeEventListener('compositionstart', start);
            input.removeEventListener('compositionend', end);
        };
    }, [viewer]);

    const focusPage = () => {
        editor.current?.focus({ preventScroll: true });
        armed.current = true;
    };
    const takesPointer = (event: { pointerType: string }) =>
        hasPointer && !disabled && (!event.pointerType || event.pointerType === 'mouse');

    return (
        <div className={styles.hostedViewport}>
            <textarea
                ref={editor}
                data-hosted-page-input=""
                aria-label={m.desktop_connections_browser_preview()}
                disabled={!hasKeyboard || disabled}
                aria-disabled={!hasKeyboard || disabled}
                tabIndex={-1}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                style={{ position: 'absolute', opacity: 0, width: 1, height: 1, pointerEvents: 'none' }}
                onBlur={() => {
                    if (held.current !== null) cancelGesture();
                    clearInput();
                }}
                onInput={event => {
                    const text = event.currentTarget.value;
                    if (!armed.current || document.activeElement !== event.currentTarget) {
                        event.currentTarget.value = '';
                        return;
                    }
                    if (composing.current || (event.nativeEvent as InputEvent).isComposing) return;
                    event.currentTarget.value = '';
                    if (text && text !== composed.current) viewer.keyboard?.({ action: 'type', text });
                    composed.current = undefined;
                }}
                onKeyDown={event => {
                    if (!armed.current || document.activeElement !== event.currentTarget) return;
                    if (composing.current || event.nativeEvent.isComposing || event.metaKey || event.altKey) return;
                    if (!EDITING_KEYS.has(event.key)) return;
                    event.preventDefault();
                    event.stopPropagation();
                    const key = `${event.ctrlKey ? 'Control+' : ''}${event.shiftKey ? 'Shift+' : ''}${event.key}`;
                    viewer.keyboard?.({ action: 'key', key });
                }}
            />
            <img
                ref={image}
                className={styles.hostedFrame}
                style={fitted ? { width: '100%', height: '100%', objectFit: 'contain' } : undefined}
                alt={m.desktop_connections_browser_preview()}
                draggable={false}
                data-scrolls-itself=""
                onClick={event => {
                    if (disabled || event.button !== 0) return;
                    const point = positionInFrame(event.currentTarget, event.clientX, event.clientY);
                    if (!point) return;
                    if (!hasPointer) {
                        viewer.click?.({ action: 'click', ...point });
                        return;
                    }
                    if (!pressedBy.current || pressedBy.current === 'mouse') return;
                    if (hasKeyboard) focusPage();
                    const press = { ...point, button: 'left', clickCount: 1, modifiers: modifiersOf(event) } as const;
                    if (viewer.pointer?.({ action: 'pointer', phase: 'down', ...press }))
                        viewer.pointer({ action: 'pointer', phase: 'up', ...press });
                }}
                onPointerDown={event => {
                    pressedBy.current = event.pointerType;
                    const button = BUTTONS[event.button];
                    if (!takesPointer(event) || !button) return;
                    const point = positionInFrame(event.currentTarget, event.clientX, event.clientY);
                    if (!point) return;
                    event.preventDefault();
                    const last = lastClick.current;
                    const now = performance.now();
                    const repeated =
                        last.count === 1 &&
                        last.button === event.button &&
                        now - last.at < DOUBLE_CLICK_MS &&
                        Math.hypot(last.x - event.clientX, last.y - event.clientY) < DOUBLE_CLICK_PX;
                    const count = repeated ? 2 : 1;
                    lastClick.current = { at: now, x: event.clientX, y: event.clientY, button: event.button, count };
                    held.current = event.pointerId;
                    try {
                        event.currentTarget.setPointerCapture(event.pointerId);
                    } catch {
                        /* Detached or simulated pointer */
                    }
                    if (hasKeyboard && event.button === 0) focusPage();
                    const sent = viewer.pointer?.({
                        action: 'pointer',
                        phase: 'down',
                        ...point,
                        button,
                        clickCount: count,
                        modifiers: modifiersOf(event),
                    });
                    if (!sent) cancelGesture();
                }}
                onPointerMove={event => {
                    if (!takesPointer(event)) return;
                    const point = positionInFrame(event.currentTarget, event.clientX, event.clientY);
                    if (point)
                        viewer.pointer?.({ action: 'pointer', phase: 'move', ...point, modifiers: modifiersOf(event) });
                    else if (held.current !== null) cancelGesture();
                }}
                onPointerUp={event => {
                    if (held.current !== event.pointerId) return;
                    const point = positionInFrame(event.currentTarget, event.clientX, event.clientY);
                    held.current = null;
                    if (point)
                        viewer.pointer?.({
                            action: 'pointer',
                            phase: 'up',
                            ...point,
                            button: BUTTONS[event.button] ?? 'left',
                            clickCount: lastClick.current.count,
                            modifiers: modifiersOf(event),
                        });
                    else cancelGesture();
                    try {
                        event.currentTarget.releasePointerCapture(event.pointerId);
                    } catch {
                        /* Pointer already ended */
                    }
                }}
                onPointerCancel={cancelGesture}
                onLostPointerCapture={() => {
                    if (held.current !== null) cancelGesture();
                }}
                onContextMenu={event => {
                    if (hasPointer) event.preventDefault();
                }}
                onWheel={event => {
                    if (disabled) return;
                    const point = positionInFrame(event.currentTarget, event.clientX, event.clientY);
                    if (!point) return;
                    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 600 : 1;
                    const deltaX = boundedScroll(event.deltaX * scale);
                    const deltaY = boundedScroll(event.deltaY * scale);
                    if (hasPointer)
                        viewer.pointer?.({ action: 'wheel', ...point, deltaX, deltaY, modifiers: modifiersOf(event) });
                    else if (deltaY) viewer.click?.({ action: 'scroll', ...point, deltaY });
                }}
            />
        </div>
    );
}
