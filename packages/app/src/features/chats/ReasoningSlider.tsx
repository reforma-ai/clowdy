import { For } from '@clowdy/components/For';
import * as m from '@clowdy/i18n/messages';
import {
    type CSSProperties,
    type HTMLAttributes,
    type KeyboardEvent,
    type PointerEvent,
    type Ref,
    useRef,
    useState,
} from 'react';

import { levelLabel } from './modelSelection';
import styles from './ReasoningSlider.module.css';

/** How far the thumb follows the pointer while it is dragged: 0 keeps it on its level, 1 puts it under the pointer. */
export const REASONING_DRAG_PULL = 0.4;

/** Pointer travel before a press becomes a drag (filters click jitter so clicks animate smoothly instead of snapping). */
const DRAG_THRESHOLD_PX = 4;

/** Where a pointer is along a track, from 0 (the thumb at the start) to 1 (the thumb at the end), counting the thumb's own width. */
export function progressFromTrackX(clientX: number, track: HTMLElement, thumbWidth: number): number {
    const { left, width } = track.getBoundingClientRect();
    const travel = width - thumbWidth;

    return travel <= 0 ? 0 : Math.min(1, Math.max(0, (clientX - left - thumbWidth / 2) / travel));
}

/** How far along the track the stop `index` of `count` is. A track with one stop (or none) has it at the start, not at `0 / 0`. */
export function stopProgress(index: number, count: number): number {
    return count > 1 ? index / (count - 1) : 0;
}

/** The stop nearest to a pointer `progress` along the track. */
export function stopAt(progress: number, count: number): number {
    return count > 1 ? Math.round(progress * (count - 1)) : 0;
}

export interface ReasoningSliderProps
    extends Omit<HTMLAttributes<HTMLDivElement>, 'onChange' | 'role' | 'tabIndex' | 'aria-label'> {
    ref?: Ref<HTMLDivElement>;
    /** The levels the model offers, in order, in the agent's own spelling: one stop each. */
    levels: readonly string[];
    /** The level it is on. One the model does not offer is read as the first. */
    value: string | undefined;
    onChange: (level: string) => void;
    disabled?: boolean;
    /** Accessible name for the slider control. Defaults to the reasoning effort label. */
    'aria-label'?: string;
    /** Formats a level for `aria-valuetext`. Defaults to reasoning effort formatting. */
    formatValue?: (level: string) => string;
    /** Reports the stop currently under the pointer while dragging (`undefined` when drag ends). */
    onPreviewChange?: (level: string | undefined) => void;
    /** Neutral appearance for an inactive state (such as Autopilot Off). */
    inactive?: boolean;
}

/**
 * The reasoning effort as a track with a stop for each level and a thumb: a press or a drag sets the nearest level at once, and while
 * dragging the thumb follows the pointer only part of the way (`REASONING_DRAG_PULL`), so it still sits near the level in force. Arrow
 * keys step, Home and End jump to the ends. Made for two levels or more; with fewer it holds still and offers nothing to change.
 */
