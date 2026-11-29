import { createContext, type RefObject, use, useLayoutEffect, useState } from 'react';

import { useProjectUi } from '../../stores';
import { summaryColumnPreferences } from './summaryColumnPreferences';

/**
 * The room the summary column needs, in pixels of the page (the part of the window right of the list of chats and left of the side panel). The conversation keeps at least a reading column
 * of `SUMMARY_MIN_CONVERSATION_WIDTH`: the stream's column is 808px wide with its 20px insets (`--content-width`), so 720 holds a line of about 90 characters, which is where
 * the messages' long lines and code still read without scrolling sideways. The column itself is `SUMMARY_COLUMN_WIDTH`, wide enough for the rows' numbers beside their words (a branch, a path,
 * "+120 −45"), and `SUMMARY_COLUMN_GAP` keeps it off the stream's scrollbar. A page narrower than the three together has no column, and the header's button is there.
 */
export const SUMMARY_MIN_CONVERSATION_WIDTH = 720;
export const SUMMARY_COLUMN_WIDTH = 320;
export const SUMMARY_COLUMN_GAP = 8;

/** The page's width from which the column and the least conversation fit together. */
export const SUMMARY_ROOM = SUMMARY_MIN_CONVERSATION_WIDTH + SUMMARY_COLUMN_WIDTH + SUMMARY_COLUMN_GAP;

/**
 * How much wider than `SUMMARY_ROOM` the page must be for a column to appear, once it is gone. A column that is there stays while the page keeps `SUMMARY_ROOM`, so the conversation
 * never has less than its least while the column is drawn, and a window held at the edge, a dragged list or a scrollbar that comes and goes does not draw and drop it in turn.
 */
export const SUMMARY_ROOM_HYSTERESIS = 24;

/** Whether a page of this width has room for the column: it needs `SUMMARY_ROOM` plus the hysteresis to start one, and `SUMMARY_ROOM` to keep the one it has. */
export function hasRoomForSummary(width: number, shown: boolean): boolean {
    return width >= (shown ? SUMMARY_ROOM : SUMMARY_ROOM + SUMMARY_ROOM_HYSTERESIS);
}

/** Tells `onWidth` the width of an element at once and each time it changes, and returns what stops it. */
export type WidthSource = (element: Element, onWidth: (width: number) => void) => () => void;

/** The width of an element as the browser lays it out. Where there is no layout (a test's DOM) the width is 0, and the element has no room for anything. */
export const observeWidth: WidthSource = (element, onWidth) => {
    onWidth(element.getBoundingClientRect().width);

    if (typeof ResizeObserver === 'undefined') return () => undefined;

    const observer = new ResizeObserver(entries => {
        const last = entries.at(-1);

        if (last) onWidth(last.contentRect.width);
    });

    observer.observe(element);

    return () => observer.disconnect();
};

/** Where the page's width comes from: the browser's layout, or what a test hands in, since its DOM has no layout. */
export const WidthSourceContext = createContext<WidthSource>(observeWidth);

/**
 * Whether the summary stands as a column beside the chat right now, for the page `page` points at: the person has not switched it off (`summaryColumnPreferences`), the side panel is shut (open
 * beside the chat or covering it, the page has no column: the panel is where the person's attention goes, and the button and its popover are back), and the page has room
 * (`hasRoomForSummary`, read from the page's width with the hysteresis that makes). The width is observed only while the first two hold, so a chat with the panel open follows nothing.
 */
export function useSummaryColumn(page: RefObject<Element | null>): boolean {
    const source = use(WidthSourceContext);
    const { sidePanelOpen } = useProjectUi();
    const allowed = summaryColumnPreferences.enabled && !sidePanelOpen;
    const [room, setRoom] = useState(false);

    useLayoutEffect(() => {
        const element = page.current;

        if (!allowed || !element) {
            setRoom(false);

            return;
        }

        return source(element, width => setRoom(shown => hasRoomForSummary(width, shown)));
    }, [allowed, page, source]);

    return allowed && room;
}
