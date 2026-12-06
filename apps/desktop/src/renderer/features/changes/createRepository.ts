import { refreshFolderGit } from '../openWith';
import { gitFactsOf, type PlaceFacts, placeRef } from './gitFacts';

import type { GitInitResult } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

/**
 * Makes the folder of a place a repository (`POST git/init`): `git init -b main` and an empty first commit, as a new space's folder is made, with the files in the folder left untracked, so they are
 * the changes the tab lists next. The place's git facts are read again afterwards, and so are the lists of the tab, which follow the facts' next round (`GitFacts.refresh`), and so is what the folder's
 * chips and the new chat's worktree menu say of the folder. They are read again whether the daemon said yes or no: a folder that turned out to be a repository already is shown as one, and a first commit
 * that failed has still made the repository. Rejects with the daemon's own reason for the toast to show; it is asked once and not retried.
 */
export async function createRepository(facts: PlaceFacts, transport: Transport): Promise<GitInitResult> {
    const { key } = facts;

    try {
        return await transport.initGit(key.projectId, placeRef(key));
    } finally {
        gitFactsOf(transport).refresh(key);
        refreshFolderGit(key.projectId, key.folderId);
    }
}
