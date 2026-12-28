import { appendTextIntoComposer } from '../chats/composerBridge';
import { confirmAbortMerge } from './confirmAbortMerge';

import type { ProjectUi } from '../../stores';
import type { RemoteActions } from './RemoteActions';

/** Writes the request into the message box of the chat and shows the chat; the person sends it. */
export function askAgentToResolveConflicts(ui: ProjectUi): void {
    if (appendTextIntoComposer('Resolve the merge conflicts')) ui.showChat();
}

/** Asks first, and looks again at `mayAbort` once confirmed: the merge can end while the question is open. */
export function abortMerge(remote: RemoteActions, mayAbort: () => boolean): void {
    if (!mayAbort()) return;
    confirmAbortMerge(async () => {
        if (mayAbort()) await remote.run('abort');
    });
}
