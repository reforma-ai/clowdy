import { MAX_TASK_REFERENCES } from '@clowdy/protocol';

import { listWorkspacesOfProject } from '../db/workspaces';
import { invalid } from '../errors';

import type { Project, ProjectFolder, TaskReference } from '@clowdy/protocol';
import type { Store } from '../store';

/** A path with forward slashes, whatever the machine writes. */
const slashed = (path: string) => path.replaceAll('\\', '/');

/** Whether a path (forward slashes) is a full path on the disk: a leading slash or a drive letter. */
const isAbsolute = (path: string) => path.startsWith('/') || /^[A-Za-z]:\//.test(path);

/** Whether `path` is `root` or below it, both with forward slashes. */
const isUnder = (path: string, root: string) => {
    const base = root.replace(/\/+$/, '');

    return path === base || path.startsWith(`${base}/`);
};

/**
 * The path of a reference inside its folder: forward slashes, no leading slash, `.` and `..` settled. A trailing slash, which says the path is a folder, stays. A path
 * that climbs out of its folder, and one that names nothing but the folder itself, are refused (`invalid`).
 */
export function settleReferencePath(path: string): string {
    const text = slashed(path.trim());
    const parts: string[] = [];

    for (const part of text.split('/')) {
        if (part === '' || part === '.') {
            continue;
        }

        if (part !== '..') {
            parts.push(part);
        } else if (parts.pop() === undefined) {
            throw invalid(`"${path}" leaves its folder`);
        }
    }

    if (parts.length === 0) {
        throw invalid('A reference names a file or a folder inside a folder of the space, not the folder itself');
    }

    return `${parts.join('/')}${text.endsWith('/') ? '/' : ''}`;
}

/**
 * Checks the references a command or tool gives for a task of `project`: each names a folder of the space and a path inside it (settled by
 * `settleReferencePath`), a repeat of one already in the list is dropped, and there are at most `MAX_TASK_REFERENCES` of them. Returns the list to keep. A reference
 * the task `held` already may name a folder that has left the space, so a person can take the other references off a task that still has it.
 */
export function checkReferences(
    project: Project,
    references: readonly TaskReference[],
    held: readonly TaskReference[] = []
): TaskReference[] {
    const kept = new Map<string, TaskReference>();

    for (const reference of references) {
        const isHeld = held.some(other => other.folderId === reference.folderId && other.path === reference.path);

        if (!isHeld && !project.folders.some(folder => folder.id === reference.folderId)) {
            throw invalid(`Folder ${reference.folderId} is not a folder of this space`);
        }

        const path = settleReferencePath(reference.path);
        const key = `${reference.folderId}\n${path}`;

        if (!kept.has(key)) {
            kept.set(key, { folderId: reference.folderId, path });
        }
    }

    if (kept.size > MAX_TASK_REFERENCES) {
        throw invalid(`A task holds at most ${MAX_TASK_REFERENCES} references`);
    }

    return [...kept.values()];
}

/** Whether two lists name the same files and folders in the same order. */
export const sameReferences = (left: readonly TaskReference[] = [], right: readonly TaskReference[] = []) =>
    left.length === right.length &&
    left.every((reference, index) => {
        const other = right[index]!;

        return reference.folderId === other.folderId && reference.path === other.path;
    });

/**
 * What a model writes for a reference, as a task reference: a path relative to the space's main folder, or a full path, which names the folder that holds it (the
 * folder itself, or a worktree made from it). A full path outside every folder of the space, and a relative one that leaves its folder, are refused (`invalid`).
 */
export function referenceFromText(store: Store, project: Project, text: string): TaskReference {
    const written = slashed(text.trim());

    if (written === '') {
        throw invalid('A reference cannot be empty');
    }

    if (!isAbsolute(written)) {
        const [main] = project.folders;

        if (!main) {
            throw invalid('The space has no folder to hold a reference');
        }

        return { folderId: main.id, path: settleReferencePath(written) };
    }

    const worktree = listWorkspacesOfProject(store.db, project.id).find(candidate =>
        isUnder(written, slashed(candidate.path))
    );
    const folder = worktree
        ? project.folders.find(candidate => candidate.id === worktree.folderId)
        : project.folders.find(candidate => isUnder(written, slashed(candidate.path)));

    if (!folder) {
        throw invalid(
            `"${text}" is not in a folder of this space (${project.folders.map(candidate => candidate.path).join(', ')})`
        );
    }

    const root = slashed(worktree?.path ?? folder.path).replace(/\/+$/, '');

    return { folderId: folder.id, path: settleReferencePath(written.slice(root.length)) };
}

/**
 * A reference as a model reads it, and may write it back (`referenceFromText`): the path inside the main folder, or a full path for any other folder. A folder that has
 * left the space has no full path, so the path stays as it is.
 */
export function spellReference(folders: readonly ProjectFolder[], reference: TaskReference): string {
    const [main] = folders;
    const folder = folders.find(candidate => candidate.id === reference.folderId);

    return !folder || folder.id === main?.id
        ? reference.path
        : `${slashed(folder.path).replace(/\/+$/, '')}/${reference.path}`;
}
