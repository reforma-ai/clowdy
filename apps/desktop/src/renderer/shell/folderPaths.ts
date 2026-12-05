import { folderNames } from '@clowdy/protocol';

import type { CloneJob } from './cloneJob';

/** A folder of a list that is not a project's yet: its path, the short name `folderNames` gives it among the others, and the clone that is still making it. */
export interface FolderEntry {
    path: string;
    name: string;
    job?: CloneJob;
}

/** `added` after `folders`, leaving out the ones the list has already: a project has a folder once. */
export function withFolders(folders: readonly string[], added: readonly string[]): string[] {
    return [...new Set([...folders, ...added])];
}

/** The rows of a list of paths, each with the name that tells it from the rest, and the clone behind the ones that are being cloned. */
export function folderEntries(paths: readonly string[], jobs: readonly CloneJob[] = []): FolderEntry[] {
    const names = folderNames(paths.map(path => ({ path })));

    return paths.map((path, index) => {
        const job = jobs.find(candidate => candidate.path === path);

        return { path, name: names[index] ?? path, ...(job && { job }) };
    });
}
