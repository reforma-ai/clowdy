// @vitest-environment happy-dom

import { ASSIGNEES_WITH_ROLES, changedAssignees } from '@clowdy/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProjectState } from '../../stores/ProjectState';
import {
    CHANGED_MEANWHILE,
    isProvisionalId,
    type OutboxFailure,
    onOutboxFailure,
    onProvisionalRenamed,
    watchOutboxes,
} from './backendOutbox';
import { Backends } from './backendsStore';
import { BackendTaskSource } from './taskSource';
import { ME, type MockBackends, mockBackends, ok, refused, TEAM_BACKEND } from './testing';

import type { BackendTask, BackendTaskBoard, Project, TaskAssigneeRef } from '@clowdy/protocol';
import type { BackendRequest, BackendResponse } from '../../bridge/backends';
import type { Transport } from '../../daemon/transport';

const SPACE = '/v1/spaces/space_site';
const AWAY = { ...TEAM_BACKEND, status: 'unreachable' as const };
const UNREACHABLE: BackendResponse = { ok: false, status: 0, error: 'unreachable' };

const task = (number: number, patch: Partial<BackendTask> = {}): BackendTask => ({
    id: `task_${number}`,
    backendId: 'backend_team',
    spaceId: 'space_site',
    number,
    key: `WEB-${number}`,
    title: `Task ${number}`,
    description: '',
    statusId: 'st_todo',
    parentId: null,
    dependsOn: [],
    labelIds: [],
    references: [],
    assignees: [],
    assigneeUserId: null,
    createdBy: { kind: 'user', userId: ME.id },
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
    archivedAt: null,
    revision: 1,
    claim: null,
    locations: [],
    ...patch,
});

/** The Space as the backend keeps it: compares revisions, and answers a repeated key with its first answer. */
let server: { tasks: BackendTask[]; labels: BackendTaskBoard['labels']; revision: number; next: number };
let answered: Map<string, unknown>;
/** Refuses or loses a request before the server sees it (`undefined` lets it through). */
let before: (request: BackendRequest) => BackendResponse | undefined;
/** Loses the answer of a request the server did. */
let after: (request: BackendRequest) => BackendResponse | undefined;
let writes: { method: string; path: string; body: Record<string, unknown> }[];
let bridge: MockBackends;
let backends: Backends;
let state: ProjectState;
let source: BackendTaskSource;
let failures: OutboxFailure[];
const stops: (() => void)[] = [];

const board = (): BackendTaskBoard => ({
    space: { id: 'space_site', teamId: 'team', name: 'Website' },
    prefix: 'WEB',
    revision: server.revision,
    statuses: [
        { id: 'st_todo', name: 'Todo', category: 'todo' },
        { id: 'st_done', name: 'Done', category: 'done' },
    ],
    labels: server.labels,
    tasks: server.tasks.filter(item => item.archivedAt === null),
});

