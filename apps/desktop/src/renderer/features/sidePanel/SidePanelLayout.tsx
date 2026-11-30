import { ResizableHandle, ResizablePanel, ResizablePanelGroup, usePanelRef } from '@clowdy/components/Resizable';
import { cn } from '@clowdy/lib';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

import { useRootStore } from '../../stores';
import { browserStorage } from '../../stores/storage';
import {
    readSidePanelWidth,
    SIDE_PANEL_MIN_WIDTH,
    TREE_PANEL_MIN_WIDTH,
    WINDOW_MIN_WIDTH,
    writeSidePanelWidth,
} from './panelWidth';
import { SidePanel } from './SidePanel';
import styles from './SidePanelLayout.module.css';
import { useSidePanel } from './useSidePanel';

import type { ReactNode } from 'react';

/**
 * The part of the window between its two rails split in two: the page on the left, and the side panel on the right while it is open. The edge between them
 * can be dragged (or moved with the arrow keys while it has focus), and the width is remembered for the whole window. The page is the same element whether
 * the panel is open or not, so opening it moves nothing: no page is built again, and no draft or scroll position is lost.
 */
export function SidePanelLayout({ children }: { children: ReactNode }) {
    const { open, expanded, available } = useSidePanel();
    const projectId = useRootStore().selectedProjectId;
    const panel = usePanelRef();
    const [retainedProject, setRetainedProject] = useState(open ? projectId : undefined);
    const initiallyOpen = useRef(open);
    const lastExpanded = useRef(expanded);
    if (open) lastExpanded.current = expanded;

    useEffect(() => {
        initiallyOpen.current = false;
    }, []);
    useLayoutEffect(() => {
        if (open) setRetainedProject(projectId);
        else if (!available) setRetainedProject(undefined);
    }, [open, available, projectId]);

    return (
        <ResizablePanelGroup
            orientation="horizontal"
            className={styles.layout}
            // A window that is resized, or a width the range had to correct, changes the layout too: only the person's own drag is kept.
            onLayoutChanged={(_layout, meta) => {
                if (!meta.isUserInteraction) return;

                // The size the panel has once the layout has landed: a key press announces its change a step before the panel's size shows it.
                requestAnimationFrame(() => {
                    if (panel.current) writeSidePanelWidth(browserStorage(), panel.current.getSize().inPixels);
                });
            }}
        >
            <ResizablePanel id="window" className={styles.window} minSize={WINDOW_MIN_WIDTH}>
                {children}
            </ResizablePanel>

            {available && (open || (projectId !== undefined && retainedProject === projectId)) && (
                <SideColumn
                    key={projectId}
                    panel={panel}
                    open={open}
                    expanded={open ? expanded : lastExpanded.current}
                    animateOnMount={!initiallyOpen.current}
                    onClosed={() => setRetainedProject(current => (current === projectId ? undefined : current))}
                />
            )}
        </ResizablePanelGroup>
    );
}

/**
 * The panel and the edge to drag it by. It is built each time the panel opens, which is when the width is read: a drag while it was open is kept in storage only.
 * Each opening has an id of its own, because the panel library keeps the last layout of every set of ids, in percentages, and would bring it back in place
 * of the stored width, which is a different size when the window was resized while the panel was shut.
 */
function SideColumn({
    panel,
    open,
    expanded,
    animateOnMount,
    onClosed,
}: {
    panel: ReturnType<typeof usePanelRef>;
    open: boolean;
    expanded: boolean;
    animateOnMount: boolean;
    onClosed: () => void;
}) {
    const [width] = useState(() => readSidePanelWidth(browserStorage()));
    const id = useId();
    const { tabHasTree } = useSidePanel();
    const [animateInitially] = useState(animateOnMount);
    const closed = useRef(onClosed);
    closed.current = onClosed;

    useLayoutEffect(() => {
        if (open) return;
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            closed.current();
            return;
        }
        // Keep the final layout while the panel fades; remove the column in one step afterwards.
        const timer = window.setTimeout(() => closed.current(), 180);
        return () => window.clearTimeout(timer);
    }, [open]);
    // A tree beside a view needs its own least while it is beside the chat. Where it is in the chat's place the column is only kept, under it, and any window has room for the least of the others.
    const minSize = tabHasTree && !expanded ? TREE_PANEL_MIN_WIDTH : SIDE_PANEL_MIN_WIDTH;

    return (
        <>
            <ResizableHandle
                aria-label="Resize the side panel"
                className={cn(styles.edge, (expanded || !open) && styles.edgeCovered)}
            />

            <ResizablePanel
                id={id}
                panelRef={panel}
                className={styles.side}
                defaultSize={width}
                minSize={minSize}
                groupResizeBehavior="preserve-pixel-size"
            >
                <SidePanel expanded={expanded} open={open} animateOnMount={animateInitially} />
            </ResizablePanel>
        </>
    );
}
