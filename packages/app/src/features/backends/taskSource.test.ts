// @vitest-environment happy-dom

import * as m from '@clowdy/i18n/messages';
import { ASSIGNEES_WITH_ROLES, changedAssignees } from '@clowdy/protocol';
import { runInAction } from 'mobx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProjectState } from '../../stores/ProjectState';
import { assignableTo, assigneeName } from '../tasks/taskAssignees';
import { CHANGED_MEANWHILE, isProvisionalId, type OutboxFailure, onOutboxFailure } from './backendOutbox';
import { Backends } from './backendsStore';
import { mapTask } from './taskMapping';
import { BackendTaskSource, POLL_INTERVAL_MS, SIDE_LIST_TTL_MS } from './taskSource';
import { type MockBackends, mockBackends, ok, refused, TEAM_BACKEND } from './testing';

import type {
    BackendTask,
    BackendTaskBoard,
    BackendTaskUpdate,
    Project,
    TaskAssignee,
    TaskAssigneeRef,
} from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

const SPACE = '/v1/spaces/space_site';
const MAX = { kind: 'user' as const, id: 'user_max', name: 'Max' };
const REVIEW = { kind: 'role' as const, id: 'review', name: 'Review' };
const ref = ({ kind, id }: TaskAssignee) => ({ kind, id });
/** What the backend makes of a change: it puts the names it knows. */
const changed = (
    current: TaskAssignee[],
    { add = [], remove }: { add?: TaskAssigneeRef[]; remove?: TaskAssigneeRef[] }
) => changedAssignees(current, { add: add.map(item => (item.id === MAX.id ? MAX : REVIEW)), remove });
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
    assignees: [],
    assigneeUserId: null,
    createdBy: ME,
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
    archivedAt: null,
    revision: 1,
    claim: null,
    locations: [],
    ...patch,
});

let tasks: BackendTask[];
let revision: number;
let labels: BackendTaskBoard['labels'];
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
    labels,
    tasks: tasks.filter(item => item.archivedAt === null),
});

const calls = (method: string, path: string) =>
    bridge.request.mock.calls.filter(([request]) => request.method === method && request.path === path);

const flush = () => vi.advanceTimersByTimeAsync(0);

/** What was sent, without the key that makes a repeat harmless: every write has one. */
const bodies = (method: string, path: string) =>
    calls(method, path).map(([request]) => {
        const { idempotencyKey, ...body } = request.body as Record<string, unknown>;

        expect(idempotencyKey).toMatch(/^[\w-]{36}$/);

        return body;
    });

let failures: OutboxFailure[];
let stopFailures: () => void;

