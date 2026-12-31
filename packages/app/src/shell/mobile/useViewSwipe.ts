import { triggerHaptic } from '@clowdy/lib/haptics';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { attachHorizontalSwipe } from '../../gestures/horizontalSwipe';
import { swipeDecision } from '../../gestures/swipeTracker';

import type { RefObject } from 'react';
import type { SidePanelTab } from '../../stores';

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
 * Slides between the views with two fingers. From the chat, one finger can open the list from the left half or the tools from the right half, and close the list over the chat
 * beside it. In the tools, one finger moves between tabs, with the chat before the first tab. Returns the view being pulled in, if a swipe holds the track.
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
        tab: SidePanelTab;
        tabs: readonly SidePanelTab[];
        onShowTab: (tab: SidePanelTab) => void;
    }
): MobileView | undefined {
    const [destination, setDestination] = useState<MobileView>();
    const latest = useRef(options);
    const { shade } = options;

    useEffect(() => {
        latest.current = options;
    });

    useLayoutEffect(() => {
        if (destination !== undefined) return;
        // The committed view and its transition must be in place before removing the last drag position.
        track.current?.style.removeProperty('transform');
        shade.current?.style.removeProperty('opacity');
    }, [destination, shade, track]);

    useEffect(() => {
        const node = track.current;
        if (!node) return;

        let swipeTab: SidePanelTab | undefined;
        let drag: { offsets: Record<MobileView, number>; offset: number; destination: MobileView } | undefined;
        let frame: number | undefined;

        const neighbor = (x: number): MobileView | undefined => {
            const next = VIEWS[VIEWS.indexOf(latest.current.view) - Math.sign(x)];
            return next && next !== latest.current.view && latest.current.has(next) ? next : undefined;
        };
        const paint = () => {
            frame = undefined;
            if (!drag) return;
            const { offset, offsets } = drag;
            const span = offset < 0 ? -offsets.tools : offsets.list;
            const progress = span > 0 ? Math.min(1, Math.abs(offset) / span) : 0;

            node.style.transform = `translate3d(${offset}px, 0, 0)`;
            if (shade.current) shade.current.style.opacity = String(progress);
        };
        const cancelFrame = () => {
            if (frame !== undefined) window.cancelAnimationFrame(frame);
            frame = undefined;
        };
        const letGo = () => {
            cancelFrame();
            swipeTab = undefined;
            drag = undefined;
            setDestination(undefined);
        };

        const swipe = attachHorizontalSwipe(
            node,
            {
                start: touchTravel => {
                    if (!swipeTab) {
                        const { view, offsetOf } = latest.current;
                        // These sizes stay constant while the track translates. Reading them after each style write flushes layout.
                        const offsets = { list: offsetOf('list'), chat: 0, tools: offsetOf('tools') };
                        drag = { offsets, offset: offsets[view], destination: view };
                        setDestination(view);
                    }
                    // Start at the current view even if the first touch move arrived past the threshold.
                    return -touchTravel;
                },
                move: x => {
                    if (!drag) return;
                    const { view } = latest.current;
                    const next = neighbor(x);
                    const start = drag.offsets[view];
                    const span = next ? Math.abs(drag.offsets[next] - start) : 0;
                    const shown = next ? Math.max(-span, Math.min(span, x)) : x * RESISTANCE;
                    const target = next ?? view;
                    if (drag.destination !== target) {
                        drag.destination = target;
                        setDestination(target);
                    }
                    drag.offset = start + shown;
                    frame ??= window.requestAnimationFrame(paint);
                },
                release: (x, velocity) => {
                    if (swipeTab) {
                        const tab = swipeTab;
                        const { view, onShowTab } = latest.current;
                        letGo();
                        if (view === 'tools' && swipeDecision(x, velocity, node.offsetWidth)) onShowTab(tab);
                        return;
                    }
                    const next = neighbor(x);
                    const goes =
                        drag &&
                        next !== undefined &&
                        swipeDecision(x, velocity, Math.abs(drag.offsets[next] - drag.offsets[latest.current.view])) !==
                            0;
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
                touchSlop: 3,
                alone: ({ x, target }, pull) => {
                    const { view, has, offsetOf, tab, tabs } = latest.current;
                    if (view === 'list') return pull < 0 && x > offsetOf('list');
                    if (movesInside(target)) return false;
                    if (view === 'tools') {
                        const next = tabs.indexOf(tab) - Math.sign(pull);
                        swipeTab = tabs[next];
                        return Boolean(swipeTab) || (next < 0 && has('chat'));
                    }

                    const middle = node.offsetWidth / 2;
                    return pull > 0 ? x < middle : x > middle && has('tools');
                },
            }
        );

        // The cached offsets belong to the viewport where the swipe began.
        window.addEventListener('resize', swipe.cancel);
        return () => {
            window.removeEventListener('resize', swipe.cancel);
            swipe.dispose();
            cancelFrame();
        };
    }, [shade, track]);

    return destination;
}
