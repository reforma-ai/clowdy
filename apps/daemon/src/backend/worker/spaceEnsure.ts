import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { type BackendSpaceEnsureResult, type Project } from '@clowdy/protocol';

import { LOCAL_OWNER_ACTOR } from '../../actor';
import { executeCommandAsync, type Services } from '../../commands';
import { getProject } from '../../db/projects';
import { requireProject } from '../../domain/projects';
import { isGitHubComRemote, parseRemote } from '../../git/githubRemote';
import { GitHubGitTransport } from '../../github/gitTransport';
import { GitHubRepositoryModes } from '../../github/repositoryModes';
import { inheritedEnv } from '../../process/env';
import { runProgram } from '../../process/run';
import { ProvisionError, WorkspaceProvisioner } from '../../workspace-provisioning';

import type { WorkerMembership, WorkerStore } from './store';

export interface SpaceEnsureFolder {
    id: string;
    name: string;
    git: { url: string } | null;
}

export interface SpaceEnsurePayload {
    spaceId: string;
    spaceName: string;
    folders: SpaceEnsureFolder[];
    gitIdentities?: Record<string, 'team' | 'personal'>;
    owner?: boolean;
}

const realpath = (path: string) => {
    try {
        return realpathSync(path);
    } catch {
        return path;
    }
};

const spaceProvisionLocks = new Map<string, Promise<unknown>>();

/**
 * Serializes Space provisioning and Team GitHub App clone operations per `(backendId, machineId, spaceId)` so
 * concurrent ensures never collide with `ProvisionError('busy')` or reuse another caller's `owner`/`gitIdentities`.
 */
export async function withSpaceProvisionLock<T>(
    backendId: string,
    machineId: string,
    spaceId: string,
    work: () => Promise<T>
): Promise<T> {
    const key = `${backendId}\0${machineId}\0${spaceId}`;
    const previous = spaceProvisionLocks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    spaceProvisionLocks.set(key, next);
    try {
        return await next;
    } finally {
        if (spaceProvisionLocks.get(key) === next) spaceProvisionLocks.delete(key);
    }
}

/**
 * Provision every folder of a Space on this worker machine and return the linked native project ID,
 * serialized per `(backendId, machineId, spaceId)` and idempotent on `project_links`.
 */
export class WorkerSpaceEnsurer {
    private readonly appTransport: GitHubGitTransport;

    constructor(
        private readonly services: Services,
        private readonly worker: WorkerStore,
        private readonly managedRoot: string
    ) {
        this.appTransport = new GitHubGitTransport({
            modes: { read: () => 'app', write: () => {} },
            tokens: {
                withRepositoryToken: (owner, repo, action) =>
                    this.services.githubApp.withRepositoryToken(owner, repo, action),
                withAccountToken: action => this.services.githubApp.withAccountToken(action),
                checkRepository: (owner, repo) => this.services.githubApp.checkRepository(owner, repo),
            },
            directory: join(this.managedRoot, 'github-git'),
        });
    }

    ensure(membership: WorkerMembership, payload: SpaceEnsurePayload): Promise<BackendSpaceEnsureResult> {
        return withSpaceProvisionLock(membership.backendId, membership.machineId, payload.spaceId, () =>
            this.run(membership, payload)
        );
    }

