import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, rename, rm, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { conflict, errorMessage } from '../errors';
import { isBelow } from '../fs/paths';
import { parseWorktrees, STATUS_TIMEOUT_MS } from '../git/state';
import { gitRead } from './git';
import { mustGit, placeOf, samePlace, WorkspaceError } from './workspaces';

import type { Config } from '../config';
import type { Store } from '../store';

/** Below the workspaces folder: where a removed worktree waits for its files to be deleted. */
export const REMOVED_DIR = '.removed';

const FORGET_TIMEOUT_MS = 60_000;
/** The index of a repository of about two million files. */
const MAX_INDEX_BYTES = 256 * 1024 * 1024;

/**
 * How far the removal of a tree has got:
 * - `moving`: written before the rename. The tree may be in either place, and nothing in it has been checked since.
 * - `checked`: the moved tree may go, and git is being told to forget it.
 * - `deleting`: git has forgotten it. Only now may its files be deleted.
 */
type State = 'moving' | 'checked' | 'deleting';

interface Row {
    id: string;
    folder: string;
    path: string;
    moved_to: string;
    dev: string;
    ino: string;
    state: State;
}

/** Which worktree goes, as the checks of `workspaceRemoval.ts` found it. */
export interface TreeToRemove {
    /** The folder of the project whose repository lists the worktree: git runs there. */
    folder: string;
    /** The worktree's path as git writes it. */
    listedPath: string;
    /** What is changed in the tree goes with it. */
    force: boolean;
}

const IDENTITY = { bigint: true } as const;

/** The folder at `path` itself, never what a link there points at; nothing when it is gone. */
async function folderAt(path: string): Promise<{ dev: string; ino: string; directory: boolean } | undefined> {
    try {
        const stats = await lstat(path, IDENTITY);

        return { dev: String(stats.dev), ino: String(stats.ino), directory: stats.isDirectory() };
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;

        throw error;
    }
}

const isSame = (row: Pick<Row, 'dev' | 'ino'>, found: Awaited<ReturnType<typeof folderAt>>): boolean =>
    found?.directory === true && found.dev === row.dev && found.ino === row.ino;

function save(store: Store, row: Row): void {
    const { db } = store;

    // The record has to reach the disk before the rename does: under WAL `NORMAL` leaves a commit to the next checkpoint, so a power cut could keep the rename and lose the record of it.
    db.run('PRAGMA synchronous = FULL');

    try {
        store.tx(() =>
            db
                .query(
                    'INSERT INTO removed_trees (id, folder, path, moved_to, dev, ino, state, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
                )
                .run(row.id, row.folder, row.path, row.moved_to, row.dev, row.ino, row.state, Date.now())
        );
    } finally {
        db.run('PRAGMA synchronous = NORMAL');
    }
}

const setState = (store: Store, id: string, state: State): void =>
    store.tx(() => void store.db.query('UPDATE removed_trees SET state = ? WHERE id = ?').run(state, id));

const forget = (store: Store, id: string): void =>
    store.tx(() => void store.db.query('DELETE FROM removed_trees WHERE id = ?').run(id));

const rowsIn = (store: Store, ...states: State[]): Row[] =>
    store.db
        .query('SELECT * FROM removed_trees WHERE state IN (SELECT value FROM json_each(?)) ORDER BY at, id')
        .all(JSON.stringify(states)) as Row[];

/** Puts the tree back where git lists it. Never over anything that is there now. Says whether it is back. */
async function putBack(store: Store, row: Row): Promise<boolean> {
    try {
        if (await folderAt(row.path)) return false;

        await mkdir(dirname(row.path), { recursive: true });
        await rename(row.moved_to, row.path);
        forget(store, row.id);

        return true;
    } catch (error) {
        console.error(`[clowdy] a worktree could not be put back: ${errorMessage(error)}`);

        return false;
    }
}

/**
 * What says no to the tree once it is moved, in the words of the checks before it. Git refuses a changed tree itself when it deletes one, and does not look at one that is already gone, so
 * the same is asked here. Git is given the worktree's own record and the tree's new place by name: found from the tree, git may write the new place into the record.
 */
