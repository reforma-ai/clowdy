import { useState } from 'react';

import { type FolderEntry, folderEntries, withFolders } from './folderPaths';

import type { CloneJob } from './cloneJob';

export interface DraftFoldersOptions {
    /**
     * Whether the window the list is in is still there to take a folder. Read when a folder arrives, which a pick or a clone may do long after the window was dismissed, so it reads a
     * flag that is kept outside the render (a ref), not a value of it.
     */
    isOpen: () => boolean;
    /** A clone ended after the window was gone: the folder it made, which still has to go to the space the window was for. Read the same way. */
    onLate: (folder: string) => void;
    /** The list was changed by the person: a refusal the window showed no longer describes it. */
    onEdit?: () => void;
}

/**
 * The folders a window is collecting for a space (Add space, Add to space): the paths in order, and the clones that are still making some of them. A clone puts its folder in the list as soon
 * as it starts, which then shows how it goes. When it ends the row is its folder, or gone if the clone failed or was cancelled. When it ends after the window was dismissed or sent, the folder
 * goes to `onLate`: a clone is never dropped by closing the window.
 */
export function useDraftFolders({ isOpen, onLate, onEdit }: DraftFoldersOptions) {
    const [folders, setFolders] = useState<string[]>([]);
    const [jobs, setJobs] = useState<CloneJob[]>([]);
    const edit = (change: (current: string[]) => string[]) => {
        setFolders(change);
        onEdit?.();
    };

    const startClone = (job: CloneJob) => {
        if (isOpen()) {
            edit(current => withFolders(current, [job.path]));
            setJobs(current => [...current, job]);
        }

        void job.result.then(made => {
            setJobs(current => current.filter(item => item !== job));

            if (made === undefined) {
                edit(current => current.filter(path => path !== job.path));
            } else if (isOpen()) {
                edit(current =>
                    withFolders(
                        current.map(path => (path === job.path ? made : path)),
                        []
                    )
                );
            } else {
                onLate(made);
            }
        });
    };

    return {
        folders,
        jobs,
        /** The folders that are there: the ones a clone is still making are not. */
        ready: folders.filter(path => !jobs.some(job => job.path === path)),
        entries: folderEntries(folders, jobs),
        /** Folders the person picked or typed. A pick that arrives after the window was dismissed is not wanted. */
        add: (paths: string[]) => {
            if (isOpen()) edit(current => withFolders(current, paths));
        },
        /** Takes a folder out; one that is still being cloned is cancelled, and what it made is taken away. */
        remove: (entry: FolderEntry) => {
            entry.job?.cancel();
            edit(current => current.filter(path => path !== entry.path));
        },
        reorder: (paths: string[]) => edit(() => paths),
        startClone,
    };
}
