import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import { hasOnlyJunk } from '../fs/junk';
import { CloneExecutionError, cloneWithFallbacks, prepareSshEnv } from '../git/cloneEngine';
import { cloneThrough } from '../git/cloneThrough';
import { WriteEnvironment } from '../git/writeEnv';
import { disconnectedTransport } from '../github/gitTransport';
import { inheritedEnv } from '../process/env';
import { runProgram } from '../process/run';
import { isRemoteGitUrl } from './gitRemote';

import type { BackendScope, GitErrorDetails, GitHubRepo } from '@clowdy/protocol';

const GIT_TIMEOUT_MS = 120_000;

export interface PortableFolder {
    id: string;
    /** No physical path in a portable definition. Local paths are allowed only for fixtures. */
    git?: { url: string };
}
export interface FolderLink extends BackendScope {
    folderId: string;
    /** Worker-local configuration, never accepted from a routed execution payload. */
    rootPath: string;
}
export interface ProvisionRequest extends BackendScope {
    folders: readonly PortableFolder[];
    workspace: { mode: 'root' } | { mode: 'worktree'; folderId: string; workspaceId: string; base: string };
}
export interface ProvisionedFolder {
    folderId: string;
    rootPath: string;
    path: string;
    source: 'linked' | 'managed';
    dirty: boolean;
}
export class ProvisionError extends Error {
    constructor(
        public readonly code: 'invalid' | 'unmapped' | 'busy' | 'conflict' | 'git_failed',
        message: string
    ) {
        super(message);
        this.name = 'ProvisionError';
    }
}

/** Maps shared clone failures (`CommandError` / classified reasons) into `ProvisionError`. */
export function toProvisionError(
    error: unknown,
    fallback = 'Git could not clone this repository on this machine'
): ProvisionError {
    if (error instanceof ProvisionError) return error;
    const details =
        error && typeof error === 'object' && 'details' in error
            ? ((error as { details?: GitErrorDetails }).details ?? undefined)
            : undefined;
    if (details?.reason === 'git_not_installed') {
        return new ProvisionError('git_failed', 'Install Git on this machine and try again');
    }
    if (details?.reason === 'ssh_host_key_failed') {
        return new ProvisionError(
            'git_failed',
            'SSH could not verify the Git server on this machine. Verify its host key for the account running Clowdy and try again.'
        );
    }
    if (details?.reason === 'git_auth_failed') {
        return new ProvisionError(
            'git_failed',
            'Git authentication failed on this machine. Configure Git credentials for the account running Clowdy and try again.'
        );
    }
    if (
        !(error instanceof CloneExecutionError) &&
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'conflict'
    ) {
        return new ProvisionError('conflict', error instanceof Error ? error.message : fallback);
    }
    return new ProvisionError('git_failed', fallback);
}
const key = (...ids: string[]) => createHash('sha256').update(JSON.stringify(ids)).digest('hex');
async function exists(path: string): Promise<boolean> {
    try {
        await lstat(path);
        return true;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
    }
}
function nonempty(value: string): void {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0'))
        throw new ProvisionError('invalid', 'A stable nonempty identifier is required');
}

function validateRequest(value: unknown): asserts value is ProvisionRequest {
    const request = value as ProvisionRequest | null;
    if (
        !request ||
        typeof request !== 'object' ||
        !Array.isArray(request.folders) ||
        !request.workspace ||
        !['root', 'worktree'].includes(request.workspace.mode)
    )
        throw new ProvisionError('invalid', 'Invalid workspace request');
    nonempty(request.backendId);
    nonempty(request.spaceId);
    for (const folder of request.folders) {
        if (
            !folder ||
            typeof folder !== 'object' ||
            (folder.git !== undefined && (!folder.git || typeof folder.git !== 'object'))
        )
            throw new ProvisionError('invalid', 'Invalid folder definition');
    }
}

/** Managed paths must never follow a replaced directory or checkout symlink. */
async function managedDirectory(path: string): Promise<void> {
    await mkdir(path, { recursive: true });
    if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== path)
        throw new ProvisionError('conflict', 'A managed directory was replaced');
}

/** One instance per worker. State lives only below this worker's dedicated managed directory. */
export class WorkspaceProvisioner {
    private root: string;
    constructor(
        managedRoot: string,
        private readonly links: readonly FolderLink[] = [],
        private readonly clone?: (cwd: string, url: string, destination: string) => Promise<void>,
        /** Keeps everything else out of a linked folder while it is cloned into; the answer lets it go. */
        private readonly reserve: (path: string) => () => void = () => () => undefined,
        private readonly isPublicGitHubRepository?: (repo: GitHubRepo) => Promise<boolean>
    ) {
        if (!isAbsolute(managedRoot)) throw new ProvisionError('invalid', 'Managed root must be absolute');
        this.root = resolve(managedRoot);
    }

