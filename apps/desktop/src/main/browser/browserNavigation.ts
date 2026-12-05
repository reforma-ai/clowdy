import { browserUrl } from './browserAddressPolicy';

import type { BrowserActionRequest } from '@clowdy/protocol';
import type { BrowserAgentLease } from './browserAgentLease';

/** Navigate an owned tab and retain cancellation while a history transition is pending. */
export async function navigateBrowser(
    lease: BrowserAgentLease,
    action: Extract<BrowserActionRequest['action'], { type: 'open' | 'navigate' }>,
    completedHandoff: boolean
): Promise<void> {
    const contents = lease.contents;
    if (
        action.type === 'open' &&
        (action.resume ||
            action.attachSelected ||
            action.blank ||
            (action.tabId && !action.navigateSelected) ||
            (completedHandoff && action.url === contents.getURL()))
    )
        return;
    if (action.type === 'open' || action.url) {
        const address = browserUrl(action.url ?? '');
        if (!address) throw new Error('Invalid browser address');
        await contents.loadURL(address);
    } else {
        const move =
            action.history === 'reload'
                ? () => contents.reload()
                : action.history === 'back' && contents.navigationHistory.canGoBack()
                  ? () => contents.navigationHistory.goBack()
                  : action.history === 'forward' && contents.navigationHistory.canGoForward()
                    ? () => contents.navigationHistory.goForward()
                    : undefined;
        if (move)
            await new Promise<void>((resolve, reject) => {
                const done = () => {
                    cleanup();
                    resolve();
                };
                const failed = () => {
                    cleanup();
                    reject(new Error('Browser navigation failed'));
                };
                const cleanup = () => {
                    contents.off('did-stop-loading', done);
                    contents.off('destroyed', failed);
                    lease.cancelNavigation = undefined;
                };
                lease.cancelNavigation = failed;
                contents.once('did-stop-loading', done);
                contents.once('destroyed', failed);
                move();
            });
    }
}
