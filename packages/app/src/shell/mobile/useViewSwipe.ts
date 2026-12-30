import { triggerHaptic } from '@clowdy/lib/haptics';
import { useEffect, useRef, useState } from 'react';

import { attachHorizontalSwipe } from '../../gestures/horizontalSwipe';
import { swipeDecision } from '../../gestures/swipeTracker';

import type { RefObject } from 'react';

/** The views of a phone from left to right. */
export type MobileView = 'list' | 'chat' | 'tools';

const VIEWS: readonly MobileView[] = ['list', 'chat', 'tools'];

/** How much of a pull past the last view shows. */
const RESISTANCE = 0.15;

/** What a finger moves in on its own: a field that is being typed in, where it moves the caret, and a slider. */
function movesInside(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false;
    const field = target.closest('input, textarea, [contenteditable="true"]');
    return Boolean(target.closest('[role="slider"], input[type="range"]') || field?.contains(document.activeElement));
}

/**
 * Slides between the views with two fingers, since one finger already replies to a message, switches the space and scrolls wide content. One finger does what is left of that:
 * to the right from the left half of the chat it opens the list, and to the left over the chat beside the list it closes it. The track follows the fingers and the view changes
 * when they let go; the stylesheet moves it the rest of the way. The shade over the chat darkens as far as the list is out. Returns whether the fingers hold the track now.
 */
export function useViewSwipe(
    track: RefObject<HTMLElement | null>,
    options: {
        view: MobileView;
        /** What darkens the chat beside the list. */
        shade: RefObject<HTMLElement | null>;
        /** The view can be gone to. */
        has: (view: MobileView) => boolean;
        /** How far the track is from the chat with a view on show, in pixels. */
        offsetOf: (view: MobileView) => number;
        onShow: (view: MobileView) => void;
    }
): boolean {
    const [dragging, setDragging] = useState(false);
    const latest = useRef(options);

    useEffect(() => {
        latest.current = options;
    });

    useEffect(() => {
        const node = track.current;
        if (!node) return;

        const neighbor = (x: number): MobileView | undefined => {
            const next = VIEWS[VIEWS.indexOf(latest.current.view) - Math.sign(x)];
            return next && next !== latest.current.view && latest.current.has(next) ? next : undefined;
        };
        const spanTo = (view: MobileView) =>
            Math.abs(latest.current.offsetOf(view) - latest.current.offsetOf(latest.current.view));
        const place = (offset: number) => {
            const { shade, offsetOf } = latest.current;
            node.style.transform = `translateX(${offset}px)`;
            // On the shade itself: a variable on the track would restyle everything in the views at every step.
            if (shade.current)
                shade.current.style.opacity = String(Math.max(0, Math.min(1, offset / offsetOf('list') || 0)));
        };
        const letGo = () => {
            node.style.transform = '';
            if (latest.current.shade.current) latest.current.shade.current.style.opacity = '';
            setDragging(false);
        };

        const swipe = attachHorizontalSwipe(
            node,
            {
                start: () => {
                    setDragging(true);
                    return 0;
                },
                move: x => {
                    const next = neighbor(x);
                    const span = next ? spanTo(next) : 0;
                    const shown = next ? Math.max(-span, Math.min(span, x)) : x * RESISTANCE;
                    place(latest.current.offsetOf(latest.current.view) + shown);
                },
                release: (x, velocity) => {
                    const next = neighbor(x);
                    const goes = next !== undefined && swipeDecision(x, velocity, spanTo(next)) !== 0;
                    letGo();
                    if (goes) {
                        triggerHaptic('light');
                        latest.current.onShow(next);
                    }
                },
                cancel: letGo,
            },
            {
                fingers: 2,
                alone: ({ x, target }, pull) => {
                    const { view, offsetOf } = latest.current;
                    if (view === 'list') return pull < 0 && x > offsetOf('list');
                    return view === 'chat' && pull > 0 && x < node.offsetWidth / 2 && !movesInside(target);
                },
            }
        );

        return () => swipe.dispose();
    }, [track]);

    return dragging;
}
