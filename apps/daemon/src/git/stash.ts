import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { MAX_GIT_DIFF_LINES, MAX_GIT_SIDE_BYTES } from '@clowdy/protocol';

import { CommandError, conflict, invalid } from '../errors';
import { parseDiff } from './changes';

import type { GitFileSides, GitManagedStash } from '@clowdy/protocol';

export interface ManagedStashOptions {
    recoverOnRead?: boolean;
    beforeMutation?: () => void;
}

export type StashGit = (args: string[], env?: Record<string, string>) => Promise<string>;
const prefix = 'refs/clowdy/stashes/';
const key = (branch: string) =>
    prefix +
    Buffer.from(branch)
        .toString('hex')
        .match(/.{1,120}/g)!
        .join('/') +
    '/snapshot';
const directoryKey = (branch: string) => createHash('sha256').update(branch).digest('hex');
const pathspecArgs = (file: string) => [`--pathspec-from-file=${file}`, '--pathspec-file-nul'];
const names = (out: string) => out.split('\0').filter(Boolean);
export function stashPathsOverlap(first: string, second: string, ignoreCase: boolean): boolean {
    const left = ignoreCase ? first.toLowerCase() : first;
    const right = ignoreCase ? second.toLowerCase() : second;
    return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

async function readOptional(path: string): Promise<string | undefined> {
    try {
        return await readFile(path, 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return undefined;
    }
}

async function missing(path: string): Promise<boolean> {
    try {
        await lstat(path);
        return false;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
        throw error;
    }
}

/** Private refs are shared by linked worktrees and keep snapshots alive across daemon restarts. */
export class ManagedStashes {
    constructor(
        readonly git: StashGit,
        private readonly options: ManagedStashOptions = {}
    ) {}

    /** Read object IDs from the saved trees, including the old path of a rename, then return their full text. */
    async fileSides(oid: string, path: string): Promise<GitFileSides> {
        const revision = oid;
        const options = ['--raw', '--numstat', '-z', '--no-abbrev', '--no-ext-diff', '--no-textconv'];
        const tracked = parseDiff(await this.git(['diff', ...options, '-M', `${oid}^1`, oid]));
        let entry = tracked.find(file => file.path === path);
        if (!entry) {
            const parents = (await this.git(['rev-list', '--parents', '-n', '1', oid])).trim().split(' ');
            if (parents[3]) {
                const untracked = await this.git([
                    'diff-tree',
                    '--root',
                    '--no-commit-id',
                    '-r',
                    ...options,
                    parents[3],
                    '--',
                    `:(literal)${path}`,
                ]);
                entry = parseDiff(untracked).find(file => file.path === path);
            }
        }
        if (!entry) throw invalid('The saved file does not exist');
        if (entry.binary || entry.oldMode === '160000' || entry.newMode === '160000')
            return { state: 'binary', revision };
        if ((entry.additions ?? 0) + (entry.deletions ?? 0) > MAX_GIT_DIFF_LINES)
            return { state: 'too_large', revision };
        const ids = [entry.oldBlob, entry.newBlob];
        const texts: (string | null)[] = [];
        for (const id of ids) {
            if (/^0+$/.test(id)) {
                texts.push(null);
                continue;
            }
            if (Number(await this.git(['cat-file', '-s', id])) > MAX_GIT_SIDE_BYTES)
                return { state: 'too_large', revision };
            texts.push(await this.git(['cat-file', 'blob', id]));
        }
        const [original = null, modified = null] = texts;
        if (original?.includes('\0') || modified?.includes('\0')) return { state: 'binary', revision };
        return { state: 'text', original, modified, revision };
    }

    async directory(): Promise<string> {
        return resolve(
            (await this.git(['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim(),
            'clowdy-stashes'
        );
    }

    /** Protected paths, including ignored files and directories Git may otherwise overwrite. */
    async localPaths(): Promise<string[]> {
        const status = await this.git([
            '--no-optional-locks',
            'status',
            '--porcelain=v1',
            '--untracked-files=all',
            '--ignored=matching',
            '--no-renames',
            '-z',
        ]);
        return names(status).map(record => record.slice(3).replace(/\/$/, ''));
    }

    async ignoreCase(): Promise<boolean> {
        const value = await this.git(['config', '--type=bool', '--default=false', '--get', 'core.ignoreCase']);
        return value.trim() === 'true';
    }

    async #stagedDeletions(): Promise<string[]> {
        return names(await this.git(['diff', '--cached', '--no-renames', '--diff-filter=D', '--name-only', '-z']));
    }

    /** Git's path-limited stash records staged deletions but its cleanup cannot stage the absent paths. */
    async #finishDeletedPaths(
        cwd: string,
        branch: string,
        head: string,
        snapshot: string,
        deleted: readonly string[],
        file: string
    ): Promise<void> {
        const deletions = new Set(await this.#stagedDeletions());
        const saved = new Set(
            names(
                await this.git(['diff', '--no-renames', '--diff-filter=D', '--name-only', '-z', head, `${snapshot}^2`])
            )
        );
        if (
            deleted.some(path => !deletions.has(path) || !saved.has(path)) ||
            (await this.git(['rev-parse', 'HEAD'])).trim() !== head ||
            (await this.git(['symbolic-ref', '--quiet', 'HEAD'])).trim() !== `refs/heads/${branch}`
        )
            throw conflict('The checkout changed while saving');
        if (!(await Promise.all(deleted.map(path => missing(join(cwd, path))))).every(Boolean))
            throw conflict('A file was recreated while saving');
        this.options.beforeMutation?.();
        await this.git([
            '--literal-pathspecs',
            'restore',
            `--source=${head}`,
            '--staged',
            '--worktree',
            ...pathspecArgs(file),
        ]);
    }

    /**
     * Git saves the entire staged tree even when `stash push` names individual paths.
     * Rebuild both tracked trees from the stash's base and project only those paths into them.
     * Keep the prepared object ID until the private ref is published so recovery can be retried.
     */
    async #selectedSnapshot(directory: string, raw: string, selection: string): Promise<string> {
        const prepared = join(directory, 'prepared');
        const ready = await readOptional(prepared);
        if (ready !== undefined) return ready.trim();

        const [oid, base, index, untracked] = (await this.git(['rev-list', '--parents', '-n', '1', raw]))
            .trim()
            .split(' ');
        if (oid !== raw || !base || !index) throw invalid('Could not read the saved changes');
        const scratch = await mkdtemp(join(directory, 'filter-'));
        const env = { GIT_INDEX_FILE: join(scratch, 'index') };
        const projectTree = async (source: string) => {
            await this.git(['read-tree', base], env);
            await this.git(['--literal-pathspecs', 'reset', '-q', source, ...pathspecArgs(selection)], env);
            return (await this.git(['write-tree'], env)).trim();
        };
        try {
            const fields = (await this.git(['show', '-s', '--format=%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI', raw]))
                .trimEnd()
                .split('\0');
            const [
                GIT_AUTHOR_NAME,
                GIT_AUTHOR_EMAIL,
                GIT_AUTHOR_DATE,
                GIT_COMMITTER_NAME,
                GIT_COMMITTER_EMAIL,
                GIT_COMMITTER_DATE,
            ] = fields;
            if (
                !GIT_AUTHOR_NAME ||
                !GIT_AUTHOR_EMAIL ||
                !GIT_AUTHOR_DATE ||
                !GIT_COMMITTER_NAME ||
                !GIT_COMMITTER_EMAIL ||
                !GIT_COMMITTER_DATE
            )
                throw invalid('Could not read the stash author');
            const identity = {
                GIT_AUTHOR_NAME,
                GIT_AUTHOR_EMAIL,
                GIT_AUTHOR_DATE,
                GIT_COMMITTER_NAME,
                GIT_COMMITTER_EMAIL,
                GIT_COMMITTER_DATE,
            };
            const indexTree = await projectTree(index);
            const worktree = await projectTree(raw);
            const selectedIndex = (
                await this.git(['commit-tree', indexTree, '-p', base, '-m', 'Index of selected changes'], identity)
            ).trim();
            const selected = (
                await this.git(
                    [
                        'commit-tree',
                        worktree,
                        '-p',
                        base,
                        '-p',
                        selectedIndex,
                        ...(untracked ? ['-p', untracked] : []),
                        '-m',
                        'Stashed selected changes',
                    ],
                    identity
                )
            ).trim();
            const next = join(scratch, 'prepared');
            await writeFile(next, selected);
            await rename(next, prepared);
            return selected;
        } finally {
            await rm(scratch, { force: true, recursive: true });
        }
    }

    async recover(): Promise<void> {
        const root = await this.directory();
        const directories = await readdir(root).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return [];
            throw error;
        });
        for (const directory of directories) {
            if (!/^(?:[0-9a-f]{2})+$/.test(directory)) continue;
            let branch: string;
            try {
                branch = await readFile(join(root, directory, 'branch'), 'utf8');
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
                throw error;
            }
            const pending = join(root, directory);
            const raw = (await readOptional(join(pending, 'refs', 'stash')))?.trim();
            if (raw === undefined) continue;
            if (!/^[0-9a-f]{40}$/.test(raw))
                throw conflict('The saved changes need manual recovery', { reason: 'stash_recovery_required', branch });
            const selection = join(pending, 'selection');
            let oid = raw;
            if ((await readOptional(selection)) !== undefined) {
                this.options.beforeMutation?.();
                oid = await this.#selectedSnapshot(pending, raw, selection);
            }
            const existing = (await this.git(['for-each-ref', '--format=%(objectname)', key(branch)])).trim();
            if (existing && existing !== oid)
                throw conflict('The saved changes need manual recovery', { reason: 'stash_recovery_required', branch });
            if (!existing) {
                this.options.beforeMutation?.();
                await this.git(['update-ref', key(branch), oid, '0'.repeat(40)]);
            }
            // The public ref now keeps every object reachable; removing the private repository is safe.
            this.options.beforeMutation?.();
            await rm(join(root, directory), { recursive: true, force: true });
        }
    }

    async list(): Promise<GitManagedStash[]> {
        if (this.options.recoverOnRead !== false) await this.recover();
        const lines = await this.git(['for-each-ref', '--format=%(refname) %(objectname)', prefix]);
        return lines
            .trim()
            .split('\n')
            .filter(Boolean)
            .map(line => {
                const [ref, oid] = line.split(' ');
                return {
                    branch: Buffer.from(
                        ref!.slice(prefix.length, -'/snapshot'.length).replaceAll('/', ''),
                        'hex'
                    ).toString(),
                    oid: oid!,
                };
            });
    }

    async find(branch: string): Promise<GitManagedStash | undefined> {
        return (await this.list()).find(stash => stash.branch === branch);
    }

    async save(
        branch: string,
        beforeMutation?: () => Promise<unknown>,
        paths?: readonly string[]
    ): Promise<GitManagedStash> {
        if (await this.find(branch))
            throw conflict('This branch already has saved changes', { reason: 'stash_occupied', branch });
        const root = await this.directory();
        this.options.beforeMutation?.();
        await mkdir(root, { recursive: true });
        const directory = join(root, directoryKey(branch));
        try {
            await mkdir(directory);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST')
                throw conflict('An interrupted save needs manual recovery', {
                    reason: 'stash_recovery_required',
                    branch,
                });
            throw error;
        }
        await writeFile(join(directory, 'branch'), branch);
        const selection = join(directory, 'selection');
        if (paths) await writeFile(selection, `${paths.join('\0')}\0`);
        const cwd = (await this.git(['rev-parse', '--show-toplevel'])).trim();
        const common = (await this.git(['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
        const index = (await this.git(['rev-parse', '--path-format=absolute', '--git-path', 'index'])).trim();
        const head = (await this.git(['rev-parse', 'HEAD'])).trim();
        await mkdir(join(directory, 'refs'));
        await writeFile(join(directory, 'HEAD'), `${head}\n`);
        // Include the user's repository configuration; never run hooks or switch a branch in the private repository.
        await writeFile(
            join(directory, 'config'),
            `[core]\nrepositoryformatversion = 0\nbare = false\n[include]\npath = ${JSON.stringify(join(common, 'config'))}\n`
        );
        const env = {
            GIT_DIR: directory,
            GIT_COMMON_DIR: directory,
            GIT_WORK_TREE: cwd,
            GIT_INDEX_FILE: index,
            GIT_OBJECT_DIRECTORY: join(common, 'objects'),
        };
        try {
            const deletions = paths ? new Set(await this.#stagedDeletions()) : undefined;
            const deleted = paths?.filter(path => deletions?.has(path)) ?? [];
            const remaining = paths?.filter(path => !deletions?.has(path));
            const restore = join(directory, 'restore-deletions');
            const selected = deleted.length > 0 ? join(directory, 'remaining-selection') : selection;
            if (deleted.length > 0) {
                if (!(await Promise.all(deleted.map(path => missing(join(cwd, path))))).every(Boolean))
                    throw conflict('A selected deletion has a replacement in the working tree');
                await writeFile(restore, `${deleted.join('\0')}\0`);
                if (remaining?.length) await writeFile(selected, `${remaining.join('\0')}\0`);
            }
            // Git anchors refs/stash before clearing the actual index/worktree. Its private ref survives
            // interruption, is visible to recovery, and never shares the user's ordinary stash reflog.
            await beforeMutation?.();
            this.options.beforeMutation?.();
            const message = `Clowdy managed changes: ${branch}`;
            if (remaining?.length === 0) {
                const oid = (await this.git(['stash', 'create', message], env)).trim();
                if (!oid) throw conflict('The selected changes are gone');
                await this.git(['update-ref', 'refs/stash', oid], env);
            } else {
                await this.git(
                    [
                        ...(paths ? ['--literal-pathspecs'] : []),
                        'stash',
                        'push',
                        '--include-untracked',
                        '-m',
                        message,
                        ...(paths ? pathspecArgs(selected) : []),
                    ],
                    env
                );
            }
            if (deleted.length > 0) {
                const raw = await readOptional(join(directory, 'refs', 'stash'));
                if (!raw?.trim()) throw conflict('No changes were saved');
                await this.#finishDeletedPaths(cwd, branch, head, raw.trim(), deleted, restore);
            }
        } catch (error) {
            // Keep a partially completed snapshot. Before Git created its ref it has not cleared anything.
            try {
                await readFile(join(directory, 'refs', 'stash'));
            } catch (readError) {
                if ((readError as NodeJS.ErrnoException).code === 'ENOENT') {
                    await rm(directory, { recursive: true, force: true });
                    throw error;
                }
                throw readError;
            }
            await this.recover();
            const saved = await this.find(branch);
            throw conflict('Saving changes did not finish', {
                reason: 'stash_save_failed',
                branch,
                ...(saved && { oid: saved.oid }),
            });
        }
        await this.recover();
        const saved = await this.find(branch);
        if (!saved) throw conflict('No changes were saved', { reason: 'stash_changed', branch });
        const { oid } = saved;
        return { branch, oid };
    }

    async require(branch: string, oid: string): Promise<GitManagedStash> {
        const stash = await this.find(branch);
        if (!stash || stash.oid !== oid)
            throw conflict('The saved changes changed, refresh and try again', { reason: 'stash_changed', branch });
        return stash;
    }

    async remove(branch: string, oid: string): Promise<void> {
        await this.require(branch, oid);
        this.options.beforeMutation?.();
        await this.git(['update-ref', '-d', key(branch), oid]);
    }

    /** Apply through a private index so Git cannot change the staging of unrelated paths. */
    async #restoreAlongsideEdits(oid: string, beforeMutation?: () => Promise<unknown>): Promise<void> {
        const saved = names(await this.git(['stash', 'show', '-u', '--no-renames', '--name-only', '-z', oid]));
        const indexed = names(await this.git(['diff', '--no-renames', '--name-only', '-z', `${oid}^1`, `${oid}^2`]));
        const scratch = await mkdtemp(join(await this.directory(), 'restore-'));
        try {
            const env = { GIT_INDEX_FILE: join(scratch, 'index') };
            const patch = join(scratch, 'index.patch');
            const head = (await this.git(['rev-parse', 'HEAD'])).trim();
            await this.git(['read-tree', head], env);
            const ignoreCase = await this.ignoreCase();
            const local = await this.localPaths();
            if (
                [...saved, ...indexed].some(path => local.some(changed => stashPathsOverlap(path, changed, ignoreCase)))
            )
                throw conflict('Some saved files also have current changes', { reason: 'stash_overlapping_changes' });
            await beforeMutation?.();
            this.options.beforeMutation?.();
            await this.git(['stash', 'apply', '--index', oid], env);
            await this.git(
                [
                    'diff',
                    '--cached',
                    '--binary',
                    '--full-index',
                    '--no-ext-diff',
                    '--no-textconv',
                    '--no-renames',
                    '--src-prefix=a/',
                    '--dst-prefix=b/',
                    `--output=${patch}`,
                    head,
                ],
                env
            );
            if ((await stat(patch)).size > 0) {
                if ((await this.git(['rev-parse', 'HEAD'])).trim() !== head)
                    throw conflict('The checkout changed while restoring');
                this.options.beforeMutation?.();
                await this.git(['apply', '--cached', '--whitespace=nowarn', patch]);
            }
        } finally {
            await rm(scratch, { force: true, recursive: true });
        }
    }

    async restore(
        branch: string,
        oid: string,
        beforeMutation?: () => Promise<unknown>,
        keepLocalIndex = false
    ): Promise<void> {
        await this.require(branch, oid);
        await beforeMutation?.();
        // Validation may wait: refuse an OID that no longer belongs to the confirmed branch before applying it.
        await this.require(branch, oid);
        this.options.beforeMutation?.();
        try {
            if (keepLocalIndex) await this.#restoreAlongsideEdits(oid, beforeMutation);
            else await this.git(['stash', 'apply', '--index', oid]);
        } catch (error) {
            if (
                error instanceof CommandError &&
                (error.details as { reason?: string } | undefined)?.reason === 'stash_overlapping_changes'
            )
                throw error;
            throw conflict('Saved changes could not be fully restored', {
                reason: 'stash_restore_failed',
                branch,
                oid,
            });
        }
        await this.remove(branch, oid);
    }
}
