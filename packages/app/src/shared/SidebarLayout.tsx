import { ResizableHandle, ResizablePanel, ResizablePanelGroup, usePanelRef } from '@clowdy/components/Resizable';
import * as m from '@clowdy/i18n/messages';
import { use, useLayoutEffect, useRef, useState } from 'react';

import { browserStorage } from '../stores/storage';
import styles from './SidebarLayout.module.css';
import { SidebarWidthContext } from './SidebarWidthContext';
import {
    MAIN_MIN_WIDTH,
    readSidebarWidth,
    SIDEBAR_MAX_WIDTH,
    SIDEBAR_MIN_WIDTH,
    writeSidebarWidth,
} from './sidebarWidth';

import type { ReactNode } from 'react';

export interface SidebarLayoutProps {
    /** The screen, as the width is remembered per screen: `agents`, `docs`, `settings`. */
    screen: string;
    /** The column's width until the person drags it, in pixels. */
    defaultWidth: number;
    /** The maximum width of this screen's column, in pixels. */
    maxWidth?: number;
    /** The left column: a `Panel` or an `aside` that fills the width it is given. */
    sidebar: ReactNode;
    children: ReactNode;
}

/**
 * The frame of a screen with a column on the left and a page beside it. The edge between them can be dragged (or moved with the arrow keys
 * while it has focus) within a range, and the width is remembered for the next visit. The panel library is the one Reforma uses.
 */
export function SidebarLayout({
    screen,
    defaultWidth,
    maxWidth = SIDEBAR_MAX_WIDTH,
    sidebar,
    children,
}: SidebarLayoutProps) {
    const sidebarPanel = usePanelRef();
    const group = useRef<HTMLDivElement>(null);
    const reportWidth = use(SidebarWidthContext);
    // Read once, when the screen opens: from then on the panel holds the width, and storage is only for the next visit.
    const [initialWidth] = useState(() => readSidebarWidth(browserStorage(), screen, defaultWidth, maxWidth));
    const chosenWidth = useRef(initialWidth);
    useLayoutEffect(() => {
        reportWidth?.(chosenWidth.current);
        return () => reportWidth?.(0);
    }, [reportWidth]);
    useLayoutEffect(() => {
        const element = group.current;
        if (!element || !reportWidth) return;
        let frame = 0;
        let lastWidth = element.getBoundingClientRect().width;
        const observer = new ResizeObserver(() => {
            const nextWidth = element.getBoundingClientRect().width;
            if (nextWidth === lastWidth) return;
            lastWidth = nextWidth;
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => sidebarPanel.current?.resize(`${chosenWidth.current}px`));
        });
        observer.observe(element);
        return () => {
            observer.disconnect();
            cancelAnimationFrame(frame);
        };
    }, [reportWidth, sidebarPanel]);

    return (
        <ResizablePanelGroup
            orientation="horizontal"
            elementRef={group}
            className={styles.layout}
            // A window that is resized, or a width the range had to correct, changes the layout too: only the person's own drag is kept.
            onLayoutChanged={(_layout, meta) => {
                if (meta.isUserInteraction && sidebarPanel.current) {
                    const width = sidebarPanel.current.getSize().inPixels;
                    chosenWidth.current = width;
                    reportWidth?.(width);
                    writeSidebarWidth(browserStorage(), screen, width, maxWidth);
                }
            }}
        >
            <ResizablePanel
                id="sidebar"
                panelRef={sidebarPanel}
                className={styles.sidebar}
                defaultSize={initialWidth}
                minSize={SIDEBAR_MIN_WIDTH}
                maxSize={maxWidth}
                groupResizeBehavior="preserve-pixel-size"
            >
                {sidebar}
            </ResizablePanel>

            <ResizableHandle aria-label={m.desktop_settings_extra_resize_the_sidebar()} />

            {/* The panel library sets inline overflow:auto; the page scrolls its own content, not the whole panel. */}
            <ResizablePanel id="main" className={styles.main} minSize={MAIN_MIN_WIDTH} style={{ overflow: 'clip' }}>
                {children}
            </ResizablePanel>
        </ResizablePanelGroup>
    );
}
