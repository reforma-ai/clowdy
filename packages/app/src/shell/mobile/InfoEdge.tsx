import * as m from '@clowdy/i18n/messages';
import { useLayoutEffect, useRef, useState } from 'react';

import {
    INFO_PANEL_DEFAULT_WIDTH,
    INFO_PANEL_MAX_WIDTH,
    SIDE_PANEL_MIN_WIDTH,
} from '../../features/sidePanel/panelWidth';
import { MAIN_MIN_WIDTH } from '../../shared/sidebarWidth';
import styles from './MobileShell.module.css';

import type { KeyboardEvent, PointerEvent } from 'react';

/** How far one press of an arrow key moves the edge, in pixels. */
const KEY_STEP = 20;

/** Where the edge stands now, as the width of Info at its right. The edge is centered on the line between the two. */
function widthAt(edge: HTMLElement): number {
    const { left, width } = edge.getBoundingClientRect();
    return Math.round(edge.parentElement!.getBoundingClientRect().right - (left + width / 2));
}

/** Keeps Info in the range it has beside the chat on a desktop, and leaves the chat its own least. */
function clampWidth(edge: HTMLElement, width: number): number {
    const room = edge.parentElement!.getBoundingClientRect().width - MAIN_MIN_WIDTH;
    return Math.round(Math.max(SIDE_PANEL_MIN_WIDTH, Math.min(INFO_PANEL_MAX_WIDTH, room, width)));
}

/**
 * The edge between the chat and Info beside it, to drag with a finger or move with the arrow keys. The views stand on a sliding track and not in a panel group, so the
 * shared `ResizableHandle` has no group to work in here.
 */
export function InfoEdge({
    inert,
    onResize,
    onResizeEnd,
}: {
    /** The list is over the edge. */
    inert: boolean;
    onResize: (width: number) => void;
    onResizeEnd: (width: number) => void;
}) {
    const drag = useRef<{ pointerId: number; x: number; start: number; width: number } | null>(null);
    const [dragging, setDragging] = useState(false);
    const element = useRef<HTMLDivElement>(null);
    const [range, setRange] = useState({ now: INFO_PANEL_DEFAULT_WIDTH, max: INFO_PANEL_MAX_WIDTH });

    // The stylesheet settles the width from the room there is, so what is told to a screen reader is measured. The shell draws this again when that room changes.
    useLayoutEffect(() => {
        const edge = element.current!;
        const now = widthAt(edge);
        const max = clampWidth(edge, INFO_PANEL_MAX_WIDTH);
        setRange(current => (current.now === now && current.max === max ? current : { now, max }));
    });

    const move = (event: PointerEvent<HTMLDivElement>) => {
        const current = drag.current;
        if (current?.pointerId !== event.pointerId) return;
        current.width = clampWidth(event.currentTarget, current.start + current.x - event.clientX);
        onResize(current.width);
    };
    const end = (event: PointerEvent<HTMLDivElement>) => {
        const current = drag.current;
        if (current?.pointerId !== event.pointerId) return;
        drag.current = null;
        setDragging(false);
        // A press that moved nothing chooses no width.
        if (current.width !== current.start) onResizeEnd(current.width);
    };
    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        const edge = event.currentTarget;
        const width = widthAt(edge);
        const next = clampWidth(edge, width + (event.key === 'ArrowLeft' ? KEY_STEP : -KEY_STEP));
        if (next !== width) onResizeEnd(next);
    };

    return (
        <div
            ref={element}
            className={styles.infoEdge}
            inert={inert}
            role="separator"
            aria-label={m.desktop_workspace_resize_the_side_panel()}
            aria-orientation="vertical"
            aria-valuenow={range.now}
            aria-valuemin={SIDE_PANEL_MIN_WIDTH}
            aria-valuemax={range.max}
            tabIndex={0}
            data-dragging={dragging || undefined}
            onPointerDown={event => {
                if (drag.current || event.button !== 0) return;
                event.preventDefault();
                event.currentTarget.setPointerCapture(event.pointerId);
                const start = widthAt(event.currentTarget);
                drag.current = { pointerId: event.pointerId, x: event.clientX, start, width: start };
                setDragging(true);
            }}
            onPointerMove={move}
            onPointerUp={end}
            onPointerCancel={end}
            onLostPointerCapture={end}
            onDoubleClick={event => onResizeEnd(clampWidth(event.currentTarget, INFO_PANEL_DEFAULT_WIDTH))}
            onKeyDown={onKeyDown}
        />
    );
}
