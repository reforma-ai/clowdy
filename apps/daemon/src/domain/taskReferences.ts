import { MAX_TASK_REFERENCE_PATH, MAX_TASK_REFERENCES } from '@clowdy/protocol';

import { listWorkspacesOfProject } from '../db/workspaces';
import { invalid } from '../errors';
import { placeOf } from './workspaces';

import type { Project, ProjectFolder, TaskReference } from '@clowdy/protocol';
import type { Store } from '../store';

/** A path with forward slashes, whatever the machine writes. */
const slashed = (path: string) => path.replaceAll('\\', '/');

/** A drive letter (`C:/work`, `C:`; forward slashes), whose names do not depend on case. */
const DRIVE = /^[A-Za-z]:(?:\/|$)/;

/** Whether a path (forward slashes) is a full path on the disk: a leading slash or a drive letter and a slash. */
const isAbsolute = (path: string) => path.startsWith('/') || /^[A-Za-z]:\//.test(path);

/** `root` without the slashes at its end, both with forward slashes. */
const baseOf = (root: string) => root.replace(/\/+$/, '');

/** Whether `path` is `root` or below it, both with forward slashes; a path on a drive is compared without regard to case. */
const isUnder = (path: string, root: string) => {
    const base = baseOf(root);
    const [left, right] =
        DRIVE.test(base) || DRIVE.test(path) ? [path.toLowerCase(), base.toLowerCase()] : [path, base];

    return left === right || left.startsWith(`${right}/`);
};

/**
 * The path of a reference inside its folder: forward slashes, no leading slash, `.` and `..` settled. A trailing slash, which says the path is a folder, stays,
 * and so does the end of `.` or `..`, which can only name a folder. A path that climbs out of its folder, one that names nothing but the folder itself and one
 * longer than `MAX_TASK_REFERENCE_PATH` are refused (`invalid`).
 */
export function settleReferencePath(path: string): string {
    const text = slashed(path.trim());
    const parts: string[] = [];
    let folder = false;

    for (const part of text.split('/')) {
        folder = part === '' || part === '.' || part === '..';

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

    const settled = `${parts.join('/')}${folder ? '/' : ''}`;

    if (settled.length > MAX_TASK_REFERENCE_PATH) {
        throw invalid(`A reference path is at most ${MAX_TASK_REFERENCE_PATH} characters`);
    }

    return settled;
}

const sameReference = (left: TaskReference, right: TaskReference) =>
    left.folderId === right.folderId && left.path === right.path;

/**
 * Checks the references a command or tool gives for a task of `project`: each names a folder of the space and a path inside it (settled by
 * `settleReferencePath`), a repeat of one already in the list is dropped, and there are at most `MAX_TASK_REFERENCES` of them. Returns the list to keep. A reference
 * the task `held` already, found once its path is settled, may name a folder that has left the space, so a person can take the other references off a task that
 * still has it.
 */
export function checkReferences(
    project: Project,
    references: readonly TaskReference[],
    held: readonly TaskReference[] = []
): TaskReference[] {
    const kept = new Map<string, TaskReference>();

    for (const reference of references) {
        const path = settleReferencePath(reference.path);
        const settled = { folderId: reference.folderId, path };

        if (
            !held.some(other => sameReference(other, settled)) &&
            !project.folders.some(folder => folder.id === reference.folderId)
        ) {
            throw invalid(`Folder ${reference.folderId} is not a folder of this space`);
        }

        const key = `${reference.folderId}\n${path}`;

        if (!kept.has(key)) {
            kept.set(key, settled);
        }
    }

    if (kept.size > MAX_TASK_REFERENCES) {
        throw invalid(`A task holds at most ${MAX_TASK_REFERENCES} references`);
    }

    return [...kept.values()];
}

/** Whether two lists name the same files and folders in the same order. */
export const sameReferences = (left: readonly TaskReference[] = [], right: readonly TaskReference[] = []) =>
    left.length === right.length && left.every((reference, index) => sameReference(reference, right[index]!));

/** A folder of the space, or the checkout of one a chat works in, that a full path may lie in. */
interface Root {
    folderId: string;
    path: string;
}

/** What follows `root` in `path`, both with forward slashes; `undefined` when `path` is not in it. */
function restBelow(path: string, root: string): string | undefined {
    const base = baseOf(slashed(root));

    return isUnder(path, base) ? path.slice(base.length) : undefined;
}

/**
 * The root that holds `written` and what follows it: found by the way it is written, or else by where both really are (a link, `/var` and `/private/var`). The
 * innermost root wins, the one with the least left of the path, when roots lie inside each other; `undefined` when none holds it.
 */
function holderOf(roots: readonly Root[], written: string): { folderId: string; rest: string } | undefined {
    // A path that ends in a slash names a folder, which the real path of a place does not keep.
    const place = `${slashed(placeOf(written))}${written.endsWith('/') ? '/' : ''}`;
    let found: { folderId: string; rest: string } | undefined;

    for (const root of roots) {
        const rest = restBelow(written, root.path) ?? restBelow(place, slashed(placeOf(root.path)));

        if (rest !== undefined && (!found || rest.length < found.rest.length)) {
            found = { folderId: root.folderId, rest };
        }
    }

    return found;
}

/**
 * What a model writes for a reference, as a task reference: a path relative to the space's main folder, or a full path, which names the folder that holds it (the
 * folder itself, or a worktree made from it, the innermost when they lie inside one another). A full path is found as written or by where it really is (a link,
 * `/var` and `/private/var`), so the way a shell names a place does not matter. A full path outside every folder of the space, and a relative one that
 * leaves its folder, are refused (`invalid`).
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

    const roots: Root[] = [
        ...listWorkspacesOfProject(store.db, project.id).filter(workspace =>
            project.folders.some(folder => folder.id === workspace.folderId)
        ),
        ...project.folders.map(folder => ({ folderId: folder.id, path: folder.path })),
    ];
    const holder = holderOf(roots, written);

    if (!holder) {
        throw invalid(
            `"${text}" is not in a folder of this space (${project.folders.map(candidate => candidate.path).join(', ')})`
        );
    }

    return { folderId: holder.folderId, path: settleReferencePath(holder.rest) };
}

/**
 * The references of `held` that `texts` name, each found by what it names. A reference to a folder that has left the space has no full path, and is written (by
 * `spellReference`) as its bare path, so the bare path names it too.
 */
export function referencesNamed(
    store: Store,
    project: Project,
    held: readonly TaskReference[],
    texts: readonly string[]
): TaskReference[] {
    const named = texts.map(text => referenceFromText(store, project, text));
    const [main] = project.folders;

    return held.filter(reference => {
        const orphan = !project.folders.some(folder => folder.id === reference.folderId);

        return named.some(
            other =>
                sameReference(other, reference) ||
                (orphan && other.folderId === main?.id && other.path === reference.path)
        );
    });
}

/**
 * A reference as a model reads it, and may write it back (`referenceFromText`): the path inside the main folder, or a full path for any other folder. A folder that has
 * left the space has no full path, so the path stays as it is.
 */
export function spellReference(folders: readonly ProjectFolder[], reference: TaskReference): string {
    const [main] = folders;
    const folder = folders.find(candidate => candidate.id === reference.folderId);

    return !folder || folder.id === main?.id ? reference.path : `${baseOf(slashed(folder.path))}/${reference.path}`;
}
