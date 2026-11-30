import { ResizableHandle, ResizablePanel, ResizablePanelGroup, usePanelRef } from '@clowdy/components/Resizable';
import { cn } from '@clowdy/lib';
import { animate } from 'motion/react';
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
    const [animating, setAnimating] = useState(
        () => animateInitially && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
    const first = useRef(true);
    const targetWidth = useRef(width);
    const moving = useRef(animating);
    const closed = useRef(onClosed);
    closed.current = onClosed;

    useLayoutEffect(() => {
        const initial = first.current;
        first.current = false;
        if (initial && !animateInitially) return;
        const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (reduced) {
            if (!open) closed.current();
            else setAnimating(false);
            return;
        }

        setAnimating(true);
        const interrupted = moving.current;
        if (!open && !interrupted && panel.current) targetWidth.current = panel.current.getSize().inPixels;
        moving.current = true;
        let controls: ReturnType<typeof animate> | undefined;
        let finishFrame: number | undefined;
        const frame = requestAnimationFrame(() => {
            const current = panel.current;
            if (!current) return;
            const start = current.getSize().inPixels;
            controls = animate(start, open ? targetWidth.current : 0, {
                duration: 0.18,
                ease: [0.22, 1.08, 0.36, 1],
                onUpdate: value => current.resize(Math.max(0, value)),
                onComplete: () => {
                    moving.current = false;
                    // Restore the minimum in the next frame, after observers have seen the final animated size.
                    if (open) finishFrame = requestAnimationFrame(() => setAnimating(false));
                    else closed.current();
                },
            });
        });
        return () => {
            cancelAnimationFrame(frame);
            if (finishFrame !== undefined) cancelAnimationFrame(finishFrame);
            controls?.stop();
        };
    }, [open, panel, animateInitially]);
    // A tree beside a view needs its own least while it is beside the chat. Where it is in the chat's place the column is only kept, under it, and any window has room for the least of the others.
    const minSize = tabHasTree && !expanded ? TREE_PANEL_MIN_WIDTH : SIDE_PANEL_MIN_WIDTH;

    return (
        <>
            <ResizableHandle
                aria-label="Resize the side panel"
                className={cn(styles.edge, (expanded || animating || !open) && styles.edgeCovered)}
            />

            <ResizablePanel
                id={id}
                panelRef={panel}
                className={styles.side}
                defaultSize={animateInitially && animating ? 0 : width}
                minSize={animating || !open ? 0 : minSize}
                groupResizeBehavior="preserve-pixel-size"
            >
                <SidePanel expanded={expanded} open={open} animateOnMount={animateInitially} />
            </ResizablePanel>
        </>
    );
}
