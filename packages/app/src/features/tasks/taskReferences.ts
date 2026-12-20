import type { FolderId, TaskReference } from '@clowdy/protocol';

/** Whether the reference is a folder: its path ends with a slash. */
export const isFolderReference = (reference: TaskReference): boolean => reference.path.endsWith('/');

/** The path as the file tree and the side panel call it: a folder has no trailing slash there. */
export const relativeOf = (reference: TaskReference): string => reference.path.replace(/\/+$/, '');

/** The name of the file or folder: the last part of its path. */
export function referenceName(reference: TaskReference): string {
    const relative = relativeOf(reference);

    return relative.slice(relative.lastIndexOf('/') + 1);
}

/** The folders above the name, with a trailing slash (`apps/desktop/`), or nothing for a name at the folder's root. */
export function referenceDirectory(reference: TaskReference): string {
    const relative = relativeOf(reference);

    return relative.slice(0, relative.lastIndexOf('/') + 1);
}

export const sameReference = (a: TaskReference, b: TaskReference): boolean =>
    a.folderId === b.folderId && a.path === b.path;

/** What a person picked, as the task holds it: a folder keeps a slash at the end of its path. */
export const referenceOf = (folderId: FolderId, relative: string, isFolder: boolean): TaskReference => ({
    folderId,
    path: isFolder ? `${relative.replace(/\/+$/, '')}/` : relative,
});

/** The list with the reference at its end, or `undefined` when it is there already: the same file is never listed twice. */
export function withReference(
    references: readonly TaskReference[],
    reference: TaskReference
): TaskReference[] | undefined {
    return references.some(candidate => sameReference(candidate, reference)) ? undefined : [...references, reference];
}

/** The list without the reference. */
export const withoutReference = (references: readonly TaskReference[], reference: TaskReference): TaskReference[] =>
    references.filter(candidate => !sameReference(candidate, reference));
