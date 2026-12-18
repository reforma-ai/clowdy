import { homedir } from 'node:os';
import { commandSchema, MAX_PROJECT_FOLDERS } from '@clowdy/protocol';
import { z } from 'zod';

import { assertMachineOwner, LOCAL_OWNER_ACTOR } from '../actor';
import { deleteProjectCommand } from '../commands/project';
import { hasUnfinishedRuns, listProjects } from '../db/projects';
import { getRunWork, listActiveRuns } from '../db/runs';
import { listWorkspacesOfProject } from '../db/workspaces';
import { assertExpectedFolders, requireProject, updateProject } from '../domain/projects';
import { assertProjectChatsAvailable, assertWorkspaceAvailable, placeOf, reserveRemoval } from '../domain/workspaces';
import { conflict, invalid } from '../errors';
import { isBelow } from '../fs/paths';
import { readJson } from './body';
import { json } from './responses';

import type { ProjectFolder } from '@clowdy/protocol';
import type { Services } from '../commands';
import type { Route, RouteContext } from './routes';

const pattern = /^\/v1\/projects\/([^/]+)\/folder-trash$/;
const requestBody = z.union([
    commandSchema,
    z.object({
        command: commandSchema,
        folderIds: z.array(z.string().min(1)).min(1).max(MAX_PROJECT_FOLDERS),
    }),
]);

function overlaps(a: string, b: string): boolean {
    return isBelow(a, b, { allowSelf: true }) || isBelow(b, a, { allowSelf: true });
}

/** Shares the preview and write-time checks, including worktrees from other spaces. */
function trashBlocker({ store, config, gitClone }: Services, removed: readonly ProjectFolder[]) {
    const removedIds = new Set(removed.map(folder => folder.id));
    const projects = listProjects(store.db);
    const workspaces = projects.flatMap(project => listWorkspacesOfProject(store.db, project.id));
    const usedPaths = [
        ...projects.flatMap(project =>
            project.folders.filter(folder => !removedIds.has(folder.id)).map(folder => folder.path)
        ),
        ...workspaces.map(workspace => workspace.path),
        ...gitClone.activePaths,
        ...listActiveRuns(store.db).flatMap(run => getRunWork(store.db, run.id).cwd ?? []),
        ...[config.dataDir, config.configDir, config.workspacesDir].filter(path => path !== undefined),
    ].map(placeOf);
    const home = placeOf(homedir());

    return (folder: ProjectFolder) => {
        const { path } = folder;
        if (workspaces.some(workspace => workspace.folderId === folder.id)) {
            return conflict('Remove linked worktrees before moving the folder to Trash', undefined, {
                key: 'daemon_trash_linked_worktrees',
                values: { path },
            });
        }
        const target = placeOf(path);
        if (isBelow(target, home, { allowSelf: true }) || usedPaths.some(path => overlaps(target, path))) {
            return conflict(`Cannot move a folder that is still in use to Trash: ${path}`, undefined, {
                key: 'daemon_trash_folder_in_use',
                values: { path },
            });
        }
    };
}

export function folderTrashRoutes({ services, keepOpen, actorOf }: RouteContext): Route[] {
    const { store, skills, mcp, runs } = services;
    const authorize = (request: Request) => {
        assertMachineOwner(
            actorOf?.(request) ?? LOCAL_OWNER_ACTOR,
            'Only the machine owner can move a folder to Trash'
        );
        if (request.headers.has('origin')) throw invalid('Moving folders to Trash requires the desktop shell');
    };

    return [
        {
            method: 'GET',
            pattern,
            handle(request, _url, [projectId]) {
                authorize(request);
                const project = requireProject(store, projectId);
                const blocked = trashBlocker(services, project.folders);
                const folderIds = project.folders.filter(folder => !blocked(folder)).map(folder => folder.id);
                return json({ folderIds });
            },
        },
        {
            method: 'POST',
            pattern,
            async handle(request, _url, [projectId]) {
                authorize(request);
                const body = await readJson(request, requestBody);
                const command = 'type' in body ? body : body.command;
                const chosen = 'type' in body ? undefined : new Set(body.folderIds);
                const deleting = command.type === 'project.delete';
                if (
                    (!deleting && command.type !== 'project.update') ||
                    command.projectId !== projectId ||
                    !command.expectedFolders ||
                    (deleting
                        ? !chosen
                        : chosen ||
                          !command.folders ||
                          command.folders.some(folder => 'id' in folder && 'path' in folder))
                ) {
                    throw invalid('Invalid space folder operation');
                }
                if (request.signal.aborted) throw invalid('The folder operation was cancelled');

                const releases: (() => void)[] = [];
                const release = () => {
                    request.signal.removeEventListener('abort', release);
                    releases.splice(0).forEach(finish => finish());
                };
                try {
                    const result = store.tx(() => {
                        const project = requireProject(store, projectId);
                        assertExpectedFolders(project, command.expectedFolders);
                        const kept = new Set(
                            command.type === 'project.update'
                                ? command.folders?.flatMap(folder => ('id' in folder ? [folder.id] : []))
                                : []
                        );
                        const removed = project.folders.filter(folder =>
                            chosen ? chosen.has(folder.id) : !kept.has(folder.id)
                        );
                        if (!removed.length || (chosen && removed.length !== chosen.size)) {
                            throw invalid('The requested folders do not belong to the space');
                        }

                        const reserve = () => {
                            if (hasUnfinishedRuns(store.db, projectId)) {
                                throw conflict('The agents of this space are still working. Stop them first.');
                            }
                            const blocked = trashBlocker(services, removed);
                            for (const folder of removed) {
                                const error = blocked(folder);
                                if (error) throw error;
                                store.assertIdleSessionsStopped({ path: placeOf(folder.path) });
                                releases.push(reserveRemoval(store, projectId, folder.path, new Set(), true));
                            }
                        };

                        let data: { projectId: string } | { project: typeof project };
                        if (command.type === 'project.delete') {
                            data = deleteProjectCommand(services, command, reserve);
                        } else {
                            assertProjectChatsAvailable(store, projectId);
                            for (const folder of command.folders ?? []) {
                                if ('path' in folder) assertWorkspaceAvailable(store, folder.path);
                            }
                            reserve();
                            const updated = updateProject(
                                store,
                                projectId,
                                {
                                    folders: command.folders,
                                    expectedFolders: command.expectedFolders,
                                },
                                { mcp, skills }
                            );
                            if (
                                updated.folders.some(folder =>
                                    removed.some(target => overlaps(placeOf(target.path), placeOf(folder.path)))
                                )
                            ) {
                                throw conflict('The replacement still uses a folder being moved to Trash');
                            }
                            data = { project: updated };
                            store.afterCommit(() => runs.tick());
                        }

                        return { ok: true, requestId: command.requestId, data };
                    });

                    // The shell keeps this response open until it has finished moving the folders.
                    request.signal.addEventListener('abort', release, { once: true });
                    keepOpen(request);
                    const stream = new ReadableStream<Uint8Array>({
                        start: controller =>
                            controller.enqueue(new TextEncoder().encode(`${JSON.stringify(result)}\n`)),
                        cancel: release,
                    });
                    return new Response(stream, { headers: { 'content-type': 'application/x-ndjson' } });
                } catch (error) {
                    release();
                    throw error;
                }
            },
        },
    ];
}
