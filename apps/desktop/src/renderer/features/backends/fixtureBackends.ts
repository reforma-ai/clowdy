import type {
    AiMember,
    BackendChat,
    BackendChatItem,
    BackendMachineView,
    BackendResolvedSettings,
    BackendSettingsDocument,
    BackendSettingsScope,
    BackendSpace,
    BackendTask,
    BackendTaskBoard,
    BackendTaskComment,
    BackendTaskInput,
    BackendTeam,
} from '@clowdy/protocol';
import type { BackendConnection, BackendRequest, BackendResponse, BackendsBridge } from '../../../shared/backends';

/** A development page (`?fixtures`) has backends in memory: this computer's, and a team's with machines in each state. */

const NOW = Date.now();
const TEAM: BackendTeam = { id: 'team_design', name: 'Design team' };
const SPACES: BackendSpace[] = [{ id: 'space_site', teamId: TEAM.id, name: 'Website' }];
const MACHINES: BackendMachineView[] = [
    {
        id: 'machine_mac',
        name: 'Studio Mac',
        ownerUserId: 'user_max',
        platform: 'darwin',
        arch: 'arm64',
        teamId: null,
        restricted: false,
        capabilities: null,
        online: true,
        lastSeenAt: NOW,
    },
    {
        id: 'machine_linux',
        name: 'Build box',
        ownerUserId: 'user_max',
        platform: 'linux',
        arch: 'x64',
        teamId: TEAM.id,
        restricted: false,
        capabilities: null,
        online: false,
        lastSeenAt: NOW - 3 * 60 * 60_000,
    },
];

const CONNECTIONS: BackendConnection[] = [
    {
        id: 'local',
        kind: 'local',
        name: 'This computer',
        url: 'http://127.0.0.1:4777',
        backendId: 'backend_local',
        user: { id: 'user_max', name: 'Max' },
        ca: null,
        status: 'connected',
    },
    {
        id: 'team',
        kind: 'remote',
        name: 'Design team',
        url: 'https://backend.example:8443',
        backendId: 'backend_team',
        user: { id: 'user_max', name: 'Max' },
        ca: null,
        status: 'connected',
    },
    {
        id: 'old',
        kind: 'remote',
        name: 'Old server',
        url: 'https://old.example:8443',
        backendId: null,
        user: null,
        ca: null,
        status: 'unreachable',
        detail: 'The connection timed out',
    },
];

const ME_ACTOR = { kind: 'user', userId: 'user_max' } as const;
const STATUSES = [
    { id: 'st_todo', name: 'Todo', category: 'todo' },
    { id: 'st_doing', name: 'In progress', category: 'active' },
    { id: 'st_done', name: 'Done', category: 'done' },
] as const;

function fixtureTask(number: number, title: string, statusId: string, patch: Partial<BackendTask> = {}): BackendTask {
    return {
        id: `task_${number}`,
        backendId: 'backend_team',
        spaceId: 'space_site',
        number,
        key: `WEB-${number}`,
        title,
        description: '',
        statusId,
        parentId: null,
        dependsOn: [],
        labelIds: [],
        references: [],
        assigneeUserId: null,
        createdBy: ME_ACTOR,
        createdAt: NOW,
        updatedAt: NOW,
        closedAt: null,
        archivedAt: null,
        revision: 1,
        claim: null,
        locations: [],
        ...patch,
    };
}

