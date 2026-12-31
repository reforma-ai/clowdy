import { triggerHaptic } from '@clowdy/lib/haptics';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { attachHorizontalSwipe } from '../../gestures/horizontalSwipe';
import { swipeDecision } from '../../gestures/swipeTracker';

import type { RefObject } from 'react';
import type { SidePanelTab } from '../../stores';

/** The views of a phone from left to right. */
export type MobileView = 'list' | 'chat' | 'tools';

/** Live gesture state for the outer shell track and the inner tools tab track. */
export interface ViewSwipeState {
    /** The outer view being pulled in while a view swipe holds the track. */
    view: MobileView | undefined;
    /** The neighbor tab being pulled in while a tab swipe holds the tools track. */
    tab: SidePanelTab | undefined;
    /** The outgoing or cancelled tab kept mounted until a tab swipe finishes sliding. */
    leavingTab: SidePanelTab | undefined;
    /** Whether the tools track is animating to its resting tab after a swipe release. */
    tabSliding: boolean;
}

const VIEWS: readonly MobileView[] = ['list', 'chat', 'tools'];

/** How much of a pull past the last view shows. */
const RESISTANCE = 0.15;

/** What a finger moves in on its own: a field that is being typed in, where it moves the caret, a slider, and an edge that is dragged. */
function movesInside(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false;
    const field = target.closest('input, textarea, [contenteditable="true"]');
    return Boolean(
        target.closest('[role="slider"], [role="separator"], input[type="range"]') ||
            field?.contains(document.activeElement)
    );
}

