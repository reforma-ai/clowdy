import { ResizableHandle, ResizablePanel, ResizablePanelGroup, usePanelRef } from '@clowdy/components/Resizable';
import * as m from '@clowdy/i18n/messages';
import { cn } from '@clowdy/lib';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

import { SidebarWidthContext } from '../../shared/SidebarWidthContext';
import { SIDEBAR_MIN_WIDTH } from '../../shared/sidebarWidth';
import { browserStorage } from '../../stores/storage';
import {
    INFO_PANEL_DEFAULT_WIDTH,
    INFO_PANEL_MAX_WIDTH,
    readSidePanelWidth,
    SIDE_PANEL_MIN_WIDTH,
    TREE_PANEL_MIN_WIDTH,
    WINDOW_MIN_WIDTH,
    WINDOW_MIN_WIDTH_WITH_LEADING_RAIL,
    writeSidePanelWidth,
} from './panelWidth';
import { SidePanel } from './SidePanel';
import styles from './SidePanelLayout.module.css';
import { useSidePanel } from './useSidePanel';

import type { ReactNode, RefObject } from 'react';
import type { PanelWidthKind } from './panelWidth';

/**
 * The part of the window between its two rails split in two: the page on the left, and the side panel on the right while it is open. The edge between them
 * can be dragged (or moved with the arrow keys while it has focus), and the width is remembered for the whole window. The page is the same element whether
 * the panel is open or not, so opening it moves nothing: no page is built again, and no draft or scroll position is lost.
 */
export function SidePanelLayout({
    children,
    hasLeadingRail = false,
    sidebarOverlay = false,
}: {
    children: ReactNode;
    hasLeadingRail?: boolean;
    sidebarOverlay?: boolean;
}) {
    const { open, tab, tabHasTree, expanded } = useSidePanel();
    const kind = tab;
    const group = useRef<HTMLDivElement>(null);
    const [sidebarWidth, setSidebarWidth] = useState(0);
    const [groupWidth, setGroupWidth] = useState(0);
    useEffect(() => {
        const element = group.current;
        if (!element) return;
        let frame = 0;
        const observer = new ResizeObserver(() => {
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => setGroupWidth(element.getBoundingClientRect().width));
        });
        observer.observe(element);
        return () => {
            observer.disconnect();
            cancelAnimationFrame(frame);
        };
    }, []);
    const panel = usePanelRef();
    const interaction = useRef<{ generation: number; pointer: boolean } | null>(null);
    const current = useRef<{ kind: PanelWidthKind; open: boolean; generation: number }>({ kind, open, generation: 0 });
    const kindChanged = current.current.kind !== kind;
    if (kindChanged || current.current.open !== open) {
        current.current = { kind, open, generation: current.current.generation + 1 };
    }
    useEffect(() => {
        const endPointer = () => {
            if (interaction.current?.pointer) interaction.current = null;
        };
        document.addEventListener('pointerup', endPointer);
        document.addEventListener('pointercancel', endPointer);
        window.addEventListener('blur', endPointer);
        return () => {
            document.removeEventListener('pointerup', endPointer);
            document.removeEventListener('pointercancel', endPointer);
            window.removeEventListener('blur', endPointer);
        };
    }, []);
    const initiallyOpen = useRef(open);
    useEffect(() => {
        initiallyOpen.current = false;
    }, []);

    const sideMinimum = tabHasTree && !expanded ? TREE_PANEL_MIN_WIDTH : SIDE_PANEL_MIN_WIDTH;
    // Derive the existing 10px frame allowance without duplicating its private constant.
    const frameMinimum = WINDOW_MIN_WIDTH - SIDEBAR_MIN_WIDTH;
    const pageMinimum =
        sidebarOverlay || sidebarWidth === 0
            ? frameMinimum - (hasLeadingRail ? 4 : 0)
            : hasLeadingRail
              ? WINDOW_MIN_WIDTH_WITH_LEADING_RAIL
              : WINDOW_MIN_WIDTH;
    const desiredMinimum = pageMinimum + (sidebarOverlay ? 0 : Math.max(0, sidebarWidth - SIDEBAR_MIN_WIDTH));
    const windowMinimum =
        open && groupWidth > 0
            ? Math.max(pageMinimum, Math.min(desiredMinimum, groupWidth - sideMinimum))
            : desiredMinimum;

    return (
        <SidebarWidthContext value={setSidebarWidth}>
            <ResizablePanelGroup
                orientation="horizontal"
                elementRef={group}
                className={styles.layout}
                onPointerDownCapture={() => {
                    interaction.current = { generation: current.current.generation, pointer: true };
                }}
                onKeyDownCapture={() => {
                    if (!interaction.current?.pointer) {
                        interaction.current = { generation: current.current.generation, pointer: false };
                    }
                }}
                onLayoutChanged={(layout, meta) => {
                    if (
                        !meta.isUserInteraction ||
                        !group.current ||
                        interaction.current?.generation !== current.current.generation
                    )
                        return;
                    const side = Object.entries(layout).find(([id]) => id !== 'window');
                    if (side)
                        writeSidePanelWidth(
                            browserStorage(),
                            (side[1] * group.current.getBoundingClientRect().width) / 100,
                            kind
                        );
                }}
            >
                <ResizablePanel id="window" className={styles.window} minSize={windowMinimum}>
                    {children}
                </ResizablePanel>

                {open && (
                    <SideColumn
                        key={kind === 'info' ? 'info' : 'shared'}
                        panel={panel}
                        group={group}
                        kind={kind}
                        interaction={interaction}
                        current={current}
                        generation={current.current.generation}
                        animateOnMount={!initiallyOpen.current && !kindChanged}
                    />
                )}
            </ResizablePanelGroup>
        </SidebarWidthContext>
    );
}

