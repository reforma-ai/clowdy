import { appendTextIntoComposer } from '../chats/composerBridge';
import { confirmAbortMerge } from './confirmAbortMerge';

import type { GitStatus } from '@clowdy/protocol';
import type { ProjectUi } from '../../stores';
import type { RemoteActions } from './RemoteActions';

/** More conflicted files than this bloat the draft without helping the agent start. */
const MAX_TOLD_FILES = 30;

/** Prompt written into the chat composer when the person asks the agent to resolve merge conflicts. */
export function resolveConflictsRequest(status?: GitStatus): string {
    if (status?.isRepository !== true) return 'Resolve the merge conflicts';

    const files = status.entries
        .filter(entry => entry.unstaged === 'conflicted' || entry.staged === 'conflicted')
        .map(entry => entry.path);
    const total = Math.max(files.length, status.merging?.conflicts ?? 0);
    const noun = total === 1 ? 'conflict' : 'conflicts';
    const subject = status.merging?.subject?.trim();
    const heading = subject ? `Resolve the merge ${noun} (${subject})` : `Resolve the merge ${noun}`;

    if (files.length === 0) return heading;

    const shown = files.slice(0, MAX_TOLD_FILES);
    const more = total - shown.length;

    return [`${heading}:`, ...shown.map(path => `- ${path}`), ...(more > 0 ? [`- and ${more} more`] : [])].join('\n');
}

/** Writes the request into the message box of the chat and shows the chat; the person sends it. */
export function askAgentToResolveConflicts(ui: ProjectUi, status?: GitStatus): void {
    if (appendTextIntoComposer(resolveConflictsRequest(status))) ui.showChat();
}

/** Asks first, and looks again at `mayAbort` once confirmed: the merge can end while the question is open. */
export function abortMerge(remote: RemoteActions, mayAbort: () => boolean): void {
    if (!mayAbort()) return;
    confirmAbortMerge(async () => {
        if (mayAbort()) await remote.run('abort');
    });
}
