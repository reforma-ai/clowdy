import { Scrollable } from '@clowdy/components/Scrollable';
import { Show } from '@clowdy/components/Show';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import cardStyles from '../shared/SlidingCard.module.css';
import { placeCard } from '../shared/slidingCard';
import styles from './TurnRail.module.css';
import { scrollStreamToTurn, TURN_RAIL_MIN, type TurnMark } from './turnMarks';

import type { PointerEvent, RefObject } from 'react';

/** How wide the lengthening reaches, in pixels: a few ticks either side of the pointer. */
const WAVE = 16;

/** How far from its end a stream still counts as scrolled to it, in pixels: a fractional scroll position never lands on the exact end. */
const AT_END = 2;

/** How near the end of a column that scrolls a finger moves it on, in pixels, and how fast, in pixels a second. */
const EDGE = 16;
const EDGE_SPEED = 180;

/** A tap at the end of the column does not move it: the finger has to stay this long, in milliseconds, or slide this far, in pixels. */
const EDGE_HOLD = 250;
const EDGE_SLIDE = 4;

export interface TurnRailProps {
    marks: readonly TurnMark[];
    /** The stream the ticks jump in. */
    scroller: RefObject<HTMLDivElement | null>;
    onJump?: () => void;
}

function applyWave(rail: HTMLElement, y: number | null) {
    for (const tick of rail.querySelectorAll<HTMLElement>('[data-tick]')) {
        const mark = tick.querySelector<HTMLElement>('[data-mark]');

        if (!mark) continue;

        if (y == null) {
            mark.style.removeProperty('--lift');
            continue;
        }

        const box = tick.getBoundingClientRect();
        const distance = Math.abs(y - (box.top + box.height / 2));
        const lift = Math.exp(-(distance * distance) / (2 * WAVE * WAVE));

        if (lift < 0.08) mark.style.removeProperty('--lift');
        else mark.style.setProperty('--lift', lift.toFixed(3));
    }
}

/** The tick the pointer is on. The target wins; the Y is for a scroll that moved the ticks under a still pointer. */
function tickIdFrom(event: PointerEvent<HTMLElement>): string | null {
    const target = event.target;

    if (target && typeof (target as Element).closest === 'function') {
        const tick = (target as Element).closest('[data-tick]');

        if (tick && event.currentTarget.contains(tick)) return tick.getAttribute('data-tick');
    }

    return tickIdAt(event.currentTarget, event.clientY);
}

function tickIdAt(root: HTMLElement, y: number): string | null {
    for (const tick of root.querySelectorAll<HTMLElement>('[data-tick]')) {
        const box = tick.getBoundingClientRect();

        if (y >= box.top && y <= box.bottom) return tick.dataset.tick ?? null;
    }

    return null;
}

/**
 * The turns of a stream, as a short column of ticks on its right, centred between the top of the chat and the message box. The plates above the box are part of that span.
 * Hidden below {@link TURN_RAIL_MIN} messages. Past twenty ticks the column scrolls, faded at the edges, with no thumb.
 * A finger held on it slides over the ticks as a pointer hovers them, and lifting it jumps to the one it is on.
 */
