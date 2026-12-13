import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { z } from 'zod';

import { assertMachineOwner, requestActor } from '../actor';
import { workerStoreFor } from '../backend/client';
import { pairWithBackend } from '../backend/worker/pair';
import { getProject, listProjects } from '../db/projects';
import { listLabels } from '../db/taskLabels';
import { invalid } from '../errors';
import { isRemoteGitUrl } from '../workspace-provisioning/gitRemote';
import { readJson } from './body';
import { json } from './responses';

import type {
    TaskEstimate,
    TaskPriority,
    TaskStatusCategory,
    WorkerBackendLink,
    WorkerBackendState,
    WorkerUnlinkedSpaceExport,
} from '@clowdy/protocol';
import type { Route, RouteContext } from './routes';

const pairBody = z.object({
    url: z.string().min(1).max(2048),
    code: z.string().min(1).max(512),
    name: z.string().trim().min(1).max(120).optional(),
    ca: z
        .string()
        .min(1)
        .max(64 * 1024)
        .optional(),
});
const linkBody = z.object({ backendId: z.string().min(1).max(200), spaceId: z.string().min(1).max(200) });
const mapFolderBody = z.object({
    backendId: z.string().min(1).max(200),
    spaceId: z.string().min(1).max(200),
    folderId: z.string().min(1).max(200),
    rootPath: z.string().min(1).max(4096),
});

function gitOriginUrl(dir: string): string | null {
    if (!existsSync(dir)) return null;
    try {
        const result = Bun.spawnSync(['git', '-C', dir, 'remote', 'get-url', 'origin'], {
            stdout: 'pipe',
            stderr: 'pipe',
        });
        if (result.exitCode !== 0) return null;
        const raw = result.stdout.toString('utf8').trim();
        return isRemoteGitUrl(raw) ? raw : null;
    } catch {
        return null;
    }
}

