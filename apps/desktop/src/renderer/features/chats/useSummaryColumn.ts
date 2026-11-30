import { useProjectUi } from '../../stores';

/** The summary's width and its clearance from the chat's scrollbar. */
export const SUMMARY_COLUMN_WIDTH = 290;
export const SUMMARY_COLUMN_MIN_WIDTH = 240;
export const SUMMARY_COLUMN_GAP = 8;
/** Give the chat this much room before narrowing the summary, when the window allows it. */
export const SUMMARY_PREFERRED_CHAT_WIDTH = 400;

/** The summary gives way to the side panel, but remains available at any window width. */
export function useSummaryColumn(): boolean {
    return !useProjectUi().sidePanelOpen;
}
