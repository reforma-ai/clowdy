import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { type BackendSpaceEnsureResult, type Project } from '@clowdy/protocol';

import { LOCAL_OWNER_ACTOR } from '../../actor';
import { executeCommandAsync, type Services } from '../../commands';
import { getProject, getProjectByFolders } from '../../db/projects';
import { requireProject } from '../../domain/projects';
import { reserveClone } from '../../domain/workspaces';
import { CommandError, conflict } from '../../errors';
import { isGitHubComRemote, parseRemote } from '../../git/githubRemote';
import { GitHubApi, LOGIN, REPOSITORY_NAME } from '../../github/api';
import { GitHubGitTransport } from '../../github/gitTransport';
import { GitHubRepositoryModes } from '../../github/repositoryModes';
import { inheritedEnv } from '../../process/env';
import { runProgram } from '../../process/run';
import { ProvisionError, WorkspaceProvisioner } from '../../workspace-provisioning';
import { isEmptyFolder } from './folderSetup';

import type { GitHubRepo } from '@clowdy/protocol';
import type { WorkerSpaceFolders } from './spaceFolders';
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

/** Materializes approved roots and moves folders by native ID. Caller holds the Space lock. */
export async function materializeSpaceProject(
    services: Services,
    worker: WorkerStore,
    backendId: string,
    spaceId: string,
    spaceName: string,
    rootPaths: string[],
    relocated: ReadonlyMap<string, string> = new Map()
): Promise<Project> {
    const linkedProjectId = worker.projectOf(backendId, spaceId);
    let project = linkedProjectId ? getProject(services.store.db, linkedProjectId) : undefined;

    if (!project) {
        if (linkedProjectId) worker.unlink(linkedProjectId);
        const existing = getProjectByFolders(services.store.db, rootPaths);
        const otherLink = existing && worker.linkOf(existing.id);
        if (
            existing?.personal ||
            (otherLink && (otherLink.membership.backendId !== backendId || otherLink.spaceId !== spaceId))
        ) {
            throw conflict('These folders already belong to another linked Space');
        }
        const result = await executeCommandAsync(
            services,
            {
                requestId: crypto.randomUUID(),
                type: 'project.add',
                name: spaceName || 'Space',
                folders: rootPaths,
            },
            LOCAL_OWNER_ACTOR
        );
        if (!result.ok) throw new CommandError(result.error.code, result.error.message);
        project = (result.data as { project: Project }).project;
        if (project.personal || !worker.assignProject(project.id, backendId, spaceId)) {
            throw conflict('These folders already belong to another linked Space');
        }
    } else {
        const entries = project.folders.map(folder => {
            const path = relocated.get(folder.id);
            return { id: folder.id, ...(path && { path }) };
        });
        const known = new Set(project.folders.map(folder => relocated.get(folder.id) ?? realpath(folder.path)));
        const missing = rootPaths.filter(root => !known.has(realpath(root)));
        if (missing.length > 0 || entries.some(entry => entry.path)) {
            const updated = await executeCommandAsync(
                services,
                {
                    requestId: crypto.randomUUID(),
                    type: 'project.update',
                    projectId: project.id,
                    expectedFolders: project.folders.map(({ id, path }) => ({ id, path })),
                    folders: [...entries, ...missing.map(path => ({ path }))],
                },
                LOCAL_OWNER_ACTOR
            );
            if (!updated.ok) throw new CommandError(updated.error.code, updated.error.message);
        }
        project = requireProject(services.store, project.id);
    }

    return project;
}

/**
 * Provision every folder of a Space on this worker machine and return the linked native project ID,
 * serialized per `(backendId, machineId, spaceId)` and idempotent on `project_links`.
 */
export class WorkerSpaceEnsurer {
    private readonly githubApi: GitHubApi;
    private readonly appTransport: GitHubGitTransport;

    constructor(
        private readonly services: Services,
        private readonly worker: WorkerStore,
        private readonly managedRoot: string,
        private readonly folders: Pick<WorkerSpaceFolders, 'placeForRun'>
    ) {
        this.githubApi = new GitHubApi({ tokens: services.githubApp, timeoutMs: 5_000 });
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

    private async isPublicGitHubRepository({ owner, name }: GitHubRepo): Promise<boolean> {
        if (!LOGIN.test(owner) || !REPOSITORY_NAME.test(name)) return false;

        const response = await this.githubApi
            .anonymous(call => call('GET', `/repos/${owner}/${name}`))
            .catch(() => undefined);
        const repository = response?.body as { visibility?: unknown } | undefined;
        return response?.status === 200 && repository?.visibility === 'public';
    }

    async ensure(membership: WorkerMembership, payload: SpaceEnsurePayload): Promise<BackendSpaceEnsureResult> {
        const { spaceId, spaceName, gitIdentities } = payload;
        // Only the owner's runs go into the owner's checkouts. A team repository is cloned through scoped access before this.
        const own = payload.owner
            ? payload.folders.filter(folder => folder.git && gitIdentities?.[folder.id] !== 'team')
            : [];
        if (own.length > 0) {
            await this.folders.placeForRun({ backendId: membership.backendId, spaceId, spaceName, folders: own });
        }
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
                new WorkspaceProvisioner(
                    this.managedRoot,
                    // An empty folder made for one without a repository says nothing of where its files are.
                    this.worker
                        .folderLinks(backendId, spaceId)
                        .filter(link => link.origin !== 'placed' || folder.git || !isEmptyFolder(link.rootPath)),
                    clone,
                    path => reserveClone(this.services.store, path),
                    repo => this.isPublicGitHubRepository(repo)
                ).prepare({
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

        const project = await materializeSpaceProject(
            this.services,
            this.worker,
            backendId,
            spaceId,
            payload.spaceName,
            rootPaths
        );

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
