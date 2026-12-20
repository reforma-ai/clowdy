import { useRef, useState } from 'react';

import { type FolderEntry, folderEntries, withFolders } from './folderPaths';

import type { CloneJob } from './cloneJob';

export interface DraftFoldersOptions {
    initialPaths?: readonly string[];
    /** Read when a picker or clone answers, since either can complete after the dialog closes. */
    isOpen: () => boolean;
    /** A completed clone can join a newly created space after its dialog closes. */
    onLate?: (folder: string) => void;
    onEdit?: () => void;
}

interface Draft {
    folders: string[];
    clones: { job: CloneJob; addedRow: boolean }[];
}

/** Keeps the ordered folder draft and tracks the clone jobs shown in its rows. */
export function useDraftFolders({ initialPaths = [], isOpen, onLate, onEdit }: DraftFoldersOptions) {
    const [{ folders, clones }, setDraft] = useState<Draft>(() => ({ folders: [...initialPaths], clones: [] }));
    // A cancelled job can end after another job starts for the same path.
    const waiting = useRef(new Set<CloneJob>());
    const editPaths = (change: (paths: string[]) => string[]) => {
        setDraft(current => ({ ...current, folders: change(current.folders) }));
        onEdit?.();
    };

    const startClone = (job: CloneJob) => {
        if (!isOpen()) {
            void job.result.then(made => made !== undefined && onLate?.(made));
            return;
        }

        waiting.current.add(job);
        setDraft(current => ({
            folders: withFolders(current.folders, [job.path]),
            clones: [...current.clones, { job, addedRow: !current.folders.includes(job.path) }],
        }));
        onEdit?.();

        void job.result.then(made => {
            if (!waiting.current.delete(job)) return;

            const open = isOpen();
            setDraft(current => {
                const addedRow = current.clones.find(clone => clone.job === job)?.addedRow;
                const remaining = current.clones.filter(clone => clone.job !== job);

                // A clone in a folder that was already listed can update progress but cannot remove that folder.
                const paths = addedRow
                    ? withFolders(
                          current.folders.flatMap(path =>
                              path !== job.path ? [path] : open && made !== undefined ? [made] : []
                          ),
                          []
                      )
                    : current.folders;
                return { folders: paths, clones: remaining };
            });
            if (!open && made !== undefined) onLate?.(made);
        });
    };

    const jobs = clones.map(clone => clone.job);
    return {
        folders,
        jobs,
        /** The folders that are there: the ones a clone is still making are not. */
        ready: folders.filter(path => !jobs.some(job => job.path === path)),
        entries: folderEntries(folders, jobs),
        add: (paths: string[]) => {
            if (isOpen()) editPaths(current => withFolders(current, paths));
        },
        remove: (entry: FolderEntry) => {
            const job = entry.job;
            if (job) {
                waiting.current.delete(job);
                job.cancel();
            }
            setDraft(current => {
                const keepRow = job && current.clones.some(clone => clone.job === job && !clone.addedRow);
                return {
                    folders: keepRow ? current.folders : current.folders.filter(path => path !== entry.path),
                    clones: job ? current.clones.filter(clone => clone.job !== job) : current.clones,
                };
            });
            onEdit?.();
        },
        reorder: (paths: string[]) => editPaths(() => paths),
        reset: () => {
            for (const job of waiting.current) job.cancel();
            waiting.current.clear();
            setDraft({ folders: [], clones: [] });
            onEdit?.();
        },
        startClone,
    };
}