function serve(request: BackendRequest): BackendResponse {
    const path = request.path.slice(SPACE.length);
    const body = (request.body ?? {}) as Record<string, any>;

    if (request.method === 'GET') {
        if (path === '/tasks') return ok(structuredClone(board()));
        if (path === '/revision') return ok({ revision: server.revision });
        if (path === '/folders' || path === ASSIGNEES_WITH_ROLES || request.path === '/v1/machines') return ok([]);
        const found = server.tasks.find(item => path === `/tasks/${item.id}`);
        return found
            ? ok({ task: found, comments: [], children: [], dependents: [] })
            : refused('not_found', 'Task not found', 404);
    }

    if (body.idempotencyKey && answered.has(body.idempotencyKey)) return ok(answered.get(body.idempotencyKey));

    const done = (reply: unknown) => {
        server.revision++;
        if (body.idempotencyKey) answered.set(body.idempotencyKey, structuredClone(reply));
        return ok(structuredClone(reply));
    };
    const [, kind, id, action] = path.split('/');

    if (kind === 'labels') {
        if (request.method === 'POST') {
            const label = { id: `label_${body.name}`, name: body.name, color: body.color ?? '#000000' };
            server.labels = [...server.labels, label];
            return done(label);
        }
        server.labels = server.labels.filter(label => label.id !== id);
        server.tasks = server.tasks.map(item =>
            item.labelIds.includes(id!)
                ? { ...item, labelIds: item.labelIds.filter(held => held !== id), revision: item.revision + 1 }
                : item
        );
        return done({ labelId: id });
    }

    if (!id) {
        const made = task(server.next++, {
            title: body.title,
            parentId: body.parent ?? null,
            labelIds: server.labels.filter(label => body.labels?.includes(label.name)).map(label => label.id),
        });
        server.tasks = [...server.tasks, made];
        return done(made);
    }

    const held = server.tasks.find(item => item.id === id);

    if (!held) return refused('not_found', `Task ${id} not found`, 404);
    if (action === 'comments')
        return done({ id: 'c_1', taskId: id, author: held.createdBy, body: body.body, createdAt: 2 });
    if (request.method === 'DELETE') {
        server.tasks = server.tasks.filter(item => item.id !== id);
        return done({ taskId: id });
    }
    if (body.expectedRevision !== undefined && body.expectedRevision !== held.revision)
        return refused('conflict', 'Task changed', 409);

    const next = {
        ...held,
        ...(body.title !== undefined && { title: body.title }),
        ...(body.status !== undefined && { statusId: body.status }),
        assignees: changedAssignees(held.assignees, {
            add: (body.addAssignees ?? []).map((item: TaskAssigneeRef) => ({ ...item, name: item.id })),
            remove: body.removeAssignees,
        }),
        revision: held.revision + 1,
    };
    server.tasks = server.tasks.map(item => (item.id === id ? next : item));
    return done(next);
}

/** Opens a window on the backend; `saved` is the bridge of an earlier one, whose files are still there. */
async function open(connection = TEAM_BACKEND, saved?: MockBackends) {
    bridge = mockBackends([connection]);
    if (saved) Object.assign(bridge, { readCache: saved.readCache, writeCache: saved.writeCache });
    bridge.request.mockImplementation(async request => {
        const early = before(request);
        if (early) return early;
        if (request.method !== 'GET')
            writes.push({
                method: request.method,
                path: request.path.slice(SPACE.length),
                body: request.body as Record<string, unknown>,
            });
        const reply = serve(request);
        return after(request) ?? reply;
    });
    backends = new Backends();
    await backends.start(bridge).loaded;
    state = new ProjectState({} as Transport, { id: 'p1', taskPrefix: 'WEB' } as Project);
    source = new BackendTaskSource({ backendId: 'backend_team', spaceId: 'space_site', uiProjectId: 'p1' }, backends);
    state.useSource(source);
    await flush();
}

const flush = () => vi.advanceTimersByTimeAsync(0);
const titles = () => state.taskList.map(item => item.title);
const create = async (title: string, extra: object = {}) => {
    const result = await source.command({ type: 'task.create', projectId: 'p1', title, ...extra });
    return (result as { data: { task: { id: string } } }).data.task.id;
};

beforeEach(() => {
    vi.useFakeTimers();
    server = { tasks: [task(1), task(2)], labels: [], revision: 1, next: 3 };
    answered = new Map();
    before = () => undefined;
    after = () => undefined;
    writes = [];
    failures = [];
    stops.push(onOutboxFailure(failure => failures.push(failure)));
});

afterEach(() => {
    source.dispose();
    for (const stop of stops.splice(0)) stop();
    vi.useRealTimers();
});

