import { Lock } from '@clowdy/icons/12';
import { cn, mergeRefs } from '@clowdy/lib';
import { type RefObject, useEffect, useRef } from 'react';
import { Switch as RACSwitch, type SwitchProps as RACSwitchProps } from 'react-aria-components';

import { Show } from '../Show';
import { useSlotContextProps } from '../Slot';
import { Spinner } from '../Spinner';
import { Tooltip } from '../Tooltip';
import styles from './Switch.module.css';

import type { ReactNode } from 'react';

export type SwitchSize = 'sm' | 'md' | 'lg';

export interface SwitchProps extends Omit<RACSwitchProps, 'children'> {
    size?: SwitchSize;
    className?: string;
    children?: ReactNode;
    isPending?: boolean;
    /** Visually locked switch: non-interactive at full opacity with a lock icon inside the handle. Pairs with `disabledReason` for a hover/focus tooltip. */
    locked?: boolean;
    /** Why the switch is off. Shown as a tooltip while `isDisabled` or `locked`: a disabled switch takes no pointer or focus, so it sits in a focusable stand-in that does. */
    disabledReason?: ReactNode;
    tooltipPlacement?: 'top' | 'bottom' | 'left' | 'right';
}

export interface SwitchIndicatorProps {
    isSelected: boolean;
    size?: SwitchSize;
    isPending?: boolean;
    locked?: boolean;
    className?: string;
}

/** Presentational switch track/handle for rows (such as `MenuItem`) that manage checked state and keyboard focus on the row itself. */
export function SwitchIndicator({ isSelected, size = 'sm', isPending, locked, className }: SwitchIndicatorProps) {
    return (
        <span
            className={cn(styles.root, className)}
            data-switch-indicator=""
            data-size={size}
            data-selected={isSelected || undefined}
            data-pending={isPending || undefined}
            data-locked={locked || undefined}
            aria-hidden="true"
        >
            <span className={styles.track}>
                <span className={styles.handle}>
                    <Show when={isPending}>
                        <Spinner size="inherit" className={styles.spinner} aria-hidden="true" />
                    </Show>
                    <Show when={!isPending && locked}>
                        <Lock className={styles.lock} aria-hidden="true" />
                    </Show>
                </span>
            </span>
        </span>
    );
}

SwitchIndicator.displayName = 'SwitchIndicator';

