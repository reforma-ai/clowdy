import {
    isSafeTaskOutputUrl,
    MAX_TASK_OUTPUT_TITLE,
    MAX_TASK_OUTPUT_URL,
    MAX_TASK_REFERENCE_PATH,
    MAX_TASK_REFERENCES,
} from '@clowdy/protocol';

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

/** A URL as the URL standard writes it, so two spellings of one address are one reference. One that is not http(s), holds credentials or is too long is refused. */
function settleReferenceUrl(url: string): string {
    if (!isSafeTaskOutputUrl(url)) {
        throw invalid('A reference URL must use http or https without credentials');
    }

    const settled = new URL(url).href;

    if (settled.length > MAX_TASK_OUTPUT_URL) {
        throw invalid(`A reference URL is at most ${MAX_TASK_OUTPUT_URL} characters`);
    }

    return settled;
}

/** A reference with its path or URL settled and its title on one line; a file carries no `kind`, as the ones stored before URLs do not. */
function settleReference(reference: TaskReference): TaskReference {
    if (reference.kind !== 'url') {
        return { folderId: reference.folderId, path: settleReferencePath(reference.path) };
    }

    const title = reference.title?.trim().replace(/\s+/g, ' ');

    if (title && title.length > MAX_TASK_OUTPUT_TITLE) {
        throw invalid(`A reference title is at most ${MAX_TASK_OUTPUT_TITLE} characters`);
    }

    return { kind: 'url', url: settleReferenceUrl(reference.url), ...(title && { title }) };
}

/** What a settled reference names, whatever the title of a URL is. */
export const keyOf = (reference: TaskReference) =>
    reference.kind === 'url' ? `url\n${reference.url}` : `file\n${reference.folderId}\n${reference.path}`;

const titleOf = (reference: TaskReference) => (reference.kind === 'url' ? reference.title : undefined);

const sameReference = (left: TaskReference, right: TaskReference) => keyOf(left) === keyOf(right);

/**
 * Checks the references a command or tool gives for a task of `project`: each is a path inside a folder of the space (settled by `settleReferencePath`) or a URL,
 * a repeat of one already in the list is dropped (a URL repeated with a title takes that title), and there are at most `MAX_TASK_REFERENCES` of them. Returns the
 * list to keep. A reference the task `held` already, found once its path is settled, may name a folder that has left the space, so a person can take the other references off a task that
 * still has it.
 */
export function checkReferences(
    project: Project,
    references: readonly TaskReference[],
    held: readonly TaskReference[] = []
): TaskReference[] {
    const kept = new Map<string, TaskReference>();

    for (const reference of references) {
        const settled = settleReference(reference);

        if (
            settled.kind !== 'url' &&
            !held.some(other => sameReference(other, settled)) &&
            !project.folders.some(folder => folder.id === settled.folderId)
        ) {
            throw invalid(`Folder ${settled.folderId} is not a folder of this space`);
        }

        const key = keyOf(settled);

        if (!kept.has(key) || titleOf(settled)) {
            kept.set(key, settled);
        }
    }

    if (kept.size > MAX_TASK_REFERENCES) {
        throw invalid(`A task holds at most ${MAX_TASK_REFERENCES} references`);
    }

    return [...kept.values()];
}

/** Whether two lists hold the same files, folders and URLs, with the same titles, in the same order. */
export const sameReferences = (left: readonly TaskReference[] = [], right: readonly TaskReference[] = []) =>
    left.length === right.length &&
    left.every(
        (reference, index) => sameReference(reference, right[index]!) && titleOf(reference) === titleOf(right[index]!)
    );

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
function holderOf(roots: readonly Root[], written: string): (Root & { rest: string }) | undefined {
    // A path that ends in a slash names a folder, which the real path of a place does not keep.
    const place = `${slashed(placeOf(written))}${written.endsWith('/') ? '/' : ''}`;
    let found: (Root & { rest: string }) | undefined;

    for (const root of roots) {
        const rest = restBelow(written, root.path) ?? restBelow(place, slashed(placeOf(root.path)));

        if (rest !== undefined && (!found || rest.length < found.rest.length)) {
            found = { ...root, rest };
        }
    }

    return found;
}

/** A URL with its scheme; two letters or more, so a drive (`C://work`) is not one. */
const URL_TEXT = /^[a-z][a-z0-9+.-]+:\/\//i;

/** A Markdown link to a URL: `[Title](https://example.com)`. */
const LINK_TEXT = /^\[(.*)\]\(([a-z][a-z0-9+.-]+:\/\/.*)\)$/is;

/** A URL a model wrote, bare or as a Markdown link that gives its title, as a task reference; `undefined` when the text is no URL. An unsafe one is refused (`invalid`). */
export function urlReferenceFromText(text: string): TaskReference | undefined {
    const trimmed = text.trim();
    const link = LINK_TEXT.exec(trimmed);

    return link || URL_TEXT.test(trimmed)
        ? settleReference({ kind: 'url', url: link?.[2] ?? trimmed, title: link?.[1] })
        : undefined;
}

/** The folders of the space and the worktrees made from them. */
const rootsOf = (store: Store, project: Project): Root[] => [
    ...listWorkspacesOfProject(store.db, project.id).filter(workspace =>
        project.folders.some(folder => folder.id === workspace.folderId)
    ),
    ...project.folders.map(folder => ({ folderId: folder.id, path: folder.path })),
];

/** Where a full path is in the space: its folder, the checkout of it that holds the path (the folder itself or a worktree), and the path inside. `undefined` outside every one. */
export function placeInSpace(
    store: Store,
    project: Project,
    path: string
): { folderId: string; root: string; path: string } | undefined {
    const holder = holderOf(rootsOf(store, project), slashed(path));

    return holder && { folderId: holder.folderId, root: holder.path, path: settleReferencePath(holder.rest) };
}

/**
 * What a model writes for a reference, as a task reference: a URL, bare or as a Markdown link that gives its title, a path relative to the space's main folder, or a full path, which names the folder that holds it (the
 * folder itself, or a worktree made from it, the innermost when they lie inside one another). A full path is found as written or by where it really is (a link,
 * `/var` and `/private/var`), so the way a shell names a place does not matter. A full path outside every folder of the space, and a relative one that
 * leaves its folder, are refused (`invalid`).
 */
export function referenceFromText(store: Store, project: Project, text: string): TaskReference {
    const url = urlReferenceFromText(text);

    if (url) {
        return url;
    }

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

    const holder = holderOf(rootsOf(store, project), written);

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
        const orphan = reference.kind !== 'url' && !project.folders.some(folder => folder.id === reference.folderId);

        return named.some(
            other =>
                sameReference(other, reference) ||
                (orphan && other.kind !== 'url' && other.folderId === main?.id && other.path === reference.path)
        );
    });
}

/**
 * A reference as a model reads it, and may write it back (`referenceFromText`): a URL, as a Markdown link when it has a title, the path inside the main folder, or a
 * full path for any other folder. A folder that has left the space has no full path, so the path stays as it is.
 */
export function spellReference(folders: readonly ProjectFolder[], reference: TaskReference): string {
    if (reference.kind === 'url') {
        return reference.title ? `[${reference.title}](${reference.url})` : reference.url;
    }

    const [main] = folders;
    const folder = folders.find(candidate => candidate.id === reference.folderId);

    return !folder || folder.id === main?.id ? reference.path : `${baseOf(slashed(folder.path))}/${reference.path}`;
}