describe('a window without its backend', () => {
    it('starts with the board it read last, keeps the changes over a restart, and sends them in order once', async () => {
        await open();
        await vi.advanceTimersByTimeAsync(1000);
        source.dispose();

        await open(AWAY, bridge);
        expect(source.loaded).toBe(true);
        expect(source.unavailable).toBeUndefined();
        expect(source.offline).toBeTruthy();
        expect(titles()).toEqual(['Task 1', 'Task 2']);

        await source.command({ type: 'task.update', taskId: 'task_1', title: 'One' });
        const parent = await create('Parent');
        await create('Child', { parentId: parent });
        await source.command({ type: 'task.comment.add', taskId: parent, body: 'Hi' });
        await source.command({ type: 'task.delete', taskId: 'task_2' });
        expect(titles()).toEqual(['One', 'Parent', 'Child']);
        expect(source.commentsView(parent)).toMatchObject([{ body: 'Hi' }]);
        await flush();
        source.dispose();

        await open(AWAY, bridge);
        expect(titles()).toEqual(['One', 'Parent', 'Child']);
        expect(source.waitingChanges).toBe(5);
        expect(writes).toEqual([]);

        backends.apply([TEAM_BACKEND]);
        await flush();

        expect(writes.map(({ method, path }) => `${method} ${path}`)).toEqual([
            'PATCH /tasks/task_1',
            'POST /tasks',
            'POST /tasks',
            'POST /tasks/task_3/comments',
            'DELETE /tasks/task_2',
        ]);
        expect(writes[2]!.body).toMatchObject({ title: 'Child', parent: 'task_3' });
        expect(source.waitingChanges).toBe(0);
        expect(state.taskList.map(item => item.key)).toEqual(['WEB-1', 'WEB-3', 'WEB-4']);
        expect(state.tasks.get('task_4')?.parentId).toBe('task_3');
        expect(failures).toEqual([]);

        source.dispose();
        writes = [];
        await open(TEAM_BACKEND, bridge);
        expect(source.waitingChanges).toBe(0);
        expect(writes).toEqual([]);
    });

    it('sends the changes of a Space nobody opened, and puts them on its saved board', async () => {
        await open();
        await vi.advanceTimersByTimeAsync(1000);
        backends.apply([AWAY]);
        await source.command({ type: 'task.update', taskId: 'task_1', title: 'One' });
        await flush();
        source.dispose();
        const saved = bridge;

        bridge = mockBackends([TEAM_BACKEND]);
        Object.assign(bridge, { readCache: saved.readCache, writeCache: saved.writeCache });
        bridge.request.mockImplementation(async request => serve(request));
        backends = new Backends();
        await backends.start(bridge).loaded;
        stops.push(watchOutboxes(backends));
        await vi.advanceTimersByTimeAsync(1000);

        expect(server.tasks[0]!.title).toBe('One');
        const board = await backends.cache.read<BackendTaskBoard>(
            { backendId: 'backend_team', userId: ME.id },
            'space:space_site:board'
        );
        expect(board?.tasks[0]).toMatchObject({ title: 'One', revision: 2 });
    });

    it('keeps the changes of one account from another, and forgets what was read at a sign-out', async () => {
        await open();
        await vi.advanceTimersByTimeAsync(1000);
        backends.apply([AWAY]);
        await source.command({ type: 'task.update', taskId: 'task_1', title: 'One' });
        await flush();

        backends.apply([{ ...TEAM_BACKEND, user: null, status: 'signedOut' }]);
        await flush();
        const account = { backendId: 'backend_team', userId: ME.id };
        expect(await backends.cache.read(account, 'space:space_site:board')).toBeUndefined();

        backends.apply([{ ...TEAM_BACKEND, user: { id: 'user_ana', name: 'Ana' } }]);
        await flush();
        expect(titles()).toEqual(['Task 1', 'Task 2']);
        expect(source.waitingChanges).toBe(0);
        expect(writes).toEqual([]);

        backends.apply([TEAM_BACKEND]);
        await flush();
        expect(writes.map(write => write.path)).toEqual(['/tasks/task_1']);
    });
});

