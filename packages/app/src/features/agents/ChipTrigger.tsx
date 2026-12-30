import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import { ChevronDown } from '@clowdy/icons/14';
import { mergeRefs } from '@clowdy/lib';
import { type ReactNode, type Ref, use, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { OverlayTriggerStateContext } from 'react-aria-components';

import styles from './ChipTrigger.module.css';

const isClipped = (node: HTMLElement): boolean =>
    getComputedStyle(node).display === 'none' || node.scrollWidth > node.clientWidth + 1;

export interface ChipTriggerProps {
    /** The mark at the start of the pill: the folder's, the branch's. Nothing for a pill that is all words. */
    icon?: ReactNode;
    className?: string;
    /** Device labels can give their room to the worktree; a remote device keeps its name longer. */
    device?: 'local' | 'remote';
    /** Folder name, shown before the workspace when a project has several folders. */
    folder?: string;
    /** Words before the label in the dim tone (`Worktree` before a branch), which stay whole while the label gives way. */
    lead?: string;
    label: string;
    /** More context beside the label, as part of the same button. */
    detail?: ReactNode;
    /** Words after the label in the dim tone (`from main` after `New worktree`), which keep their place while a long label is cut. */
    trail?: string;
    /** What a screen reader says of the pill: its kind and the label (`Folder: web`). */
    'aria-label': string;
    tooltip?: ReactNode;
    /** Only show `tooltip` when this text part is truncated or hidden by layout. */
    tooltipWhenClipped?: 'label' | 'trail';
    /** In the warning colour: what the pill names is gone, or cannot be had (a branch the daemon would not switch to). */
    missing?: boolean;
    /** Off, with `disabledReason` as the tooltip. The pill still says what it names. */
    isDisabled?: boolean;
    disabledReason?: string;
    /** What the pill opens is open, for a list that is not in a trigger's context (a `PickerPopover` drawn beside the pill). Inside a trigger the pill reads it from there. */
    isOpen?: boolean;
    /** The pill's own element, which a list drawn beside it is anchored to. */
    ref?: Ref<HTMLButtonElement | HTMLAnchorElement | null>;
    onPress?: () => void;
}

/**
 * A pill of the line under the message box that opens a menu or a list: its words (`label`, with a dim `lead` before and a dim `trail` after it when it has them) and a chevron, with the plate staying and the chevron turned over while what it opens is
 * there. The folder of a chat and the place it works in (the branch, a new worktree, an existing one) are this pill. It goes inside a `MenuTrigger` or a `PopoverTrigger`, or opens a list of its own by `onPress`.
 */
export function ChipTrigger({
    icon,
    className,
    device,
    folder,
    lead,
    label,
    detail,
    trail,
    'aria-label': ariaLabel,
    tooltip,
    tooltipWhenClipped,
    missing = false,
    isDisabled = false,
    disabledReason,
    isOpen,
    ref,
    onPress,
}: ChipTriggerProps) {
    const trigger = use(OverlayTriggerStateContext);
    const opened = isOpen ?? trigger?.isOpen;
    const triggerRef = useRef<HTMLButtonElement | HTMLAnchorElement | null>(null);
    const labelRef = useRef<HTMLSpanElement>(null);
    const trailRef = useRef<HTMLSpanElement>(null);
    const mergedRef = useMemo(() => mergeRefs(triggerRef, ref), [ref]);
    const [clipped, setClipped] = useState(false);

    useLayoutEffect(() => {
        if (!tooltipWhenClipped) {
            setClipped(false);
            return;
        }

        const node = tooltipWhenClipped === 'trail' ? trailRef.current : labelRef.current;

        if (!node) {
            setClipped(false);
            return;
        }

        const update = () => {
            const next = isClipped(node);
            setClipped(current => (current === next ? current : next));
        };

        update();

        const frame = requestAnimationFrame(update);
        const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : undefined;

        observer?.observe(node);
        if (triggerRef.current) observer?.observe(triggerRef.current);

        let alive = true;
        void document.fonts?.ready.then(() => {
            if (alive) update();
        });

        return () => {
            alive = false;
            cancelAnimationFrame(frame);
            observer?.disconnect();
        };
    }, [tooltipWhenClipped, label, trail, isDisabled, disabledReason]);

    const showTooltip = tooltip != null && (tooltipWhenClipped === undefined || clipped);
    const disabledTip =
        device && showTooltip && disabledReason ? (
            <>
                {tooltip}
                <br />
                {disabledReason}
            </>
        ) : (
            (disabledReason ?? (showTooltip ? tooltip : undefined))
        );

    return (
        <Button
            ref={mergedRef}
            size="sm"
            variant="filling"
            color={missing ? 'warning' : undefined}
            rounded
            className={[styles.trigger, className].filter(Boolean).join(' ')}
            contentClassName={styles.triggerContent}
            data-open={opened || undefined}
            data-missing={missing || undefined}
            data-detail={detail ? true : undefined}
            data-device={device}
            aria-label={ariaLabel}
            tooltip={isDisabled ? undefined : tooltip}
            tooltipDisabled={opened || !showTooltip}
            isDisabled={isDisabled}
            disabledReason={isDisabled ? disabledTip : undefined}
            onPress={onPress}
        >
            {icon}
            {folder && (
                <>
                    <Text truncate>{folder}</Text>
                    <span className={styles.separator} aria-hidden="true" />
                </>
            )}
            {lead && (
                <Text color="secondary" className={styles.lead}>
                    {lead}
                </Text>
            )}
            {label && (
                <Text ref={labelRef} truncate className={styles.label}>
                    {label}
                </Text>
            )}
            {detail}
            {trail && (
                <Text ref={trailRef} color="secondary" truncate className={styles.trail}>
                    {trail}
                </Text>
            )}
            <ChevronDown aria-hidden="true" className={styles.chevron} />
        </Button>
    );
}
