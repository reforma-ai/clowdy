import type { SettingsPage, SidePanelTab } from '@clowdy/app/stores/UiStore';

export interface DemoChat {
    id: string;
    title: string;
}

/** What is on show around a chat. Without a tab the side panel is back to Info, and without a page Settings is closed. */
export interface DemoView {
    panel?: SidePanelTab;
    settings?: SettingsPage;
}

/** What the page and the demo in its frame tell each other. */
export type DemoMessage =
    /** `chats` are what `show` can open. */
    | { type: 'clowdy-demo:ready'; chats: DemoChat[] }
    | { type: 'clowdy-demo:theme'; theme: string }
    | ({ type: 'clowdy-demo:show'; chat: string } & DemoView);
