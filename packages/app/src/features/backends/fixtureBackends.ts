import {
    ASSIGNEES_WITH_ROLES,
    assigneeKey,
    builtinRoles,
    changedAssignees,
    MEMORY_LIMITS,
    MEMORY_NAME_PATTERN,
    MEMORY_NOTE_TYPES,
    MEMORY_RESERVED_NAMES,
} from '@clowdy/protocol';

import { fixtureScreenshot } from '../../daemon/fixtureScreenshot';
import { type FixtureAutomationsMode, fixtureAutomations } from './fixtureAutomations';

import type {
    AccountUsage,
    AutomationDevice,
    BackendAccountSession,
    BackendActor,
    BackendBrowserOrganization,
    BackendMachineView,
    BackendMcpServer,
    BackendMcpServerInput,
    BackendMcpServerPatch,
    BackendPreferences,
    BackendPreferencesChange,
    BackendResolvedSettings,
    BackendSettingsDocument,
    BackendSettingsScope,
    BackendSpace,
    BackendTask,
    BackendTaskBoard,
    BackendTaskComment,
    BackendTaskInput,
    BackendTeam,
    IntegrationConnection,
    IntegrationDescription,
    MemoryNote,
    MemoryNoteInput,
    OrganizationRoles,
    TaskAssignee,
} from '@clowdy/protocol';
import type { BackendConnection, BackendRequest, BackendResponse, BackendsBridge } from '../../bridge/backends';

/** A development page (`?fixtures`) has backends in memory: Clowdy Cloud signed out, and a team's with machines in each state. With `&signedOut` nobody is signed in anywhere. With `&organizations` Clowdy Cloud is signed in with a Personal organization and two of a team, and with `&organizations=member` the person is a member of the first. */

const NOW = Date.now();
const TEAM: BackendTeam = { id: 'team_design', name: 'Design team', role: 'admin' };
const SPACES: BackendSpace[] = [{ id: 'space_site', teamId: TEAM.id, name: 'Website' }];
const MACHINES: BackendMachineView[] = [
    {
        id: 'machine_mac',
        name: 'Studio Mac',
        ownerUserId: 'user_max',
        platform: 'darwin',
        arch: 'arm64',
        capabilities: null,
        online: true,
        lastSeenAt: NOW,
        ownerName: 'Max',
        workspace: { access: 'owner' },
        controllerRequired: true,
        hasDesktopSession: true,
        organizationShares: [{ teamId: TEAM.id, mode: 'all', userIds: [], canUse: true, canManage: true }],
    },
    {
        id: 'machine_linux',
        name: 'Build box',
        ownerUserId: 'user_max',
        platform: 'linux',
        arch: 'x64',
        capabilities: null,
        online: false,
        lastSeenAt: NOW - 3 * 60 * 60_000,
        workspace: { access: 'owner' },
        controllerRequired: true,
    },
];
const MAC_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';
/** Desktop apps signed in to the fixture account: this one, one that is a device too, and one from before apps told their name. */
const DESKTOP_APPS: BackendAccountSession[] = [
    {
        id: 'app_mac',
        expiresAt: null,
        current: true,
        name: 'MacBook Pro',
        platform: 'darwin',
        updatedAt: NOW,
    },
    {
        id: 'app_pc',
        expiresAt: null,
        current: false,
        name: 'MAKSIMKACHUE7A6',
        platform: 'windows',
        machineId: 'machine_pc',
        updatedAt: NOW - 60 * 60_000,
    },
    { id: 'app_old', expiresAt: null, current: false, updatedAt: NOW - 9 * 24 * 60 * 60_000 },
];
const BROWSERS: BackendAccountSession[] = [
    {
        id: 'browser_mac',
        expiresAt: null,
        current: false,
        userAgent: `${MAC_AGENT} Chrome/140.0.0.0 Safari/537.36`,
        updatedAt: NOW - 2 * 60 * 60_000,
    },
    {
        id: 'browser_pad',
        expiresAt: null,
        current: false,
        userAgent: 'Mozilla/5.0 (iPad; CPU OS 26_0 like Mac OS X) Version/26.0 Safari/604.1',
        updatedAt: NOW - 24 * 60 * 60_000,
    },
];