export function ReasoningSlider({
    ref,
    levels,
    value,
    onChange,
    onPreviewChange,
    disabled = false,
    'aria-label': ariaLabel,
    formatValue = levelLabel,
    inactive = false,
    style: styleProp,
    onPointerDown: propPointerDown,
    onPointerMove: propPointerMove,
    onPointerUp: propPointerUp,
    onPointerCancel: propPointerCancel,
    onLostPointerCapture: propLostPointerCapture,
    onKeyDown: propKeyDown,
    ...rest
}: ReasoningSliderProps) {
    const count = levels.length;
    const last = Math.max(0, count - 1);
    const index = Math.max(0, value === undefined ? 0 : levels.indexOf(value));
    const thumb = useRef<HTMLSpanElement>(null);
    // The stop last handed to `onChange`: a drag goes on reporting the pointer long before the new level comes back as `value`, and the
    // levels it passed come back late and in turn, so `value` must not reset this while the pointer is down: each press or key starts
    // from `value` (below), and a drag then reports every stop it reaches once, whatever has come back by then.
    const reported = useRef(index);
    const press = useRef<{ pointerId: number; startX: number; moved: boolean } | null>(null);
    const [dragProgress, setDragProgress] = useState<number | null>(null);
    const dragging = dragProgress !== null;
    const anchorProgress = stopProgress(index, count);
    const pointerProgress = dragProgress ?? anchorProgress;

    const select = (next: number) => {
        if (disabled) return;
        const level = levels[next];

        if (level === undefined || next === reported.current) return;

        reported.current = next;
        onChange(level);
    };

    const stopDragging = () => {
        setDragProgress(null);
        onPreviewChange?.(undefined);
    };

    const thumbWidth = () => thumb.current?.offsetWidth || thumb.current?.getBoundingClientRect().width || 0;

    const follow = (event: PointerEvent<HTMLDivElement>, asDrag: boolean) => {
        const progress = progressFromTrackX(event.clientX, event.currentTarget, thumbWidth());
        const nextStop = stopAt(progress, count);

        if (asDrag) setDragProgress(progress);
        onPreviewChange?.(levels[nextStop]);
        select(nextStop);
    };

    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        if (disabled) return;
        let next: number;

        if (event.key === 'ArrowRight' || event.key === 'ArrowUp') next = Math.min(last, index + 1);
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') next = Math.max(0, index - 1);
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = last;
        else return;

        event.preventDefault();
        // A key press is a new start: what was reported before no longer says where the thumb is.
        reported.current = index;
        select(next);
    };

    return (
        <div
            {...rest}
            ref={ref}
            className={styles.track}
            style={
                {
                    ...styleProp,
                    '--level-anchor-p': anchorProgress * (1 - REASONING_DRAG_PULL),
                    '--level-pointer-p': pointerProgress * REASONING_DRAG_PULL,
                } as CSSProperties
            }
            data-dragging={dragging || undefined}
            data-inactive={inactive || undefined}
            role="slider"
            tabIndex={disabled ? -1 : 0}
            aria-label={ariaLabel ?? m.desktop_conversation_reasoning_effort()}
            aria-disabled={disabled || undefined}
            aria-valuemin={0}
            aria-valuemax={last}
            aria-valuenow={index}
            aria-valuetext={
                disabled ? 'Unavailable' : levels[index] === undefined ? undefined : formatValue(levels[index])
            }
            onPointerDown={event => {
                propPointerDown?.(event);
                if (disabled || event.button !== 0) return;

                reported.current = index;
                press.current = { pointerId: event.pointerId, startX: event.clientX, moved: false };
                try {
                    event.currentTarget.setPointerCapture?.(event.pointerId);
                } catch {
                    // Synthetic or already-released fast taps can fail pointer capture; the press still selects its stop.
                }
                follow(event, false);
            }}
            onPointerMove={event => {
                propPointerMove?.(event);
                const active = press.current;
                if (disabled || !active || active.pointerId !== event.pointerId) return;

                if (!active.moved) {
                    if (Math.abs(event.clientX - active.startX) < DRAG_THRESHOLD_PX) return;
                    active.moved = true;
                }

                follow(event, true);
            }}
            onPointerUp={event => {
                propPointerUp?.(event);
                const active = press.current;
                if (active && active.pointerId === event.pointerId) {
                    press.current = null;
                    if (!disabled && (active.moved || Math.abs(event.clientX - active.startX) >= DRAG_THRESHOLD_PX)) {
                        follow(event, false);
                    }
                    try {
                        if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
                            event.currentTarget.releasePointerCapture(event.pointerId);
                        }
                    } catch {
                        // Ignore release races when pointer capture was already cleared.
                    }
                }

                stopDragging();
            }}
            onPointerCancel={event => {
                propPointerCancel?.(event);
                press.current = null;
                stopDragging();
            }}
            onLostPointerCapture={event => {
                propLostPointerCapture?.(event);
                press.current = null;
                stopDragging();
            }}
            onKeyDown={event => {
                onKeyDown(event);
                propKeyDown?.(event);
            }}
        >
            <span className={styles.fill} />
            <For each={levels}>
                {(level, stop) => (
                    <span
                        key={level}
                        className={styles.point}
                        data-hot={(dragging && stop === index) || undefined}
                        style={{ '--point-p': stopProgress(stop, count) } as CSSProperties}
                    />
                )}
            </For>
            <span ref={thumb} className={styles.thumb} data-dragging={dragging || undefined} />
        </div>
    );
}
