import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { BACKEND_PROTOCOL_VERSION, type Project } from '@clowdy/protocol';

import { type ActorContext, getChatOwner } from '../../actor';
import { getChat } from '../../db/chats';
import { resolvePlace } from '../../domain/places';
import { requireProject } from '../../domain/projects';
import { reserveClone } from '../../domain/workspaces';
import { isGitHubComRemote, parseRemote } from '../../git/githubRemote';
import { GitHubGitTransport } from '../../github/gitTransport';
import { inheritedEnv } from '../../process/env';
import { WorkspaceProvisioner } from '../../workspace-provisioning';
import { BackendError } from '../errors';
import { checkTeamPush, runTeamGit } from '../githubOperations';
import { withSpaceProvisionLock } from './spaceEnsure';

import type { Services } from '../../commands';
import type { NativeWorktreeRemovalOrigin } from '../../domain/worktreeRemovalJournal';
import type { EphemeralGitScope } from '../githubChannel';
import type { OrganizationGitHub } from './organizationGitHub';
import type { WorkerStore } from './store';

interface ActiveOriginDelete {
    backendId: string;
    machineId: string;
    spaceId: string;
    folderId: string;
    localFolderId: string;
    projectId: string;
    repository: string;
    actorUserId?: string;
    operationId: string;
    journalId: string;
    fingerprint: string;
    origin: NativeWorktreeRemovalOrigin;
    beforeEffect: () => void;
    consumed: boolean;
}

function safeRealpath(path: string): string | null {
    try {
        return realpathSync(path);
    } catch {
        return null;
    }
}

/** Coordinates live Team GitHub `delete_branch` leases with an executing native `workspace.remove`. */
export class WorkerOriginRendezvous {
    private readonly active = new Map<string, ActiveOriginDelete>();

    constructor(private readonly worker: WorkerStore) {}

