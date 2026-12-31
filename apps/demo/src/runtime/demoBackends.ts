import { fixtureBackends } from '@clowdy/app/features/backends/fixtureBackends';

import type { BackendConnection, BackendRequest, BackendResponse, BackendsBridge } from '@clowdy/app/bridge/backends';
import type {
    BackendBrowserOrganization,
    BackendFolder,
    BackendMachineView,
    BackendSpace,
    BackendTask,
    BackendTaskBoard,
    BackendTaskComment,
} from '@clowdy/protocol';

export interface DemoBoard extends Omit<BackendTaskBoard, 'space' | 'revision'> {
    comments: BackendTaskComment[];
    /** The tasks linked to a chat, by the chat's id. */
    chatTasks: Record<string, string[]>;
}

/** What the scenario has on the backend: the account, its organizations with their Spaces, and the devices. */
export interface DemoCloud {
    connection: BackendConnection;
    organizations: BackendBrowserOrganization[];
    spaces: BackendSpace[];
    folders: BackendFolder[];
    machines: BackendMachineView[];
    people: Array<{ id: string; name: string; email: string }>;
    boards: Record<string, DemoBoard>;
    /** The project of each Space on each device, by `<machine>/<space>`. */
    projects: Record<string, string>;
}

/** The backend bridge of the demo. The scenario answers what the workspace reads; the rest (settings, memory, preferences) stays with the fixture's bridge. */
export function demoBackends(cloud: DemoCloud): BackendsBridge {
    const base = fixtureBackends('?signedOut');
    const revisions = new Map<string, number>();
    let madeLabels = 0;
    const { connection } = cloud;

    const board = (spaceId: string, method: string, path: string, body: unknown): unknown => {
        const found = cloud.boards[spaceId];
        const space = cloud.spaces.find(candidate => candidate.id === spaceId);
        if (!found || !space) return undefined;

        const revision = revisions.get(spaceId) ?? 1;
        const taskOf = (key: string) => found.tasks.find(task => task.id === key || task.key === key);

        if (method === 'GET') {
            if (path === '') return space;
            if (path === '/revision') return { revision };
            if (path === '/folders') return cloud.folders.filter(folder => folder.spaceId === spaceId);
            if (path === '/assignees') return cloud.people.map(({ id, name }) => ({ id, name }));
            if (path === '/tasks') {
                const { comments: _comments, chatTasks: _chatTasks, ...rest } = found;

                return { ...rest, space, revision, tasks: found.tasks.filter(task => task.archivedAt === null) };
            }
            if (path.startsWith('/archive'))
                return { tasks: found.tasks.filter(task => task.archivedAt !== null), nextCursor: null };

            const chat = /^\/chats\/([^/]+)\/tasks$/.exec(path);
            if (chat) return (found.chatTasks[chat[1]!] ?? []).flatMap(key => taskOf(key) ?? []);
            if (/^\/tasks\/[^/]+\/chats$/.test(path)) return [];

            const task = taskOf(/^\/tasks\/([^/]+)$/.exec(path)?.[1] ?? '');

            return (
                task && {
                    task,
                    comments: found.comments.filter(comment => comment.taskId === task.id),
                    children: found.tasks.filter(other => other.parentId === task.id).map(other => other.id),
                    dependents: found.tasks.filter(other => other.dependsOn.includes(task.id)).map(other => other.id),
                }
            );
        }

        const changed = <T>(result: T): T => {
            revisions.set(spaceId, revision + 1);

            return result;
        };
        const remove = <T>(list: T[], item: T) => list.splice(list.indexOf(item), 1);

        const change = (task: BackendTask) => {
            const { status, labels, parent, expectedRevision: _expected, ...rest } = body as Record<string, unknown>;

            Object.assign(task, rest, {
                ...(typeof status === 'string' && {
                    statusId:
                        found.statuses.find(({ id, name }) => id === status || name === status)?.id ?? task.statusId,
                }),
                ...(Array.isArray(labels) && {
                    labelIds: labels.flatMap(name => found.labels.find(label => label.name === name)?.id ?? []),
                }),
                ...(parent !== undefined && { parentId: parent }),
                revision: task.revision + 1,
                updatedAt: Date.now(),
            });

            return changed(task);
        };

        /** The tasks with everything inside them, put into the archive or taken out of it. */
        const archive = (ids: string[], archivedAt: number | null): string[] => {
            const moved = found.tasks.filter(task => ids.includes(task.id));

            // The list grows as it is walked: the tasks inside a task follow it.
            for (const task of moved) {
                task.archivedAt = archivedAt;
                task.revision++;
                moved.push(...found.tasks.filter(other => other.parentId === task.id && !moved.includes(other)));
            }

            return changed(moved.map(({ id }) => id));
        };

        if (method === 'POST' && path === '/tasks') {
            const number = Math.max(0, ...found.tasks.map(task => task.number)) + 1;
            const task: BackendTask = {
                backendId: connection.backendId!,
                spaceId,
                id: `${spaceId}-t${number}`,
                number,
                key: `${found.prefix}-${number}`,
                title: '',
                description: '',
                statusId: found.statuses.find(({ category }) => category === 'todo')!.id,
                parentId: null,
                dependsOn: [],
                labelIds: [],
                references: [],
                assigneeUserId: null,
                createdBy: { kind: 'user', userId: connection.user!.id },
                createdAt: Date.now(),
                updatedAt: Date.now(),
                closedAt: null,
                archivedAt: null,
                claim: null,
                locations: [],
                revision: 0,
            };

            found.tasks.push(task);

            return change(task);
        }

        const comment = /^\/tasks\/([^/]+)\/comments$/.exec(path);
        const commented = comment && taskOf(comment[1]!);
        if (method === 'POST' && commented) {
            const written: BackendTaskComment = {
                id: `${commented.id}-c${Date.now()}`,
                taskId: commented.id,
                author: { kind: 'user', userId: connection.user!.id },
                body: (body as { body: string }).body,
                createdAt: Date.now(),
            };

            found.comments.push(written);

            return changed(written);
        }

        const commentId = /^\/tasks\/[^/]+\/comments\/([^/]+)$/.exec(path)?.[1];
        const known = found.comments.find(({ id }) => id === commentId);
        if (known) {
            if (method === 'PATCH') return changed(Object.assign(known, body, { editedAt: Date.now() }));

            remove(found.comments, known);

            return changed({ commentId: known.id });
        }

        if (method === 'POST' && path === '/labels') {
            const { name, color = '#26b5ce' } = body as { name: string; color?: string };
            const label = { id: `${spaceId}-l${++madeLabels}`, name, color };

            found.labels.push(label);

            return changed(label);
        }

        const label = found.labels.find(({ id }) => path === `/labels/${id}`);
        if (label) {
            if (method === 'PATCH') return changed(Object.assign(label, body));

            remove(found.labels, label);
            for (const task of found.tasks) task.labelIds = task.labelIds.filter(id => id !== label.id);

            return changed({ labelId: label.id });
        }

        if (method === 'POST' && path === '/tasks/archive') {
            const archivedAt = Date.now();

            return { archived: archive((body as { taskIds: string[] }).taskIds, archivedAt), canceled: [], archivedAt };
        }

        const [, reference = '', action] = /^\/tasks\/([^/]+)(?:\/(archive|unarchive))?$/.exec(path) ?? [];
        const task = taskOf(reference);
        if (!task) return undefined;
        if (action === 'archive') return { archived: archive([task.id], Date.now()), canceled: [], task };
        if (action === 'unarchive') return { restored: archive([task.id], null), task };
        if (method === 'PATCH') return change(task);
        if (method !== 'DELETE') return undefined;

        remove(found.tasks, task);

        return changed({ taskId: task.id });
    };

    const answer = ({ method, path, body }: BackendRequest): unknown => {
        const ensure = /^\/v1\/machines\/([^/]+)\/spaces\/([^/]+)\/ensure$/.exec(path);

        if (ensure) {
            const projectId = cloud.projects[`${ensure[1]}/${ensure[2]}`];

            return projectId && { projectId, folders: [] };
        }

        const space = /^\/v1\/spaces\/([^/?]+)(.*)$/.exec(path);
        const ofSpace = space && board(space[1]!, method, space[2]!, body);
        if (ofSpace !== undefined && ofSpace !== null) return ofSpace;
        if (method !== 'GET') return undefined;

        switch (path.split('?')[0]) {
            case '/v1/machines':
                return cloud.machines;
            case '/v1/organizations':
            case '/v1/teams':
                return cloud.organizations;
            case '/v1/spaces':
                return cloud.spaces;
            case '/v1/invitations/mine':
            case '/v1/invitations':
            case '/v1/credentials':
            case '/v1/sessions':
                return [];
            case '/v1/directory':
                return { account: connection.user, organizations: cloud.organizations, spaces: cloud.spaces };
            case '/v1/members':
                return {
                    users: cloud.people.map(person => ({ ...person, disabled: false })),
                    memberships: cloud.organizations.flatMap(({ id: teamId }) =>
                        cloud.people.map(({ id: userId }, index) => ({
                            teamId,
                            userId,
                            role: index === 0 ? 'admin' : 'member',
                            spaceAccess: 'all',
                        }))
                    ),
                };
        }

        const machines = /^\/v1\/organizations\/([^/]+)\/machines$/.exec(path);

        return machines
            ? cloud.machines.flatMap(machine => {
                  const share = machine.organizationShares?.find(({ teamId }) => teamId === machines[1]);

                  return share ? [{ ...machine, share }] : [];
              })
            : undefined;
    };

    return {
        ...base,
        list: async () => [connection],
        request: async <T>(request: BackendRequest): Promise<BackendResponse<T>> => {
            const found = answer(request);

            return found === undefined
                ? base.request<T>(request)
                : { ok: true, status: 200, body: structuredClone(found) as T };
        },
        // There is no other account to sign in to.
        signOut: async () => connection,
        onChange: () => () => undefined,
        ensureWorkspace: async ({ connectionId, machineId }) => ({
            daemonId: `enrolled:${connectionId}:${machineId}`,
            url: 'https://device.invalid',
            token: 'demo',
            status: 'connected',
        }),
    };
}
