import { folderNames } from '@clowdy/protocol';

/** A folder of a list that is not a project's yet: its path, and the short name `folderNames` gives it among the others. */
export interface FolderEntry {
    path: string;
    name: string;
}

/** `added` after `folders`, leaving out the ones the list has already: a project has a folder once. */
export function withFolders(folders: readonly string[], added: readonly string[]): string[] {
    return [...new Set([...folders, ...added])];
}

/** The rows of a list of paths, each with the name that tells it from the rest. */
export function folderEntries(paths: readonly string[]): FolderEntry[] {
    const names = folderNames(paths.map(path => ({ path })));

    return paths.map((path, index) => ({ path, name: names[index] ?? path }));
}
