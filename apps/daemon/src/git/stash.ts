import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { MAX_GIT_DIFF_LINES, MAX_GIT_SIDE_BYTES } from '@clowdy/protocol';

import { conflict, invalid } from '../errors';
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
            let oid: string;
            try {
                oid = (await readFile(join(root, directory, 'refs', 'stash'), 'utf8')).trim();
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
                throw error;
            }
            if (!/^[0-9a-f]{40}$/.test(oid))
                throw conflict('The saved changes need manual recovery', { reason: 'stash_recovery_required', branch });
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

    async save(branch: string, beforeMutation?: () => Promise<unknown>): Promise<GitManagedStash> {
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
            // Git anchors refs/stash before clearing the actual index/worktree. Its private ref survives
            // interruption, is visible to recovery, and never shares the user's ordinary stash reflog.
            await beforeMutation?.();
            this.options.beforeMutation?.();
            await this.git(['stash', 'push', '--include-untracked', '-m', `Clowdy managed changes: ${branch}`], env);
        } catch (error) {
            // Keep a partially completed snapshot. Before Git created its ref it has not cleared anything.
            try {
                await readFile(join(directory, 'refs', 'stash'));
            } catch (readError) {
                if ((readError as NodeJS.ErrnoException).code === 'ENOENT')
                    await rm(directory, { recursive: true, force: true });
                else throw readError;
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

    async restore(branch: string, oid: string, beforeMutation?: () => Promise<unknown>): Promise<void> {
        await this.require(branch, oid);
        await beforeMutation?.();
        // Validation may wait: refuse an OID that no longer belongs to the confirmed branch before applying it.
        await this.require(branch, oid);
        this.options.beforeMutation?.();
        try {
            await this.git(['stash', 'apply', '--index', oid]);
        } catch {
            throw conflict('Saved changes could not be fully restored', {
                reason: 'stash_restore_failed',
                branch,
                oid,
            });
        }
        await this.remove(branch, oid);
    }
}
