import { lstatSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { commandSchema, MAX_PROJECT_FOLDERS } from '@clowdy/protocol';
import { z } from 'zod';

import { assertMachineOwner, LOCAL_OWNER_ACTOR } from '../actor';
import { deleteProjectCommand } from '../commands/project';
import { getChat } from '../db/chats';
import { hasUnfinishedRuns, listProjects } from '../db/projects';
import { getRunWork, listActiveRuns } from '../db/runs';
import { listWorkspacesOfProject } from '../db/workspaces';
import { gitRead } from '../domain/git';
import { assertExpectedFolders, requireProject, updateProject } from '../domain/projects';
import {
    assertProjectChatsAvailable,
    assertWorkspaceAvailable,
    placeOf,
    reserveRemoval,
    workspacePreparationInProgress,
} from '../domain/workspaces';
import { conflict, invalid } from '../errors';
import { isBelow } from '../fs/paths';
import { parseWorktrees, workingTreeRoot } from '../git/state';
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
        worktrees: z.record(z.string(), z.array(z.string().min(1))).optional(),
    }),
]);

function overlaps(a: string, b: string): boolean {
    return isBelow(a, b, { allowSelf: true }) || isBelow(b, a, { allowSelf: true });
}

/** A finished checkout that no longer exists can still have chats pointing at its record. */
function hasCheckout(path: string): boolean {
    try {
        lstatSync(path);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
}

/** Only a primary checkout owns the other worktrees in its Git repository. */
async function linkedWorktrees(path: string): Promise<string[]> {
    const root = await workingTreeRoot(path);
    if (!root) {
        const bare = await gitRead(path, ['rev-parse', '--is-bare-repository']);
        if (bare.ok && bare.stdout.trim() === 'true') {
            throw conflict('A bare repository may have linked worktrees');
        }
        return [];
    }
    const list = await gitRead(root, ['worktree', 'list', '--porcelain', '-z']);
    if (!list.ok) throw invalid('Git could not list the linked worktrees');
    const [primary, ...linked] = parseWorktrees(list.stdout);
    if (!primary || primary.bare || placeOf(primary.path) !== root) return [];
    const gitDirectory = async (cwd: string) => {
        const read = await gitRead(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
        return read.ok ? realpath(read.stdout.trim()) : undefined;
    };
    const common = await gitDirectory(root);
    if (!common) throw invalid('Git could not find the repository directory');
    const paths: string[] = [];
    for (const entry of linked) {
        if (!hasCheckout(entry.path)) {
            if (entry.locked !== undefined) throw conflict(`The locked worktree at ${entry.path} is unavailable`);
            continue;
        }
        const child = await realpath(entry.path);
        if (
            entry.bare ||
            entry.locked === 'initializing' ||
            (await workingTreeRoot(child)) !== child ||
            (await gitDirectory(child)) !== common
        ) {
            throw conflict(`Git could not verify the linked worktree at ${entry.path}`);
        }
        paths.push(child);
    }
    return [...new Set(paths)].sort();
}

/** Shares the preview and write-time checks, including worktrees from other spaces. */
function trashBlocker(
    { store, config, gitClone }: Services,
    removed: readonly ProjectFolder[],
    groups?: ReadonlyMap<string, string[]>
) {
    const removedIds = new Set(removed.map(folder => folder.id));
    const projects = listProjects(store.db);
    const workspaces = projects.flatMap(project => listWorkspacesOfProject(store.db, project.id));
    const usedPaths = [
        ...projects.flatMap(project =>
            project.folders.filter(folder => !removedIds.has(folder.id)).map(folder => folder.path)
        ),
        ...gitClone.activePaths,
        ...listActiveRuns(store.db).flatMap(
            run =>
                getRunWork(store.db, run.id).cwd ??
                (run.chatId ? getChat(store.db, run.chatId)?.workspace?.path : undefined) ??
                []
        ),
        ...[config.dataDir, config.configDir].filter(path => path !== undefined),
    ].map(placeOf);
    const home = placeOf(homedir());
    const workspaceRoot = placeOf(config.workspacesDir);
    const includedPaths = new Set(removed.flatMap(folder => groups?.get(folder.id) ?? []));
    const workspacePath = (workspace: (typeof workspaces)[number]) => placeOf(workspace.path);
    const preparing = (workspace: (typeof workspaces)[number]) => workspacePreparationInProgress(store, workspace.path);
    const included = (workspace: (typeof workspaces)[number]) =>
        includedPaths.has(workspacePath(workspace)) && !preparing(workspace);
    const present = (workspace: (typeof workspaces)[number]) =>
        (!groups && !workspace.ready) || preparing(workspace) || hasCheckout(workspace.path);
    const ownedPaths = (folder: ProjectFolder) => [placeOf(folder.path), ...(groups?.get(folder.id) ?? [])];

    return (folder: ProjectFolder) => {
        const path = placeOf(folder.path);
        const children = groups?.get(folder.id) ?? [];
        if (
            workspaces.some(workspace => workspace.folderId === folder.id && !included(workspace) && present(workspace))
        ) {
            return conflict('Remove linked worktrees before moving the folder to Trash', undefined, {
                key: 'daemon_trash_linked_worktrees',
                values: { path },
            });
        }
        for (const target of [path, ...children]) {
            if (
                isBelow(target, home, { allowSelf: true }) ||
                isBelow(target, workspaceRoot, { allowSelf: true }) ||
                (target === path && isBelow(workspaceRoot, target, { allowSelf: true })) ||
                usedPaths.some(path => overlaps(target, path)) ||
                (groups &&
                    removed.some(
                        other => other.id !== folder.id && ownedPaths(other).some(path => overlaps(target, path))
                    )) ||
                workspaces.some(
                    workspace =>
                        !included(workspace) && overlaps(target, workspacePath(workspace)) && present(workspace)
                )
            ) {
                return conflict(`Cannot move a folder that is still in use to Trash: ${target}`, undefined, {
                    key: 'daemon_trash_folder_in_use',
                    values: { path: target },
                });
            }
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
            async handle(request, url, [projectId]) {
                authorize(request);
                const project = requireProject(store, projectId);
                const folderId = url.searchParams.get('folderId');
                const candidates = folderId
                    ? project.folders.filter(folder => folder.id === folderId)
                    : project.folders;
                if (url.searchParams.get('cascade') !== 'true') {
                    const blocked = trashBlocker(services, candidates);
                    return json({ folderIds: candidates.filter(folder => !blocked(folder)).map(folder => folder.id) });
                }
                const groups = new Map<string, string[]>();
                for (const folder of candidates) {
                    try {
                        groups.set(folder.id, await linkedWorktrees(folder.path));
                    } catch {
                        // A repository that cannot be verified can still be detached.
                    }
                }
                let eligible = candidates.filter(folder => groups.has(folder.id));
                while (eligible.length) {
                    const blocked = trashBlocker(services, eligible, groups);
                    const remaining = eligible.filter(folder => !blocked(folder));
                    if (remaining.length === eligible.length) break;
                    eligible = remaining;
                }
                return json({
                    folderIds: eligible.map(folder => folder.id),
                    worktrees: Object.fromEntries(groups),
                });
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
                const worktrees = 'type' in body ? undefined : body.worktrees;
                const deleting = command.type === 'project.delete';
                if (
                    (!deleting && command.type !== 'project.update') ||
                    command.projectId !== projectId ||
                    !command.expectedFolders ||
                    (deleting
                        ? !chosen
                        : (chosen && !worktrees) ||
                          !command.folders ||
                          command.folders.some(folder => 'id' in folder && 'path' in folder))
                ) {
                    throw invalid('Invalid space folder operation');
                }
                if (request.signal.aborted) throw invalid('The folder operation was cancelled');

                const groups = new Map<string, string[]>();
                if (worktrees) {
                    const project = requireProject(store, projectId);
                    assertExpectedFolders(project, command.expectedFolders);
                    for (const folder of project.folders.filter(folder => chosen?.has(folder.id))) {
                        const current = await linkedWorktrees(folder.path);
                        const expected = worktrees[folder.id];
                        if (
                            !expected ||
                            current.length !== expected.length ||
                            current.some((path, index) => path !== expected[index])
                        ) {
                            throw conflict('The linked worktrees have changed. Open the confirmation again');
                        }
                        groups.set(folder.id, current);
                    }
                    if (request.signal.aborted) throw invalid('The folder operation was cancelled');
                }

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
                            deleting ? chosen?.has(folder.id) : !kept.has(folder.id)
                        );
                        if (
                            worktrees &&
                            (!chosen || removed.some(folder => !chosen.has(folder.id) || !groups.has(folder.id)))
                        ) {
                            throw invalid('The requested folders do not match the edit');
                        }
                        if (!removed.length || (chosen && removed.length !== chosen.size)) {
                            throw invalid('The requested folders do not belong to the space');
                        }

                        const reserve = () => {
                            if (hasUnfinishedRuns(store.db, projectId)) {
                                throw conflict('The agents of this space are still working. Stop them first.');
                            }
                            const blocked = trashBlocker(services, removed, worktrees ? groups : undefined);
                            for (const folder of removed) {
                                const error = blocked(folder);
                                if (error) throw error;
                            }
                            const paths = [
                                ...new Set(
                                    removed
                                        .flatMap(folder => [folder.path, ...(groups.get(folder.id) ?? [])])
                                        .map(placeOf)
                                ),
                            ];
                            for (const path of paths) {
                                if (paths.some(parent => parent !== path && isBelow(parent, path))) continue;
                                store.assertIdleSessionsStopped({ path });
                                releases.push(reserveRemoval(store, projectId, path, new Set(), true));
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
                            const updated = updateProject(
                                store,
                                projectId,
                                {
                                    folders: command.folders,
                                    expectedFolders: command.expectedFolders,
                                    folderArchiveToken: command.folderArchiveToken,
                                },
                                { mcp, skills },
                                reserve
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