async function setup(connection = TEAM_BACKEND) {
    tasks = [task(1, { labelIds: ['label_a'], parentId: null }), task(2, { revision: 3 })];
    revision = 1;
    labels = [{ id: 'label_a', name: 'Design', color: '#5e6ad2' }];
    bridge = mockBackends([connection], {
        [`GET ${SPACE}/tasks`]: () => ok(board()),
        [`GET ${SPACE}/revision`]: () => ok({ revision }),
        [`GET ${SPACE}/folders`]: ok([{ id: 'folder_1', spaceId: 'space_site', name: 'website', git: null }]),
        [`GET ${SPACE}/assignees`]: ok([MAX]),
        [`POST ${SPACE}/tasks`]: request => {
            const input = request.body as { title: string; assignees?: TaskAssigneeRef[] };
            const created = task(3, { title: input.title, assignees: changed([], { add: input.assignees }) });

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
                {
                    ...tasks[0],
                    ...(fields.title !== undefined && { title: fields.title as string }),
                    assignees: changed(tasks[0].assignees, {
                        add: fields.addAssignees as TaskAssigneeRef[] | undefined,
                        remove: fields.removeAssignees as TaskAssigneeRef[] | undefined,
                    }),
                    revision: tasks[0].revision + 1,
                },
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
        [`POST ${SPACE}/tasks/task_1/archive`]: () => {
            tasks = tasks.map(item => (item.id === 'task_1' ? { ...item, archivedAt: 9, revision: 2 } : item));
            revision++;

            return ok({ task: tasks[0], archived: ['task_1'], canceled: [] });
        },
        [`POST ${SPACE}/tasks/task_2/archive`]: refused('conflict', 'A machine works on this task', 409),
        [`POST ${SPACE}/tasks/task_1/unarchive`]: () => {
            tasks = tasks.map(item => (item.id === 'task_1' ? { ...item, archivedAt: null, revision: 3 } : item));
            revision++;

            return ok({ task: tasks[0], restored: ['task_1'] });
        },
        [`DELETE ${SPACE}/tasks/task_1`]: () => {
            tasks = tasks.filter(item => item.id !== 'task_1');
            revision++;

            return ok({ taskId: 'task_1' });
        },
        [`DELETE ${SPACE}/tasks/task_2`]: refused('conflict', 'A machine works on this task', 409),
        [`PATCH ${SPACE}/tasks/task_1/comments/c1`]: ok({
            id: 'c1',
            taskId: 'task_1',
            author: ME,
            body: 'Changed',
            createdAt: 5,
            editedAt: 7,
        }),
        [`DELETE ${SPACE}/tasks/task_1/comments/c1`]: ok({ commentId: 'c1' }),
        [`POST ${SPACE}/labels`]: request =>
            ok({ id: 'label_b', name: (request.body as { name: string }).name, color: '#26b5ce' }),
        [`PATCH ${SPACE}/labels/label_a`]: request =>
            ok({ id: 'label_a', name: 'Design', color: '#5e6ad2', ...(request.body as object) }),
        [`DELETE ${SPACE}/labels/label_a`]: () => {
            labels = [];
            revision++;

            return ok({ labelId: 'label_a' });
        },
        [`GET ${SPACE}/archive?limit=2&after=cur_1`]: () =>
            ok({ tasks: [task(9, { archivedAt: 4 })], nextCursor: 'cur_2' }),
        [`GET ${SPACE}/archive?limit=2`]: () => ok({ tasks: [task(9, { archivedAt: 4 })], nextCursor: null }),
        [`GET ${SPACE}/chats/chat_1/tasks`]: () => ok([task(1, { archivedAt: 3 }), task(2)]),
        'GET /v1/machines': ok([{ id: 'machine_mac', name: 'Studio Mac' }]),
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
    failures = [];
    stopFailures = onOutboxFailure(failure => failures.push(failure));
    visibility('visible');
});

afterEach(() => {
    stopFailures();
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
        expect(source.assignees).toEqual([MAX]);
    });

    it('keeps the files and the links of a task', () => {
        const references: BackendTask['references'] = [
            { folderId: 'folder_1', path: 'docs/' },
            { kind: 'url', url: 'https://github.com/acme/app/pull/7', title: 'Fix' },
            { kind: 'url', url: 'https://example.com/' },
        ];

        expect(mapTask(task(1, { references }), 'p').references).toEqual(references);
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

    it('shows a newly linked backend task in the chat without polling the board', async () => {
        await setup();
        tasks.push(task(3));
        revision++;
        expect(state.tasks.has('task_3')).toBe(false);

        state.applyEvent({
            cursor: 10,
            at: 0,
            projectId: state.id,
            data: { type: 'link.chatTask', link: { chatId: 'chat_1', taskId: 'task_3' }, present: true },
        });
        await flush();

        expect(state.tasksOfChat('chat_1').map(task => task.key)).toEqual(['WEB-3']);
    });

    it('shows an agent status change immediately and settles it from the write result', async () => {
        await setup();
        const deliver = (operationId: string, update: BackendTaskUpdate, spaceId = 'space_site') =>
            state.applyEvent({
                cursor: state.cursor + 1,
                at: 0,
                projectId: state.id,
                data: {
                    type: 'backend.taskUpdate',
                    backendId: 'backend_team',
                    spaceId,
                    runId: 'run_1',
                    operationId,
                    update,
                },
            });
        const pending = { phase: 'pending', taskRef: 'web-001', status: 'Done' } as const;
        const held = state.tasks.get('task_1')!;
        const visible = () => state.taskList.find(task => task.id === held.id)?.statusId;

        deliver('other', pending, 'space_other');
        expect(visible()).toBe('st_todo');
        deliver('refused', pending);
        expect(visible()).toBe('st_done');
        expect(state.tasks.get('task_1')).toBe(held);
        expect(source.pendingStatus(held, state.statuses)?.id).toBe('st_done');
        await source.refresh();
        expect(visible()).toBe('st_done');

        deliver('refused', { phase: 'failed' });
        expect(visible()).toBe('st_todo');
        expect(source.pendingStatus(held, state.statuses)).toBeUndefined();
        await flush();

        deliver('allowed', { ...pending, taskRef: held.id, status: 'done' });
        expect(visible()).toBe('st_done');
        const updated = { ...tasks[0], statusId: 'st_done', revision: 2 };
        tasks[0] = updated;
        runInAction(() => (state.status = 'loading'));
        deliver('allowed', { phase: 'committed', task: updated });
        expect(state.tasks.get(held.id)?.statusId).toBe('st_done');
        expect(source.pendingStatus(held, state.statuses)).toBeUndefined();

        tasks = tasks.slice(1);
        await source.refresh();
        deliver('delayed', { phase: 'committed', task: updated });
        expect(state.tasks.has(held.id)).toBe(false);
        await flush();
        expect(state.tasks.has(held.id)).toBe(false);
    });

    it('follows a claim and new comments that move the Space but not the task', async () => {
        await setup();

        const held = state.tasks.get('task_1');
        const comments = state.commentsRevision('task_1');

        tasks = [
            { ...tasks[0], claim: { id: 'cl', taskId: 'task_1', state: 'pending' } as BackendTask['claim'] },
            tasks[1],
        ];
        revision = 2;
        await source.refresh();

        expect(state.claimRunsByTask.get('task_1')?.[0]).toMatchObject({ status: 'queued' });
        expect(state.tasks.get('task_1')).toBe(held);
        expect(state.commentsRevision('task_1')).toBeGreaterThan(comments);
    });

    it('takes no task, label or comment event of the daemon while the Space is on a backend', async () => {
        await setup();

        const local = task(7);
        const before = state.commentsRevision('task_1');

        state.applyEvent({
            cursor: 10,
            data: { type: 'task.upserted', task: { ...local, projectId: 'p1' } as never },
        } as never);
        state.applyEvent({ cursor: 11, data: { type: 'task.deleted', taskId: 'task_1' } } as never);
        state.applyEvent({
            cursor: 12,
            data: {
                type: 'task.label.upserted',
                label: { id: 'l_local', name: 'Local', color: '#000', projectId: 'p1' },
            },
        } as never);
        state.applyEvent({
            cursor: 13,
            data: { type: 'task.comment.deleted', taskId: 'task_1', commentId: 'c' },
        } as never);

        expect([...state.tasks.keys()]).toEqual(['task_1', 'task_2']);
        expect(state.labels.map(label => label.id)).toEqual(['label_a']);
        expect(state.commentsRevision('task_1')).toBe(before);
    });

    it('reads the comments and durable events of a task from its detail and keeps raw actors', async () => {
        await setup();

        const agentActor = {
            kind: 'agent' as const,
            machineId: 'machine_mac',
            ownerUserId: 'user_max',
            chatId: 'chat_local_1',
            runId: 'run_1',
        };
        const answer = bridge.request.getMockImplementation()!;
        bridge.request.mockImplementationOnce(async req =>
            req.method === 'GET' && req.path === `${SPACE}/tasks/task_1`
                ? ok({
                      task: tasks[0],
                      comments: [{ id: 'c1', taskId: 'task_1', author: agentActor, body: 'Hello', createdAt: 5 }],
                      events: [
                          {
                              id: 'evt_1',
                              taskId: 'task_1',
                              actor: agentActor,
                              kind: 'edited',
                              field: 'status',
                              from: 'Todo',
                              to: 'Done',
                              createdAt: 4,
                          },
                      ],
                      children: [],
                      dependents: [],
                  })
                : answer(req)
        );

        const { comments, events, total } = await source.comments('task_1');

        expect(total).toBe(1);
        expect(comments[0]).toMatchObject({ id: 'c1', body: 'Hello', author: { kind: 'provider', provider: 'agent' } });
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ id: 'evt_1', kind: 'edited', field: 'status', from: 'Todo', to: 'Done' });
        expect(source.commentActor('c1')).toEqual(agentActor);
        expect(source.eventActor('evt_1')).toEqual(agentActor);
        expect(source.events.get('task_1')).toHaveLength(1);
        expect(source.taskEvents('task_1')).toHaveLength(1);
    });
});

