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
            if (path.startsWith('/archive')) return { tasks: [], nextCursor: null };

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
            revisions.set(spaceId, revision + 1);

            return task;
        };

        if (method === 'POST' && path === '/tasks') {
            const number = Math.max(0, ...found.tasks.map(task => task.number)) + 1;
            const task: BackendTask = {
                ...structuredClone(found.tasks[0]!),
                id: `${spaceId}-t${number}`,
                number,
                key: `${found.prefix}-${number}`,
                title: '',
                description: '',
                statusId: found.statuses.find(({ category }) => category === 'todo')!.id,
                parentId: null,
                dependsOn: [],
                labelIds: [],
                assigneeUserId: null,
                priority: undefined,
                estimate: undefined,
                revision: 0,
            };

            found.tasks.push(task);

            return change(task);
        }

        const comment = /^\/tasks\/([^/]+)\/comments$/.exec(path);
        const commented = comment && taskOf(comment[1]!);
        if (method === 'POST' && commented) {
            const written: BackendTaskComment = {
                id: `${commented.id}-c${found.comments.length + 1}`,
                taskId: commented.id,
                author: { kind: 'user', userId: connection.user!.id },
                body: (body as { body: string }).body,
                createdAt: Date.now(),
            };

            found.comments.push(written);
            revisions.set(spaceId, revision + 1);

            return written;
        }

        const task = taskOf(/^\/tasks\/([^/]+)$/.exec(path)?.[1] ?? '');

        return method === 'PATCH' && task ? change(task) : undefined;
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