    private async git(
        cwd: string,
        args: string[],
        failureMessage = 'Git could not prepare the workspace',
        {
            allowNoMatch = false,
            config = [],
            deadline,
        }: { allowNoMatch?: boolean; config?: string[]; deadline?: number } = {}
    ): Promise<string> {
        const base = inheritedEnv();
        const useAcceptNew = (args[0] === 'clone' || args[0] === 'fetch') && !base.GIT_SSH_COMMAND;
        const env = useAcceptNew
            ? await prepareSshEnv(base)
            : { ...base, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C' };
        const result = await runProgram('git', ['-c', 'core.hooksPath=', ...config, ...args], {
            cwd,
            env: {
                ...env,
                GIT_ALLOW_PROTOCOL: 'https:ssh',
                LC_ALL: 'C',
            },
            timeoutMs: deadline === undefined ? GIT_TIMEOUT_MS : Math.max(1, deadline - Date.now()),
            untilGone: true,
            stopSignal: 'SIGTERM',
        });
        // Do not expose remote URLs, credentials or Git's raw output in routed errors.
        if (result.error && !Bun.which('git', { PATH: env.PATH ?? '' }))
            throw new ProvisionError('git_failed', 'Install Git on this machine and try again');
        if (allowNoMatch && result.code === 1 && !result.stderr) return '';
        if (args[0] === 'clone' && result.code !== null && result.code !== 0) {
            if (/^Host key verification failed\./m.test(result.stderr))
                throw new ProvisionError(
                    'git_failed',
                    'SSH could not verify the Git server on this machine. Verify its host key for the account running Clowdy and try again.'
                );
            if (
                /^fatal: (?:could not read (?:Username|Password) for .*: terminal prompts disabled|Authentication failed for )/m.test(
                    result.stderr
                ) ||
                /^\S+: Permission denied \(publickey[),]/m.test(result.stderr)
            )
                throw new ProvisionError(
                    'git_failed',
                    'Git authentication failed on this machine. Configure Git credentials for the account running Clowdy and try again.'
                );
        }
        if (result.code !== 0 || result.error || result.timedOut)
            throw new ProvisionError('git_failed', failureMessage);
        return result.stdout.trimEnd();
    }

    private async cloneFolder(cwd: string, url: string, destination: string): Promise<void> {
        if (this.clone) return this.clone(cwd, url, destination);

        try {
            await cloneWithFallbacks({
                address: url,
                cwd,
                destination,
                environment: new WriteEnvironment(),
                network: disconnectedTransport(),
                timeoutMs: GIT_TIMEOUT_MS,
                signal: new AbortController().signal,
                fallbacks: this.isPublicGitHubRepository
                    ? { isPublicGitHubRepository: this.isPublicGitHubRepository }
                    : undefined,
            });
        } catch (error) {
            throw toProvisionError(error, 'Git could not clone this repository on this machine');
        }
    }

    private async locked<T>(id: string, action: () => Promise<T>): Promise<T> {
        const locks = join(this.root, 'locks');
        await managedDirectory(locks);
        const lock = join(locks, id);
        try {
            await mkdir(lock);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST')
                throw new ProvisionError('busy', 'Workspace provisioning is already running');
            throw error;
        }
        try {
            return await action();
        } finally {
            await rm(lock, { recursive: true });
        }
    }

    async prepare(request: ProvisionRequest): Promise<ProvisionedFolder[]> {
        validateRequest(request);
        await mkdir(this.root, { recursive: true });
        this.root = await realpath(this.root);
        nonempty(request.backendId);
        nonempty(request.spaceId);
        const ids = new Set<string>();
        for (const folder of request.folders) {
            nonempty(folder.id);
            if (ids.has(folder.id)) throw new ProvisionError('invalid', 'Duplicate folder identity');
            ids.add(folder.id);
            if (folder.git && !isRemoteGitUrl(folder.git.url))
                throw new ProvisionError('invalid', 'The Git URL must be an HTTPS or SSH remote without credentials');
        }
        if (request.workspace.mode === 'worktree') {
            nonempty(request.workspace.workspaceId);
            nonempty(request.workspace.base);
            if (!ids.has(request.workspace.folderId)) throw new ProvisionError('invalid', 'Unknown workspace folder');
        }
        const results: ProvisionedFolder[] = [];
        for (const folder of request.folders) {
            const id = key(request.backendId, request.spaceId, folder.id);
            results.push(await this.locked(id, () => this.folder(request, folder, id)));
        }
        return results;
    }

    private async folder(request: ProvisionRequest, folder: PortableFolder, id: string): Promise<ProvisionedFolder> {
        const links = this.links.filter(
            link =>
                link.backendId === request.backendId && link.spaceId === request.spaceId && link.folderId === folder.id
        );
        if (links.length > 1) throw new ProvisionError('conflict', 'Multiple roots are linked to this folder');
        let rootPath: string;
        const container = join(this.root, 'folders', id);
        if (links[0]) {
            if (!isAbsolute(links[0].rootPath)) throw new ProvisionError('invalid', 'Linked root must be absolute');
            rootPath = await realpath(links[0].rootPath);
            if (!(await lstat(rootPath)).isDirectory())
                throw new ProvisionError('invalid', 'Linked root is not a folder');
            // A folder of the Space that has no files here yet is an empty one.
            if (folder.git && hasOnlyJunk(await readdir(rootPath))) {
                const release = this.reserve(rootPath);
                try {
                    const { url } = folder.git;
                    // Another clone may have ended between the look and the claim.
                    if (hasOnlyJunk(await readdir(rootPath)))
                        await cloneThrough(rootPath, destination => this.cloneFolder(rootPath, url, destination));
                } finally {
                    release();
                }
            }
        } else {
            if (!folder.git) throw new ProvisionError('unmapped', 'This folder needs an explicit machine mapping');
            await managedDirectory(join(this.root, 'folders'));
            await managedDirectory(container);
            rootPath = join(container, 'repository');
            const marker = join(container, 'source.json');
            if (await exists(rootPath)) {
                await managedDirectory(rootPath);
                if (!(await exists(marker)) || (await readFile(marker, 'utf8')) !== JSON.stringify(folder.git))
                    throw new ProvisionError('conflict', 'The managed checkout has another or unknown source');
            } else {
                // Git owns only this fresh destination; no existing checkout is ever cleaned or reset.
                try {
                    await this.cloneFolder(container, folder.git.url, rootPath);
                } catch (error) {
                    await rm(rootPath, { recursive: true, force: true });
                    throw error;
                }
                await writeFile(marker, JSON.stringify(folder.git));
            }
        }
        if (folder.git) {
            const top = await this.git(
                rootPath,
                ['rev-parse', '--show-toplevel'],
                'Linked folder is not a Git repository'
            );
            if ((await realpath(top)) !== (await realpath(rootPath)))
                throw new ProvisionError('conflict', 'The linked path must be a repository root');
        }
        let path = rootPath;
        const choice = request.workspace;
        if (choice.mode === 'worktree' && choice.folderId === folder.id) {
            if (!folder.git) throw new ProvisionError('invalid', 'A worktree requires a Git folder');
            const workspaceKey = key(request.backendId, request.spaceId, folder.id, choice.workspaceId);
            path = join(this.root, 'worktrees', workspaceKey);
            const branch = `clowdy/${workspaceKey}`;
            const listed = await this.git(rootPath, ['worktree', 'list', '--porcelain', '-z']);
            const registered = listed.split('\0\0').some(entry => {
                const lines = entry.split('\0');
                return lines.includes(`worktree ${path}`) && lines.includes(`branch refs/heads/${branch}`);
            });
            if (await exists(path)) {
                await managedDirectory(path);
                if (!registered) throw new ProvisionError('conflict', 'The workspace path is already occupied');
            } else {
                if (registered) throw new ProvisionError('conflict', 'The registered worktree is missing');
                // Accept a branch or remote branch, never an option or an ambiguous tag.
                await this.git(rootPath, ['check-ref-format', '--branch', choice.base], 'Invalid base branch name');
                const local = `refs/heads/${choice.base}`;
                const remote = `refs/remotes/${choice.base}`;
                const readRef = async (ref: string): Promise<string | undefined> => {
                    const output = await this.git(
                        rootPath,
                        ['for-each-ref', '--format=%(refname)%00%(objectname)', ref],
                        'Git could not resolve the base branch'
                    );
                    return output
                        .split('\n')
                        .find(line => line.startsWith(`${ref}\0`))
                        ?.split('\0')[1];
                };
                let commit = await readRef(local);
                if (!commit) {
                    const slash = choice.base.indexOf('/');
                    if (slash < 1) throw new ProvisionError('invalid', 'The base branch is unavailable');
                    const remoteName = choice.base.slice(0, slash);
                    const branchName = choice.base.slice(slash + 1);
                    await this.git(
                        rootPath,
                        ['fetch', '--no-tags', '--', remoteName, `+refs/heads/${branchName}:${remote}`],
                        'Git could not fetch the base branch'
                    );
                    commit = await readRef(remote);
                }
                if (!commit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit))
                    throw new ProvisionError('invalid', 'The base branch is unavailable');
                await managedDirectory(join(this.root, 'worktrees'));
                await this.git(
                    rootPath,
                    ['worktree', 'add', '-b', branch, '--', path, commit],
                    'Git could not create the workspace worktree'
                );
            }
        }
        const dirty = folder.git
            ? Boolean(
                  await this.git(
                      path,
                      ['status', '--porcelain', '--untracked-files=normal'],
                      'Git could not read repository status'
                  )
              )
            : false;
        return { folderId: folder.id, rootPath, path, source: links.length ? 'linked' : 'managed', dirty };
    }
}