/** The tasks of the fixture Space `space_site`, with the routes of the backend that read and write them. Answers `undefined` for a path it has no route for. */
function fixtureBoard() {
    let revision = 1;
    const aiMembers: AiMember[] = [];
    const labels = [{ id: 'label_design', name: 'Design', color: '#5e6ad2' }];
    const tasks: BackendTask[] = [
        fixtureTask(1, 'Redesign the landing page', 'st_doing', {
            labelIds: ['label_design'],
            assigneeUserId: 'user_max',
        }),
        fixtureTask(2, 'Write the release notes', 'st_todo'),
        fixtureTask(3, 'Fix the footer links', 'st_todo', {
            claim: {
                id: 'claim_1',
                taskId: 'task_3',
                state: 'accepted',
                actor: ME_ACTOR,
                createdAt: NOW,
                updatedAt: NOW,
                machineId: 'machine_mac',
                chatId: 'chat_1',
            } as unknown as BackendTask['claim'],
        }),
    ];
    const comments: BackendTaskComment[] = [
        {
            id: 'comment_0',
            taskId: 'task_1',
            author: { kind: 'user', userId: 'user_ana' },
            body: 'Ready for a first look',
            createdAt: NOW,
        },
    ];
    const base = '/v1/spaces/space_site';
    const find = (id: string) => tasks.find(task => task.id === id || task.key === id);
    const apply = (task: BackendTask, body: BackendTaskInput & { expectedRevision?: number }) => {
        if (body.title !== undefined) task.title = body.title;

        if (body.description !== undefined) task.description = body.description;

        if (body.status !== undefined)
            task.statusId = STATUSES.find(status => status.id === body.status)?.id ?? task.statusId;

        if (body.parent !== undefined) task.parentId = body.parent;

        if (body.dependsOn !== undefined) task.dependsOn = body.dependsOn;

        if (body.assigneeUserId !== undefined) task.assigneeUserId = body.assigneeUserId;

        if (body.labels !== undefined) {
            task.labelIds = body.labels.map(name => {
                const known = labels.find(label => label.name.toLowerCase() === name.toLowerCase());

                if (known) return known.id;

                labels.push({ id: `label_${labels.length + 1}`, name, color: '#26b5ce' });

                return labels.at(-1)!.id;
            });
        }

        task.revision++;
        task.updatedAt = Date.now();
        revision++;
    };

    return (method: string, path: string, body: unknown): unknown => {
        const taskPath = new RegExp(`^${base}/tasks/([^/]+)(/comments)?$`).exec(path);

        if (method === 'GET' && path === `${base}/revision`) return { revision };

        if (method === 'GET' && path === `${base}/tasks`)
            return {
                space: SPACES[0],
                prefix: 'WEB',
                revision,
                statuses: [...STATUSES],
                labels,
                tasks: tasks.filter(task => task.archivedAt === null),
            } satisfies BackendTaskBoard;

        if (method === 'GET' && path === `${base}/folders`)
            return [{ id: 'folder_site', spaceId: 'space_site', name: 'website', git: null }];

        if (method === 'GET' && path === `${base}/ai-members`) return aiMembers;
        if (method === 'POST' && path === `${base}/ai-members`) {
            const member = body as AiMember;
            const index = aiMembers.findIndex(item => item.id === member.id);
            if (index === -1) aiMembers.push(member);
            else aiMembers[index] = member;
            revision++;
            return member;
        }
        if (method === 'GET' && path === `${base}/assignees`)
            return [
                { id: 'user_max', name: 'Max' },
                { id: 'user_ana', name: 'Ana' },
                ...aiMembers.map(({ id, name, archived }) => ({ id, name, kind: 'ai', ...(archived && { archived }) })),
            ];

        if (method === 'POST' && path === `${base}/tasks`) {
            const input = body as BackendTaskInput & { title: string };
            const task = fixtureTask(tasks.length + 1, input.title, 'st_todo');

            tasks.push(task);
            apply(task, { ...input, title: input.title });
            task.revision = 1;

            return task;
        }

        if (method === 'POST' && path === `${base}/labels`) {
            const input = body as { name: string; color?: string };

            if (labels.some(label => label.name.toLowerCase() === input.name.toLowerCase())) return 'conflict';

            labels.push({ id: `label_${labels.length + 1}`, name: input.name, color: input.color ?? '#26b5ce' });
            revision++;

            return labels.at(-1);
        }

        const labelPath = new RegExp(`^${base}/labels/([^/]+)$`).exec(path);

        if (labelPath) {
            const label = labels.find(candidate => candidate.id === labelPath[1]);

            if (!label) return undefined;

            if (method === 'PATCH') Object.assign(label, body);

            if (method === 'DELETE') {
                labels.splice(labels.indexOf(label), 1);
                tasks.forEach(task => (task.labelIds = task.labelIds.filter(id => id !== label.id)));
            }

            revision++;

            return method === 'DELETE' ? { labelId: label.id } : label;
        }

        if (method === 'GET' && path.startsWith(`${base}/archive`))
            return {
                tasks: tasks.filter(task => task.archivedAt !== null).sort((a, b) => b.archivedAt! - a.archivedAt!),
                nextCursor: null,
            };

        const commentPath = new RegExp(`^${base}/tasks/([^/]+)/comments/([^/]+)$`).exec(path);

        if (commentPath) {
            const comment = comments.find(c => c.id === commentPath[2] && c.taskId === find(commentPath[1])?.id);

            if (!comment) return undefined;

            if (method === 'PATCH') {
                comment.body = (body as { body: string }).body;
                comment.editedAt = Date.now();
            } else comments.splice(comments.indexOf(comment), 1);

            revision++;

            return method === 'PATCH' ? comment : { commentId: comment.id };
        }

        const actionPath = new RegExp(`^${base}/tasks/([^/]+)/(archive|unarchive)$`).exec(path);

        if (method === 'POST' && actionPath) {
            const task = find(actionPath[1]);

            if (!task) return undefined;

            if (actionPath[2] === 'archive') {
                if (task.claim) return 'conflict';

                task.archivedAt = Date.now();
            } else task.archivedAt = null;

            task.revision++;
            revision++;

            return actionPath[2] === 'archive'
                ? { task, archived: [task.id], canceled: [] }
                : { task, restored: [task.id] };
        }

        if (taskPath) {
            const task = find(taskPath[1]);

            if (!task) return undefined;

            if (method === 'GET' && !taskPath[2])
                return { task, comments: comments.filter(c => c.taskId === task.id), children: [], dependents: [] };

            if (method === 'DELETE' && !taskPath[2]) {
                if (task.claim) return 'conflict';

                tasks.splice(tasks.indexOf(task), 1);
                revision++;

                return { taskId: task.id };
            }

            if (method === 'PATCH' && !taskPath[2]) {
                const input = body as BackendTaskInput & { expectedRevision?: number };

                if (input.expectedRevision !== undefined && input.expectedRevision !== task.revision) return 'conflict';

                apply(task, input);

                return task;
            }

            if (method === 'POST' && taskPath[2]) {
                const comment = {
                    id: `comment_${comments.length + 1}`,
                    taskId: task.id,
                    author: ME_ACTOR,
                    body: (body as { body: string }).body,
                    createdAt: Date.now(),
                };

                comments.push(comment);
                revision++;

                return comment;
            }
        }

        return undefined;
    };
}

