import { realpathSync } from 'node:fs';
import { join } from 'node:path';

import { getChatOwner } from '../../actor';
import { getChat } from '../../db/chats';
import { requireChat } from '../../domain/chats';
import { resolvePlace } from '../../domain/places';
import { requireProject } from '../../domain/projects';
import { GitHubGitTransport } from '../../github/gitTransport';
import { inheritedEnv } from '../../process/env';
import { WorkspaceProvisioner } from '../../workspace-provisioning';
import { checkTeamPush, runTeamGit } from '../githubOperations';
import { BackendError } from '../store';

import type { Services } from '../../commands';
import type { EphemeralGitScope } from '../githubChannel';
import type { WorkerRemovalOrigins } from './removalOrigins';
import type { WorkerStore } from './store';

/** Socket authority is checked by BackendWorker; paths come exclusively from owner mappings and linked local chats. */
export function workerGitResolver(
    services: Services,
    worker: WorkerStore,
    credentialDirectory: string,
    execute = runTeamGit,
    managedRoot = join(credentialDirectory, 'managed'),
    removalOrigins?: WorkerRemovalOrigins
) {
    return async (scope: EphemeralGitScope) => {
        if (scope.operation === 'delete_branch') {
            if (!removalOrigins) throw new BackendError('forbidden');
            removalOrigins.resolve(scope);
            return async (token: string, signal: AbortSignal) => {
                signal.throwIfAborted();
                const mapping = removalOrigins.resolve(scope);
                const ids = removalOrigins.place(scope);
                const project = requireProject(services.store, ids.projectId);
                const place = resolvePlace(services.store, project, ids.folderId);
                await services.gitSwitch.withConfirmedOriginBranch(project, place, scope.removal!.origin, validate =>
                    execute({
                        repository: scope.repository,
                        operation: 'delete_branch',
                        token,
                        mapping: {
                            ...mapping,
                            validate: async () => {
                                await validate();
                                if (removalOrigins.resolve(scope).cwd !== mapping.cwd)
                                    throw new BackendError('forbidden');
                            },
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
                    mapping: { cwd },
                    credentialDirectory,
                    signal,
                });
            };
        }
        const mapped = () => {
            const pinned = scope as EphemeralGitScope & { chatId: string; folderId: string };
            if (scope.operation === 'clone')
                throw new BackendError('forbidden', 'Team clone provisioning is unavailable');
            const membership = worker.membership(scope.backendId);
            const link = worker.chatLink(scope.backendId, pinned.chatId);
            const projectId = worker.projectOf(scope.backendId, scope.spaceId);
            if (!membership || membership.machineId !== scope.machineId || !projectId)
                throw new BackendError('forbidden');
            if (link && link.projectId !== projectId) throw new BackendError('forbidden');
            const project = requireProject(services.store, projectId);
            const localChatId = link?.localChatId ?? pinned.chatId;
            const chat = link ? requireChat(services.store, localChatId) : getChat(services.store.db, localChatId);
            if (!chat || chat.projectId !== project.id || !chat.folderId) throw new BackendError('forbidden');
            if (!link) {
                const chatOwner = getChatOwner(services.store.db, chat.id);
                if (chatOwner && (chatOwner.backendId !== scope.backendId || chatOwner.userId !== scope.actorUserId)) {
                    throw new BackendError('forbidden');
                }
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
            return async (token: string, signal: AbortSignal) => {
                if (worker.membership(scope.backendId)?.machineId !== scope.machineId)
                    throw new BackendError('forbidden');
                const prepared = await new WorkspaceProvisioner(
                    managedRoot,
                    worker.folderLinks(scope.backendId, scope.spaceId),
                    async (cwd, url, destination) => {
                        if (url !== `https://github.com/${scope.repository}.git`) throw new BackendError('forbidden');
                        await execute({
                            repository: scope.repository,
                            operation: 'clone',
                            token,
                            mapping: { cwd, cloneDestination: destination },
                            credentialDirectory,
                            signal,
                        });
                    }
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
                const route = await check.route({ cwd: prepared[0].rootPath, remote: 'origin' }, inheritedEnv(), false);
                if (!route || `${route.owner}/${route.name}`.toLowerCase() !== scope.repository.toLowerCase())
                    throw new BackendError('forbidden');
                signal.throwIfAborted();
                worker.mapFolder(scope.backendId, scope.spaceId, pinned.folderId, prepared[0].rootPath);
            };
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
