/*
 * What changes when the demo is in a frame of the site (`embed/clowdy-demo.ts`): it leaves the page around it alone until the visitor comes in, and it does what the site asks.
 */

import { setTheme } from '@clowdy/app/theme';
import { THEMES } from '@clowdy/constants';

import type { RootStore } from '@clowdy/app/stores';
import type { DemoChat, DemoMessage } from '../embed/messages';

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
            if (projectId) root.activity.open(projectId, message.chat);
        }
    });
    window.parent.postMessage({ type: 'clowdy-demo:ready', chats } satisfies DemoMessage, '*');
}