describe('BackendTaskSource polling', () => {
    it('refreshes renamed member labels without a task revision change after the side-list TTL', async () => {
        await setup();
        const answer = bridge.request.getMockImplementation()!;
        bridge.request.mockImplementation(async request =>
            request.path === `${SPACE}${ASSIGNEES_WITH_ROLES}`
                ? ok([{ kind: 'user', id: 'user_ana', name: 'Ana Updated' }])
                : answer(request)
        );

        await vi.advanceTimersByTimeAsync(SIDE_LIST_TTL_MS);
        await source.poll();

        expect(assigneeName({ kind: 'user', id: 'user_ana', name: 'Ana' }, source)).toBe('Ana Updated');
        expect(assignableTo(source).map(({ id }) => id)).toEqual(['user_ana']);
        expect(source.whyNot('assignee')).toBeUndefined();
        expect(state.tasks.size).toBe(2);
        expect(calls('GET', `${SPACE}/tasks`)).toHaveLength(1);
    });

    it('throttles side-list reads to SIDE_LIST_TTL_MS while revision is unchanged', async () => {
        await setup();
        expect(calls('GET', `${SPACE}/folders`)).toHaveLength(1);
        expect(calls('GET', `${SPACE}${ASSIGNEES_WITH_ROLES}`)).toHaveLength(1);
        expect(calls('GET', '/v1/machines')).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
        await source.poll();
        await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 5);
        await source.poll();

        expect(calls('GET', `${SPACE}/revision`)).toHaveLength(2);
        expect(calls('GET', `${SPACE}/folders`)).toHaveLength(1);
        expect(calls('GET', `${SPACE}${ASSIGNEES_WITH_ROLES}`)).toHaveLength(1);
        expect(calls('GET', '/v1/machines')).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(SIDE_LIST_TTL_MS);
        await source.poll();

        expect(calls('GET', `${SPACE}/folders`)).toHaveLength(2);
        expect(calls('GET', `${SPACE}${ASSIGNEES_WITH_ROLES}`)).toHaveLength(2);
        expect(calls('GET', '/v1/machines')).toHaveLength(2);

        await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
        await source.poll();
        expect(calls('GET', `${SPACE}/folders`)).toHaveLength(2);
    });

    it('drops stale assignment data and refuses edits when a side read loses Space access', async () => {
        await setup();
        const answer = bridge.request.getMockImplementation()!;
        bridge.request.mockImplementation(async request =>
            request.path === `${SPACE}${ASSIGNEES_WITH_ROLES}`
                ? refused('forbidden', 'Access revoked', 403)
                : answer(request)
        );

        await vi.advanceTimersByTimeAsync(SIDE_LIST_TTL_MS);
        await source.poll();

        expect(source.assignees).toEqual([]);
        expect(state.tasks.size).toBe(0);
        expect(await source.command({ type: 'task.update', taskId: 'task_1', assignees: [MAX] })).toMatchObject({
            ok: false,
            error: { code: 'unavailable' },
        });
    });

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

    it('does not start again when a poll ends after the source was disposed and its watcher left', async () => {
        await setup();

        const stop = source.watch();
        let answer: (() => void) | undefined;

        bridge.request.mockImplementationOnce(
            () => new Promise(resolve => (answer = () => resolve(ok({ revision: 1 }))))
        );
        await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
        source.dispose();
        stop();
        answer?.();
        await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);

        expect(calls('GET', `${SPACE}/revision`)).toHaveLength(1);
    });

    it('clears a failed read when the board answers again at the same revision', async () => {
        await setup();

        bridge.request.mockResolvedValueOnce({ ok: false, status: 500, error: 'internal', message: 'Server error' });
        await source.poll();
        // The board stays, and says it may be out of date.
        expect(source.unavailable).toBeUndefined();
        expect(source.offline).toBe('Server error');

        await source.poll();
        expect(source.offline).toBeUndefined();
    });

    it('drops the board and assignees when the backend refuses the Space, but keeps them through an outage', async () => {
        await setup();
        expect(state.tasks.size).toBe(2);
        expect(source.assignees).toHaveLength(1);

        bridge.request.mockResolvedValueOnce({ ok: false, status: 500, error: 'internal', message: 'Server error' });
        await source.poll();
        expect(state.tasks.size).toBe(2);

        bridge.request.mockResolvedValueOnce(refused('forbidden', 'Access revoked'));
        await source.poll();
        expect(source.unavailable).toBe('Access revoked');
        expect(state.tasks.size).toBe(0);
        expect(state.labels).toEqual([]);
        expect(source.assignees).toEqual([]);
        expect(source.folderNames.size).toBe(0);
        expect(source.loaded).toBe(false);
    });

    it('does not let a board read that began before a write take the write back', async () => {
        await setup();

        let answer: (() => void) | undefined;
        const stale = board();

        bridge.request.mockImplementationOnce(() => new Promise(resolve => (answer = () => resolve(ok(stale)))));

        const reading = source.refresh();

        await source.command({ type: 'task.update', taskId: 'task_1', title: 'Fresh' });
        answer?.();
        await reading;
        await flush();

        expect(state.tasks.get('task_1')?.title).toBe('Fresh');
        expect(state.backendExtras.get('task_1')?.revision).toBe(2);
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

        // Answered at once, before the backend gave the task its id and number.
        const { id } = (result as { data: { task: { id: string } } }).data.task;
        expect(result).toMatchObject({ ok: true, data: { task: { title: 'New one', parentId: 'task_1' } } });
        expect(isProvisionalId(id)).toBe(true);
        expect(state.tasks.get(id)?.title).toBe('New one');

        await flush();
        expect(state.tasks.has(id)).toBe(false);
        expect(bodies('POST', `${SPACE}/tasks`)[0]).toEqual({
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
        expect(state.tasks.get('task_1')).toMatchObject({ title: 'Done it', statusId: 'st_done' });
        expect(state.backendExtras.get('task_1')?.revision).toBe(1);

        await flush();
        expect(bodies('PATCH', `${SPACE}/tasks/task_1`)[0]).toEqual({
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

    it('adds a comment and changes the assignees', async () => {
        await setup();

        const added = await source.command({ type: 'task.comment.add', taskId: 'task_1', body: 'New' });

        expect(added).toMatchObject({ ok: true, data: { comment: { body: 'New' } } });
        await flush();
        expect(bodies('POST', `${SPACE}/tasks/task_1/comments`)[0]).toEqual({ body: 'New' });

        const assigned = await source.command({ type: 'task.update', taskId: 'task_1', assignees: [MAX, REVIEW] });
        expect(assigned).toMatchObject({ ok: true, data: { task: { assignees: [MAX, REVIEW] } } });
        await source.command({ type: 'task.update', taskId: 'task_1', assignees: [REVIEW] });
        expect(state.tasks.get('task_1')?.assignees).toEqual([REVIEW]);
        await flush();
        // Who to add and take off, over whatever others changed in the task, so no revision is asked for.
        expect(bodies('PATCH', `${SPACE}/tasks/task_1`)).toEqual([
            { addAssignees: [ref(MAX), ref(REVIEW)] },
            { removeAssignees: [ref(MAX)] },
        ]);
    });

    it('shows, sends and clears the priority and the estimate', async () => {
        await setup();
        tasks[0] = { ...tasks[0], priority: 'low', estimate: 's' };
        expect(mapTask(tasks[0], 'p')).toMatchObject({ priority: 'low', estimate: 's' });
        await source.command({ type: 'task.update', taskId: 'task_2', priority: 'high', estimate: 'm' });
        expect(state.tasks.get('task_2')).toMatchObject({ priority: 'high', estimate: 'm' });
        await source.command({ type: 'task.update', taskId: 'task_2', priority: null });
        expect(state.tasks.get('task_2')).not.toHaveProperty('priority');
        const created = await source.command({
            type: 'task.create',
            projectId: 'p-car',
            title: 'Urgent',
            priority: 'urgent',
            estimate: 'xl',
        });
        expect(created).toMatchObject({ data: { task: { priority: 'urgent', estimate: 'xl' } } });
        await flush();
        expect(bodies('PATCH', `${SPACE}/tasks/task_2`)[0]).toMatchObject({ priority: 'high', estimate: 'm' });
        expect(bodies('POST', `${SPACE}/tasks`)[0]).toMatchObject({ priority: 'urgent', estimate: 'xl' });
    });

    it('sends a list that changes with other fields with the revision, and as what was added', async () => {
        await setup();
        await source.command({ type: 'task.update', taskId: 'task_1', title: 'Both', assignees: [REVIEW] });
        await flush();
        expect(bodies('PATCH', `${SPACE}/tasks/task_1`)[0]).toEqual({
            title: 'Both',
            addAssignees: [ref(REVIEW)],
            expectedRevision: 1,
        });
    });

    it('says why assignees cannot be changed on a server that knows one person for a task', async () => {
        await setup();
        const answer = bridge.request.getMockImplementation()!;
        bridge.request.mockImplementation(async request =>
            request.path === `${SPACE}${ASSIGNEES_WITH_ROLES}` ? ok([{ id: 'user_max', name: 'Max' }]) : answer(request)
        );
        await vi.advanceTimersByTimeAsync(SIDE_LIST_TTL_MS);
        await source.poll();
        expect(source.assignees).toEqual([MAX]);
        expect(source.whyNot('assignee')).toBe(m.desktop_task_assignees_old_server());
        // What it says of a task is read as a list of one.
        expect(
            mapTask({ ...task(1, { assigneeUserId: 'user_max' }), assignees: undefined as never }, 'p')
        ).toMatchObject({
            assignees: [{ kind: 'user', id: 'user_max' }],
        });
    });

    it('creates an assigned task on the backend without a local task write', async () => {
        await setup();
        const result = await source.command({
            type: 'task.create',
            projectId: 'p-car',
            title: 'Assigned',
            assignees: [MAX],
        });
        expect(result).toMatchObject({ ok: true, data: { task: { title: 'Assigned', assignees: [MAX] } } });
        await flush();
        expect(bodies('POST', `${SPACE}/tasks`)[0]).toMatchObject({
            title: 'Assigned',
            assignees: [ref(MAX)],
        });
    });

    it('re-reads the board and says the task changed meanwhile on a conflict', async () => {
        await setup();

        const before = calls('GET', `${SPACE}/tasks`).length;
        const result = await source.command({ type: 'task.update', taskId: 'task_2', title: 'Mine' });

        expect(result.ok).toBe(true);
        expect(state.tasks.get('task_2')?.title).toBe('Mine');

        await flush();
        expect(state.tasks.get('task_2')?.title).toBe('Task 2');
        expect(failures).toMatchObject([{ message: CHANGED_MEANWHILE, op: { subject: 'WEB-2', text: 'Mine' } }]);
        expect(calls('GET', `${SPACE}/tasks`).length).toBe(before + 1);
    });

    it('archives with the cancel flag, takes the archived task off the board and reads the batch back', async () => {
        await setup();

        const before = calls('GET', `${SPACE}/tasks`).length;
        const result = await source.command({ type: 'task.archive', taskId: 'task_1', cancel: true });

        expect(result).toMatchObject({ ok: true, data: { archived: ['task_1'], canceled: ['task_1'] } });
        expect(state.tasks.has('task_1')).toBe(false);
        await flush();
        expect(bodies('POST', `${SPACE}/tasks/task_1/archive`)[0]).toEqual({ cancel: true });
        expect(state.tasks.has('task_1')).toBe(false);
        expect(state.archivedKnown.get('task_1')).toMatchObject({ archivedAt: 9 });
        expect(calls('GET', `${SPACE}/tasks`)).toHaveLength(before);

        await source.command({ type: 'task.archive', taskId: 'task_1' });
        await flush();
        expect(bodies('POST', `${SPACE}/tasks/task_1/archive`)[1]).toEqual({});
        expect(calls('GET', `${SPACE}/tasks`)).toHaveLength(before);
        expect(local.command).not.toHaveBeenCalled();
    });

    it('removes archived subtasks from reply.archived without triggering a full-board refresh', async () => {
        await setup();
        const before = calls('GET', `${SPACE}/tasks`).length;
        const answer = bridge.request.getMockImplementation()!;
        bridge.request.mockImplementation(async request =>
            request.method === 'POST' && request.path === `${SPACE}/tasks/task_1/archive`
                ? ok({
                      task: { ...tasks[0], archivedAt: 9, revision: 2 },
                      archived: ['task_1', 'task_2'],
                      canceled: [],
                  })
                : answer(request)
        );

        const result = await source.command({ type: 'task.archive', taskId: 'task_1' });
        await flush();

        expect(result.ok).toBe(true);
        expect(state.tasks.has('task_1')).toBe(false);
        expect(state.tasks.has('task_2')).toBe(false);
        expect(state.archivedKnown.has('task_1')).toBe(true);
        expect(calls('GET', `${SPACE}/tasks`)).toHaveLength(before);
    });

    it('archives many tasks in one POST /tasks/archive batch without triggering a full-board refresh', async () => {
        await setup();
        const beforeBoard = calls('GET', `${SPACE}/tasks`).length;
        const beforeRevision = state.archiveRevision;
        const answer = bridge.request.getMockImplementation()!;
        bridge.request.mockImplementation(async request =>
            request.method === 'POST' && request.path === `${SPACE}/tasks/archive`
                ? ok({ archived: ['task_1', 'task_2'], canceled: [], archivedAt: 42 })
                : answer(request)
        );

        const result = await source.archiveBatch(['task_1', 'task_2', 'task_1']);

        expect(result).toMatchObject({ ok: true, archived: ['task_1', 'task_2'] });
        expect(state.tasks.size).toBe(0);
        await flush();
        expect(bodies('POST', `${SPACE}/tasks/archive`)).toEqual([{ taskIds: ['task_1', 'task_2'] }]);
        expect(state.tasks.size).toBe(0);
        expect(state.archivedKnown.get('task_1')).toMatchObject({ archivedAt: 42 });
        expect(state.archivedKnown.get('task_2')).toMatchObject({ archivedAt: 42 });
        expect(state.archiveRevision).toBeGreaterThan(beforeRevision);
        expect(calls('GET', `${SPACE}/tasks`)).toHaveLength(beforeBoard);
    });

    it('falls back to individual archive calls on 404/405 from older backends without mid-batch refreshes', async () => {
        await setup();
        const beforeBoard = calls('GET', `${SPACE}/tasks`).length;
        const answer = bridge.request.getMockImplementation()!;
        bridge.request.mockImplementation(async request => {
            if (request.method === 'POST' && request.path === `${SPACE}/tasks/archive`) {
                return refused('not_found', '', 404);
            }
            if (request.method === 'POST' && request.path === `${SPACE}/tasks/task_2/archive`) {
                return ok({ task: { ...tasks[1], archivedAt: 10, revision: 4 }, archived: ['task_2'], canceled: [] });
            }
            return answer(request);
        });

        const result = await source.archiveBatch(['task_1', 'task_2']);

        expect(result).toMatchObject({ ok: true, archived: ['task_1', 'task_2'] });
        await flush();
        expect(calls('POST', `${SPACE}/tasks/archive`)).toHaveLength(1);
        expect(calls('POST', `${SPACE}/tasks/task_1/archive`)).toHaveLength(1);
        expect(calls('POST', `${SPACE}/tasks/task_2/archive`)).toHaveLength(1);
        expect(state.tasks.size).toBe(0);
        expect(state.archivedKnown.get('task_1')).toMatchObject({ archivedAt: 9 });
        expect(state.archivedKnown.get('task_2')).toMatchObject({ archivedAt: 10 });
        expect(calls('GET', `${SPACE}/tasks`)).toHaveLength(beforeBoard);
    });

    it('does not fall back when batch archive fails with a 409 conflict or a specific missing-task 404', async () => {
        await setup();
        const answer = bridge.request.getMockImplementation()!;
        bridge.request.mockImplementation(async request => {
            if (request.method === 'POST' && request.path === `${SPACE}/tasks/archive`) {
                return refused('not_found', 'Task WEB-99 not found', 404);
            }
            return answer(request);
        });

        await source.archiveBatch(['task_1', 'task_99']);
        await flush();

        expect(failures.map(failure => failure.message)).toEqual(['Task WEB-99 not found']);
        expect(calls('POST', `${SPACE}/tasks/task_1/archive`)).toHaveLength(0);
        expect(state.tasks.has('task_1')).toBe(true);

        bridge.request.mockImplementation(async request => {
            if (request.method === 'POST' && request.path === `${SPACE}/tasks/archive`) {
                return refused('conflict', 'Claimed by chat', 409);
            }
            return answer(request);
        });

        await source.archiveBatch(['task_1', 'task_2']);
        await flush();

        expect(failures.at(-1)?.message).toBe('Claimed by chat');
        expect(state.tasks.size).toBe(2);
        expect(calls('POST', `${SPACE}/tasks/task_1/archive`)).toHaveLength(0);
    });

    it('restores a single archived task without full-board refresh, and refreshes only when subtasks also restore', async () => {
        await setup();
        await source.command({ type: 'task.archive', taskId: 'task_1' });
        await flush();
        const before = calls('GET', `${SPACE}/tasks`).length;

        const result = await source.command({ type: 'task.unarchive', taskId: 'task_1' });
        expect(state.tasks.has('task_1')).toBe(true);
        await flush();

        expect(result).toMatchObject({ ok: true, data: { restored: ['task_1'] } });
        expect(calls('POST', `${SPACE}/tasks/task_1/unarchive`)).toHaveLength(1);
        expect(state.tasks.has('task_1')).toBe(true);
        expect(state.archivedKnown.has('task_1')).toBe(false);
        expect(calls('GET', `${SPACE}/tasks`)).toHaveLength(before);

        // Restoring a parent with subtasks triggers a forced board refresh to bring subtasks back.
        const answer = bridge.request.getMockImplementation()!;
        bridge.request.mockImplementation(async request =>
            request.method === 'POST' && request.path === `${SPACE}/tasks/task_1/unarchive`
                ? ok({ task: { ...tasks[0], archivedAt: null, revision: 4 }, restored: ['task_1', 'task_2'] })
                : answer(request)
        );
        await source.command({ type: 'task.unarchive', taskId: 'task_1' });
        await flush();
        expect(calls('GET', `${SPACE}/tasks`)).toHaveLength(before + 1);
    });

    it('says what the backend says when a claim refuses an archive or a delete', async () => {
        await setup();

        for (const type of ['task.archive', 'task.delete'] as const) {
            await source.command({ type, taskId: 'task_2' });
            expect(state.tasks.has('task_2')).toBe(false);
            await flush();

            expect(failures.at(-1)).toMatchObject({ status: 409, message: 'A machine works on this task' });
            expect(state.tasks.has('task_2')).toBe(true);
        }

        expect(state.tasks.has('task_2')).toBe(true);
    });

    it('deletes a task and takes it off the board', async () => {
        await setup();

        const result = await source.command({ type: 'task.delete', taskId: 'task_1' });

        expect(result).toMatchObject({ ok: true, data: { taskId: 'task_1' } });
        expect(state.tasks.has('task_1')).toBe(false);
        await flush();
        expect(calls('DELETE', `${SPACE}/tasks/task_1`)).toHaveLength(1);
        expect(state.tasks.has('task_1')).toBe(false);
    });

    it('edits and deletes a comment, and counts the change for the comments view', async () => {
        await setup();

        await source.comments('task_1');
        const before = state.commentsRevision('task_1');
        const edited = await source.command({
            type: 'task.comment.edit',
            taskId: 'task_1',
            commentId: 'c1',
            body: 'Changed',
        });

        expect(edited).toMatchObject({ ok: true, data: { comment: { id: 'c1', body: 'Changed' } } });
        expect(source.commentsView('task_1')).toMatchObject([{ id: 'c1', body: 'Changed' }]);
        await flush();
        expect(bodies('PATCH', `${SPACE}/tasks/task_1/comments/c1`)[0]).toEqual({ body: 'Changed' });
        expect(source.commentsView('task_1')).toMatchObject([{ id: 'c1', body: 'Changed', editedAt: 7 }]);

        const removed = await source.command({ type: 'task.comment.delete', taskId: 'task_1', commentId: 'c1' });

        expect(removed).toMatchObject({ ok: true, data: { taskId: 'task_1', commentId: 'c1' } });
        expect(source.commentsView('task_1')).toEqual([]);
        await flush();
        expect(calls('DELETE', `${SPACE}/tasks/task_1/comments/c1`)).toHaveLength(1);
        expect(source.commentsView('task_1')).toEqual([]);
        expect(state.commentsRevision('task_1')).toBe(before + 2);
    });

    it('makes, changes and deletes labels of the Space', async () => {
        await setup();

        const created = await source.command({ type: 'task.label.create', projectId: 'p1', name: 'Bug' });

        expect(created).toMatchObject({ ok: true, data: { label: { name: 'Bug' } } });
        expect(state.labels.map(label => label.name)).toEqual(['Design', 'Bug']);
        await flush();
        expect(bodies('POST', `${SPACE}/labels`)[0]).toEqual({ name: 'Bug' });
        expect(state.labels.map(label => label.id)).toEqual(['label_a', 'label_b']);

        await source.command({ type: 'task.label.create', projectId: 'p1', name: 'Blue', color: '#000000' });
        await flush();
        expect(bodies('POST', `${SPACE}/labels`)[1]).toEqual({ name: 'Blue', color: '#000000' });
        expect(await source.command({ type: 'task.label.create', projectId: 'p1', name: 'Design' })).toMatchObject({
            ok: false,
            error: { code: 'invalid' },
        });

        await source.command({ type: 'task.label.update', labelId: 'label_a', name: 'Visual' });
        await flush();
        expect(bodies('PATCH', `${SPACE}/labels/label_a`)[0]).toEqual({ name: 'Visual' });
        expect(state.labels.find(label => label.id === 'label_a')?.name).toBe('Visual');

        const removed = await source.command({ type: 'task.label.delete', labelId: 'label_a' });

        expect(removed).toMatchObject({ ok: true, data: { labelId: 'label_a' } });
        expect(state.labels.some(label => label.id === 'label_a')).toBe(false);
        expect(state.tasks.get('task_1')?.labelIds).toBeUndefined();
        await flush();
        expect(calls('DELETE', `${SPACE}/labels/label_a`)).toHaveLength(1);
        expect(state.labels.some(label => label.id === 'label_a')).toBe(false);
    });

    it('pages the archive and lists the tasks of a chat, archived ones included', async () => {
        await setup();

        const first = await source.archivePage({ limit: 2 });

        expect(first.tasks.map(item => item.id)).toEqual(['task_9']);
        expect(first.tasks[0]).toMatchObject({ archivedAt: 4 });
        expect(first).not.toHaveProperty('nextCursor');

        const next = await source.archivePage({ limit: 2, cursor: 'cur_1' });

        expect(next.nextCursor).toBe('cur_2');

        const linked = await source.chatTasks('chat_1');

        expect(linked.map(item => [item.id, item.archivedAt])).toEqual([
            ['task_1', 3],
            ['task_2', undefined],
        ]);
    });

    it('turns on what has a route, and leaves places off with a reason', async () => {
        await setup();

        for (const capability of ['archive', 'delete', 'commentEdit', 'labelAdmin', 'chatTasks', 'start'] as const)
            expect(source.supports(capability)).toBe(true);

        expect(source.supports('location')).toBe(false);
        expect(source.whyNot('location')).toBeTruthy();
        expect(source.whyNot('location')).not.toMatch(/\.$/);

        const writes = bridge.request.mock.calls.length;

        for (const input of [
            { type: 'task.start', taskId: 'task_1' },
            { type: 'task.location.add', taskId: 'task_1', chatId: 'c', path: '/x' },
            { type: 'task.location.update', taskId: 'task_1', locationId: 'l', path: '/x' },
            { type: 'task.location.remove', taskId: 'task_1', locationId: 'l' },
        ] as const) {
            expect(await source.command(input as never)).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        }

        expect(bridge.request.mock.calls.length).toBe(writes);
    });

    it('names comment authors: You for this connection only, members by name, agents with their machine', async () => {
        await setup();
        tasks = [tasks[0], tasks[1]];
        bridge.request.mockImplementationOnce(async () => ok({ ...board() }));
        await source.refresh();
        await flush();

        source.commentAuthors.set('own', { kind: 'user', userId: 'user_max' });
        source.commentAuthors.set('other', { kind: 'user', userId: 'user_ana' });
        source.commentAuthors.set('agent', { kind: 'agent', machineId: 'machine_mac', ownerUserId: 'user_ana' });
        source.commentAuthors.set('lost', { kind: 'agent', machineId: 'machine_gone', ownerUserId: 'user_ana' });
        source.assignees = [MAX, { kind: 'user', id: 'user_ana', name: 'Ana' }];

        expect(source.authorLabel('own')).toBe('You');
        expect(source.authorLabel('other')).toBe('Ana');
        expect(source.authorLabel('agent')).toBe('Agent on Studio Mac');
        expect(source.authorLabel('lost')).toBe('Agent');
        expect(source.isOwnComment('own')).toBe(true);
        expect(source.isOwnComment('other')).toBe(false);
        expect(source.isOwnComment('agent')).toBe(false);
    });
});

describe('BackendTaskSource unreachable backend', () => {
    it('keeps the last board, takes changes in, and sends them when the connection is back', async () => {
        await setup();

        const down = { ...TEAM_BACKEND, status: 'unreachable' as const, detail: 'The connection timed out' };

        bridge.send([down]);
        backends.apply([down]);

        expect(source.unavailable).toBeUndefined();
        expect(source.offline).toBe("Can't reach Design team: The connection timed out");
        expect(state.tasks.size).toBe(2);

        const writes = bridge.request.mock.calls.length;
        const result = await source.command({ type: 'task.update', taskId: 'task_1', title: 'X' });

        expect(result.ok).toBe(true);
        expect(state.tasks.get('task_1')?.title).toBe('X');
        expect(source.waitingChanges).toBe(1);
        await flush();
        expect(bridge.request.mock.calls.length).toBe(writes);

        backends.apply([TEAM_BACKEND]);
        await flush();

        expect(source.offline).toBeUndefined();
        expect(source.waitingChanges).toBe(0);
        expect(bodies('PATCH', `${SPACE}/tasks/task_1`)).toEqual([{ title: 'X', expectedRevision: 1 }]);
        expect(tasks[0].title).toBe('X');
        expect(state.tasks.get('task_1')?.title).toBe('X');
        expect(failures).toEqual([]);
    });

    it('asks to sign in on a refused credential, and reports a failed board read', async () => {
        await setup();

        backends.apply([{ ...TEAM_BACKEND, status: 'unauthorized' }]);
        expect(source.unavailable).toBe('Sign in to Design team to view and manage tasks');

        backends.apply([TEAM_BACKEND]);
        await flush();
        bridge.request.mockResolvedValueOnce({ ok: false, status: 500, error: 'internal', message: 'Server error' });
        await source.refresh();

        expect(source.offline).toBe('Server error');
        expect(state.tasks.size).toBe(2);
    });
});

describe('BackendTaskSource coalescing and deferral', () => {
    it('coalesces overlapping same-account refresh and ensureLoaded calls unless forced or account changes', async () => {
        await setup();
        const before = calls('GET', `${SPACE}/tasks`).length;

        // Already loaded cleanly -> ensureLoaded is a no-op.
        await source.ensureLoaded();
        expect(calls('GET', `${SPACE}/tasks`)).toHaveLength(before);

        let resolveFirst!: () => void;
        bridge.request.mockImplementationOnce(
            () => new Promise(resolve => (resolveFirst = () => resolve(ok(board()))))
        );

        const first = source.refresh();
        const second = source.refresh();
        const ensured = source.ensureLoaded();

        expect(calls('GET', `${SPACE}/tasks`)).toHaveLength(before + 1);
        expect(second).toBe(first);
        expect(ensured).toBe(first);

        // Forced refresh starts a new read even while one is in flight.
        const forced = source.refresh({ force: true });
        expect(forced).not.toBe(first);
        expect(calls('GET', `${SPACE}/tasks`)).toHaveLength(before + 2);

        resolveFirst();
        await Promise.all([first, forced]);

        // Switching user account while a read is in flight does not coalesce with the previous account's read.
        let resolveOldAccount!: () => void;
        bridge.request.mockImplementationOnce(
            () => new Promise(resolve => (resolveOldAccount = () => resolve(ok(board()))))
        );
        const oldRead = source.refresh();
        backends.apply([{ ...TEAM_BACKEND, user: { id: 'user_ana', name: 'Ana' } }]);
        const newRead = source.ensureLoaded();
        expect(newRead).not.toBe(oldRead);
        resolveOldAccount();
        await Promise.all([oldRead, newRead]);
    });

    it('defers initial board read when attached with deferInitialRefresh until ensureLoaded is called', async () => {
        tasks = [task(1), task(2)];
        revision = 1;
        labels = [];
        bridge = mockBackends([TEAM_BACKEND], {
            [`GET ${SPACE}/tasks`]: () => ok(board()),
            [`GET ${SPACE}/revision`]: () => ok({ revision }),
            [`GET ${SPACE}/folders`]: ok([]),
            [`GET ${SPACE}/assignees`]: ok([]),
            'GET /v1/machines': ok([]),
        });
        backends = new Backends();
        await backends.start(bridge).loaded;
        local = { command: vi.fn() };
        state = new ProjectState(local as unknown as Transport, { id: 'p1', taskPrefix: 'WEB' } as Project);
        source = new BackendTaskSource(
            { backendId: 'backend_team', spaceId: 'space_site', uiProjectId: 'p1' },
            backends
        );
        state.useSource(source, { deferInitialRefresh: true });
        await flush();

        expect(source.loaded).toBe(false);
        expect(calls('GET', `${SPACE}/tasks`)).toHaveLength(0);

        // Reconnect and link.chatTask must not bypass startup deferral before initial load.
        backends.apply([{ ...TEAM_BACKEND, status: 'unreachable' }]);
        backends.apply([TEAM_BACKEND]);
        state.applyEvent({
            cursor: 10,
            at: 0,
            projectId: state.id,
            data: { type: 'link.chatTask', link: { chatId: 'chat_1', taskId: 'task_3' }, present: true },
        });
        await flush();
        expect(calls('GET', `${SPACE}/tasks`)).toHaveLength(0);

        await source.ensureLoaded();
        expect(source.loaded).toBe(true);
        expect(state.tasks.size).toBe(2);
        expect(calls('GET', `${SPACE}/tasks`)).toHaveLength(1);
    });
});

describe('BackendTaskSource attachments', () => {
    it('reads, uploads, downloads, detaches and re-attaches files via the backend', async () => {
        await setup();

        const att = {
            id: 'att_1',
            taskId: 'task_1',
            name: 'shot.png',
            mediaType: 'image/png',
            size: 4,
            createdAt: 10,
            createdBy: ME,
        };
        bridge.request.mockImplementation(async req => {
            if (req.method === 'GET' && req.path === `${SPACE}/tasks/task_1`) {
                return ok({ task: tasks[0], comments: [], attachments: [att], children: [], dependents: [] });
            }
            if (req.method === 'POST' && req.path.startsWith(`${SPACE}/tasks/task_1/attachments?`)) {
                return ok(att);
            }
            if (req.method === 'DELETE' && req.path === `${SPACE}/tasks/task_1/attachments/att_1`) {
                return ok({ attachmentId: 'att_1' });
            }
            if (req.method === 'POST' && req.path === `${SPACE}/tasks/task_1/attachments/att_1/attach`) {
                return ok(att);
            }
            return ok({});
        });
        bridge.readBinary.mockResolvedValue({
            ok: true,
            status: 200,
            mediaType: 'image/png',
            bytes: new Uint8Array([1, 2, 3, 4]).buffer,
        });

        expect((await source.attachments('task_1')).map(a => a.name)).toEqual(['shot.png']);
        const uploaded = await source.uploadAttachment(
            'task_1',
            new File([new Uint8Array([1, 2, 3, 4])], 'shot.png', { type: 'image/png' })
        );
        expect(uploaded.id).toBe('att_1');
        const blob = await source.readAttachment('task_1', 'att_1');
        expect(blob.size).toBe(4);
        expect(
            await source.command({ type: 'task.attachment.remove', taskId: 'task_1', attachmentId: 'att_1' })
        ).toMatchObject({ ok: true });
        expect(
            await source.command({ type: 'task.attachment.add', taskId: 'task_1', attachmentId: 'att_1' })
        ).toMatchObject({ ok: true });
    });
});