/** A transcript remains on its collaboration backend when the execution machine is offline. */
function fixtureHistory(connectionId: string, method: string, path: string): unknown {
    if (method !== 'GET') return undefined;
    const base = '/v1/spaces/space_site/chats';
    const team = connectionId === 'team';
    if (!team && connectionId !== 'local') return undefined;
    const chat: BackendChat = {
        id: 'chat_1',
        spaceId: 'space_site',
        machineId: team ? 'machine_linux' : 'machine_mac',
        visibility: team ? 'team' : 'private',
        creatorUserId: 'user_max',
        title: team ? 'Footer links' : 'Personal notes',
        folderId: null,
        workspace: { mode: 'root' },
        state: 'ready',
        taskIds: team ? ['task_3'] : [],
        runStatus: null,
        mode: 'default',
        seq: 2,
        createdAt: NOW,
        updatedAt: NOW,
    };
    if (path === base) return [chat];
    const query = new URL(path, 'http://fixture');
    if (query.pathname === `${base}/chat_1/items`) {
        const items: BackendChatItem[] = [
            {
                seq: 1,
                itemId: 'message_1',
                actorUserId: 'user_max',
                item: {
                    id: 'message_1',
                    runId: 'run_1',
                    seq: 1,
                    at: NOW,
                    body: { kind: 'user', text: team ? 'Check WEB-3 before release' : 'Keep this personal note' },
                },
            },
            {
                seq: 2,
                itemId: 'message_2',
                actorUserId: null,
                item: {
                    id: 'message_2',
                    runId: 'run_1',
                    seq: 2,
                    at: NOW,
                    body: {
                        kind: 'assistant',
                        text: team ? 'The footer links are ready to review.' : 'Noted.',
                        done: true,
                    },
                },
            },
        ];
        const after = Number(query.searchParams.get('after') ?? 0);
        return { seq: 2, items: items.filter(item => item.seq > after) };
    }
    return undefined;
}