/**
 * The panel and the edge to drag it by. It is built each time the panel opens, which is when the width is read: a drag while it was open is kept in storage only.
 * Each opening has an id of its own, because the panel library keeps the last layout of every set of ids, in percentages, and would bring it back in place
 * of the stored width, which is a different size when the window was resized while the panel was shut.
 */
function SideColumn({
    panel,
    group,
    kind,
    interaction,
    current,
    generation,
    animateOnMount,
}: {
    panel: ReturnType<typeof usePanelRef>;
    group: RefObject<HTMLDivElement | null>;
    kind: PanelWidthKind;
    interaction: RefObject<{ generation: number; pointer: boolean } | null>;
    current: RefObject<{ kind: PanelWidthKind; open: boolean; generation: number }>;
    generation: number;
    animateOnMount: boolean;
}) {
    const [width] = useState(() => readSidePanelWidth(browserStorage(), kind));
    const id = useId();
    const { expanded, tabHasTree, noHalf, setSize } = useSidePanel();
    const previousKind = useRef(kind);
    useLayoutEffect(() => {
        if (previousKind.current === kind) return;
        previousKind.current = kind;
        panel.current?.resize(`${readSidePanelWidth(browserStorage(), kind)}px`);
    }, [kind, panel]);
    useEffect(() => {
        const element = group.current;
        if (!element) return;
        let lastWidth = element.getBoundingClientRect().width;
        let frame = 0;
        const observer = new ResizeObserver(() => {
            const nextWidth = element.getBoundingClientRect().width;
            if (nextWidth === lastWidth) return;
            lastWidth = nextWidth;
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => {
                if (current.current.generation !== generation || interaction.current?.pointer) return;
                panel.current?.resize(`${readSidePanelWidth(browserStorage(), kind)}px`);
            });
        });
        observer.observe(element);
        return () => {
            observer.disconnect();
            cancelAnimationFrame(frame);
        };
    }, [current, generation, group, interaction, kind, panel]);

    // A tree beside a view needs its own least while it is beside the chat. Where it is in the chat's place the column is only kept, under it, and any window has room for the least of the others.
    const minSize = tabHasTree && !expanded ? TREE_PANEL_MIN_WIDTH : SIDE_PANEL_MIN_WIDTH;

    return (
        <>
            <ResizableHandle
                aria-label={m.desktop_workspace_resize_the_side_panel()}
                className={cn(styles.edge, expanded && styles.edgeCovered)}
                disableDoubleClick
                onDoubleClick={
                    kind === 'info'
                        ? () => {
                              writeSidePanelWidth(browserStorage(), INFO_PANEL_DEFAULT_WIDTH, 'info');
                              panel.current?.resize(`${INFO_PANEL_DEFAULT_WIDTH}px`);
                          }
                        : () => {
                              if (!noHalf) setSize(expanded ? 'half' : 'wide');
                          }
                }
            />

            <ResizablePanel
                id={id}
                panelRef={panel}
                className={styles.side}
                defaultSize={width}
                minSize={minSize}
                maxSize={kind === 'info' ? INFO_PANEL_MAX_WIDTH : undefined}
                groupResizeBehavior="preserve-pixel-size"
            >
                <SidePanel expanded={expanded} animateOnMount={animateOnMount} />
            </ResizablePanel>
        </>
    );
}
