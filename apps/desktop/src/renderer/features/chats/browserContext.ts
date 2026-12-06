import type { Command } from '@clowdy/protocol';
import type { ProjectUi } from '../../stores';

const MAX_URL_LENGTH = 8192;
const MAX_TITLE_LENGTH = 512;

/** The page the Browser tab shows beside the composer at the time of sending: its address and title. Nothing while another tab of the side panel is shown or the panel covers the chat. */
export function visibleBrowserContext(ui: ProjectUi): Extract<Command, { type: 'chat.send' }>['browserContext'] {
    if (!ui.sidePanelOpen || ui.sidePanelCoversChat || ui.sidePanelTab !== 'browser') return;

    const page = ui.browserPage;

    // An address too long to carry whole is no address: leave it out rather than cut it.
    if (!page || page.url.length > MAX_URL_LENGTH) return;

    return { url: page.url, title: page.title.slice(0, MAX_TITLE_LENGTH) };
}