async function refusal(gitDir: string, tree: string, force: boolean): Promise<string | undefined> {
    if (existsSync(join(gitDir, 'locked'))) return 'The worktree is locked';
    if (force) return undefined;

    const at = [`--git-dir=${gitDir}`, `--work-tree=${tree}`];
    const index = await gitRead(tree, [...at, 'ls-files', '--stage', '-z'], {
        timeoutMs: STATUS_TIMEOUT_MS,
        maxBytes: MAX_INDEX_BYTES,
    });

    if (!index.ok) return "Couldn't tell whether the worktree has submodules";

    // Not `git submodule status`: a submodule finds its repository by a path relative to the tree, which the move broke, and would read as not checked out.
    for (const entry of index.stdout.split('\0')) {
        if (entry.startsWith('160000 ') && existsSync(join(tree, entry.slice(entry.indexOf('\t') + 1), '.git'))) {
            return 'The worktree has submodules checked out';
        }
    }

    const status = await gitRead(
        tree,
        [...at, 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none'],
        { timeoutMs: STATUS_TIMEOUT_MS }
    );

    if (!status.ok) return "Couldn't tell what is changed in the worktree";

    return status.stdout.trim() === '' ? undefined : 'The worktree has changes that are not committed';
}

/** Whether git still lists the worktree; nothing when it did not say. */
async function isListed(folder: string, path: string): Promise<boolean | undefined> {
    const listed = await gitRead(folder, ['worktree', 'list', '--porcelain']);

    return listed.ok ? parseWorktrees(listed.stdout).some(entry => samePlace(entry.path, path)) : undefined;
}

/**
 * Takes a worktree away at once and leaves the deletion of its files for later: `git worktree remove` spends nearly all of its time deleting (8 s for the 68,000 files of a checkout with its
 * dependencies), and a rename within a disk takes none. The tree goes to `.removed` below the workspaces folder, is checked again there, and git forgets that one record; the path is free
 * from then on, and the deletion never names it again. Each step is recorded, so a start after a crash puts the tree back or finishes (`recoverRemovedTrees`).
 *
 * Answers false, with everything as it was, when the tree cannot be moved (another disk, a file Windows holds open, a permission): the caller removes it through git. Throws a `conflict`
 * with the tree back in its place when the moved tree may not go, or when git did not forget it.
 */
export async function setTreeAside(
    store: Store,
    config: Pick<Config, 'workspacesDir'>,
    tree: TreeToRemove
): Promise<boolean> {
    const root = join(config.workspacesDir, REMOVED_DIR);
    const path = tree.listedPath;
    let row: Row;
    let gitDir: string;

    try {
        const found = await folderAt(path);

        if (!found?.directory || isBelow(placeOf(path), placeOf(root), { allowSelf: true })) return false;

        await mkdir(root, { recursive: true });

        const place = await folderAt(root);

        if (!place?.directory || place.dev !== found.dev) return false;

        const record = await gitRead(path, ['rev-parse', '--absolute-git-dir']);

        if (!record.ok || record.stdout.trim() === '') return false;

        gitDir = record.stdout.trim();
        const id = randomUUID();
        row = { id, folder: tree.folder, path, moved_to: join(root, id), ...found, state: 'moving' };
        save(store, row);
    } catch {
        return false;
    }

    try {
        await rename(path, row.moved_to);
    } catch {
        forget(store, row.id);

        return false;
    }

    let reason: string | undefined;

    try {
        // What was moved is what was checked, not something put there in between.
        reason = isSame(row, await folderAt(row.moved_to))
            ? await refusal(gitDir, row.moved_to, tree.force)
            : 'The worktree changed while it was being removed';

        if (reason === undefined) {
            setState(store, row.id, 'checked');

            try {
                // The folder is gone, so git has only its record of this worktree to drop. `worktree prune` would drop every stale one.
                await mustGit(
                    tree.folder,
                    ['-c', 'core.longpaths=true', 'worktree', 'remove', path],
                    { log: () => undefined },
                    FORGET_TIMEOUT_MS,
                    'remove the worktree'
                );
            } catch (error) {
                if (!(error instanceof WorkspaceError)) throw error;
                if ((await isListed(tree.folder, path)) !== false) reason = error.message;
            }
        }
    } catch (error) {
        reason = errorMessage(error);
    }

    if (reason !== undefined) {
        throw conflict((await putBack(store, row)) ? reason : `${reason}. Its files are in ${row.moved_to}`);
    }

    setState(store, row.id, 'deleting');
    deleteRemovedTrees(store);

    return true;
}

/**
 * Settles the removals a crash cut short, before anything may work in their places again. A tree that was not moved keeps its place and loses the record. A moved one goes back, unless it was
 * checked and git has forgotten it, which is what lets its files be deleted. A tree that cannot be settled now (git does not answer, something else is in its place, it is not the folder that
 * was moved) stays as it is until the next start.
 */
export async function recoverRemovedTrees(store: Store): Promise<void> {
    for (const row of rowsIn(store, 'moving', 'checked')) {
        try {
            const moved = await folderAt(row.moved_to);

            if (!moved) {
                forget(store, row.id);
                continue;
            }

            const listed = isSame(row, moved) ? await isListed(row.folder, row.path) : undefined;

            if (listed === undefined && !(row.state === 'moving' && isSame(row, moved))) {
                console.warn('[clowdy] a removed worktree is left as it is until it can be checked');
            } else if (row.state === 'checked' && listed === false) {
                setState(store, row.id, 'deleting');
            } else if (!(await putBack(store, row))) {
                console.warn(`[clowdy] a worktree whose removal was interrupted is kept in ${row.moved_to}`);
            }
        } catch (error) {
            console.error(`[clowdy] an interrupted worktree removal could not be settled: ${errorMessage(error)}`);
        }
    }
}

/* -------------------------------- Deletion -------------------------------- */

interface Deletion {
    running?: Promise<void>;
    child?: Bun.Subprocess;
    stopped: boolean;
    /** Trees whose deletion failed since the start: they are tried again at the next one. */
    failed: Set<string>;
}

const deletions = new WeakMap<Store, Deletion>();

function deletionOf(store: Store): Deletion {
    let deletion = deletions.get(store);

    if (!deletion) {
        deletion = { stopped: false, failed: new Set() };
        deletions.set(store, deletion);
    }

    return deletion;
}

/** Deletes the files of the trees git has forgotten, one tree at a time, in the background. */
export function deleteRemovedTrees(store: Store): void {
    const deletion = deletionOf(store);

    if (deletion.stopped) return;

    deletion.running ??= deleteAll(store, deletion)
        .catch(error => console.error(`[clowdy] deleting removed worktrees failed: ${errorMessage(error)}`))
        .finally(() => {
            deletion.running = undefined;
        });
}

/** Resolves when no deletion runs. */
export async function removedTreesDeleted(store: Store): Promise<void> {
    await deletionOf(store).running;
}

/** Ends a deletion in progress; the next start goes on with it. */
export async function stopDeletingTrees(store: Store): Promise<void> {
    const deletion = deletionOf(store);

    deletion.stopped = true;
    deletion.child?.kill();
    await deletion.running;
}

async function deleteAll(store: Store, deletion: Deletion): Promise<void> {
    while (!deletion.stopped) {
        const row = rowsIn(store, 'deleting').find(candidate => !deletion.failed.has(candidate.id));

        if (!row) return;

        try {
            const found = await folderAt(row.moved_to);

            if (found && !isSame(row, found)) throw new Error('what is there is not the folder that was moved');
            if (found) await deleteTree(row.moved_to, deletion);
            if (deletion.stopped) return;

            forget(store, row.id);
            // The last tree takes the folder it waited in along.
            await rmdir(dirname(row.moved_to)).catch(() => undefined);
        } catch (error) {
            deletion.failed.add(row.id);
            if (!deletion.stopped)
                console.error(
                    `[clowdy] a removed worktree could not be deleted, and is tried again at the next start: ${errorMessage(error)}`
                );
        }
    }
}

/** A process of its own at the lowest priority: not the event loop, nor the threads the daemon reads files with. `rm` and `find` take a link for what it is and never go through one. */
async function deleteTree(path: string, deletion: Deletion): Promise<void> {
    const [nice, remove, find] =
        process.platform === 'win32' ? [] : ['nice', 'rm', 'find'].map(name => Bun.which(name));

    if (!nice || !remove) {
        await rm(path, { recursive: true, force: true, maxRetries: 3 });

        return;
    }

    const run = async (...command: string[]): Promise<boolean> => {
        if (deletion.stopped) return false;

        deletion.child = Bun.spawn([nice, '-n', '19', ...command], {
            stdin: 'ignore',
            stdout: 'ignore',
            stderr: 'ignore',
        });

        try {
            return (await deletion.child.exited) === 0;
        } finally {
            deletion.child = undefined;
        }
    };

    if (await run(remove, '-rf', '--', path)) return;

    // A folder made read-only (Go's module cache) keeps its files. Only folders: a file may be linked from outside the tree, and its mode is shared.
    if (find) await run(find, path, '-type', 'd', '!', '-perm', '-700', '-exec', 'chmod', 'u+rwx', '{}', '+');
    if (!(await run(remove, '-rf', '--', path)) && !deletion.stopped) throw new Error('rm could not delete all of it');
}
