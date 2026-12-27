import { workerStoreFor } from '../backend/client';
import {
    addProject,
    assertExpectedFolders,
    deleteProject,
    reorderProjects,
    requireProject,
    updateProject,
    updateProjectFolder,
} from '../domain/projects';
import { assertProjectChatsAvailable, assertWorkspaceAvailable } from '../domain/workspaces';
import { conflict, invalid, unauthorized } from '../errors';
import { activeWorkOutsideLiveWorkflows, cancelWorkflowsOfTrees, projectChatRoots } from './chat';

import type { Command } from '@clowdy/protocol';
import type { Handlers, Services } from './context';

export const projectHandlers: Pick<
    Handlers,
    'project.add' | 'project.update' | 'project.updateFolder' | 'project.delete' | 'project.reorder'
> = {
    'project.add': ({ store, config, actor }, command) => {
        for (const path of command.folders ?? []) assertWorkspaceAvailable(store, path);
        const worker = command.backend ? workerStoreFor(config.dataDir) : undefined;
        if (command.backend) {
            const scope = actor?.workerScope;
            if (
                scope &&
                (scope.backendId !== command.backend.backendId || !scope.spaceIds.has(command.backend.spaceId))
            ) {
                throw unauthorized('This Space is unavailable through the selected backend');
            }
            if (!worker?.membership(command.backend.backendId)) throw invalid('Local backend unavailable');
        }
        const { project, existing } = addProject(store, config, command);
        if (!existing && command.backend && worker) {
            worker.link(project.id, command.backend.backendId, command.backend.spaceId);
        }

        return { project, ...(existing && { existing: true }) };
    },

    'project.update': ({ store, runs, skills, mcp }, command) => {
        if (command.folders) {
            assertProjectChatsAvailable(store, command.projectId);
            for (const folder of command.folders) if ('path' in folder) assertWorkspaceAvailable(store, folder.path);
        }
        const project = updateProject(store, command.projectId, command, { skills, mcp });

        // A changed parallel-run limit may free slots.
        store.afterCommit(() => runs.tick());

        return { project };
    },

    'project.updateFolder': ({ store }, command) => {
        if (command.settings.baseBranch !== undefined) assertProjectChatsAvailable(store, command.projectId);
        return { project: updateProjectFolder(store, command.projectId, command.folderId, command.settings) };
    },

    'project.delete': (services, command) => deleteProjectCommand(services, command),

    'project.reorder': ({ store }, command) => ({ projects: reorderProjects(store, command.projectIds) }),
};

/** Runs the standard space deletion with an optional preflight for the desktop's Trash operation. */
export function deleteProjectCommand(
    services: Services,
    command: Extract<Command, { type: 'project.delete' }>,
    beforeDelete?: () => void
): { projectId: string } {
    const { store, attachments, skills, mcp } = services;

    assertProjectChatsAvailable(store, command.projectId);

    const project = requireProject(store, command.projectId);
    assertExpectedFolders(project, command.expectedFolders);

    if (project.personal) {
        throw conflict('The personal space cannot be removed');
    }

    // Workers of a live workflow are the run's own agents: they stop with the space, as they do when its chat is deleted. Any other agent
    // still working is refused first, and nothing is cancelled.
    if (activeWorkOutsideLiveWorkflows(store, command.projectId)) {
        throw conflict('The agents of this space are still working. Stop them first.');
    }

    beforeDelete?.();
    cancelWorkflowsOfTrees(
        services,
        projectChatRoots(store, command.projectId),
        'The space that started the workflow was deleted'
    );
    deleteProject(store, command.projectId, { attachments, skills, mcp });
    workerStoreFor(services.config.dataDir).unlink(command.projectId);

    return { projectId: command.projectId };
}