export function fixtureBackends(): BackendsBridge {
    const boards = new Map<string, ReturnType<typeof fixtureBoard>>();
    const documents = new Map<string, BackendSettingsDocument>();
    const doc = (id: string, scope: BackendSettingsScope): BackendSettingsDocument =>
        documents.get(`${id}:${scope}`) ?? { values: {}, revision: 0 };
    let connections = CONNECTIONS;
    const listeners = new Set<(connections: BackendConnection[]) => void>();
    const emit = () => listeners.forEach(listener => listener(connections));
    const request = async <T>({ connectionId, method, path, body }: BackendRequest): Promise<BackendResponse<T>> => {
        const answer = (body: unknown) => ({ ok: true as const, status: 200, body: body as T });

        const scope =
            path === '/v1/settings/user'
                ? 'user'
                : path === '/v1/teams/team_design/settings'
                  ? 'team'
                  : path === '/v1/spaces/space_site/settings'
                    ? 'space'
                    : undefined;
        const canEditPolicy = connectionId === 'local';
        if (method === 'GET' && path === '/v1/spaces/space_site') return answer(SPACES[0]);
        if (method === 'GET' && path === '/v1/spaces/space_site/settings/resolved') {
            const resolved: BackendResolvedSettings = {
                values: { branchPrefix: 'clowdy', pullRequestAttribution: true, archiveRetention: 30, delegation: {} },
                sources: {},
                user: doc(connectionId, 'user'),
                space: doc(connectionId, 'space'),
                team: doc(connectionId, 'team'),
                canEditPolicy,
            };
            for (const scope of ['user', 'space', 'team'] as const) {
                Object.assign(resolved.values, resolved[scope].values);
                for (const key of Object.keys(resolved[scope].values))
                    resolved.sources[key as keyof typeof resolved.sources] = scope;
            }
            return answer(resolved);
        }
        if (scope && method === 'PUT') {
            if (scope !== 'user' && !canEditPolicy) return { ok: false, status: 403, error: 'forbidden' };
            const next = body as BackendSettingsDocument;
            if (next.revision !== doc(connectionId, scope).revision)
                return { ok: false, status: 409, error: 'conflict' };
            const saved = { values: next.values, revision: next.revision + 1 };
            documents.set(`${connectionId}:${scope}`, saved);
            return answer(saved);
        }
        if (scope && method === 'GET') return answer(doc(connectionId, scope));
        if (method === 'GET' && path === '/v1/machines') return answer(MACHINES);
        if (method === 'GET' && path === '/v1/teams') return answer([TEAM]);
        if (method === 'GET' && path === '/v1/spaces') return answer(SPACES);
        if (method === 'POST' && path === '/v1/pairings')
            return answer({ code: 'K7QX-92MD', expiresAt: NOW + 10 * 60_000 });

        const history = fixtureHistory(connectionId, method, path);
        if (history !== undefined) return answer(history);

        let board = boards.get(connectionId);
        if (!board) {
            board = fixtureBoard();
            boards.set(connectionId, board);
        }
        const answered = board(method, path, body);

        if (answered === 'conflict') return { ok: false, status: 409, error: 'conflict' };

        if (answered !== undefined) return answer(answered);

        return { ok: false, status: 404, error: 'not_found' };
    };

    return {
        list: async () => connections,
        openAdministration: async () => {
            throw new Error('Web administration is unavailable in fixtures');
        },
        addRemote: async input => {
            const added: BackendConnection = {
                id: `backend_${connections.length}`,
                kind: 'remote',
                name: input.name,
                url: input.url,
                backendId: null,
                user: null,
                ca: input.ca ?? null,
                status: 'starting',
            };

            connections = [...connections, added];
            emit();

            return added;
        },
        rename: async (id, name) => {
            connections = connections.map(connection => (connection.id === id ? { ...connection, name } : connection));
            emit();

            return connections.find(connection => connection.id === id)!;
        },
        remove: async id => {
            connections = connections.filter(connection => connection.id !== id);
            emit();
        },
        retry: async id => connections.find(connection => connection.id === id)!,
        leave: async id => connections.find(connection => connection.id === id)!,
        request,
        signIn: async input => {
            if ('connectionId' in input) {
                connections = connections.map(connection =>
                    connection.id === input.connectionId ? { ...connection, status: 'connected' } : connection
                );
                emit();

                return connections.find(connection => connection.id === input.connectionId)!;
            }

            const added: BackendConnection = {
                id: `backend_${connections.length}`,
                kind: 'remote',
                name: input.name,
                url: input.url,
                backendId: null,
                user: null,
                ca: input.ca ?? null,
                status: 'starting',
            };

            connections = [...connections, added];
            emit();

            return added;
        },
        cancelSignIn: async () => false,
        pendingSignIn: async () => null,
        onSignInChange: () => () => undefined,
        signOut: async id => {
            connections = connections.map(connection =>
                connection.id === id ? { ...connection, status: 'signedOut' } : connection
            );
            emit();

            return connections.find(connection => connection.id === id)!;
        },
        onChange: listener => {
            listeners.add(listener);

            return () => listeners.delete(listener);
        },
    };
}
