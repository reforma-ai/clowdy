import { cn } from '@clowdy/lib';
import { useBackSteps } from '@clowdy/lib/backLayers';
import { useCompactScreen } from '@clowdy/lib/compactScreen';
import { observer } from 'mobx-react-lite';
import { type KeyboardEvent, type ReactNode, useId, useLayoutEffect, useState } from 'react';

import { Button } from '../Button';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup, SIDEBAR_MIN_WIDTH, usePanelRef } from '../Resizable';
import styles from './SplitView.module.css';
import { useBoxWidth } from './useBoxWidth';
import { usePeek } from './usePeek';

export type SplitViewColumn = 'main' | 'sidebar';

export interface SplitViewProps {
    /**
     * The main column, at the left. `actions` (the toggle and `end`) go at the end of its toolbar, and are `null` while the sidebar has them. The drawing functions are called
     * while the view renders, and the view is an observer: observable state they read is followed. `compact` says there is room for one column only.
     */
    main: (actions: ReactNode, compact: boolean) => ReactNode;
    /** The sidebar, at the right. `actions` go at the end of its header, and are `null` in the preview, where the main column keeps them. */
    sidebar: (actions: ReactNode) => ReactNode;
    /** The button that shows and hides the sidebar: its name, its icon, and what its tooltip says in each state. */
    toggle: { label: string; icon: ReactNode; show: string; hide: string };
    /** A host's action after the toggle, at the right edge of the view. */
    end?: ReactNode;
    /** The narrowest the main column can be dragged to, in pixels. */
    mainMinWidth: number;
    sidebarMinWidth?: number;
    /** What the edge between the columns is called. */
    resizeLabel: string;

    /** Where both columns fit: the sidebar is shown. It is built each time it opens, at `sidebarWidth`. */
    sidebarOpen: boolean;
    sidebarWidth: number;
    /** Shows or hides the sidebar. Without it there is no toggle where both columns fit. */
    onSidebarToggle?: () => void;
    /** The width the sidebar has landed on after a drag or a key press of the person's. */
    onSidebarWidthChange?: (width: number) => void;

    /** Where there is room for one column: the one that is shown. It is apart from `sidebarOpen`, so neither layout changes what the other remembers. */
    front: SplitViewColumn;
    /** Asks for the other column. Without it there is no toggle in the narrow layout. */
    onFrontChange?: (front: SplitViewColumn) => void;
    /** The column Back returns to after the other column opened over it. */
    backTo?: SplitViewColumn;

    className?: string;
    onKeyDown?: (event: KeyboardEvent) => void;
}

/**
 * A main column with a sidebar at its right. Where both fit they are side by side on an edge to drag, the sidebar can be hidden, and hovering the toggle then shows a floating
 * preview of it. A narrow container shows one column at full width, `front`, and the toggle goes to the other. Both stay built there, so each keeps its scroll and what is typed in it.
 */
