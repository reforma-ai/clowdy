import { triggerHaptic } from '@clowdy/lib/haptics';
import { useEffect, useRef, useState } from 'react';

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
 * beside it. In the tools, one finger moves between tabs, with the chat before the first tab. The chat scales and darkens as either side opens.
 * Returns whether the fingers hold the track now.
 */
export function useViewSwipe(
    track: RefObject<HTMLElement | null>,
    options: {
        view: MobileView;
        chat: RefObject<HTMLElement | null>;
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
): boolean {
    const [dragging, setDragging] = useState(false);
    const latest = useRef(options);

    useEffect(() => {
        latest.current = options;
    });

    useEffect(() => {
        const node = track.current;
        if (!node) return;

        let swipeTab: SidePanelTab | undefined;

        const neighbor = (x: number): MobileView | undefined => {
            const next = VIEWS[VIEWS.indexOf(latest.current.view) - Math.sign(x)];
            return next && next !== latest.current.view && latest.current.has(next) ? next : undefined;
        };
        const spanTo = (view: MobileView) =>
            Math.abs(latest.current.offsetOf(view) - latest.current.offsetOf(latest.current.view));
        const place = (offset: number) => {
            const { chat, shade, offsetOf } = latest.current;
            const span = Math.abs(offsetOf(offset < 0 ? 'tools' : 'list'));
            const progress = span > 0 ? Math.min(1, Math.abs(offset) / span) : 0;

            node.style.transform = `translateX(${offset}px)`;
            chat.current?.style.setProperty('--mobile-panel-progress', String(progress));
            if (shade.current) shade.current.style.opacity = String(progress);
        };
        const letGo = () => {
            const { chat, shade } = latest.current;
            swipeTab = undefined;
            node.style.transform = '';
            chat.current?.style.removeProperty('--mobile-panel-progress');
            if (shade.current) shade.current.style.opacity = '';
            setDragging(false);
        };

        const swipe = attachHorizontalSwipe(
            node,
            {
                start: touchTravel => {
                    if (!swipeTab) setDragging(true);
                    // Start at the current view even if the first touch move arrived past the threshold.
                    return -touchTravel;
                },
                move: x => {
                    if (swipeTab) return;
                    const next = neighbor(x);
                    const span = next ? spanTo(next) : 0;
                    const shown = next ? Math.max(-span, Math.min(span, x)) : x * RESISTANCE;
                    place(latest.current.offsetOf(latest.current.view) + shown);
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

        return () => swipe.dispose();
    }, [track]);

    return dragging;
}
