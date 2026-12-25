import * as m from '@clowdy/i18n/messages';
import { MAX_GIT_DISCARD_PATHS } from '@clowdy/protocol';

import { refreshFolderGit } from '../openWith';
import { gitFactsOf, placeRef } from './gitFacts';

import type { GitDiscardedFile, GitDiscardResult } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { PlaceChanges } from './PlaceChanges';

/**
 * Discards the changes of files of a place (`POST git/discard`): each file goes back to the last commit, or is deleted when git does not have it. The place's
 * git facts are read again afterwards, and so are the lists of the tab, which follow the facts' next round (`GitFacts.refresh`, as a commit does): the status, the counts, the uncommitted list
 * and the scope's list, so the file's card and its row go when the file is no longer changed. It is read again whether the daemon said yes or no: a discard that failed may have done part of
 * what it was asked (a restore that git stopped half way, a new file that was left because it was written to meanwhile). Rejects with the daemon's own line for the dialog to show; a discard is asked once and not retried.
 * A `Viewed` mark needs no clearing: it holds the revision the file was marked at, and a file that is back at the last commit is not listed any more, or is listed with another revision, so the mark
 * no longer counts.
 */
export async function discardChanges(
    model: PlaceChanges,
    transport: Transport,
    path: string | readonly string[]
): Promise<GitDiscardResult> {
    const { key } = model.facts;

    try {
        return await transport.discardGit(key.projectId, placeRef(key), typeof path === 'string' ? [path] : [...path]);
    } finally {
        refreshFolderGit(key.projectId, key.folderId);
        gitFactsOf(transport).refresh(key);
    }
}

/**
 * The discard of several files that a confirmation runs, once or again after a failure. Each run sends only the files that are still to do: the ones this discard has not done yet and that the
 * place's uncommitted list still has (a file that stopped being changed while the dialog was open is left out, so the daemon does not refuse the whole request for it). Up to
 * `MAX_GIT_DISCARD_PATHS` files are one request; more go in requests of that many, one after another, and the first refusal stops the rest. A refusal after some files were discarded says how
 * many, before the daemon's line. The answer holds every file this discard did, over all its runs.
 */
export function discardFiles(
    model: PlaceChanges,
    transport: Transport,
    paths: readonly string[]
): () => Promise<GitDiscardResult> {
    const done: GitDiscardedFile[] = [];
    let warning: string | undefined;

    return async () => {
        const changed = model.uncommitted && new Set(model.uncommitted.files.map(file => file.path));
        const finished = new Set(done.map(file => file.path));
        const remaining = paths.filter(path => !finished.has(path) && (!changed || changed.has(path)));

        for (let start = 0; start < remaining.length; start += MAX_GIT_DISCARD_PATHS) {
            try {
                const answer = await discardChanges(
                    model,
                    transport,
                    remaining.slice(start, start + MAX_GIT_DISCARD_PATHS)
                );

                done.push(...answer.discarded);
                warning ??= answer.warning;
            } catch (error) {
                if (done.length === 0) throw error;

                const line = error instanceof Error ? error.message : String(error);

                throw new Error(
                    `${m.desktop_git_files_partly_discarded({ done: done.length, total: paths.length })}. ${line}`,
                    { cause: error }
                );
            }
        }

        return { discarded: [...done], warning };
    };
}
