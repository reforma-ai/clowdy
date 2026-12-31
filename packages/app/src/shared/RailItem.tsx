import { Tooltip } from '@clowdy/components/Tooltip';
import { cn } from '@clowdy/lib';

import styles from './RailItem.module.css';
import { StatusDot } from './StatusDot';

import type { ComponentProps, ComponentType, ReactNode, SVGProps } from 'react';
import type { StatusDotProps } from './StatusDot';

export interface RailDot {
    label: string;
    tone?: StatusDotProps['tone'];
    live?: boolean;
}

interface RailItemCommonProps {
    label: string;
    ariaLabel?: string;
    /** The item is the page the rail shows now (`aria-current`). */
    current: boolean;
    /** The current item is drawn in the primary colour instead of the neutral one, as Reforma's rail does for the chat that is open. */
    accent?: boolean;
    disabled?: boolean;
    /** A status dot on the glyph, described after the item's label for screen readers. A `live` one pulses, as the dot of a working chat does. */
    dot?: RailDot;
    /** The label is drawn under the glyph. Off, the item is the glyph alone: its name stays on the button for screen readers, and the tooltip says it when it says nothing else. */
    showLabel?: boolean;
    /** What a tooltip says (the label is on the button already, so it is for the key that does the same); none, no tooltip. */
    tooltip?: ReactNode;
    /** Beside which edge of the item the tooltip opens: away from the rail's own edge of the window. */
    tooltipPlacement?: ComponentProps<typeof Tooltip>['placement'];
    className?: string;
    id?: string;
    dragHoverKey?: string;
    onPress: () => void;
    onContextMenu?: ComponentProps<'button'>['onContextMenu'];
    onKeyDown?: ComponentProps<'button'>['onKeyDown'];
}

export type RailItemProps = RailItemCommonProps &
    (
        | { icon: ComponentType<SVGProps<SVGSVGElement>>; size: number; glyph?: never }
        | { glyph: ReactNode; icon?: never; size?: never }
    );

/** An item of a rail, the column of a glyph tile and a label under it: the window's left rail and the side panel's right one are made of these. */
export function RailItem({
    label,
    icon: Icon,
    glyph,
    size,
    ariaLabel,
    current,
    accent,
    disabled,
    dot,
    showLabel = true,
    tooltip,
    tooltipPlacement = 'right',
    className,
    id,
    dragHoverKey,
    onPress,
    onContextMenu,
    onKeyDown,
}: RailItemProps) {
    return (
        <Tooltip
            content={tooltip === null ? undefined : (tooltip ?? (showLabel ? undefined : label))}
            isDisabled={tooltip === null}
            placement={tooltipPlacement}
        >
            <button
                type="button"
                id={id}
                className={cn(styles.item, accent && styles.accent, className)}
                disabled={disabled}
                // The dot is a picture of this, so the name says it after the label (a dot read from the content would come first: `3 uncommitted files Changes`). Without the label under the glyph the button has no text, so its name is said here.
                aria-label={ariaLabel ?? (dot ? `${label}, ${dot.label}` : showLabel ? undefined : label)}
                aria-current={current ? 'page' : undefined}
                data-drag-hover-key={dragHoverKey}
                onClick={onPress}
                onContextMenu={onContextMenu}
                onKeyDown={onKeyDown}
            >
                <span className={styles.glyph}>
                    {Icon ? <Icon width={size} height={size} aria-hidden /> : glyph}
                    {dot && (
                        <StatusDot
                            size="xs"
                            tone={dot.tone ?? 'primary'}
                            status={dot.live ? 'running' : undefined}
                            className={styles.dot}
                        />
                    )}
                </span>
                {showLabel && <span className={styles.label}>{label}</span>}
            </button>
        </Tooltip>
    );
}
