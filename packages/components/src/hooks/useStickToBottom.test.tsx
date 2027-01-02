// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useStickToBottom } from './useStickToBottom';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let resizeCallbacks: ResizeObserverCallback[];
let originalResizeObserver: typeof ResizeObserver;

beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    resizeCallbacks = [];
    originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
        constructor(callback: ResizeObserverCallback) {
            resizeCallbacks.push(callback);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
    };
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    globalThis.ResizeObserver = originalResizeObserver;
    vi.useRealTimers();
});

function createScrollport(initialHeight = 1000, clientHeight = 400) {
    let height = initialHeight;
    let top = 0;

    function Harness() {
        const { scrollRef, contentRef } = useStickToBottom();

        return (
            <div>
                <div ref={scrollRef} data-testid="scroll">
                    <div ref={contentRef} data-testid="content" />
                </div>
                <div role="textbox" contentEditable suppressContentEditableWarning data-testid="composer" />
            </div>
        );
    }

    act(() => root.render(<Harness />));

    const scroll = container.querySelector<HTMLDivElement>('[data-testid="scroll"]')!;
    const composer = container.querySelector<HTMLDivElement>('[data-testid="composer"]')!;

    Object.defineProperty(composer, 'isContentEditable', { configurable: true, value: true });

    Object.defineProperties(scroll, {
        clientHeight: { configurable: true, get: () => clientHeight },
        scrollHeight: { configurable: true, get: () => height },
        scrollTop: {
            configurable: true,
            get: () => top,
            set: (value: number) => {
                top = Math.max(0, Math.min(value, height - clientHeight));
            },
        },
    });

    const triggerResize = () => act(() => resizeCallbacks.forEach(cb => cb([], {} as ResizeObserver)));
    const setHeight = (next: number) => {
        height = next;
    };

    // Pin initial scrollport to bottom and let its programmatic/settling timers finish.
    triggerResize();
    act(() => vi.advanceTimersByTime(200));

    return { scroll, composer, triggerResize, setHeight };
}

function dispatchTouch(target: EventTarget, type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel', y?: number) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    const touches = y === undefined ? [] : [{ clientX: 100, clientY: y }];

    Object.defineProperty(event, 'touches', { value: touches });
    act(() => {
        target.dispatchEvent(event);
    });
}

describe('useStickToBottom', () => {
    it('does not snap back on sub-pixel touch drag up even while a sibling composer holds focus', () => {
        const { scroll, composer, triggerResize, setHeight } = createScrollport(1000, 400);

        expect(scroll.scrollTop).toBe(600);
        composer.focus();

        dispatchTouch(scroll, 'touchstart', 300);
        // High-refresh-rate sub-pixel deltas (0.6px per event) must accumulate past EPS and unlock.
        dispatchTouch(scroll, 'touchmove', 300.6);
        dispatchTouch(scroll, 'touchmove', 301.2);
        dispatchTouch(scroll, 'touchmove', 301.8);

        // User drags 30px up (still within the 50px threshold).
        scroll.scrollTop = 570;
        act(() => void scroll.dispatchEvent(new Event('scroll')));
        expect(scroll.scrollTop).toBe(570);

        // Even if content grows while the finger is still down, ResizeObserver must not yank back.
        setHeight(1100);
        triggerResize();
        expect(scroll.scrollTop).toBe(570);

        dispatchTouch(scroll, 'touchend');
        expect(scroll.scrollTop).toBe(570);

        // Still within threshold during post-lift momentum: content growth must not re-lock and yank back.
        setHeight(1140);
        triggerResize();
        expect(scroll.scrollTop).toBe(570);
    });

    it('does not snap back on touchcancel during the post-resize settling window', () => {
        const { scroll, composer, triggerResize, setHeight } = createScrollport(1000, 400);

        composer.focus();
        // Streaming resize starts the 120ms settling window.
        setHeight(1040);
        triggerResize();
        expect(scroll.scrollTop).toBe(640);

        // User touches within that 120ms window and compositor cancels touch before touchmove crosses EPS.
        dispatchTouch(scroll, 'touchstart', 300);
        dispatchTouch(scroll, 'touchcancel');

        // Resize between touchcancel and scroll, then upward scroll + another resize must stay unlocked.
        setHeight(1080);
        triggerResize();
        expect(scroll.scrollTop).toBe(640);

        scroll.scrollTop = 580;
        act(() => void scroll.dispatchEvent(new Event('scroll')));
        expect(scroll.scrollTop).toBe(580);

        setHeight(1120);
        triggerResize();
        expect(scroll.scrollTop).toBe(580);
    });

    it('still pins back on non-touch caret reveal when a sibling contenteditable is focused', () => {
        const { scroll, composer } = createScrollport(1000, 400);

        composer.focus();
        scroll.scrollTop = 580;
        act(() => void scroll.dispatchEvent(new Event('scroll')));
        expect(scroll.scrollTop).toBe(600);
    });

    it('ignores downward lift-off jitter and re-locks only after scrolling down to the bottom', () => {
        const { scroll, triggerResize, setHeight } = createScrollport(1000, 400);

        // Pull up within threshold, wobble slightly down on lift without scrolling down: must stay unlocked.
        dispatchTouch(scroll, 'touchstart', 300);
        dispatchTouch(scroll, 'touchmove', 320);
        scroll.scrollTop = 570;
        act(() => void scroll.dispatchEvent(new Event('scroll')));

        dispatchTouch(scroll, 'touchmove', 318);
        dispatchTouch(scroll, 'touchend');

        act(() => vi.advanceTimersByTime(500));
        setHeight(1050);
        triggerResize();
        expect(scroll.scrollTop).toBe(570);

        // Deliberately drag back down to the bottom and lift: re-locks and follows growth.
        dispatchTouch(scroll, 'touchstart', 400);
        dispatchTouch(scroll, 'touchmove', 300);
        scroll.scrollTop = 650;
        act(() => void scroll.dispatchEvent(new Event('scroll')));
        dispatchTouch(scroll, 'touchend');

        act(() => vi.advanceTimersByTime(500));
        setHeight(1200);
        triggerResize();
        expect(scroll.scrollTop).toBe(800);
    });

    it('stays unlocked after lifting a stationary finger when streaming grew past the threshold', () => {
        const { scroll, triggerResize, setHeight } = createScrollport(1000, 400);

        dispatchTouch(scroll, 'touchstart', 300);
        setHeight(1120);
        triggerResize();
        expect(scroll.scrollTop).toBe(600);
        expect(scroll.dataset.stickAtBottom).toBe('false');

        dispatchTouch(scroll, 'touchend');
        act(() => vi.advanceTimersByTime(500));
        setHeight(1200);
        triggerResize();
        expect(scroll.scrollTop).toBe(600);
    });
});