    async deleteOriginBranch(input: {
        actor: ActorContext;
        project: Project;
        folderId: string;
        record: { operationId: string; journalId: string; fingerprint: string; path: string };
        origin: NativeWorktreeRemovalOrigin;
        beforeEffect: () => void;
    }): Promise<'deleted' | 'unavailable'> {
        const parsed = isGitHubComRemote(input.origin.url) ? parseRemote(input.origin.url) : null;
        const link = this.worker.linkOf(input.project.id);
        const membership = link?.membership;
        if (!parsed || !link || !membership) return 'unavailable';
        const folder = input.project.folders.find(f => f.id === input.folderId);
        if (!folder) return 'unavailable';
        const realFolder = safeRealpath(folder.path);
        const mapped = realFolder
            ? this.worker
                  .folderLinks(membership.backendId, link.spaceId)
                  .find(f => safeRealpath(f.rootPath) === realFolder)
            : undefined;
        if (!mapped) return 'unavailable';
        const entry: ActiveOriginDelete = {
            backendId: membership.backendId,
            machineId: membership.machineId,
            spaceId: link.spaceId,
            folderId: mapped.folderId,
            localFolderId: folder.id,
            projectId: input.project.id,
            repository: `${parsed.owner}/${parsed.name}`.toLowerCase(),
            ...(!input.actor.owner && input.actor.userId && { actorUserId: input.actor.userId }),
            operationId: input.record.operationId,
            journalId: input.record.journalId,
            fingerprint: input.record.fingerprint,
            origin: input.origin,
            beforeEffect: input.beforeEffect,
            consumed: false,
        };
        this.active.set(input.record.operationId, entry);
        try {
            const response = await fetch(`${membership.url}/v1/worker/github/delete-origin`, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${membership.token}`,
                    'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                    'content-type': 'application/json',
                },
                body: JSON.stringify({
                    spaceId: entry.spaceId,
                    folderId: entry.folderId,
                    repository: entry.repository,
                    operationId: entry.operationId,
                    journalId: entry.journalId,
                    fingerprint: entry.fingerprint,
                    ...(entry.actorUserId && { actorUserId: entry.actorUserId }),
                    origin: entry.origin,
                }),
                signal: AbortSignal.timeout(150_000),
                redirect: 'manual',
                ...(membership.ca && { tls: { ca: membership.ca } }),
            });
            if (response.status === 404) return 'unavailable';
            if (!response.ok) {
                const payload = (await response.json().catch(() => ({}))) as { message?: string };
                throw new Error(payload.message ?? `Team origin deletion failed (${response.status})`);
            }
            return 'deleted';
        } finally {
            if (this.active.get(input.record.operationId) === entry) {
                this.active.delete(input.record.operationId);
            }
        }
    }

    resolve(scope: EphemeralGitScope): {
        cwd: string;
        projectId: string;
        folderId: string;
        beforeEffect: () => void;
    } {
        const removal = scope.removal;
        const entry = removal && this.active.get(removal.operationId);
        if (
            !entry ||
            !removal ||
            entry.consumed ||
            scope.operation !== 'delete_branch' ||
            scope.backendId !== entry.backendId ||
            scope.machineId !== entry.machineId ||
            scope.spaceId !== entry.spaceId ||
            scope.folderId !== entry.folderId ||
            scope.repository.toLowerCase() !== entry.repository ||
            (entry.actorUserId && scope.actorUserId !== entry.actorUserId) ||
            removal.journalId !== entry.journalId ||
            removal.fingerprint !== entry.fingerprint ||
            removal.origin.branch !== entry.origin.branch ||
            removal.origin.commit !== entry.origin.commit ||
            removal.origin.url !== entry.origin.url
        )
            throw new BackendError('forbidden');
        const link = this.worker.linkOf(entry.projectId);
        const mapped = this.worker.folderLinks(entry.backendId, entry.spaceId).find(f => f.folderId === entry.folderId);
        if (!link || link.membership.backendId !== entry.backendId || !mapped) throw new BackendError('forbidden');
        const cwd = realpathSync(mapped.rootPath);
        return {
            cwd,
            projectId: entry.projectId,
            folderId: entry.localFolderId,
            beforeEffect: () => {
                if (this.active.get(entry.operationId) !== entry || entry.consumed) throw new BackendError('forbidden');
                entry.consumed = true;
                entry.beforeEffect();
            },
        };
    }
}

/** Socket authority is checked by BackendWorker; paths come exclusively from owner mappings and native chats. */
export function workerGitResolver(
    services: Services,
    worker: WorkerStore,
    credentialDirectory: string,
    execute = runTeamGit,
    managedRoot = join(credentialDirectory, 'managed'),
    originRendezvous?: WorkerOriginRendezvous,
    organization?: Pick<OrganizationGitHub, 'resolve'>
) {
    return async (scope: EphemeralGitScope) => {
        if (scope.request !== undefined) {
            if (!organization) throw new BackendError('forbidden');
            return organization.resolve(scope);
        }
        if (scope.operation === 'delete_branch') {
            if (!originRendezvous) throw new BackendError('forbidden');
            originRendezvous.resolve(scope);
            return async (token: string, signal: AbortSignal) => {
                signal.throwIfAborted();
                const mapping = originRendezvous.resolve(scope);
                const project = requireProject(services.store, mapping.projectId);
                const place = resolvePlace(services.store, project, mapping.folderId);
                await services.gitSwitch.withConfirmedOriginBranch(project, place, scope.removal!.origin, validate =>
                    execute({
                        repository: scope.repository,
                        operation: 'delete_branch',
                        token,
                        mapping: {
                            cwd: mapping.cwd,
                            deleteOrigin: scope.removal!.origin,
                            validate: async () => {
                                await validate();
                                if (originRendezvous.resolve(scope).cwd !== mapping.cwd)
                                    throw new BackendError('forbidden');
                            },
                            beforeEffect: mapping.beforeEffect,
                        },
                        credentialDirectory,
                        signal,
                    })
                );
            };
        }
        if (scope.initial) {
            if (scope.initial !== true || scope.operation !== 'fetch') throw new BackendError('forbidden');
            const mappedInitial = () => {
                const membership = worker.membership(scope.backendId);
                const roots = worker
                    .folderLinks(scope.backendId, scope.spaceId)
                    .filter(link => link.folderId === scope.folderId);
                if (!membership || membership.machineId !== scope.machineId || roots.length !== 1)
                    throw new BackendError('forbidden');
                return realpathSync(roots[0].rootPath);
            };
            const cwd = mappedInitial();
            return async (token: string, signal: AbortSignal) => {
                signal.throwIfAborted();
                if (mappedInitial() !== cwd) throw new BackendError('forbidden');
                await execute({
                    repository: scope.repository,
                    operation: 'fetch',
                    token,
                    mapping: { cwd, ...(scope.ref && { ref: scope.ref }) },
                    credentialDirectory,
                    signal,
                });
            };
        }
        const mapped = () => {
            const pinned = scope as EphemeralGitScope & { chatId: string; folderId: string };
            const membership = worker.membership(scope.backendId);
            const projectId = worker.projectOf(scope.backendId, scope.spaceId);
            if (!membership || membership.machineId !== scope.machineId || !projectId)
                throw new BackendError('forbidden');
            const project = requireProject(services.store, projectId);
            const chat = getChat(services.store.db, pinned.chatId);
            if (!chat || chat.projectId !== project.id || !chat.folderId) throw new BackendError('forbidden');
            const chatOwner = getChatOwner(services.store.db, chat.id);
            if (chatOwner) {
                if (chatOwner.backendId !== scope.backendId || chatOwner.userId !== scope.actorUserId) {
                    throw new BackendError('forbidden');
                }
            } else if (scope.actorOwner !== true) {
                throw new BackendError('forbidden');
            }
            const root = worker
                .folderLinks(scope.backendId, scope.spaceId)
                .find(item => item.folderId === pinned.folderId);
            const localFolder = project.folders.find(item => item.id === chat.folderId);
            if (!root || !localFolder || realpathSync(root.rootPath) !== realpathSync(localFolder.path))
                throw new BackendError('forbidden');
            const place = resolvePlace(services.store, project, localFolder.id, chat.workspace?.id);
            if (scope.operation === 'push' && !chat.workspace?.branch) throw new BackendError('forbidden');
            return { cwd: place.path, expectedBranch: chat.workspace?.branch };
        };
        if (scope.operation === 'clone') {
            const pinned = scope as EphemeralGitScope & { chatId: string; folderId: string };
            const membership = worker.membership(scope.backendId);
            if (!membership || membership.machineId !== scope.machineId || !pinned.chatId || !pinned.folderId)
                throw new BackendError('forbidden');
            return async (token: string, signal: AbortSignal) =>
                withSpaceProvisionLock(scope.backendId, scope.machineId, scope.spaceId, async () => {
                    signal.throwIfAborted();
                    if (worker.membership(scope.backendId)?.machineId !== scope.machineId)
                        throw new BackendError('forbidden');
                    const prepared = await new WorkspaceProvisioner(
                        managedRoot,
                        worker.folderLinks(scope.backendId, scope.spaceId),
                        async (cwd, url, destination) => {
                            if (url !== `https://github.com/${scope.repository}.git`)
                                throw new BackendError('forbidden');
                            await execute({
                                repository: scope.repository,
                                operation: 'clone',
                                token,
                                mapping: { cwd, cloneDestination: destination },
                                credentialDirectory,
                                signal,
                            });
                        },
                        path => reserveClone(services.store, path)
                    ).prepare({
                        backendId: scope.backendId,
                        spaceId: scope.spaceId,
                        folders: [{ id: pinned.folderId, git: { url: `https://github.com/${scope.repository}.git` } }],
                        workspace: { mode: 'root' },
                    });
                    if (worker.membership(scope.backendId)?.machineId !== scope.machineId)
                        throw new BackendError('forbidden');
                    const denied = async (): Promise<never> => {
                        throw new BackendError('forbidden');
                    };
                    const check = new GitHubGitTransport({
                        directory: credentialDirectory,
                        tokens: { withAccountToken: denied, withRepositoryToken: denied, checkRepository: denied },
                    });
                    const route = await check.route(
                        { cwd: prepared[0].rootPath, remote: 'origin' },
                        inheritedEnv(),
                        false
                    );
                    if (!route || `${route.owner}/${route.name}`.toLowerCase() !== scope.repository.toLowerCase())
                        throw new BackendError('forbidden');
                    signal.throwIfAborted();
                    worker.mapFolder(scope.backendId, scope.spaceId, pinned.folderId, prepared[0].rootPath);
                });
        }
        const initial = mapped();
        if (scope.operation === 'push') await checkTeamPush(initial.cwd, initial.expectedBranch!);
        return async (token: string, signal: AbortSignal) => {
            const mapping = mapped();
            if (mapping.cwd !== initial.cwd || mapping.expectedBranch !== initial.expectedBranch)
                throw new BackendError('forbidden');
            let pushBranch: string | undefined;
            if (scope.operation === 'push') {
                pushBranch = await checkTeamPush(mapping.cwd, mapping.expectedBranch!);
            }
            if (mapped().cwd !== mapping.cwd) throw new BackendError('forbidden');
            await execute({
                repository: scope.repository,
                operation: scope.operation,
                token,
                mapping: { ...mapping, pushBranch },
                credentialDirectory,
                signal,
            });
        };
    };
}
