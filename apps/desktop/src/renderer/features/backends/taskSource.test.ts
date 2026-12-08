// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProjectState } from '../../stores/ProjectState';
import { Backends } from './backendsStore';
import { BackendTaskSource, CHANGED_MEANWHILE, POLL_INTERVAL_MS } from './taskSource';
import { type MockBackends, mockBackends, ok, refused, TEAM_BACKEND } from './testing';

import type { BackendTask, BackendTaskBoard, Project } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

const SPACE = '/v1/spaces/space_site';
const ME = { kind: 'user', userId: 'user_max' } as const;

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
    assigneeUserId: null,
    createdBy: ME,
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
    revision: 1,
    claim: null,
    locations: [],
    ...patch,
});

let tasks: BackendTask[];
let revision: number;
let bridge: MockBackends;
let backends: Backends;
let local: { command: ReturnType<typeof vi.fn> };
let state: ProjectState;
let source: BackendTaskSource;

const board = (): BackendTaskBoard => ({
    space: { id: 'space_site', teamId: 'team', name: 'Website' },
    prefix: 'WEB',
    revision,
    statuses: [
        { id: 'st_todo', name: 'Todo', category: 'todo' },
        { id: 'st_done', name: 'Done', category: 'done' },
    ],
    labels: [{ id: 'label_a', name: 'Design', color: '#5e6ad2' }],
    tasks,
});

const calls = (method: string, path: string) =>
    bridge.request.mock.calls.filter(([request]) => request.method === method && request.path === path);

const flush = () => vi.advanceTimersByTimeAsync(0);

async function setup(connection = TEAM_BACKEND) {
    tasks = [task(1, { labelIds: ['label_a'], parentId: null }), task(2, { revision: 3 })];
    revision = 1;
    bridge = mockBackends([connection], {
        [`GET ${SPACE}/tasks`]: () => ok(board()),
        [`GET ${SPACE}/revision`]: () => ok({ revision }),
        [`GET ${SPACE}/folders`]: ok([{ id: 'folder_1', spaceId: 'space_site', name: 'website', git: null }]),
        [`GET ${SPACE}/assignees`]: ok([{ id: 'user_max', name: 'Max' }]),
        [`POST ${SPACE}/tasks`]: request => {
            const created = task(3, { title: (request.body as { title: string }).title });

            tasks = [...tasks, created];

            return ok(created);
        },
        [`GET ${SPACE}/tasks/task_1`]: () =>
            ok({
                task: tasks[0],
                comments: [{ id: 'c1', taskId: 'task_1', author: ME, body: 'Hello', createdAt: 5 }],
                children: [],
                dependents: [],
            }),
        [`PATCH ${SPACE}/tasks/task_1`]: request => {
            const { expectedRevision, ...fields } = request.body as Record<string, unknown>;

            // Names the backend resolves are not the ids the board holds: the fixture keeps the fields it knows.
            tasks = [
                { ...tasks[0], ...(fields.title !== undefined && { title: fields.title as string }), revision: 2 },
                ...tasks.slice(1),
            ];
            revision++;

            return ok(tasks[0]);
        },
        [`POST ${SPACE}/tasks/task_1/comments`]: ok({
            id: 'c2',
            taskId: 'task_1',
            author: ME,
            body: 'New',
            createdAt: 6,
        }),
        [`PATCH ${SPACE}/tasks/task_2`]: refused('conflict', 'Task moved on', 409),
    });
    backends = new Backends();
    await backends.start(bridge).loaded;
    local = { command: vi.fn() };
    state = new ProjectState(local as unknown as Transport, { id: 'p1', taskPrefix: 'WEB' } as Project);
    source = new BackendTaskSource({ backendId: 'backend_team', spaceId: 'space_site', uiProjectId: 'p1' }, backends);
    state.useSource(source);
    await flush();
}

const visibility = (value: 'visible' | 'hidden') => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
    document.dispatchEvent(new Event('visibilitychange'));
};

beforeEach(() => {
    vi.useFakeTimers();
    visibility('visible');
});

afterEach(() => {
    source?.dispose();
    vi.useRealTimers();
});