describe('sending', () => {
    it('tries again after a lost answer, and the backend does the change once', async () => {
        await open();
        after = request => (request.method === 'POST' ? UNREACHABLE : undefined);

        const id = await create('Once');
        const renamed = vi.fn();
        stops.push(onProvisionalRenamed(renamed));
        await flush();
        expect(state.tasks.has(id)).toBe(true);

        after = () => undefined;
        await vi.advanceTimersByTimeAsync(1000);

        expect(writes).toHaveLength(2);
        expect(writes[0]!.body.idempotencyKey).toBe(writes[1]!.body.idempotencyKey);
        expect(server.tasks.filter(item => item.title === 'Once')).toHaveLength(1);
        expect(renamed).toHaveBeenCalledExactlyOnceWith(id, 'task_3');
        expect(titles()).toEqual(['Task 1', 'Task 2', 'Once']);

        // What still names the task by its first id, such as an undo, means the same task.
        await source.command({ type: 'task.delete', taskId: id });
        await flush();
        expect(writes.at(-1)).toMatchObject({ method: 'DELETE', path: '/tasks/task_3' });
    });

    it('waits longer after each failure, and at once when the connection comes back', async () => {
        await open();
        before = request => (request.method === 'PATCH' ? { ok: false, status: 503, error: 'unavailable' } : undefined);
        const tries = () => bridge.request.mock.calls.filter(([request]) => request.method === 'PATCH').length;

        await source.command({ type: 'task.update', taskId: 'task_1', title: 'One' });
        await flush();
        expect(tries()).toBe(1);
        await vi.advanceTimersByTimeAsync(1000);
        expect(tries()).toBe(2);
        await vi.advanceTimersByTimeAsync(1000);
        expect(tries()).toBe(2);
        await vi.advanceTimersByTimeAsync(1000);
        expect(tries()).toBe(3);

        before = () => undefined;
        backends.apply([AWAY]);
        backends.apply([TEAM_BACKEND]);
        await flush();
        expect(server.tasks[0]!.title).toBe('One');
        expect(failures).toEqual([]);
    });

    it('holds the changes while the credential is refused', async () => {
        await open();
        before = request => (request.method === 'PATCH' ? refused('unauthorized', undefined, 401) : undefined);
        await source.command({ type: 'task.update', taskId: 'task_1', title: 'One' });
        await flush();

        expect(source.waitingChanges).toBe(1);
        expect(failures).toEqual([]);
    });

    it('drops a change someone else got ahead of, with the later ones of the same task, and keeps the rest', async () => {
        await open();
        backends.apply([AWAY]);
        await source.command({ type: 'task.update', taskId: 'task_1', title: 'Mine' });
        await source.command({ type: 'task.update', taskId: 'task_1', statusId: 'st_done' });
        await source.command({ type: 'task.update', taskId: 'task_2', title: 'Two' });
        server.tasks = server.tasks.map(item =>
            item.id === 'task_1' ? { ...item, title: 'Theirs', revision: 5 } : item
        );
        backends.apply([TEAM_BACKEND]);
        await flush();

        expect(failures).toMatchObject([
            { message: CHANGED_MEANWHILE, op: { subject: 'WEB-1', text: 'Mine' }, dropped: [{ kind: 'task.update' }] },
        ]);
        expect(titles()).toEqual(['Theirs', 'Two']);
        expect(state.tasks.get('task_1')?.statusId).toBe('st_todo');
        expect(source.waitingChanges).toBe(0);
    });

    it('puts assignees over what others changed, and still drops a change made over the old task', async () => {
        await open();
        backends.apply([AWAY]);
        const [ada, writer] = [
            { kind: 'user' as const, id: 'ada', name: 'Ada' },
            { kind: 'role' as const, id: 'writer', name: 'Writer' },
        ];
        await source.command({ type: 'task.update', taskId: 'task_1', assignees: [writer] });
        await source.command({ type: 'task.update', taskId: 'task_1', title: 'Mine' });
        server.tasks = server.tasks.map(item =>
            item.id === 'task_1' ? { ...item, title: 'Theirs', assignees: [ada], revision: 5 } : item
        );
        backends.apply([TEAM_BACKEND]);
        await flush();

        expect(failures).toMatchObject([{ message: CHANGED_MEANWHILE, op: { text: 'Mine' } }]);
        expect(titles()).toEqual(['Theirs', 'Task 2']);
        expect(state.tasks.get('task_1')?.assignees?.map(({ id }) => id)).toEqual(['ada', 'writer']);
    });

    it('drops what was made inside a task the backend refuses to make', async () => {
        await open();
        before = request =>
            request.method === 'POST' && (request.body as { title?: string }).title === 'Bad'
                ? refused('invalid', 'The title is too long', 400)
                : undefined;
        backends.apply([AWAY]);
        const id = await create('Bad');
        await source.command({ type: 'task.comment.add', taskId: id, body: 'Lost' });
        await create('Good');
        backends.apply([TEAM_BACKEND]);
        await flush();

        expect(failures).toMatchObject([{ message: 'The title is too long', dropped: [{ kind: 'comment.add' }] }]);
        expect(titles()).toEqual(['Task 1', 'Task 2', 'Good']);
    });

    it('follows the revision a deleted label gave its tasks, but not a change someone else made', async () => {
        server.labels = [{ id: 'label_a', name: 'A', color: '#000000' }];
        server.tasks = [task(1, { labelIds: ['label_a'] }), task(2, { labelIds: ['label_a'] })];
        await open();
        backends.apply([AWAY]);
        await source.command({ type: 'task.label.delete', labelId: 'label_a' });
        await source.command({ type: 'task.update', taskId: 'task_1', title: 'One' });
        await source.command({ type: 'task.update', taskId: 'task_2', title: 'Two' });
        server.tasks = server.tasks.map(item =>
            item.id === 'task_2' ? { ...item, title: 'Theirs', revision: 2 } : item
        );
        backends.apply([TEAM_BACKEND]);
        await flush();

        expect(titles()).toEqual(['One', 'Theirs']);
        expect(failures.map(({ op }) => op.subject)).toEqual(['WEB-2']);
    });

    it('gives a new label its id in the tasks that carry it', async () => {
        await open();
        const made = await source.command({ type: 'task.label.create', projectId: 'p1', name: 'Bug' });
        const labelId = (made as { data: { label: { id: string } } }).data.label.id;
        expect(isProvisionalId(labelId)).toBe(true);
        await create('Labelled', { labelIds: [labelId] });
        expect(state.taskList.at(-1)?.labelIds).toEqual([labelId]);
        await flush();

        expect(state.labels.map(label => label.id)).toEqual(['label_Bug']);
        expect(state.taskList.at(-1)?.labelIds).toEqual(['label_Bug']);
    });

    it('counts a delete of what is gone already as done', async () => {
        await open();
        server.tasks = [task(1)];
        await source.command({ type: 'task.delete', taskId: 'task_2' });
        await flush();

        expect(failures).toEqual([]);
        expect(titles()).toEqual(['Task 1']);
    });

    it('waits for the id of a new task before a file goes to it, and says so without the backend', async () => {
        await open();
        const uploadBinary = vi
            .spyOn(backends, 'uploadBinary')
            .mockResolvedValue({ id: 'att', createdBy: {} } as never);
        const file = new File(['a'], 'a.txt');
        await source.uploadAttachment(await create('With file'), file);
        expect(uploadBinary.mock.calls[0]?.[2]).toContain('/tasks/task_3/attachments?name=a.txt');

        backends.apply([AWAY]);
        await expect(source.uploadAttachment(await create('Later'), file)).rejects.toThrow();
    });

    it('rejects settled() waiters on dropped dependent provisional writes', async () => {
        await open();
        backends.apply([AWAY]);
        const parent = await create('Parent');
        const child = await create('Child', { parentId: parent });

        before = request =>
            request.method === 'POST' &&
            request.path.endsWith('/tasks') &&
            (request.body as { title?: string }).title === 'Parent'
                ? refused('invalid', 'Bad parent', 400)
                : undefined;

        backends.apply([TEAM_BACKEND]);
        const waiter = source.realId(child);
        await expect(waiter).rejects.toThrow('Bad parent');
    });
});