    private async run(membership: WorkerMembership, payload: SpaceEnsurePayload): Promise<BackendSpaceEnsureResult> {
        const { backendId } = membership;
        const { spaceId } = payload;

        const appClone = async (cwd: string, url: string, destination: string): Promise<void> => {
            const expectedRepo = isGitHubComRemote(url) ? parseRemote(url) : undefined;
            if (!expectedRepo) {
                throw new ProvisionError('git_failed', 'Git could not clone this repository on this machine');
            }
            const canonicalUrl = `https://github.com/${expectedRepo.owner}/${expectedRepo.name}.git`;
            const resolvedRoute = await this.appTransport.route({ cwd, address: url }, inheritedEnv());
            if (
                !resolvedRoute ||
                resolvedRoute.owner.toLowerCase() !== expectedRepo.owner.toLowerCase() ||
                resolvedRoute.name.toLowerCase() !== expectedRepo.name.toLowerCase()
            ) {
                throw new ProvisionError('conflict', 'Git configuration rewrites this repository address');
            }
            return this.appTransport.run(
                { cwd, address: canonicalUrl },
                'read',
                inheritedEnv(),
                async (config, env, remote) => {
                    if (remote !== canonicalUrl) {
                        throw new ProvisionError('conflict', 'Git configuration rewrites this repository address');
                    }
                    const cloned = await runProgram(
                        'git',
                        [
                            '-c',
                            'core.hooksPath=',
                            ...config,
                            'clone',
                            '--no-recurse-submodules',
                            '--',
                            remote,
                            destination,
                        ],
                        { cwd, env, timeoutMs: 120_000, untilGone: true, stopSignal: 'SIGTERM' }
                    );
                    if (cloned.code !== 0 || cloned.error || cloned.timedOut) {
                        throw new ProvisionError('git_failed', 'Git could not clone this repository on this machine');
                    }
                    if (remote !== url) {
                        const restored = await runProgram(
                            'git',
                            [
                                '-c',
                                'core.hooksPath=',
                                'config',
                                '--local',
                                '--replace-all',
                                '--',
                                'remote.origin.url',
                                url,
                            ],
                            {
                                cwd: destination,
                                env: inheritedEnv(),
                                timeoutMs: 30_000,
                                untilGone: true,
                                stopSignal: 'SIGTERM',
                            }
                        );
                        if (restored.code !== 0 || restored.error || restored.timedOut) {
                            throw new ProvisionError(
                                'git_failed',
                                'Git could not clone this repository on this machine'
                            );
                        }
                    }
                }
            );
        };

        const modes = new GitHubRepositoryModes(this.services.store.db);
        const prepared = [];
        for (const folder of payload.folders) {
            const githubRepo =
                folder.git && isGitHubComRemote(folder.git.url) ? parseRemote(folder.git.url) : undefined;
            const preferApp =
                payload.owner === true &&
                payload.gitIdentities?.[folder.id] !== 'team' &&
                githubRepo !== undefined &&
                modes.read(githubRepo.owner, githubRepo.name) === 'app';
            const denyClone =
                payload.gitIdentities?.[folder.id] === 'team'
                    ? async () => {
                          throw new Error('Team repository must be provisioned through scoped Git access');
                      }
                    : payload.owner !== true
                      ? async () => {
                            throw new Error('Only the machine owner can clone unmapped folders with personal Git');
                        }
                      : preferApp
                        ? appClone
                        : undefined;
            const prepareFolder = (clone?: (cwd: string, url: string, destination: string) => Promise<void>) =>
                new WorkspaceProvisioner(this.managedRoot, this.worker.folderLinks(backendId, spaceId), clone).prepare({
                    backendId,
                    spaceId,
                    folders: [{ id: folder.id, ...(folder.git && { git: folder.git }) }],
                    workspace: { mode: 'root' },
                });
            try {
                prepared.push(...(await prepareFolder(denyClone)));
            } catch (error) {
                const canFallbackToApp =
                    !denyClone &&
                    payload.owner === true &&
                    githubRepo !== undefined &&
                    error instanceof ProvisionError &&
                    error.code === 'git_failed' &&
                    error.message !== 'Install Git on this machine and try again';
                if (!canFallbackToApp) throw error;
                const access = await this.services.githubApp
                    .checkRepository(githubRepo.owner, githubRepo.name)
                    .catch(() => undefined);
                if (access?.state !== 'granted') throw error;
                prepared.push(...(await prepareFolder(appClone)));
            }
        }

        const existingLinks = new Map(
            this.worker.folderLinks(backendId, spaceId).map(link => [link.folderId, realpath(link.rootPath)])
        );
        for (const item of prepared) {
            const resolved = realpath(item.rootPath);
            if (existingLinks.get(item.folderId) !== resolved) {
                this.worker.mapFolder(backendId, spaceId, item.folderId, resolved);
            }
        }

        const rootPaths =
            prepared.length > 0
                ? prepared.map(item => item.rootPath)
                : (() => {
                      const fallback = join(this.managedRoot, 'spaces', backendId, spaceId);
                      mkdirSync(fallback, { recursive: true });
                      return [realpath(fallback)];
                  })();

        const linkedProjectId = this.worker.projectOf(backendId, spaceId);
        let project = linkedProjectId ? getProject(this.services.store.db, linkedProjectId) : undefined;

        if (!project) {
            const result = await executeCommandAsync(
                this.services,
                {
                    requestId: crypto.randomUUID(),
                    type: 'project.add',
                    name: payload.spaceName || 'Space',
                    folders: rootPaths,
                },
                LOCAL_OWNER_ACTOR
            );
            if (!result.ok) throw new Error(result.error.message);
            project = (result.data as { project: Project }).project;
            this.worker.link(project.id, backendId, spaceId);
        } else {
            const known = new Set(project.folders.map(folder => realpath(folder.path)));
            const missing = rootPaths.filter(root => !known.has(realpath(root)));
            if (missing.length > 0) {
                const updated = await executeCommandAsync(
                    this.services,
                    {
                        requestId: crypto.randomUUID(),
                        type: 'project.update',
                        projectId: project.id,
                        folders: [
                            ...project.folders.map(folder => ({ id: folder.id })),
                            ...missing.map(path => ({ path })),
                        ],
                    },
                    LOCAL_OWNER_ACTOR
                );
                if (!updated.ok) throw new Error(updated.error.message);
            }
            project = requireProject(this.services.store, project.id);
        }

        const resolvedFolders: BackendSpaceEnsureResult['folders'] = [];
        for (const source of payload.folders) {
            const match = prepared.find(item => item.folderId === source.id);
            const localFolder =
                match && project.folders.find(folder => realpath(folder.path) === realpath(match.rootPath));
            if (localFolder) {
                resolvedFolders.push({ id: localFolder.id, backendFolderId: source.id, name: source.name });
            }
        }

        return { projectId: project.id, folders: resolvedFolders };
    }
}