/** The routes under `/v1/backend-worker`, described in `packages/protocol/src/backendWorker.ts`. Credentials never leave the daemon. */
export function backendWorkerRoutes(context: RouteContext): Route[] {
    const { store, config } = context.services;
    const workerStore = () => workerStoreFor(config.dataDir);

    const requireOwner = (request: Request) =>
        assertMachineOwner(requestActor(context, request), 'Only the machine owner can manage backend pairing');
    const state = (): WorkerBackendState => {
        const worker = workerStore();

        return {
            memberships: worker.memberships().map(({ backendId, url, machineId, ca }) => ({
                backendId,
                url,
                machineId,
                pinnedCa: ca !== null,
            })),
            links: worker.links(),
        };
    };

    const routes: Route[] = [
        { method: 'GET', pattern: /^\/v1\/backend-worker$/, handle: () => json(state()) },
        {
            method: 'GET',
            pattern: /^\/v1\/backend-worker\/unlinked-spaces$/,
            handle: () => {
                const worker = workerStore();
                const exports: WorkerUnlinkedSpaceExport[] = [];
                for (const project of listProjects(store.db)) {
                    if (worker.linkOf(project.id)) continue;
                    const projectRow = store.db
                        .query('SELECT next_task_number FROM projects WHERE id = ?')
                        .get(project.id) as { next_task_number: number } | null;
                    const statuses = store.db
                        .query(
                            'SELECT id, name, category, position FROM task_statuses WHERE project_id = ? ORDER BY position'
                        )
                        .all(project.id) as {
                        id: string;
                        name: string;
                        category: TaskStatusCategory;
                        position: number;
                    }[];
                    const labels = listLabels(store.db, project.id).map(({ id, name, color }) => ({
                        id,
                        name,
                        color,
                    }));
                    const taskRows = store.db
                        .query(
                            'SELECT id, number, title, description, status_id, priority, estimate, parent_id, refs, created_at, updated_at, closed_at, archived_at FROM tasks WHERE project_id = ? ORDER BY number'
                        )
                        .all(project.id) as {
                        id: string;
                        number: number;
                        title: string;
                        description: string;
                        status_id: string;
                        priority: TaskPriority | null;
                        estimate: TaskEstimate | null;
                        parent_id: string | null;
                        refs: string | null;
                        created_at: number;
                        updated_at: number;
                        closed_at: number | null;
                        archived_at: number | null;
                    }[];
                    const tasks = taskRows.map(row => {
                        const labelIds = (
                            store.db
                                .query('SELECT label_id FROM task_label_links WHERE task_id = ? ORDER BY rowid')
                                .all(row.id) as { label_id: string }[]
                        ).map(item => item.label_id);
                        const dependsOn = (
                            store.db
                                .query('SELECT depends_on_id FROM task_deps WHERE task_id = ? ORDER BY rowid')
                                .all(row.id) as { depends_on_id: string }[]
                        ).map(item => item.depends_on_id);
                        let references: { folderId: string; path: string }[] = [];
                        if (row.refs) {
                            try {
                                const parsed = JSON.parse(row.refs);
                                if (Array.isArray(parsed)) references = parsed;
                            } catch {
                                references = [];
                            }
                        }
                        return {
                            id: row.id,
                            number: row.number,
                            title: row.title,
                            description: row.description,
                            statusId: row.status_id,
                            priority: row.priority,
                            estimate: row.estimate,
                            parentId: row.parent_id,
                            createdAt: row.created_at,
                            updatedAt: row.updated_at,
                            closedAt: row.closed_at,
                            archivedAt: row.archived_at,
                            labelIds,
                            dependsOn,
                            references,
                        };
                    });
                    const comments = (
                        store.db
                            .query(
                                'SELECT c.id, c.task_id AS taskId, c.body, c.created_at AS createdAt, c.edited_at AS editedAt FROM task_comments c JOIN tasks t ON t.id = c.task_id WHERE t.project_id = ? ORDER BY c.created_at, c.rowid'
                            )
                            .all(project.id) as {
                            id: string;
                            taskId: string;
                            body: string;
                            createdAt: number;
                            editedAt: number | null;
                        }[]
                    ).map(({ editedAt, ...rest }) => ({ ...rest, ...(editedAt !== null && { editedAt }) }));
                    const locations = (
                        store.db
                            .query(
                                'SELECT l.id, l.task_id AS taskId, l.chat_id AS chatId, l.path, l.pr_url AS prUrl FROM task_locations l JOIN tasks t ON t.id = l.task_id WHERE t.project_id = ? ORDER BY l.rowid'
                            )
                            .all(project.id) as {
                            id: string;
                            taskId: string;
                            chatId: string;
                            path: string;
                            prUrl: string | null;
                        }[]
                    ).map(({ prUrl, ...rest }) => ({ ...rest, ...(prUrl !== null && { prUrl }) }));
                    const localChats = store.db
                        .query(
                            'SELECT l.task_id AS taskId, l.chat_id AS localChatId, c.created_at AS createdAt, c.updated_at AS updatedAt FROM chat_task_links l JOIN chats c ON c.id = l.chat_id JOIN tasks t ON t.id = l.task_id WHERE t.project_id = ?'
                        )
                        .all(project.id) as {
                        taskId: string;
                        localChatId: string;
                        createdAt: number;
                        updatedAt: number;
                    }[];
                    const attachments = store.db
                        .query(
                            'SELECT a.id, a.task_id AS taskId, a.name, a.media_type AS mediaType, a.size, a.created_at AS createdAt FROM attachments a JOIN tasks t ON t.id = a.task_id WHERE t.project_id = ? ORDER BY a.created_at, a.id'
                        )
                        .all(project.id) as {
                        id: string;
                        taskId: string;
                        name: string;
                        mediaType: string;
                        size: number;
                        createdAt: number;
                    }[];
                    exports.push({
                        project: {
                            id: project.id,
                            name: project.name,
                            taskPrefix: project.taskPrefix,
                            nextNumber: projectRow?.next_task_number ?? 1,
                            ...(project.personal && { personal: true }),
                            aiMembers: project.settings.aiMembers ?? [],
                            folders: project.folders.map(folder => ({
                                id: folder.id,
                                name: basename(folder.path) || folder.path,
                                path: folder.path,
                                gitUrl: gitOriginUrl(folder.path),
                            })),
                        },
                        statuses,
                        labels,
                        tasks,
                        comments,
                        locations,
                        localChats,
                        attachments,
                    });
                }
                return json(exports);
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/backend-worker\/map-folder$/,
            handle: async request => {
                const body = await readJson(request, mapFolderBody);
                try {
                    workerStore().mapFolder(body.backendId, body.spaceId, body.folderId, body.rootPath);
                } catch (error) {
                    throw invalid(error instanceof Error ? error.message : 'Could not map folder');
                }
                return json({ ok: true });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/backend-worker\/pair$/,
            handle: async request => {
                const body = await readJson(request, pairBody);

                try {
                    return json(await pairWithBackend(workerStore(), body));
                } catch (error) {
                    throw invalid(error instanceof Error ? error.message : 'The pairing failed');
                }
            },
        },
        {
            method: 'DELETE',
            pattern: /^\/v1\/backend-worker\/memberships\/([^/]+)$/,
            handle: (_request, _url, [backendId]) => {
                workerStore().removeMembership(backendId);

                return json({ ok: true });
            },
        },
        {
            method: 'PUT',
            pattern: /^\/v1\/backend-worker\/links\/([^/]+)$/,
            handle: async (request, _url, [projectId]) => {
                const body = await readJson(request, linkBody);

                if (!workerStore().membership(body.backendId)) {
                    throw invalid('This computer is not paired with that backend');
                }

                if (!getProject(store.db, projectId)) {
                    throw invalid('That project does not exist on this computer');
                }

                workerStore().link(projectId, body.backendId, body.spaceId);
                const link: WorkerBackendLink = { projectId, ...body };

                return json(link);
            },
        },
        {
            method: 'DELETE',
            pattern: /^\/v1\/backend-worker\/links\/([^/]+)$/,
            handle: (_request, _url, [projectId]) => {
                workerStore().unlink(projectId);

                return json({ ok: true });
            },
        },
    ];

    return routes.map(route => ({
        ...route,
        handle: (request, url, params) => {
            requireOwner(request);
            return route.handle(request, url, params);
        },
    }));
}