const CONNECTIONS: BackendConnection[] = [
    {
        id: 'cloud',
        kind: 'remote',
        builtin: true,
        name: 'Clowdy Cloud',
        url: 'https://cloud.clowdy.app',
        backendId: null,
        user: null,
        ca: null,
        status: 'signedOut',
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

const MAX: TaskAssignee = { kind: 'user', id: 'user_max', name: 'Max' };
const ANA: TaskAssignee = { kind: 'user', id: 'user_ana', name: 'Ana' };
const REVIEW: TaskAssignee = { kind: 'role', id: 'review', name: 'Review' };
const SECURITY: TaskAssignee = { kind: 'role', id: 'security', name: 'Security check' };
/** Who tasks of the Space can be assigned to. */
const ASSIGNEES = [MAX, ANA, REVIEW, SECURITY];
/** Who left and a role that was removed: still on their tasks. */
const GONE: TaskAssignee[] = [
    { kind: 'user', id: 'user_dana', name: 'Dana' },
    { kind: 'role', id: 'copywriter', name: 'Copywriter' },
];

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
        assignees: [],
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
    const labels = [{ id: 'label_design', name: 'Design', color: '#5e6ad2' }];
    const tasks: BackendTask[] = [
        fixtureTask(1, 'Redesign the landing page', 'st_doing', {
            labelIds: ['label_design'],
            assignees: [MAX, REVIEW],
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
            assignees: [SECURITY],
        }),
        fixtureTask(4, 'Translate the help pages', 'st_done', { assignees: [ANA, REVIEW, ...GONE] }),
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

        if (body.assignees || body.addAssignees || body.removeAssignees)
            task.assignees = changedAssignees(body.assignees ? [] : task.assignees, {
                add: (body.assignees ?? body.addAssignees ?? []).map(
                    item => ASSIGNEES.find(known => assigneeKey(known) === assigneeKey(item))!
                ),
                remove: body.removeAssignees,
            });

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

        if (method === 'GET' && path === `${base}${ASSIGNEES_WITH_ROLES}`) return ASSIGNEES;
        if (method === 'GET' && path === `${base}/assignees`) return ASSIGNEES.filter(({ kind }) => kind === 'user');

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

const MEMORY_SEEDS: Record<string, Record<string, Array<MemoryNoteInput & { author?: BackendActor }>>> = {
    team: {
        personal: [
            {
                name: 'prefers-short-replies',
                description: 'Wants short answers without filler',
                type: 'feedback',
                body: 'Keep replies short and lead with the result.',
            },
            {
                name: 'role',
                description: 'Frontend engineer who owns the design system',
                type: 'user',
                body: 'Works mostly on the design system and the desktop app.',
            },
        ],
        'space:space_site': [
            {
                name: 'deploy-target',
                description: 'The site deploys from main to the static host',
                type: 'project',
                body: 'Every merge to `main` publishes the site.',
                author: { kind: 'agent', machineId: 'machine_mac', ownerUserId: 'user_max', chatId: 'chat_1' },
            },
        ],
    },
};

/** The Organizations of an account and their AI roles, with the routes of the backend. The server of a team alone has none of its own. */
function fixtureOrganizations(mode: string | null) {
    const organizations: BackendBrowserOrganization[] = [
        ...(mode === null
            ? []
            : [{ id: 'org_max', shortId: 'personal', name: 'Personal', role: 'admin' as const, personal: true }]),
        { ...TEAM, shortId: 'design', personal: false, ...(mode === 'member' && { role: 'member' as const }) },
        ...(mode === null
            ? []
            : [{ id: 'team_studio', shortId: 'studio', name: 'Studio', role: 'admin' as const, personal: false }]),
    ];
    const lists = new Map<string, Pick<OrganizationRoles, 'roles' | 'revision'>>([
        [
            'team_studio',
            {
                revision: 2,
                roles: [
                    ...builtinRoles().map(role =>
                        role.id === 'review'
                            ? { ...role, instructions: 'Name the file and the line of every defect.' }
                            : role
                    ),
                    {
                        id: 'role-docs',
                        label: 'Documentation',
                        description: 'Write and update project documentation',
                        models: [{ kind: 'model', engine: 'claude', model: 'opus', effort: 'high' }],
                    },
                ],
            },
        ],
    ]);
    const rolesOf = ({ id, role, personal }: BackendBrowserOrganization): OrganizationRoles => ({
        teamId: id,
        ...(lists.get(id) ?? { roles: builtinRoles(), revision: 0 }),
        ...(personal && { personal }),
        canEdit: role === 'admin',
    });
    const answer = ({ method, path, body }: Pick<BackendRequest, 'method' | 'path' | 'body'>) => {
        const match = /^\/v1\/organizations\/([^/]+)\/roles$/.exec(path);
        const organization = match && organizations.find(({ id }) => id === decodeURIComponent(match[1]!));
        if (!organization) return undefined;
        if (method === 'PUT') {
            const { roles, revision } = body as Pick<OrganizationRoles, 'roles' | 'revision'>;
            if (organization.role !== 'admin') return { ok: false as const, status: 403, error: 'forbidden' };
            const current = rolesOf(organization);
            if (revision !== current.revision)
                return { ok: false as const, status: 409, error: 'stale', details: { reason: 'stale', current } };
            lists.set(organization.id, { roles, revision: revision + 1 });
        }
        return { ok: true as const, status: 200, body: structuredClone(rolesOf(organization)) };
    };
    return { organizations, rolesOf, answer };
}

/**
 * The agent memory of one fixture backend: personal notes of its user and notes per Space, with the routes of the backend. Answers
 * `undefined` for a path that is not a memory route.
 */
function fixtureMemory(connectionId: string) {
    const scopes = new Map<string, MemoryNote[]>();
    let ids = 0;
    const create = (input: MemoryNoteInput, author: BackendActor = ME_ACTOR): MemoryNote => {
        const now = Date.now();

        return { ...input, id: `mem_${connectionId}_${++ids}`, revision: 1, author, createdAt: now, updatedAt: now };
    };

    for (const [scope, notes] of Object.entries(MEMORY_SEEDS[connectionId] ?? {}))
        scopes.set(
            scope,
            notes.map(({ author, ...input }) => create(input, author))
        );

    const valid = (input: Partial<MemoryNoteInput>) =>
        (input.name === undefined ||
            (input.name.length <= MEMORY_LIMITS.name &&
                MEMORY_NAME_PATTERN.test(input.name) &&
                !MEMORY_RESERVED_NAMES.includes(input.name))) &&
        (input.description === undefined ||
            (input.description.trim() !== '' &&
                !input.description.includes('\n') &&
                input.description.length <= MEMORY_LIMITS.description)) &&
        (input.type === undefined || MEMORY_NOTE_TYPES.includes(input.type)) &&
        (input.body === undefined || input.body.length <= MEMORY_LIMITS.body);
    const notesOf = (scope: string) => {
        let notes = scopes.get(scope);

        if (!notes) {
            notes = [];
            scopes.set(scope, notes);
        }

        return notes;
    };
    const sorted = (notes: MemoryNote[]) =>
        [...notes]
            .sort(
                (a, b) =>
                    MEMORY_NOTE_TYPES.indexOf(a.type) - MEMORY_NOTE_TYPES.indexOf(b.type) ||
                    a.name.localeCompare(b.name)
            )
            .map(({ body: _body, ...summary }) => summary);

    return (method: string, path: string, body: unknown): unknown => {
        if (method === 'GET' && path === '/v1/memory/summary')
            return {
                personal: notesOf('personal').length,
                spaces: SPACES.map(space => ({ spaceId: space.id, count: notesOf(`space:${space.id}`).length })),
            };

        const match = /^\/v1\/(?:spaces\/([^/]+)\/)?memory(?:\/([^/]+))?$/.exec(path);

        if (!match) return undefined;

        const notes = notesOf(match[1] ? `space:${decodeURIComponent(match[1])}` : 'personal');
        const id = match[2] && decodeURIComponent(match[2]);

        if (!id && method === 'GET') return { notes: sorted(notes) };

        if (!id && method === 'POST') {
            const input = body as MemoryNoteInput;

            if (!valid(input) || notes.length >= MEMORY_LIMITS.notes) return 'invalid';

            if (notes.some(note => note.name === input.name)) return 'conflict';

            const note = create(input);
            notes.push(note);

            return note;
        }

        if (id === 'import' && method === 'POST') {
            const skipped: string[] = [];
            let imported = 0;
            const inputs = (body as { notes: MemoryNoteInput[] }).notes;

            // Over the limit or with one invalid note, the whole import is refused.
            if (inputs.length > MEMORY_LIMITS.notes || !inputs.every(valid)) return 'invalid';

            for (const input of inputs) {
                if (notes.some(note => note.name === input.name) || notes.length >= MEMORY_LIMITS.notes)
                    skipped.push(input.name);
                else {
                    notes.push(create(input));
                    imported++;
                }
            }

            return { imported, skipped };
        }

        const note = notes.find(candidate => candidate.id === id || candidate.name === id);

        if (!note) return undefined;

        if (method === 'GET') return note;

        if (method === 'DELETE') {
            notes.splice(notes.indexOf(note), 1);

            return { noteId: note.id };
        }

        if (method === 'PATCH') {
            const { expectedRevision, ...input } = body as Partial<MemoryNoteInput> & { expectedRevision?: number };

            if (!valid(input)) return 'invalid';

            // A patch must change something.
            if (!(Object.keys(input) as Array<keyof MemoryNoteInput>).some(key => input[key] !== note[key]))
                return 'invalid';

            if (expectedRevision !== undefined && expectedRevision !== note.revision) return 'conflict';

            if (input.name !== undefined && notes.some(other => other !== note && other.name === input.name))
                return 'conflict';

            Object.assign(note, input, { revision: note.revision + 1, updatedAt: Date.now(), author: ME_ACTOR });

            return note;
        }

        return undefined;
    };
}

/** Each fixture bridge keeps shared MCP metadata isolated from other fixture pages. */
function fixtureMcpServers() {
    const base = {
        teamId: TEAM.id,
        enabled: true,
        access: { mode: 'all' as const, userIds: [] },
        canUse: true,
        canManage: true,
        accountEnabled: true,
        createdByUserId: 'user_max',
        createdAt: NOW,
        updatedAt: NOW,
    };
    const servers: BackendMcpServer[] = [
        {
            ...base,
            id: 'mcp_linear',
            spaceId: null,
            name: 'linear',
            transport: 'http',
            url: 'https://mcp.linear.app/mcp',
            headerNames: [],
            hasBearerToken: false,
        },
        {
            ...base,
            id: 'mcp_context7',
            spaceId: null,
            name: 'context7',
            transport: 'http',
            url: 'https://mcp.context7.com/mcp',
            headerNames: ['Authorization', 'X-Team'],
            hasBearerToken: true,
        },
        {
            ...base,
            id: 'mcp_website',
            spaceId: 'space_site',
            name: 'website-tools',
            transport: 'stdio',
            command: 'bunx',
            args: ['@modelcontextprotocol/server-filesystem', '/workspace/website'],
            envKeys: ['API_KEY'],
            access: { mode: 'selected', userIds: ['user_anna'] },
        },
    ];
    let ids = 0;
    // The fixture only needs to track saved keys: secret values never leave a write request.
    const validSecrets = (input: BackendMcpServerPatch, previous?: BackendMcpServer) =>
        (['env', 'headers'] as const).every(field => {
            const value = input[field];
            if (value === undefined) return true;
            if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
            const keys = field === 'env' ? previous?.envKeys : previous?.headerNames;
            return Object.entries(value).every(
                ([key, secret]) =>
                    typeof secret === 'string' ||
                    (secret === null &&
                        keys?.some(saved =>
                            field === 'headers' ? saved.toLowerCase() === key.toLowerCase() : saved === key
                        ))
            );
        });
    const apply = (server: BackendMcpServer, input: BackendMcpServerPatch) => {
        const { env, headers, access, ...config } = input;
        Object.assign(server, config);
        if (access)
            server.access = {
                mode: access.mode,
                userIds: access.mode === 'selected' ? [...(access.userIds ?? [])] : [],
            };
        if (env !== undefined) server.envKeys = Object.keys(env).sort();
        if (headers !== undefined) {
            server.headerNames = Object.keys(headers).sort();
            server.hasBearerToken = server.headerNames.some(name => name.toLowerCase() === 'authorization');
        }
        server.updatedAt = Date.now();
    };
    return (method: string, path: string, body: unknown) => {
        const url = new URL(path, 'https://fixture.invalid');
        const collection = /^\/v1\/organizations\/([^/]+)\/mcp(?:\/([^/]+)(\/account-preference)?)?$/.exec(
            url.pathname
        );
        const resource = /^\/v1\/organizations\/([^/]+)\/resources\/mcp\/([^/]+)\/access$/.exec(url.pathname);
        const match = collection ?? resource;
        if (!match || decodeURIComponent(match[1]!) !== TEAM.id) return undefined;
        const id = match[2] && decodeURIComponent(match[2]);
        const server = servers.find(item => item.id === id);
        if (resource) {
            if (!server) return 'not_found';
            if (method === 'DELETE') return 'invalid';
            if (method === 'PUT') {
                const input = body as BackendMcpServerInput['access'];
                if (!input || !['all', 'selected'].includes(input.mode)) return 'invalid';
                apply(server, { access: input });
            } else if (method !== 'GET') return 'invalid';
            return {
                teamId: server.teamId,
                resourceType: 'mcp',
                resourceId: server.id,
                ...server.access,
                updatedAt: server.updatedAt,
            };
        }
        if (!id) {
            if (method === 'GET') {
                const spaceId = url.searchParams.get('spaceId');
                return {
                    servers: servers
                        .filter(item => spaceId === null || item.spaceId === null || item.spaceId === spaceId)
                        .sort((a, b) => Number(a.spaceId !== null) - Number(b.spaceId !== null)),
                };
            }
            if (method !== 'POST') return 'invalid';
            const input = body as BackendMcpServerInput;
            if (!input?.name || !['http', 'stdio'].includes(input.transport) || !validSecrets(input)) return 'invalid';
            const created: BackendMcpServer = {
                ...base,
                access: { mode: 'all', userIds: [] },
                id: `mcp_fixture_${++ids}`,
                spaceId: null,
                name: input.name,
                transport: input.transport,
            };
            apply(created, input);
            servers.push(created);
            return created;
        }
        if (!server) return 'not_found';
        if (collection?.[3]) {
            if (method !== 'PUT' || typeof (body as { enabled?: unknown })?.enabled !== 'boolean') return 'invalid';
            server.accountEnabled = (body as { enabled: boolean }).enabled;
            return server;
        }
        if (method === 'DELETE') {
            servers.splice(servers.indexOf(server), 1);
            return { ok: true };
        }
        if (method === 'PATCH') {
            const input = body as BackendMcpServerPatch;
            if (!input || !validSecrets(input, server)) return 'invalid';
            apply(server, input);
            return server;
        }
        return 'invalid';
    };
}

/** The connected services of the fixture team. `&services=none`: none yet, and `member`: as a member sees them. */
function fixtureServices(mode: string | null) {
    const names = (en: string, es: string, ru: string) => ({ en, es, ru });
    const services: IntegrationDescription[] = [
        {
            id: 'github',
            name: 'GitHub',
            signIn: true,
            fields: [],
            triggers: [
                {
                    id: 'opened',
                    label: names('Pull request opened', 'Pull request abierto', 'Открыт pull request'),
                    hint: names(
                        'Once for each pull request, when it is ready and fits. New commits start nothing.',
                        'Una vez por pull request, cuando está listo y encaja. Los commits nuevos no inician nada.',
                        'Один раз для каждого pull request, когда он готов и подходит. Новые коммиты ничего не запускают.'
                    ),
                    once: true,
                    repository: true,
                    conditions: [
                        { id: 'base', label: names('Base branch', 'Rama base', 'Базовая ветка'), values: 'text' },
                        { id: 'labels', label: names('Labels', 'Etiquetas', 'Метки'), values: 'text' },
                    ],
                },
                {
                    id: 'tagged',
                    label: names('Agent tagged', 'Agente mencionado', 'Агент упомянут'),
                    hint: names(
                        'Write this in a comment or a review of a pull request',
                        'Escribe esto en un comentario o una revisión de un pull request',
                        'Напиши это в комментарии или ревью pull request'
                    ),
                    repository: true,
                    write: '@clowdy',
                    conditions: [],
                },
            ],
        },
    ];
    const isAdmin = mode !== 'member';
    let connections: IntegrationConnection[] =
        mode === 'none'
            ? []
            : [
                  {
                      id: 'int_acme',
                      service: 'github',
                      name: 'acme',
                      createdAt: 1,
                      ...(isAdmin && { account: 'acme', lastEventAt: Date.now() - 120_000 }),
                  },
                  ...(mode === 'two'
                      ? [
                            {
                                id: 'int_long',
                                service: 'github',
                                name: 'a-company-with-the-longest-name-on-github',
                                createdAt: 2,
                                account: 'a-company-with-the-longest-name-on-github',
                            },
                        ]
                      : []),
              ];
    return (method: string, path: string) => {
        const url = new URL(path, 'https://fixture.invalid');
        const match = /^\/v1\/organizations\/([^/]+)\/integrations(?:\/([^/]+)(\/check|\/find)?)?$/.exec(url.pathname);
        if (!match || decodeURIComponent(match[1]!) !== TEAM.id) return undefined;
        const [, , id, what] = match;
        if (what === '/check')
            return {
                ok: false,
                message: 'The Clowdy app is suspended there',
                words: names(
                    'The Clowdy app is suspended there',
                    'La aplicación de Clowdy está suspendida allí',
                    'Приложение Clowdy там приостановлено'
                ),
            };
        if (what === '/find') {
            const name = url.searchParams.get('text') ?? '';
            return { found: name.length > 2 ? [{ id: `id_${name}`, name }] : [] };
        }
        if (id && method === 'DELETE') {
            connections = connections.filter(each => each.id !== id);
            return { id, told: false };
        }
        return {
            services,
            connections,
            ...(isAdmin && { connectAt: { github: 'https://cloud.clowdy.app/connect/github?organization=team' } }),
        };
    };
}

const ME: NonNullable<BackendConnection['user']> = { id: 'user_max', name: 'Max' };

/** Seven months of a device that is gone, as Clowdy Cloud has them. */
function usageOfRemovedDevice(): AccountUsage['sources'][number] {
    const counts = Array.from({ length: 7 }, (_, index) => {
        const month = new Date();
        month.setDate(1);
        month.setMonth(month.getMonth() - 10 + index);
        const share = 0.4 + 0.12 * index;
        return {
            period: month.toLocaleDateString('en-CA').slice(0, 7),
            engine: 'claude',
            model: 'claude-opus-5-5',
            inputTokens: Math.round(2.1e10 * share),
            cacheInputTokens: Math.round(2.1e10 * share),
            cacheReadTokens: Math.round(2e10 * share),
            outputTokens: Math.round(9e7 * share),
            costUsd: 3_400 * share,
            chats: Math.round(900 * share),
            threads: Math.round(500 * share),
            messages: Math.round(3_100 * share),
            runs: Math.round(2_000 * share),
            worktrees: Math.round(120 * share),
        };
    });
    return {
        sourceId: 'f'.repeat(32),
        machineId: 'machine_gone',
        startedAt: new Date(`${counts[0]!.period}-01T12:00:00`).getTime(),
        counts,
        spaceNames: {},
    };
}

/** A device that is ready when it is online, and else what is missing with what it said an hour ago. */
function automationDevice({ id, name, ownerName = ME.name, online }: BackendMachineView): AutomationDevice {
    const yes = { answer: 'yes', reason: 'ready', fixedBy: 'nobody' } as const;
    return {
        machineId: id,
        name,
        ownerName,
        online,
        readiness: {
            ready: online,
            checks: [
                { id: 'organization', ...yes },
                online ? { id: 'online', ...yes } : { id: 'online', answer: 'no', reason: 'offline', fixedBy: 'owner' },
                online
                    ? { id: 'agents', ...yes }
                    : { id: 'agents', answer: 'no', reason: 'agent_signed_out', fixedBy: 'owner', subject: 'Claude' },
                { id: 'git', ...yes, reason: 'organization_git', subject: 'website' },
            ],
            agents: online
                ? [
                      { id: 'claude', name: 'Claude', answer: 'yes', reason: 'ready', account: 'subscription' },
                      { id: 'codex', name: 'Codex', answer: 'yes', reason: 'ready', account: 'api-key' },
                  ]
                : [{ id: 'claude', name: 'Claude', answer: 'no', reason: 'agent_signed_out' }],
            pullRequestAccounts: [{ host: 'github.com', login: 'clowdy[bot]' }],
            checkedAt: Date.now() - (online ? 0 : 3_600_000),
        },
    };
}

export function fixtureBackends(search = ''): BackendsBridge {
    const memories = new Map<string, ReturnType<typeof fixtureMemory>>();
    const mcps = new Map<string, ReturnType<typeof fixtureMcpServers>>();
    const boards = new Map<string, ReturnType<typeof fixtureBoard>>();
    const documents = new Map<string, BackendSettingsDocument>();
    const preferences = new Map<string, BackendPreferences>();
    const doc = (id: string, scope: BackendSettingsScope): BackendSettingsDocument =>
        documents.get(`${id}:${scope}`) ?? { values: {}, revision: 0 };
    const params = new URLSearchParams(search);
    const isSignedOut = params.has('signedOut');
    const automationsMode = (params.get('automations') ?? undefined) as FixtureAutomationsMode | undefined;
    const automations = fixtureAutomations({ spaceId: SPACES[0]!.id, machines: MACHINES, mode: automationsMode });
    const team: BackendTeam = automationsMode === 'member' ? { ...TEAM, role: 'member' } : TEAM;
    let syncsUsage = true;
    const organizationsMode = params.get('organizations');
    const services = fixtureServices(params.get('services'));
    const { organizations, rolesOf, answer: answerRoles } = fixtureOrganizations(organizationsMode);
    let connections = isSignedOut ? CONNECTIONS.filter(connection => connection.id === 'cloud') : CONNECTIONS;
    if (organizationsMode !== null)
        connections = connections
            .filter(connection => connection.id === 'cloud')
            .map(connection => ({ ...connection, backendId: 'backend_cloud', user: ME, status: 'connected' as const }));
    const saved = new Map<string, string>();
    const listeners = new Set<(connections: BackendConnection[]) => void>();
    const emit = () => listeners.forEach(listener => listener(connections));
    const request = async <T>({ connectionId, method, path, body }: BackendRequest): Promise<BackendResponse<T>> => {
        const answer = (body: unknown) => ({ ok: true as const, status: 200, body: body as T });

        const automated = connectionId === 'team' ? await automations({ method, path, body }) : undefined;
        if (automated) return automated as BackendResponse<T>;

        const roles = answerRoles({ method, path, body });
        if (roles) return roles as BackendResponse<T>;

        let mcp = mcps.get(connectionId);
        if (!mcp) {
            mcp = fixtureMcpServers();
            mcps.set(connectionId, mcp);
        }
        const servicesAnswer = services(method, path);
        if (servicesAnswer !== undefined) return answer(structuredClone(servicesAnswer));
        const mcpAnswer = mcp(method, path, body);
        if (mcpAnswer === 'invalid') return { ok: false, status: 400, error: 'invalid' };
        if (mcpAnswer === 'not_found') return { ok: false, status: 404, error: 'not_found' };
        if (mcpAnswer !== undefined) return answer(structuredClone(mcpAnswer));

        const scope =
            path === '/v1/settings/user'
                ? 'user'
                : path === '/v1/teams/team_design/settings'
                  ? 'team'
                  : path === '/v1/spaces/space_site/settings'
                    ? 'space'
                    : undefined;
        const canEditPolicy = connectionId === 'team';
        if (method === 'GET' && path === '/v1/spaces/space_site') return answer(SPACES[0]);
        if (method === 'GET' && path === '/v1/spaces/space_site/settings/resolved') {
            const resolved: BackendResolvedSettings = {
                values: { branchPrefix: 'clowdy', pullRequestAttribution: true, archiveRetention: 30, delegation: {} },
                sources: {},
                user: doc(connectionId, 'user'),
                space: doc(connectionId, 'space'),
                team: doc(connectionId, 'team'),
                canEditPolicy,
                roles: rolesOf(organizations.find(({ id }) => id === TEAM.id)!),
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
        if (path.startsWith('/v1/usage')) {
            if (method === 'PATCH') syncsUsage = (body as { sync: boolean }).sync;
            return answer(
                method === 'PATCH'
                    ? { sync: syncsUsage }
                    : { sync: syncsUsage, sources: syncsUsage ? [usageOfRemovedDevice()] : [] }
            );
        }
        if (path === '/v1/preferences') {
            const kept = preferences.get(connectionId) ?? { values: {}, revision: 0 };
            if (method === 'GET') return answer(structuredClone(kept));
            const { values, onlyIfUnset } = body as BackendPreferencesChange;
            const next = {
                values: onlyIfUnset ? { ...values, ...kept.values } : { ...kept.values, ...values },
                revision: kept.revision + 1,
            };
            preferences.set(connectionId, next);
            return answer(structuredClone(next));
        }
        if (method === 'GET' && path === '/v1/directory')
            return answer({
                account: ME,
                organizations,
                spaces: SPACES,
            });
        if (method === 'GET' && path.startsWith('/v1/invitations?')) return answer([]);
        if (method === 'GET' && path.startsWith('/v1/members?'))
            return answer({
                users: [
                    { ...ME, email: 'max@example.com', disabled: false },
                    { id: 'user_anna', name: 'Anna', email: 'anna@example.com', disabled: false },
                ],
                memberships: [
                    { teamId: TEAM.id, userId: ME.id, role: 'admin', spaceAccess: 'all' },
                    { teamId: TEAM.id, userId: 'user_anna', role: 'member', spaceAccess: 'all' },
                ],
                serviceUsers: [{ id: 'svc_automations', name: 'Automations', serviceKind: 'automations' }],
            });
        if (method === 'GET' && path === `/v1/organizations/${TEAM.id}/machines`)
            return answer(
                MACHINES.filter(machine => machine.organizationShares?.some(share => share.teamId === TEAM.id)).map(
                    machine => ({
                        ...machine,
                        share: machine.organizationShares!.find(share => share.teamId === TEAM.id)!,
                    })
                )
            );
        const readinessMatch = /^\/v1\/organizations\/[^/]+\/automation-devices\?machineId=([^&]+)/.exec(path);
        if (method === 'GET' && readinessMatch) {
            const target = MACHINES.find(machine => machine.id === decodeURIComponent(readinessMatch[1]!));
            return target
                ? answer({ devices: [automationDevice(target)] })
                : { ok: false, status: 404, error: 'not_found' };
        }
        const accessMatch = /^\/v1\/organizations\/([^/]+)\/resources\/machine\/([^/]+)\/access$/.exec(path);
        if (accessMatch) {
            const teamId = decodeURIComponent(accessMatch[1]!);
            const target = MACHINES.find(machine => machine.id === decodeURIComponent(accessMatch[2]!));
            if (!target) return { ok: false, status: 404, error: 'not_found' };
            if (method === 'DELETE') {
                target.organizationShares = target.organizationShares?.filter(share => share.teamId !== teamId);
                return answer({ ok: true });
            }
            if (method === 'PUT') {
                const input = body as { mode: 'automations' | 'all' | 'members' | 'selected'; userIds?: string[] };
                target.organizationShares = [
                    ...(target.organizationShares ?? []).filter(share => share.teamId !== teamId),
                    { teamId, mode: input.mode, userIds: input.userIds ?? [], canUse: true, canManage: true },
                ];
            }
            const share = target.organizationShares?.find(item => item.teamId === teamId);
            return answer({ ...share, resourceType: 'machine', resourceId: target.id, updatedAt: NOW });
        }
        const preferenceMatch = /^\/v1\/machines\/([^/]+)\/account-preference$/.exec(path);
        if (method === 'PUT' && preferenceMatch) {
            const target = MACHINES.find(machine => machine.id === decodeURIComponent(preferenceMatch[1]!));
            if (target) target.accountEnabled = (body as { enabled: boolean }).enabled;
            return answer({ enabled: target?.accountEnabled });
        }
        if (method === 'GET' && path === '/v1/credentials') return answer(DESKTOP_APPS);
        if (method === 'GET' && path === '/v1/sessions') return answer(BROWSERS);
        if (method === 'GET' && path === '/v1/machines') return answer(MACHINES);
        if (method === 'GET' && path === '/v1/organizations' && organizationsMode !== null)
            return answer(organizations);
        if (method === 'GET' && path === '/v1/teams') return answer([team]);
        if (method === 'GET' && path === '/v1/spaces') return answer(SPACES);
        if (method === 'PUT' && path === '/v1/space-order') return answer(SPACES);
        if (method === 'POST' && path === '/v1/pairings')
            return answer({ code: 'K7QX-92MD', expiresAt: NOW + 10 * 60_000 });
        const controllerPairingMatch = /^\/v1\/machines\/([^/]+)\/controller-pairings$/.exec(path);
        if (method === 'POST' && controllerPairingMatch) {
            const target = MACHINES.find(m => m.id === decodeURIComponent(controllerPairingMatch[1]!));
            if (target) target.controllerRequired = true;
            return answer({ code: 'GAW6-U78F', expiresAt: NOW + 10 * 60_000 });
        }
        if (method === 'POST' && path === '/v1/controller-pairings/redeem') {
            const target = MACHINES.find(m => m.id !== 'machine_macbook') ?? MACHINES[0];
            if (target) {
                target.workspace = { access: 'owner' };
                return answer({ machine: target });
            }
        }
        const revokeControllerMatch = /^\/v1\/machines\/([^/]+)\/controllers\/([^/]+)$/.exec(path);
        if (method === 'DELETE' && revokeControllerMatch) {
            const target = MACHINES.find(m => m.id === decodeURIComponent(revokeControllerMatch[1]!));
            if (target?.controllers) {
                const controllerId = decodeURIComponent(revokeControllerMatch[2]!);
                target.controllers = target.controllers.filter(c => c.id !== controllerId);
            }
            return answer({ ok: true });
        }
        const patchMachineMatch = /^\/v1\/machines\/([^/]+)$/.exec(path);
        if (method === 'PATCH' && patchMachineMatch && body && typeof body === 'object') {
            const target = MACHINES.find(m => m.id === decodeURIComponent(patchMachineMatch[1]!));
            if (target && 'controllerRequired' in body) {
                target.controllerRequired = Boolean((body as { controllerRequired?: unknown }).controllerRequired);
                if (!target.controllerRequired) target.controllers = [];
            }
            if (target) return answer(target);
        }

        let memory = memories.get(connectionId);
        if (!memory) {
            memory = fixtureMemory(connectionId);
            memories.set(connectionId, memory);
        }
        const remembered = memory(method, path, body);

        if (remembered === 'conflict') return { ok: false, status: 409, error: 'conflict' };

        if (remembered === 'invalid') return { ok: false, status: 400, error: 'invalid' };

        if (remembered !== undefined) return answer(structuredClone(remembered));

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
        readBinary: async ({ path }) => {
            const imageId = /\/automations\/daemon\/v1\/runs\/[^/]+\/items\/[^/]+\/images\/([^/?]+)$/.exec(path)?.[1];
            if (!imageId) return { ok: false, status: 404, error: 'not_found' };
            const blob = await fixtureScreenshot(imageId);
            return { ok: true, status: 200, mediaType: blob.type, bytes: await blob.arrayBuffer() };
        },
        // Fixtures start the same each time: nothing outlives the page.
        readCache: async key => saved.get(key) ?? null,
        writeCache: async (key, value) => {
            if (value === null) saved.delete(key);
            else saved.set(key, value);
        },
        list: async () => connections,
        setRemoteDevicesPaused: async () => undefined,
        setWorkPlace: async place => {
            const url = new URL(location.href);
            if (place === 'remote') url.searchParams.set('localWork', 'off');
            else url.searchParams.delete('localWork');
            if (url.href !== location.href) location.assign(url);
        },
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
                    connection.id === input.connectionId
                        ? {
                              ...connection,
                              backendId: connection.backendId ?? `backend_${connection.id}`,
                              user: ME,
                              status: 'connected',
                          }
                        : connection
                );
                emit();

                return connections.find(connection => connection.id === input.connectionId)!;
            }

            const added: BackendConnection = {
                id: `backend_${connections.length}`,
                kind: 'remote',
                name: input.name,
                url: input.url,
                backendId: `backend_${connections.length}`,
                user: ME,
                ca: input.ca ?? null,
                status: 'connected',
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