describe('BackendTaskSource board', () => {
    it('maps the board to the local task shapes under the Space id of the window', async () => {
        await setup();

        expect(state.statuses.map(status => status.id)).toEqual(['st_todo', 'st_done']);
        expect(state.labels).toEqual([{ id: 'label_a', name: 'Design', color: '#5e6ad2', projectId: 'p1' }]);
        expect(state.tasks.get('task_1')).toMatchObject({ projectId: 'p1', key: 'WEB-1', labelIds: ['label_a'] });
        expect(state.tasks.get('task_1')).not.toHaveProperty('parentId');
        expect(state.backendExtras.get('task_2')?.revision).toBe(3);
        expect(state.status).toBe('ready');
        expect(source.folderNames.get('folder_1')).toBe('website');
        expect(source.assignees).toEqual([{ id: 'user_max', name: 'Max' }]);
    });

    it('turns a live claim into the working chip of the card', async () => {
        await setup();
        tasks = [
            task(1, { claim: { id: 'cl', taskId: 'task_1', state: 'accepted' } as BackendTask['claim'], revision: 2 }),
        ];
        revision = 2;
        await source.refresh();

        expect(state.claimRunsByTask.get('task_1')?.[0]).toMatchObject({ status: 'running', id: 'claim:cl' });
    });

    it('reads the comments of a task from its detail', async () => {
        await setup();

        const { comments, total } = await source.comments('task_1');

        expect(total).toBe(1);
        expect(comments[0]).toMatchObject({ id: 'c1', body: 'Hello', author: { kind: 'user' } });
    });
});

describe('BackendTaskSource polling', () => {
    it('reads the board again only when the revision moves, and keeps the tasks that did not change', async () => {
        await setup();

        const unchanged = state.tasks.get('task_2');
        const changed = state.tasks.get('task_1');
        const stop = source.watch();

        await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

        expect(calls('GET', `${SPACE}/revision`)).toHaveLength(1);
        expect(calls('GET', `${SPACE}/tasks`)).toHaveLength(1);

        tasks = [task(1, { title: 'Renamed', revision: 2 }), task(2, { revision: 3 })];
        revision = 2;
        await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

        expect(calls('GET', `${SPACE}/tasks`)).toHaveLength(2);
        expect(state.tasks.get('task_1')?.title).toBe('Renamed');
        expect(state.tasks.get('task_1')).not.toBe(changed);
        expect(state.tasks.get('task_2')).toBe(unchanged);

        stop();
    });

    it('stops when the last watcher leaves, and while the window is hidden', async () => {
        await setup();

        const stop = source.watch();
        const stopAgain = source.watch();

        stop();
        await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
        expect(calls('GET', `${SPACE}/revision`)).toHaveLength(1);

        visibility('hidden');
        await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);
        expect(calls('GET', `${SPACE}/revision`)).toHaveLength(1);

        visibility('visible');
        await flush();
        expect(calls('GET', `${SPACE}/revision`)).toHaveLength(2);

        stopAgain();
        await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);
        expect(calls('GET', `${SPACE}/revision`)).toHaveLength(2);
    });

    it('does not poll after it is disposed', async () => {
        await setup();
        source.watch();
        source.dispose();
        await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 2);

        expect(calls('GET', `${SPACE}/revision`)).toHaveLength(0);
    });
});

