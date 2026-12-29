import { cn } from '@clowdy/lib';
import { addBackLayer } from '@clowdy/lib/backLayers';
import { useCompactScreen } from '@clowdy/lib/compactScreen';
import { useMediaQuery } from '@clowdy/lib/hooks';
import { useContext, useEffect, useRef } from 'react';
import {
    composeRenderProps,
    DialogTrigger,
    type DialogTriggerProps,
    OverlayTriggerStateContext,
    PopoverContext,
    Popover as RACPopover,
    type PopoverProps as RACPopoverProps,
} from 'react-aria-components';

import { useMergedRef } from '../hooks/useMergedRef';
import { ModalContext } from '../Modal/hooks/useModalProvider';
import { Z_INDEX } from '../modals/layers';
import { type OverlayWidth, resolveOverlayWidth } from '../utils/resolveOverlayWidth';
import styles from './Popover.module.css';

import type { CSSProperties, Ref, RefObject } from 'react';
import type { Spacing } from '../types';

const PADDING_CLASSES: Record<PopoverSpacing, string> = {
    none: '',
    xxs: 'p-xxs',
    xs: 'p-xs',
    sm: 'p-sm',
    md: 'p-md',
    lg: 'p-lg',
    xl: 'p-xl',
    xxl: 'p-xxl',
};

export type { DialogTriggerProps as PopoverTriggerProps };
export { OverlayTriggerStateContext };

export type PopoverSpacing = Spacing | 'none';

export interface PopoverProps extends Omit<RACPopoverProps, 'className' | 'style'> {
    ref?: Ref<HTMLDivElement>;
    className?: string;
    spacing?: PopoverSpacing;
    style?: CSSProperties;
    width?: OverlayWidth;
}

/** A screen with no room for a popover at the side of what opened it: a menu's submenu, a picker beside a menu. */
const NO_ROOM_BESIDE_QUERY = '(max-width: 767px)';

/** Where a popover opens: as asked, or under its trigger (over the menu it belongs to) when it asks for a side and the screen has none. */
function usePlacement(asked: RACPopoverProps['placement']): RACPopoverProps['placement'] {
    const context = useContext(PopoverContext);
    const isNarrow = useMediaQuery(NO_ROOM_BESIDE_QUERY);
    // A submenu gets its side from its trigger, through the context.
    const placement = asked ?? (context && 'placement' in context ? context.placement : undefined);

    return isNarrow && /^(left|right|start|end)/.test(placement ?? '') ? 'bottom start' : asked;
}

/** A popover opened from a dialog of a layer above popovers (a confirmation) goes over that dialog. */
function useLayer(): CSSProperties | undefined {
    const zIndex = useContext(ModalContext)?.modal.options.zIndex;

    return zIndex !== undefined && zIndex >= Z_INDEX.popover
        ? ({ '--z-popover': zIndex + 1 } as CSSProperties)
        : undefined;
}

/**
 * Drawn in a popover while it is on the page: on a phone, going back closes the popover first. A copy that React Aria keeps in a hidden tree has no element, and is not one.
 */
function PopoverBackLayer({ popover, onBack }: { popover: RefObject<HTMLElement | null>; onBack: () => void }) {
    const latest = useRef(onBack);

    useEffect(() => {
        latest.current = onBack;
    });

    useEffect(() => (popover.current ? addBackLayer(() => latest.current()) : undefined), [popover]);

    return null;
}

export function PopoverTrigger(props: DialogTriggerProps) {
    return <DialogTrigger {...props} />;
}

export function Popover({
    className,
    children,
    spacing = 'xs',
    style: styleProp,
    width,
    // Single source of gap — do not also use CSS margins (they stack with Floating UI offset).
    offset = 8,
    // RAC default is 12; keep overlays closer to the viewport edge.
    containerPadding = 8,
    placement: asked,
    ref: refProp,
    ...props
}: PopoverProps) {
    const popover = useRef<HTMLDivElement>(null);
    const ref = useMergedRef(popover, refProp);
    const trigger = useContext(OverlayTriggerStateContext);
    const isOpen = props.isOpen ?? trigger?.isOpen ?? false;
    // One that does not hold the page (a hint beside a field, a card under the pointer) is not a step.
    const isStep = useCompactScreen() && isOpen && !props.isNonModal;
    const widthStyle = resolveOverlayWidth(width);
    const placement = usePlacement(asked);
    const paddingClass = PADDING_CLASSES[spacing as Spacing];

    const layer = useLayer();
    const style = { ...layer, ...styleProp, ...widthStyle };

    return (
        <RACPopover
            ref={ref}
            className={cn(styles.popover, paddingClass, className)}
            style={style}
            offset={offset}
            containerPadding={containerPadding}
            {...props}
            {...(placement && { placement })}
            data-modal-clickout-layer
        >
            {composeRenderProps(children, content => (
                <>
                    {content}
                    {isStep && (
                        <PopoverBackLayer
                            popover={popover}
                            onBack={() => (props.isOpen === undefined ? trigger?.close() : props.onOpenChange?.(false))}
                        />
                    )}
                </>
            ))}
        </RACPopover>
    );
}