export const SplitView = observer(function SplitView({
    main,
    sidebar,
    toggle,
    end,
    mainMinWidth,
    sidebarMinWidth = SIDEBAR_MIN_WIDTH,
    resizeLabel,
    sidebarOpen,
    sidebarWidth,
    onSidebarToggle,
    onSidebarWidthChange,
    front,
    onFrontChange,
    backTo,
    className,
    onKeyDown,
}: SplitViewProps) {
    const compactScreen = useCompactScreen();
    const panel = usePanelRef();
    const id = useId();
    const [boxRef, width] = useBoxWidth();
    const compact = width > 0 ? width < mainMinWidth + sidebarMinWidth : compactScreen;
    useBackSteps(compact && backTo !== undefined && front !== backTo ? 1 : 0, () => {
        if (backTo !== undefined) onFrontChange?.(backTo);
    });
    // A group built in a box that has no width yet (a host that mounts the view in the same pass that sizes its column) lays itself out at that width, which squeezes the sidebar to
    // its narrowest and leaves it there once the box grows. So it is built when the box has a width, and stays built.
    const [sized, setSized] = useState(false);
    const peek = usePeek(!compact && !sidebarOpen);

    // Before the paint, so a view built again is not shown empty for a frame.
    useLayoutEffect(() => {
        if (width > 0) setSized(true);
    }, [width]);

    const sidebarShown = compact ? front === 'sidebar' : sidebarOpen;
    const canToggle = compact ? onFrontChange : onSidebarToggle;
    const press = (pointerType?: string) => {
        peek.reset(sidebarShown && pointerType === 'mouse');

        if (compact) onFrontChange?.(sidebarShown ? 'main' : 'sidebar');
        else onSidebarToggle?.();
    };
    const button = canToggle && (
        <SplitViewToggle {...toggle} open={sidebarShown} preview={peek.shown} onPress={press} />
    );
    const mainActions = sidebarShown ? null : (
        <>
            {button && (
                <div className={styles.trigger} {...peek.triggerProps}>
                    {button}
                </div>
            )}
            {end}
        </>
    );
    const sidebarActions = sidebarShown ? (
        <>
            {button}
            {end}
        </>
    ) : null;

    return (
        <div
            ref={boxRef}
            className={cn(styles.root, className)}
            data-split-view=""
            onKeyDown={event => {
                if (event.key === 'Escape' && peek.dismiss()) return;

                onKeyDown?.(event);
            }}
        >
            {(compact || sized) && (
                <>
                    <ResizablePanelGroup
                        orientation="horizontal"
                        disabled={compact}
                        // Only the person's own drag is kept, never a temporary container constraint.
                        onLayoutChanged={(_layout, meta) => {
                            if (compact || !meta.isUserInteraction) return;

                            requestAnimationFrame(() => {
                                if (panel.current) onSidebarWidthChange?.(panel.current.getSize().inPixels);
                            });
                        }}
                    >
                        <ResizablePanel
                            id={`${id}-main`}
                            className={cn(styles.column, compact && styles.single)}
                            minSize={compact ? 0 : mainMinWidth}
                            inert={compact && sidebarShown}
                            style={compact && sidebarShown ? { visibility: 'hidden' } : undefined}
                            data-column="main"
                        >
                            {main(mainActions, compact)}
                        </ResizablePanel>

                        {(compact || sidebarShown) && (
                            <SidebarPanel
                                panelRef={panel}
                                width={sidebarWidth}
                                minWidth={sidebarMinWidth}
                                resizeLabel={resizeLabel}
                                compact={compact}
                                shown={sidebarShown}
                            >
                                {sidebar(sidebarActions)}
                            </SidebarPanel>
                        )}
                    </ResizablePanelGroup>
                    {peek.shown && (
                        <div className={styles.preview} style={{ width: sidebarWidth }} {...peek.previewProps}>
                            {sidebar(null)}
                        </div>
                    )}
                </>
            )}
        </div>
    );
});

/**
 * The button that shows and hides the sidebar. It is at the right edge of the view whichever the state, so a second press lands where the first did. One takes the other's place,
 * so after a press from the keyboard the new one takes the focus.
 */
function SplitViewToggle({
    label,
    icon,
    show,
    hide,
    open,
    preview,
    onPress,
}: SplitViewProps['toggle'] & { open: boolean; preview: boolean; onPress: (pointerType?: string) => void }) {
    return (
        <Button
            variant="filling"
            color="secondary"
            size="sm"
            iconOnly
            className={styles.toggle}
            aria-label={label}
            tooltip={open ? hide : show}
            tooltipPlacement="bottom"
            tooltipDisabled={preview}
            isPressed={open}
            data-sidebar-toggle=""
            onPress={event => {
                const root = event.target.closest('[data-split-view]');

                onPress(event.pointerType);

                if (event.pointerType === 'keyboard')
                    requestAnimationFrame(() => root?.querySelector<HTMLElement>('[data-sidebar-toggle]')?.focus());
            }}
        >
            {icon}
        </Button>
    );
}

/**
 * The sidebar's panel and the edge to drag it by. It is built each time the sidebar opens, which is when its width is read, with an id of its own each time: the panel library
 * keeps the last layout of every set of ids, in percentages, and would bring it back in place of the width, which is a different size when the view was resized meanwhile.
 */
function SidebarPanel({
    panelRef,
    width,
    minWidth,
    resizeLabel,
    compact,
    shown,
    children,
}: {
    panelRef: ReturnType<typeof usePanelRef>;
    width: number;
    minWidth: number;
    resizeLabel: string;
    compact: boolean;
    shown: boolean;
    children: ReactNode;
}) {
    const [opened] = useState(width);
    const id = useId();

    return (
        <>
            <ResizableHandle aria-label={resizeLabel} />

            <ResizablePanel
                id={id}
                panelRef={panelRef}
                className={cn(styles.column, compact && styles.single)}
                inert={compact && !shown}
                style={compact && !shown ? { visibility: 'hidden' } : undefined}
                defaultSize={opened}
                minSize={compact ? 0 : minWidth}
                groupResizeBehavior="preserve-pixel-size"
                data-column="sidebar"
            >
                {children}
            </ResizablePanel>
        </>
    );
}