describe('BackendTaskSource writes', () => {
    it('creates a task with the status, the parent and the label names', async () => {
        await setup();

        const result = await source.command({
            type: 'task.create',
            projectId: 'p1',
            title: 'New one',
            statusId: 'st_todo',
            parentId: 'task_1',
            labelIds: ['label_a'],
        });

        expect(result).toMatchObject({ ok: true, data: { task: { key: 'WEB-3', title: 'New one' } } });
        expect(calls('POST', `${SPACE}/tasks`)[0][0].body).toEqual({
            title: 'New one',
            status: 'st_todo',
            parent: 'task_1',
            labels: ['Design'],
        });
        expect(state.tasks.has('task_3')).toBe(true);
        expect(local.command).not.toHaveBeenCalled();
    });

    it('updates with the revision it holds, and takes the answer in', async () => {
        await setup();

        const result = await source.command({
            type: 'task.update',
            taskId: 'task_1',
            statusId: 'st_done',
            title: 'Done it',
            parentId: null,
            dependsOn: ['task_2'],
            labelIds: [],
        });

        expect(result.ok).toBe(true);
        expect(calls('PATCH', `${SPACE}/tasks/task_1`)[0][0].body).toEqual({
            title: 'Done it',
            status: 'st_done',
            parent: null,
            dependsOn: ['task_2'],
            labels: [],
            expectedRevision: 1,
        });
        expect(state.backendExtras.get('task_1')?.revision).toBe(2);
        expect(state.tasks.get('task_1')?.title).toBe('Done it');
    });

    it('adds a comment and sets the assignee', async () => {
        await setup();

        const added = await source.command({ type: 'task.comment.add', taskId: 'task_1', body: 'New' });

        expect(added).toMatchObject({ ok: true, data: { comment: { id: 'c2', body: 'New' } } });
        expect(calls('POST', `${SPACE}/tasks/task_1/comments`)[0][0].body).toEqual({ body: 'New' });

        await source.assign('task_1', 'user_max');
        expect(calls('PATCH', `${SPACE}/tasks/task_1`)[0][0].body).toEqual({
            assigneeUserId: 'user_max',
            expectedRevision: 1,
        });
    });

    it('re-reads the board and says the task changed meanwhile on a conflict', async () => {
        await setup();

        const before = calls('GET', `${SPACE}/tasks`).length;
        const result = await source.command({ type: 'task.update', taskId: 'task_2', title: 'Mine' });

        expect(result).toMatchObject({ ok: false, error: { code: 'conflict', message: CHANGED_MEANWHILE } });

        await flush();
        expect(calls('GET', `${SPACE}/tasks`).length).toBe(before + 1);
    });

    it('refuses what the backend has no route for, without sending anything', async () => {
        await setup();

        for (const input of [
            { type: 'task.archive', taskId: 'task_1' },
            { type: 'task.delete', taskId: 'task_1' },
            { type: 'task.comment.edit', taskId: 'task_1', commentId: 'c1', body: 'x' },
            { type: 'task.label.create', projectId: 'p1', name: 'x' },
            { type: 'task.start', taskId: 'task_1' },
        ] as const) {
            const result = await source.command(input as never);

            expect(result.ok).toBe(false);
        }

        expect(bridge.request.mock.calls.filter(([request]) => request.method !== 'GET')).toEqual([]);
        expect(source.supports('archive')).toBe(false);
        expect(source.whyNot('start')).toBe('Starting chats from tasks of a shared Space comes later');
    });
});

describe('BackendTaskSource unreachable backend', () => {
    it('keeps the last board, says why, refuses writes, and recovers with the connection', async () => {
        await setup();

        const down = { ...TEAM_BACKEND, status: 'unreachable' as const, detail: 'The connection timed out' };

        bridge.send([down]);
        backends.apply([down]);

        expect(source.unavailable).toBe("Can't reach Design team: The connection timed out");
        expect(state.tasks.size).toBe(2);

        const writes = bridge.request.mock.calls.length;
        const result = await source.command({ type: 'task.update', taskId: 'task_1', title: 'X' });

        expect(result).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        expect(bridge.request.mock.calls.length).toBe(writes);

        tasks = [task(1, { title: 'Back', revision: 9 })];
        revision = 9;
        backends.apply([TEAM_BACKEND]);
        await flush();

        expect(source.unavailable).toBeUndefined();
        expect(state.tasks.get('task_1')?.title).toBe('Back');
    });

    it('reports a refused credential and a failed board read', async () => {
        await setup();

        backends.apply([{ ...TEAM_BACKEND, status: 'unauthorized' }]);
        expect(source.unavailable).toBe('Design team refused the credential');

        backends.apply([TEAM_BACKEND]);
        bridge.request.mockResolvedValueOnce({ ok: false, status: 500, error: 'internal', message: 'Server error' });
        await source.refresh();

        expect(source.unavailable).toBe('Server error');
        expect(state.tasks.size).toBe(2);
    });
});
