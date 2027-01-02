/*
 * What changes when the demo is in a frame of the site (`embed/clowdy-demo.ts`): it leaves the page around it alone until the visitor comes in, and it does what the site asks.
 */

import { SETTINGS_PAGES, SIDE_PANEL_TABS } from '@clowdy/app/stores/UiStore';
import { setTheme } from '@clowdy/app/theme';
import { THEMES } from '@clowdy/constants';
import { when } from 'mobx';

import type { RootStore } from '@clowdy/app/stores';
import type { DemoChat, DemoMessage, DemoView } from '../embed/messages';

/** Whether the visitor is in the demo, as opposed to the page around it. */
let isInside = false;

/** The app puts the cursor into its message box as it opens a chat. In a frame that would take the focus from the site and scroll to the demo. */
export function keepFocusOutside(): void {
    if (window.parent === window) return;

    const { focus } = HTMLElement.prototype;
    const { scrollIntoView } = Element.prototype;

    const enter = () => {
        isInside = true;
    };

    for (const event of ['pointerdown', 'keydown', 'touchstart'])
        window.addEventListener(event, enter, { capture: true, passive: true });
    window.addEventListener('blur', () => {
        isInside = false;
    });

    HTMLElement.prototype.focus = function (options) {
        if (isInside) focus.call(this, { ...options, preventScroll: true });
    };
    // The browser scrolls every page around the element, the site's as well.
    Element.prototype.scrollIntoView = function (options) {
        if (isInside) scrollIntoView.call(this, options);
    };
}

let stopWaiting: (() => void) | undefined;

/** Puts a chat on show with what belongs around it, whatever the visitor has opened meanwhile. */
function show(root: RootStore, projectId: string, chat: string, { panel, settings }: DemoView): void {
    const ui = root.ui.forProject(projectId);
    const tab = SIDE_PANEL_TABS.find(candidate => candidate === panel);
    const page = SETTINGS_PAGES.find(candidate => candidate === settings);

    stopWaiting?.();
    root.activity.open(projectId, chat);
    // Another Space comes a moment later. Opening its chat closes Settings, and the side panel belongs to the place of the chat.
    stopWaiting = when(
        () => root.selectedProjectId === projectId && ui.chatId === chat,
        () => {
            if (tab) ui.openSidePanelTab(tab);
            else ui.closeSidePanel();
            if (page) root.ui.openSettings(page);
            else root.ui.closeSettings();
        }
    );
}

/** Follows the messages of the element around the frame. */
export function followSite(root: RootStore, projects: ReadonlyMap<string, string>, chats: DemoChat[]): void {
    if (window.parent === window) return;

    window.addEventListener('message', event => {
        if (event.source !== window.parent) return;

        const message = event.data as Partial<DemoMessage> | undefined;

        if (message?.type === 'clowdy-demo:theme') {
            const theme = THEMES.find(candidate => candidate === message.theme);

            if (theme) setTheme(theme);
        } else if (message?.type === 'clowdy-demo:show' && typeof message.chat === 'string') {
            const projectId = projects.get(message.chat);

            // A button of the site opens it, and keeps its focus.
            isInside = false;
            if (projectId) show(root, projectId, message.chat, message);
        }
    });
    window.parent.postMessage({ type: 'clowdy-demo:ready', chats } satisfies DemoMessage, '*');
}