export function Switch(props: SwitchProps) {
    const {
        size = 'md',
        className,
        children,
        isPending,
        locked,
        isReadOnly,
        disabledReason,
        tooltipPlacement,
        onChange,
        onClickCapture,
        onPointerDown,
        onPointerMove,
        onPointerUp,
        onPointerCancel,
        inputRef: userInputRef,
        ...switchProps
    } = useSlotContextProps(props);

    const localInputRef = useRef<HTMLInputElement | null>(null);
    const changeCountRef = useRef(0);
    const pointerGestureRef = useRef<{ countAtDown: number; endedAt?: number } | null>(null);
    const touchSwipeRef = useRef<{ id: number; x: number; y: number; cancelled: boolean } | null>(null);
    const slideTimerRef = useRef<number | undefined>(undefined);
    const clickTimerRef = useRef<number | undefined>(undefined);
    const effectiveDisabled = Boolean(switchProps.isDisabled || locked);
    const interactionDisabled = Boolean(effectiveDisabled || isReadOnly || isPending);

    const clearTimer = (timerRef: RefObject<number | undefined>) => {
        if (timerRef.current !== undefined) {
            window.clearTimeout(timerRef.current);
            timerRef.current = undefined;
        }
    };

    useEffect(
        () => () => {
            clearTimer(slideTimerRef);
            clearTimer(clickTimerRef);
        },
        []
    );

    const racSwitch = (
        <RACSwitch
            {...switchProps}
            isDisabled={effectiveDisabled}
            inputRef={mergeRefs(localInputRef, userInputRef)}
            className={cn(styles.root, className)}
            data-size={size}
            data-pending={isPending || undefined}
            data-locked={locked || undefined}
            isReadOnly={isReadOnly || isPending}
            aria-busy={isPending || undefined}
            onChange={selected => {
                changeCountRef.current += 1;
                onChange?.(selected);
            }}
            onPointerDown={event => {
                onPointerDown?.(event);
                clearTimer(slideTimerRef);
                clearTimer(clickTimerRef);
                pointerGestureRef.current = { countAtDown: changeCountRef.current };
                if (!interactionDisabled && event.pointerType === 'touch' && event.button === 0) {
                    touchSwipeRef.current = {
                        id: event.pointerId,
                        x: event.clientX,
                        y: event.clientY,
                        cancelled: false,
                    };
                } else {
                    touchSwipeRef.current = null;
                }
            }}
            onPointerMove={event => {
                onPointerMove?.(event);
                const gesture = touchSwipeRef.current;
                if (gesture && gesture.id === event.pointerId && Math.abs(event.clientY - gesture.y) > 12) {
                    gesture.cancelled = true;
                }
            }}
            onPointerCancel={event => {
                onPointerCancel?.(event);
                pointerGestureRef.current = null;
                if (touchSwipeRef.current?.id === event.pointerId) {
                    touchSwipeRef.current = null;
                }
            }}
            onPointerUp={event => {
                onPointerUp?.(event);
                const pointerGesture = pointerGestureRef.current;
                if (pointerGesture) {
                    pointerGesture.endedAt = performance.now();
                }
                const swipe = touchSwipeRef.current;
                if (!swipe || swipe.id !== event.pointerId) return;
                touchSwipeRef.current = null;
                const countAtDown = pointerGesture?.countAtDown ?? changeCountRef.current;
                if (
                    !interactionDisabled &&
                    !swipe.cancelled &&
                    changeCountRef.current === countAtDown &&
                    Math.abs(event.clientX - swipe.x) >= 8 &&
                    Math.abs(event.clientY - swipe.y) <= 12
                ) {
                    // If a touch slide across the track suppressed the native click, toggle once after RAC's 80ms tap window.
                    slideTimerRef.current = window.setTimeout(() => {
                        slideTimerRef.current = undefined;
                        pointerGestureRef.current = null;
                        if (changeCountRef.current === countAtDown) {
                            localInputRef.current?.click();
                        }
                    }, 100);
                }
            }}
            onClickCapture={event => {
                onClickCapture?.(event);
                if (interactionDisabled || event.target === localInputRef.current) return;
                clearTimer(slideTimerRef);
                clearTimer(clickTimerRef);
                const pointerGesture = pointerGestureRef.current;
                pointerGestureRef.current = null;
                if (
                    pointerGesture &&
                    changeCountRef.current !== pointerGesture.countAtDown &&
                    (pointerGesture.endedAt === undefined || performance.now() - pointerGesture.endedAt < 150)
                ) {
                    return;
                }
                const countAtClick = changeCountRef.current;
                // Wait a macrotask so React's bubble onClick (after capture microtask checkpoints) runs first.
                // React Aria's useToggle skips state.toggle() for virtualized/zero-width touch clicks while still calling preventDefault() on the label.
                clickTimerRef.current = window.setTimeout(() => {
                    clickTimerRef.current = undefined;
                    if (changeCountRef.current === countAtClick) {
                        localInputRef.current?.click();
                    }
                }, 0);
            }}
        >
            <span className={styles.track}>
                <span className={styles.handle}>
                    <Show when={isPending}>
                        <Spinner size="inherit" className={styles.spinner} aria-hidden="true" />
                    </Show>
                    <Show when={!isPending && locked}>
                        <Lock className={styles.lock} aria-hidden="true" />
                    </Show>
                </span>
            </span>

            {children}
        </RACSwitch>
    );

    if (effectiveDisabled && disabledReason != null) {
        return (
            <Tooltip content={disabledReason} placement={tooltipPlacement}>
                <span
                    className={styles.unavailable}
                    role="switch"
                    aria-checked={Boolean(switchProps.isSelected ?? switchProps.defaultSelected)}
                    aria-disabled="true"
                    aria-label={switchProps['aria-label'] ?? (typeof children === 'string' ? children : undefined)}
                    tabIndex={switchProps.excludeFromTabOrder ? -1 : 0}
                >
                    <span aria-hidden="true">{racSwitch}</span>
                </span>
            </Tooltip>
        );
    }

    return racSwitch;
}

Switch.displayName = 'Switch';