function prefersReducedMotion(): boolean {
    return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

/** Reads the track's current horizontal translation in pixels, including mid-transition positions. */
function currentTranslateX(node: HTMLElement | null, fallback: number): number {
    if (!node || typeof DOMMatrixReadOnly === 'undefined') return fallback;
    const transform = window.getComputedStyle(node).transform;
    if (!transform || transform === 'none') return fallback;
    try {
        const x = new DOMMatrixReadOnly(transform).m41;
        return Number.isFinite(x) ? x : fallback;
    } catch {
        return fallback;
    }
}

/**
 * Slides between the views with two fingers. From the chat, one finger can open the list from the left half or the tools from the right half, and close the list over the chat
 * beside it. In the tools, one finger slides between tabs, with the chat before the first tab. Returns live state for both tracks.
 */
export function useViewSwipe(
    track: RefObject<HTMLElement | null>,
    options: {
        enabled?: boolean;
        /** The stationary frame around the track, inside the horizontal safe area. */
        viewport: RefObject<HTMLElement | null>;
        view: MobileView;
        /** What darkens the chat beside the list. */
        shade: RefObject<HTMLElement | null>;
        /** The track that slides between tool tabs inside the tools view. */
        toolTrack: RefObject<HTMLElement | null>;
        /** How long a tab slide lasts after release, in milliseconds. */
        slideDuration: number;
        /** The view can be gone to. */
        has: (view: MobileView) => boolean;
        /** How far the track is from the chat with a view on show, in pixels. */
        offsetOf: (view: MobileView) => number;
        onShow: (view: MobileView) => void;
        tab: SidePanelTab;
        tabs: readonly SidePanelTab[];
        onShowTab: (tab: SidePanelTab) => void;
    }
): ViewSwipeState {
    const [destination, setDestination] = useState<MobileView>();
    const [tabState, setTabState] = useState<{
        dragging?: SidePanelTab;
        leaving?: SidePanelTab;
        sliding: boolean;
        target?: SidePanelTab;
    }>({ sliding: false });
    const latest = useRef(options);
    const { enabled = true, shade, toolTrack, slideDuration, view, tab, viewport } = options;

    useEffect(() => {
        latest.current = options;
    });

    const activeTabState =
        view === 'tools' && (tabState.dragging !== undefined || !tabState.sliding || tabState.target === tab)
            ? tabState
            : { sliding: false };

    useEffect(() => {
        if (view !== 'tools' || (tabState.sliding && tabState.target !== tab)) {
            setTabState({ sliding: false });
        }
    }, [view, tab, tabState.sliding, tabState.target]);

    useEffect(() => {
        if (activeTabState.dragging !== undefined || (!activeTabState.sliding && !activeTabState.leaving)) return;
        const timer = setTimeout(() => setTabState({ sliding: false }), slideDuration);
        return () => clearTimeout(timer);
    }, [activeTabState.dragging, activeTabState.sliding, activeTabState.leaving, activeTabState.target, slideDuration]);

    useLayoutEffect(() => {
        if (destination !== undefined) return;
        // The committed view and its transition must be in place before removing the last drag position.
        track.current?.style.removeProperty('transform');
        shade.current?.style.removeProperty('opacity');
    }, [destination, shade, track]);

    useLayoutEffect(() => {
        if (activeTabState.dragging !== undefined && view === 'tools') return;
        // The committed tab index and slide transition must be in place before removing the drag offset.
        toolTrack.current?.style.removeProperty('transform');
    }, [activeTabState.dragging, view, toolTrack]);

    useEffect(() => {
        const node = track.current;
        if (!enabled || !node) return;

        let swipeTab: SidePanelTab | undefined;
        let drag: { offsets: Record<MobileView, number>; offset: number; destination: MobileView } | undefined;
        let tabDrag: { start: number; min: number; max: number; span: number; offset: number } | undefined;
        let frame: number | undefined;

        const neighbor = (x: number): MobileView | undefined => {
            const next = VIEWS[VIEWS.indexOf(latest.current.view) - Math.sign(x)];
            return next && next !== latest.current.view && latest.current.has(next) ? next : undefined;
        };
        const paint = () => {
            frame = undefined;
            if (tabDrag) {
                if (latest.current.view === 'tools' && toolTrack.current) {
                    toolTrack.current.style.transform = `translate3d(${tabDrag.offset}px, 0, 0)`;
                }
                return;
            }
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
            tabDrag = undefined;
            setDestination(undefined);
        };

        const swipe = attachHorizontalSwipe(
            node,
            {
                start: touchTravel => {
                    if (swipeTab) {
                        const { tab: currentTab, tabs } = latest.current;
                        // Read the track width and any in-flight position once per gesture so frame updates never flush layout.
                        const width = toolTrack.current?.offsetWidth || node.offsetWidth;
                        const fromIndex = tabs.indexOf(currentTab);
                        const toIndex = tabs.indexOf(swipeTab);
                        if (fromIndex >= 0 && toIndex >= 0 && width > 0) {
                            const rest = -fromIndex * width;
                            const target = -toIndex * width;
                            const start = currentTranslateX(toolTrack.current, rest);
                            const interrupted = Math.abs(start - rest) > 0.5;
                            tabDrag = {
                                start,
                                min: Math.min(start, rest, target),
                                max: Math.max(start, rest, target),
                                span: Math.abs(target - rest),
                                offset: start,
                            };
                            if (interrupted && toolTrack.current) {
                                // Hold the caught animated position before `data-dragging` disables the CSS transition.
                                toolTrack.current.style.transform = `translate3d(${start}px, 0, 0)`;
                            }
                            setTabState(current => ({
                                dragging: swipeTab,
                                leaving: interrupted ? current.leaving : undefined,
                                sliding: false,
                            }));
                        }
                    } else {
                        const { view: currentView, offsetOf } = latest.current;
                        // These sizes stay constant while the track translates. Reading them after each style write flushes layout.
                        const offsets = { list: offsetOf('list'), chat: 0, tools: offsetOf('tools') };
                        drag = { offsets, offset: offsets[currentView], destination: currentView };
                        setDestination(currentView);
                        setTabState(current => (current.sliding || current.leaving ? { sliding: false } : current));
                    }
                    // Start at the current view even if the first touch move arrived past the threshold.
                    return -touchTravel;
                },
                move: x => {
                    if (tabDrag) {
                        if (latest.current.view !== 'tools') return;
                        tabDrag.offset = Math.max(tabDrag.min, Math.min(tabDrag.max, tabDrag.start + x));
                        frame ??= window.requestAnimationFrame(paint);
                        return;
                    }
                    if (!drag) return;
                    const { view: currentView } = latest.current;
                    const next = neighbor(x);
                    const start = drag.offsets[currentView];
                    const span = next ? Math.abs(drag.offsets[next] - start) : 0;
                    const shown = next ? Math.max(-span, Math.min(span, x)) : x * RESISTANCE;
                    const target = next ?? currentView;
                    if (drag.destination !== target) {
                        drag.destination = target;
                        setDestination(target);
                    }
                    drag.offset = start + shown;
                    frame ??= window.requestAnimationFrame(paint);
                },
                release: (x, velocity) => {
                    if (swipeTab) {
                        const nextTab = swipeTab;
                        const span = tabDrag?.span || toolTrack.current?.offsetWidth || node.offsetWidth;
                        const { view: currentView, tab: currentTab, onShowTab } = latest.current;
                        const goes = currentView === 'tools' && swipeDecision(x, velocity, span) !== 0;
                        cancelFrame();
                        swipeTab = undefined;
                        tabDrag = undefined;
                        if (currentView !== 'tools') toolTrack.current?.style.removeProperty('transform');
                        setTabState(
                            currentView === 'tools' && !prefersReducedMotion()
                                ? {
                                      leaving: goes ? currentTab : nextTab,
                                      sliding: true,
                                      target: goes ? nextTab : currentTab,
                                  }
                                : { sliding: false }
                        );
                        if (goes) {
                            triggerHaptic('light');
                            onShowTab(nextTab);
                        }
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
                cancel: () => {
                    if (swipeTab) {
                        const nextTab = swipeTab;
                        const { view: currentView, tab: currentTab } = latest.current;
                        cancelFrame();
                        swipeTab = undefined;
                        tabDrag = undefined;
                        if (currentView !== 'tools') toolTrack.current?.style.removeProperty('transform');
                        setTabState(
                            currentView === 'tools' && !prefersReducedMotion()
                                ? { leaving: nextTab, sliding: true, target: currentTab }
                                : { sliding: false }
                        );
                        return;
                    }
                    letGo();
                },
            },
            {
                fingers: 2,
                touchSlop: 3,
                alone: ({ x, target }, pull) => {
                    const { view: currentView, has, offsetOf, tab: currentTab, tabs } = latest.current;
                    const localX = x - (viewport.current?.getBoundingClientRect().left ?? 0);
                    if (currentView === 'list') return pull < 0 && localX > offsetOf('list');
                    if (movesInside(target)) return false;
                    if (currentView === 'tools') {
                        const next = tabs.indexOf(currentTab) - Math.sign(pull);
                        swipeTab = tabs[next];
                        return Boolean(swipeTab) || (next < 0 && has('chat'));
                    }

                    const middle = node.offsetWidth / 2;
                    return pull > 0 ? localX < middle : localX > middle && has('tools');
                },
            }
        );

        // The cached offsets belong to the viewport where the swipe began.
        window.addEventListener('resize', swipe.cancel);
        return () => {
            window.removeEventListener('resize', swipe.cancel);
            swipe.cancel();
            swipe.dispose();
            cancelFrame();
        };
    }, [enabled, shade, toolTrack, track, viewport]);

    return {
        view: destination,
        tab: activeTabState.dragging,
        leavingTab: activeTabState.leaving,
        tabSliding: activeTabState.sliding,
    };
}