export function TurnRail({ marks, scroller, onJump }: TurnRailProps) {
    const shown = marks.length >= TURN_RAIL_MIN;
    const railRef = useRef<HTMLDivElement>(null);
    const laneRef = useRef<HTMLDivElement>(null);
    const cardRef = useRef<HTMLDivElement>(null);
    const marksRef = useRef(marks);
    const hoverRef = useRef<string | null>(null);
    const pointerY = useRef<number | null>(null);
    const slideRef = useRef(false);
    /** The finger, or the pen, that slides over the ticks, and where it landed. */
    const finger = useRef<number | null>(null);
    const landedY = useRef(0);
    /** When the ends of the column begin to move it. */
    const edgeFrom = useRef(0);
    const edgeFrame = useRef(0);
    /** The browser may send a click after a finger is lifted; the jump is made by then. */
    const jumped = useRef(false);
    const [activeId, setActiveId] = useState<string | null>(null);
    const [hoverId, setHoverId] = useState<string | null>(null);
    const markKey = marks.map(mark => mark.id).join('\0');

    marksRef.current = marks;

    const hovered = marks.find(mark => mark.id === hoverId) ?? null;
    const cardMark = hovered && (hovered.title !== '' || hovered.reply !== '') ? hovered : null;

    useLayoutEffect(() => {
        const card = cardRef.current;
        const frame = railRef.current;

        if (!card || !frame || !cardMark) return;

        const tick = frame.querySelector<HTMLElement>(`[data-tick="${CSS.escape(cardMark.id)}"]`);

        if (!tick) return;

        const slide = slideRef.current;

        slideRef.current = false;
        placeCard(card, frame, tick, 'left', slide);
    }, [cardMark]);

    useEffect(() => {
        const scroll = scroller.current;

        if (!shown || !scroll) return;

        const read = () => {
            const list = marksRef.current;
            const edge = scroll.getBoundingClientRect().top + 12;
            let next = list[0]?.id ?? null;

            for (const mark of list) {
                const message = scroll.querySelector<HTMLElement>(`[data-turn="${CSS.escape(mark.id)}"]`);

                if (!message) continue;

                if (message.getBoundingClientRect().top <= edge) next = mark.id;
                else break;
            }

            // A stream scrolled to its end shows the last turn, even when that turn is too short to have reached the top.
            const isScrollable = scroll.scrollHeight > scroll.clientHeight;

            if (
                isScrollable &&
                scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= AT_END &&
                list.length > 0
            )
                next = list[list.length - 1].id;

            setActiveId(current => (current === next ? current : next));
        };

        read();
        scroll.addEventListener('scroll', read, { passive: true });
        const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(read);

        observer?.observe(scroll);

        return () => {
            scroll.removeEventListener('scroll', read);
            observer?.disconnect();
        };
    }, [markKey, scroller, shown]);

    useEffect(() => {
        const rail = railRef.current;
        const lane = laneRef.current;

        if (!rail || !lane || activeId == null || pointerY.current != null) return;

        const tick = rail.querySelector<HTMLElement>(`[data-tick="${CSS.escape(activeId)}"]`);

        if (!tick) return;

        const laneBox = lane.getBoundingClientRect();
        const tickBox = tick.getBoundingClientRect();

        if (tickBox.top < laneBox.top) lane.scrollTop -= laneBox.top - tickBox.top;
        else if (tickBox.bottom > laneBox.bottom) lane.scrollTop += tickBox.bottom - laneBox.bottom;
    }, [activeId]);

    useEffect(() => () => cancelAnimationFrame(edgeFrame.current), []);

    if (!shown) return null;

    const jump = (id: string) => {
        const scroll = scroller.current;

        if (scroll) {
            onJump?.();
            scrollStreamToTurn(scroll, id);
        }
    };

    const point = (rail: HTMLElement, y: number, id: string | null) => {
        applyWave(rail, y);
        pointerY.current = y;

        if (id === hoverRef.current) return;

        slideRef.current = hoverRef.current != null && id != null;
        hoverRef.current = id;
        setHoverId(id);
    };

    /** A finger strays from so narrow a column, so its height alone tells the tick, up to the first and the last in sight. */
    const slide = (rail: HTMLElement, y: number) => {
        const ticks = [...rail.querySelectorAll<HTMLElement>('[data-tick]')];
        const lane = laneRef.current?.getBoundingClientRect();

        if (!lane || ticks.length === 0) return;

        const top = Math.max(lane.top, ticks[0].getBoundingClientRect().top);
        const bottom = Math.min(lane.bottom, ticks[ticks.length - 1].getBoundingClientRect().bottom);
        const inside = Math.min(Math.max(y, top + 1), bottom - 1);

        point(rail, inside, tickIdAt(rail, inside));
    };

    /** A column longer than its room goes on under a finger held at its end. */
    const scrollAtEdge = (now: number, before = now, owed = 0) => {
        const lane = laneRef.current;
        const y = pointerY.current;

        if (!lane || y == null || finger.current == null) return;

        const box = lane.getBoundingClientRect();
        const direction = now < edgeFrom.current ? 0 : y < box.top + EDGE ? -1 : y > box.bottom - EDGE ? 1 : 0;
        // Whole pixels, with the rest kept for the next frame: a browser may round a part of one away.
        const due = direction === 0 ? 0 : owed + ((now - before) / 1000) * EDGE_SPEED;
        const step = Math.floor(due);

        if (step > 0) lane.scrollTop += direction * step;

        edgeFrame.current = requestAnimationFrame(next => scrollAtEdge(next, now, due - step));
    };

    const press = (event: PointerEvent<HTMLDivElement>) => {
        jumped.current = false;

        if (event.pointerType === 'mouse' || !event.isPrimary) return;

        finger.current = event.pointerId;
        landedY.current = event.clientY;
        edgeFrom.current = performance.now() + EDGE_HOLD;
        slide(event.currentTarget, event.clientY);
        cancelAnimationFrame(edgeFrame.current);
        edgeFrame.current = requestAnimationFrame(now => scrollAtEdge(now));
    };

    const move = (event: PointerEvent<HTMLDivElement>) => {
        if (event.pointerId === finger.current) {
            if (Math.abs(event.clientY - landedY.current) > EDGE_SLIDE) edgeFrom.current = 0;

            slide(event.currentTarget, event.clientY);
        } else if (finger.current == null && event.pointerType !== 'touch')
            point(event.currentTarget, event.clientY, tickIdFrom(event));
    };

    const lift = (event: PointerEvent<HTMLDivElement>) => {
        if (event.pointerId !== finger.current) return;

        const id = hoverRef.current;

        rest(event);

        if (!id) return;

        jumped.current = true;
        jump(id);
    };

    const rest = (event: PointerEvent<HTMLDivElement>) => {
        // A second finger over the column does not end the slide of the first.
        if (finger.current != null && event.pointerId !== finger.current) return;

        finger.current = null;
        cancelAnimationFrame(edgeFrame.current);
        applyWave(event.currentTarget, null);
        pointerY.current = null;
        hoverRef.current = null;
        slideRef.current = false;
        setHoverId(null);
    };

    const follow = () => {
        const frame = railRef.current;
        const y = pointerY.current;

        if (!frame || y == null) return;

        applyWave(frame, y);

        const id = tickIdAt(frame, y);
        const card = cardRef.current;

        if (id !== hoverRef.current) {
            slideRef.current = false;
            hoverRef.current = id;
            setHoverId(id);

            return;
        }

        if (!card || !id) return;

        const tick = frame.querySelector<HTMLElement>(`[data-tick="${CSS.escape(id)}"]`);

        if (tick) placeCard(card, frame, tick, 'left', false);
    };

    return (
        <div
            ref={railRef}
            className={styles.frame}
            onPointerDown={press}
            onPointerMove={move}
            onPointerUp={lift}
            onPointerCancel={rest}
            onPointerLeave={rest}
            onContextMenu={event => {
                if (finger.current == null) return;

                // Holding a finger still is part of the slide, not a press for a menu. The event of `installLongPressContextMenu` is only stopped: prevented, it would
                // tell that a menu opened, and the finger would be taken away.
                event.stopPropagation();
                if (event.nativeEvent.isTrusted) event.preventDefault();
            }}
        >
            <Scrollable
                role="navigation"
                aria-label={m.desktop_conversation_messages()}
                scrollbar={false}
                edgeFade
                vertical
                className={styles.rail}
                containerClass={styles.lane}
                contentClass={styles.ticks}
                containerRef={laneRef}
                onScroll={follow}
            >
                {marks.map(mark => (
                    <button
                        key={mark.id}
                        type="button"
                        className={styles.tick}
                        data-tick={mark.id}
                        data-current={mark.id === activeId || undefined}
                        aria-current={mark.id === activeId || undefined}
                        aria-label={mark.title || 'Message'}
                        tabIndex={-1}
                        onClick={() => {
                            if (!jumped.current) jump(mark.id);

                            jumped.current = false;
                        }}
                    >
                        <span className={styles.mark} data-mark="" />
                    </button>
                ))}
            </Scrollable>
            {cardMark &&
                createPortal(
                    <div ref={cardRef} className={cardStyles.card} data-turn-card="" aria-hidden="true">
                        <Show when={cardMark.title !== ''}>
                            <Text as="p" variant="sm" weight="medium" className={styles.title}>
                                {cardMark.title}
                            </Text>
                        </Show>
                        <Show when={cardMark.reply !== ''}>
                            <Text as="p" variant="sm" color="secondary" className={styles.reply}>
                                {cardMark.reply}
                            </Text>
                        </Show>
                    </div>,
                    scroller.current?.ownerDocument.body ?? document.body
                )}
        </div>
    );
}
