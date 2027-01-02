import { afterEach, describe, expect, test } from 'bun:test';
import { MAX_TASK_RUNS_IN_LINE } from '@clowdy/protocol';

import { mendEarlier, runsToRecall } from '../src/backend/automations/calls';
import { findOrganizationServiceUserId } from '../src/backend/store/serviceUsers';
import { playDevice, ready, reportOf } from './automation-played-device';
import { type AutomationStoreFixture, automationStore, DIALECTS } from './automation-store-fixture';
import { closeFixtures } from './backend-workspace-fixture';
import { waitFor } from './helpers';

import type {
    AutomationDetail,
    AutomationDocument,
    AutomationRunListItem,
    AutomationsRevision,
    AutomationTaskConditions,
    AutomationWaitingList,
    BackendTask,
    BackendTaskBoard,
    OrganizationRoles,
    TaskAssignee,
} from '@clowdy/protocol';
import type { BackendAutomationWaiting } from '../src/backend/automations/waiting';

afterEach(closeFixtures);

type Ask = AutomationStoreFixture['alice'];

/** Cloud with one task automation that is on, and short words for what tasks do. */
async function withTasks(dialect: (typeof DIALECTS)[number]) {
    const c = await automationStore(dialect);
    const automate = async (when: AutomationTaskConditions, more: Partial<AutomationDocument> = {}) => {
        const made = await c.create({ name: 'Fix', triggers: [{ type: 'task', when }], ...more });
        await c.enable(made.id);
        return made.id;
    };
    const add = async (more: Record<string, unknown> = {}, as: Ask = c.alice) =>
        c.ok(await as<BackendTask>('POST', 'tasks', { title: 'A bug', status: 'Backlog', ...more }));
    const change = async (id: string, more: Record<string, unknown>, as: Ask = c.alice) =>
        c.ok(await as<BackendTask>('PATCH', `tasks/${id}`, more));
    /** What was started, the oldest first. */
    const started = async (query = '?limit=100') => (await c.runs(query)).toReversed();
    /** Alice's own list, which is not under a Space. */
    const waiting = async (token = c.people.alice.token) => {
        const response = await fetch(`http://127.0.0.1:${c.server.port}/v1/automations/waiting`, {
            headers: { authorization: `Bearer ${token}`, 'x-clowdy-backend-protocol': '1' },
        });
        return ((await response.json()) as AutomationWaitingList).items;
    };
    /** An agent in a chat of a run, or in any other. */
    const agentIn = (
        chatId: string,
        owner?: string,
        more: Record<string, string> = { 'x-clowdy-chat-rights': 'full' }
    ) => c.as(c.laptop.token, { 'x-clowdy-chat': chatId, ...(owner && { 'x-clowdy-chat-owner': owner }), ...more });
    return { ...c, c, automate, add, change, started, waiting, agentIn };
}

async function changeRoles(
    { c }: Awaited<ReturnType<typeof withTasks>>,
    change: (role: OrganizationRoles['roles'][number]) => OrganizationRoles['roles'][number]
) {
    const call = async <T>(method: string, body?: unknown) => {
        const response = await fetch(`http://127.0.0.1:${c.server.port}/v1/organizations/${c.org.id}/roles`, {
            method,
            headers: {
                authorization: `Bearer ${c.people.alice.token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
            },
            ...(body !== undefined && { body: JSON.stringify(body) }),
        });
        expect(response.status).toBe(200);
        return (await response.json()) as T;
    };
    const { roles, revision } = await call<OrganizationRoles>('GET');
    await call('PUT', { roles: roles.map(change), revision });
}

/** The roles of the Organization that tasks can have, and no other. */
const allowRoles = (d: Awaited<ReturnType<typeof withTasks>>, ...ids: string[]) =>
    changeRoles(d, role => ({ ...role, assignable: ids.includes(role.id) || undefined }));

const states = (runs: AutomationRunListItem[]) => runs.map(({ state }) => state);

describe.each(DIALECTS)('an automation starts from a task on %s', dialect => {
    test('a task starts it when it begins to fit, and again after it left', async () => {
        const d = await withTasks(dialect);
        await d.automate({ status: ['to do'] });
        const task = await d.add();
        expect(await d.started()).toEqual([]);

        await d.change(task.id, { status: 'To do' }, d.bob);
        const [run] = await d.started();
        expect(run).toMatchObject({
            state: 'waiting_device',
            trigger: { type: 'task', by: { kind: 'person', name: 'Bob Member' }, when: { status: ['To do'] } },
            task: { id: task.id, key: task.key, title: 'A bug' },
        });
        await d.change(task.id, { title: 'A bad bug', priority: 'high', status: 'To do' });
        expect(await d.started()).toHaveLength(1);
        expect((await d.started())[0]!.task!.title).toBe('A bad bug');

        await d.change(task.id, { status: 'In progress' });
        await d.change(task.id, { status: 'To do' });
        expect(await d.started()).toHaveLength(2);
        await d.add({ status: 'To do' });
        expect(await d.started()).toHaveLength(3);
    });

    test('any value of a field and every field with values has to fit', async () => {
        const d = await withTasks(dialect);
        await d.add({ labels: ['bug', 'crash', 'docs'] });
        await d.automate({
            status: [],
            labels: ['bug', 'crash'],
            priority: ['urgent', 'high'],
            assignees: ['Bob Member'],
        });
        const bob = d.people.bob.user.id;
        await d.add({ labels: ['docs'], priority: 'high', assigneeUserId: bob });
        await d.add({ labels: ['bug'], priority: 'low', assigneeUserId: bob });
        await d.add({ labels: ['bug'], assigneeUserId: bob });
        const last = await d.add({ labels: ['crash', 'docs'], priority: 'urgent' });
        expect(await d.started()).toEqual([]);
        await d.change(last.id, { assigneeUserId: bob });
        expect(await d.started()).toHaveLength(1);
        // It fits still, by another value.
        await d.change(last.id, { labels: ['bug'], priority: 'high' });
        expect(await d.started()).toHaveLength(1);
    });

    test('a condition names people and roles in one list, and any of them fits', async () => {
        const d = await withTasks(dialect);
        await allowRoles(d, 'research', 'review');
        const assignees = d.ok(await d.alice<TaskAssignee[]>('GET', 'assignees?include=roles'));
        const research = assignees.find(({ id }) => id === 'research')!;
        const bob = { kind: 'user' as const, id: d.people.bob.user.id };
        await d.automate({ assignees: [research.name, 'Bob Member'] });
        const task = await d.add({ assignees: [{ kind: 'role', id: 'review' }] });
        expect(await d.started()).toEqual([]);
        await d.change(task.id, { addAssignees: [{ kind: 'role', id: 'research' }] });
        expect(await d.started()).toHaveLength(1);
        // Another one of them, another order, and one leaves: the task fits all the time.
        await d.change(task.id, { addAssignees: [bob] });
        await d.change(task.id, { removeAssignees: [{ kind: 'role', id: 'research' }] });
        expect(await d.started()).toHaveLength(1);
        await d.change(task.id, { removeAssignees: [bob] });
        await d.change(task.id, { addAssignees: [bob] });
        expect(await d.started()).toHaveLength(2);
    });

    test('a condition has the name of its role now, also when the role may not be assigned any more', async () => {
        const d = await withTasks(dialect);
        await allowRoles(d, 'research');
        const id = await d.automate({ assignees: ['research'] });
        const named = async () => {
            const { automations } = d.ok(await d.alice<AutomationsRevision>('GET', 'automations/revision'));
            const trigger = (await d.get(id)).triggers[0];
            return { automations, assignees: trigger?.type === 'task' && trigger.when.assignees };
        };
        const rename = (label: string, assignable: true | undefined) =>
            changeRoles(d, role => (role.id === 'research' ? { ...role, label, assignable } : role));
        const before = await named();
        await rename('Scout', true);
        const renamed = await named();
        await rename('Explorer', undefined);

        expect([renamed.assignees, (await named()).assignees]).toEqual([['Scout'], ['Explorer']]);
        // An open app reads the automations again.
        expect(renamed.automations).toBeGreaterThan(before.automations);
    });

    test('a role that cannot be assigned any more is a condition that is gone', async () => {
        const d = await withTasks(dialect);
        await allowRoles(d, 'research');
        const id = await d.automate({ assignees: ['research'] });
        expect((await d.get(id)).problem).toBeUndefined();
        await allowRoles(d);
        expect((await d.get(id)).problem).toBe('condition_missing');
    });

    test('a change starts an automation once, and each automation that fits', async () => {
        const d = await withTasks(dialect);
        await d.create({ name: 'Names the label', triggers: [{ type: 'manual' }] });
        await d.add({ labels: ['bug'] });
        await d.automate(
            {},
            {
                triggers: [
                    { type: 'task', when: { priority: ['urgent'] } },
                    { type: 'task', when: { labels: ['bug'] } },
                    { type: 'task', when: { status: ['To do'] } },
                ],
            }
        );
        await d.automate({ status: ['To do'] }, { name: 'Other' });
        const task = await d.add({ status: 'To do', labels: ['bug'] });
        const first = await d.started();
        expect(first.map(({ automation }) => automation.name).sort()).toEqual(['Fix', 'Other']);
        expect(first.find(({ automation }) => automation.name === 'Fix')!.trigger.when).toEqual({ labels: ['bug'] });
        // A trigger of its own begins to fit while the others go on fitting.
        await d.change(task.id, { priority: 'urgent' });
        expect(await d.started()).toHaveLength(3);
    });

    test('nothing starts for tasks that fit already', async () => {
        const d = await withTasks(dialect);
        const task = await d.add({ status: 'To do' });
        const id = await d.automate({ status: ['To do'] });
        const { version } = await d.get(id);
        const when = { status: ['To do', 'Backlog'] };
        d.ok(
            await d.alice('PUT', `automations/${id}`, {
                baseVersion: version,
                document: d.document({ name: 'Fix', triggers: [{ type: 'task', when }] }),
            })
        );
        await d.enable(id, false);
        await d.change(task.id, { status: 'Done' });
        await d.change(task.id, { status: 'To do' });
        await d.enable(id);
        expect(await d.started()).toEqual([]);

        // A version an admin has not seen stops the trigger until they confirm it.
        const saved = d.ok(
            await d.agent<AutomationDetail>('PUT', `automations/${id}`, {
                baseVersion: version + 1,
                document: d.document({ name: 'Fix', triggers: [{ type: 'task', when: { status: ['To do'] } }] }),
            })
        );
        await d.change(task.id, { status: 'Done' });
        await d.change(task.id, { status: 'To do' });
        d.ok(await d.alice('POST', `automations/${id}/verify`, { version: saved.version }));
        expect(await d.started()).toEqual([]);
        await d.change(task.id, { status: 'Done' });
        await d.change(task.id, { status: 'To do' });
        expect(await d.started()).toHaveLength(1);
    });

    test('the archive, labels, comments, a deletion and an import start nothing', async () => {
        const d = await withTasks(dialect);
        const parent = await d.add({ labels: ['bug'] });
        await d.add({ parent: parent.key });
        await d.automate({ status: ['To do', 'Canceled', 'Done'], labels: [] });
        await d.automate({ labels: ['bug'] }, { name: 'Labels' });
        const task = await d.add({ status: 'To do' });
        await d.c.store.db.write(tx => tx.execute('UPDATE automation_runs SET "finishedAt"=1, state=\'succeeded\''));
        const count = (await d.started()).length;

        d.ok(await d.alice('POST', `tasks/${parent.id}/archive`, { cancel: true }));
        await d.change(parent.id, { status: 'To do' });
        d.ok(await d.alice('POST', `tasks/${parent.id}/unarchive`, {}));
        d.ok(await d.alice('POST', `tasks/${task.id}/comments`, { body: 'Hello' }));
        const board = d.ok(await d.alice<BackendTaskBoard>('GET', 'tasks'));
        const label = board.labels.find(({ name }) => name === 'bug')!;
        d.ok(await d.alice('PATCH', `labels/${label.id}`, { name: 'defect' }));
        expect((await d.get((await d.started())[0]!.automation.id)).problem).toBeUndefined();
        d.ok(await d.alice('DELETE', `labels/${label.id}`));
        d.ok(await d.alice('DELETE', `tasks/${parent.id}`));
        d.ok(
            await d.alice('POST', 'import', {
                mode: 'merge',
                prefix: board.prefix,
                nextNumber: 90,
                statuses: board.statuses.map((status, position) => ({ ...status, position })),
                labels: [],
                comments: [],
                tasks: [
                    {
                        id: 'tsk_imported',
                        number: 80,
                        title: 'Imported',
                        description: '',
                        statusId: board.statuses.find(({ name }) => name === 'To do')!.id,
                        createdAt: 1,
                        updatedAt: 1,
                        labelIds: [],
                        dependsOn: [],
                    },
                ],
            })
        );
        expect((await d.started()).length).toBe(count);
    });

    test('a condition whose values are all gone is a problem, and a part of them is not', async () => {
        const d = await withTasks(dialect);
        await d.add({ labels: ['bug', 'crash'] });
        const id = await d.automate(
            { labels: ['bug', 'crash'] },
            { triggers: [{ type: 'task', when: { labels: ['bug', 'crash'] } }, { type: 'manual' }] }
        );
        const { labels } = d.ok(await d.alice<BackendTaskBoard>('GET', 'tasks'));
        d.ok(await d.alice('DELETE', `labels/${labels.find(({ name }) => name === 'bug')!.id}`));
        const part = await d.get(id);
        expect(part.problem).toBeUndefined();
        expect(part.document.triggers[0]).toEqual({ type: 'task', when: { labels: ['bug', 'crash'] } });
        expect(part.problems.map(({ path, code }) => `${path} ${code}`)).toEqual([
            'triggers[0].when.labels[0] unknown_label',
        ]);
        d.ok(await d.alice('DELETE', `labels/${labels.find(({ name }) => name === 'crash')!.id}`));
        expect((await d.get(id)).problem).toBe('condition_missing');
        expect((await d.startRun(id)).state).toBe('waiting_device');
        // The list has names too, never the IDs they are kept by.
        const { automations } = d.ok(await d.alice<{ automations: AutomationDetail[] }>('GET', 'automations'));
        expect(automations[0]!.triggers[0]).toEqual({ type: 'task', when: { labels: ['bug', 'crash'] } });
    });

    test('a document names conditions of the Space, by name or ID', async () => {
        const d = await withTasks(dialect);
        const check = async (when: unknown) => {
            const document = { ...d.document(), triggers: [{ type: 'task', when }] };
            const { problems } = d.ok(
                await d.alice<{ problems: { path: string; code: string }[] }>('POST', 'automations/check', { document })
            );
            return problems.map(({ path, code }) => `${path} ${code}`);
        };
        expect(await check({ status: ['To do'], assignees: [d.people.bob.user.id] })).toEqual([]);
        expect(await check({})).toEqual(['triggers[0].when no_conditions']);
        expect(await check({ status: [], labels: [] })).toEqual(['triggers[0].when no_conditions']);
        expect(await check({ status: ['Nope'], labels: ['bug'], assignees: ['Carol Outsider'] })).toEqual([
            'triggers[0].when.status[0] unknown_status',
            'triggers[0].when.labels[0] unknown_label',
            'triggers[0].when.assignees[0] unknown_assignee',
        ]);
    });

    test('two changes at once and a lost answer start one run', async () => {
        const d = await withTasks(dialect);
        await d.automate({ status: ['To do'] });
        const task = await d.add();
        await Promise.all([
            d.change(task.id, { status: 'To do' }),
            d.change(task.id, { status: 'To do' }, d.bob),
            d.change(task.id, { status: 'To do' }, d.dan),
        ]);
        expect(await d.started()).toHaveLength(1);

        const body = { title: 'Once', status: 'To do', idempotencyKey: 'lost-answer-1' };
        const [first, second] = [await d.alice('POST', 'tasks', body), await d.alice('POST', 'tasks', body)];
        expect(second.body.id).toBe(first.body.id);
        expect(await d.started()).toHaveLength(2);
    });

    test('a change that is refused leaves no run', async () => {
        const d = await withTasks(dialect);
        await d.automate({ status: ['To do'] });
        const task = await d.add();
        const refused = await d.alice('PATCH', `tasks/${task.id}`, { status: 'To do', expectedRevision: 99 });
        expect(refused.status).toBe(409);
        expect(await d.started()).toEqual([]);
    });

    describe('a fault in an automation', () => {
        const write = (d: Awaited<ReturnType<typeof withTasks>>, query: string, ...values: string[]) =>
            d.c.store.db.write(tx => tx.execute(query, values));

        test.each(['broken', 'null', '5', '{}', '{"status":"todo"}', '{"color":["red"]}', '{"status":[]}'])(
            'conditions that read %s start nothing, stop nobody and are shown',
            async conditions => {
                const d = await withTasks(dialect);
                const id = await d.automate({ status: ['To do'] });
                const other = await d.automate({ status: ['To do'] }, { name: 'Other' });
                await write(
                    d,
                    'UPDATE automation_task_triggers SET conditions=$1 WHERE "automationId"=$2',
                    conditions,
                    id
                );
                const task = await d.add({ status: 'To do' });
                await d.change(task.id, { status: 'Done' });
                expect((await d.started()).map(({ automation }) => automation.id)).toEqual([other]);
                expect((await d.get(id)).problem).toBe('trigger_broken');
                expect((await d.get(other)).problem).toBeUndefined();
                await d.enable(id, false);
                await d.enable(id);
                expect((await d.get(id)).problem).toBeUndefined();
                await d.change(task.id, { status: 'To do' });
                expect(await d.started()).toHaveLength(3);
            }
        );

        test.each(['broken', 'null', '{}', '{"triggers":[null],"flow":[]}'])(
            'a document that reads %s is a row of its own, and can be switched off, replaced and deleted',
            async text => {
                const d = await withTasks(dialect);
                const id = await d.automate(
                    {},
                    {
                        triggers: [
                            { type: 'task', when: { status: ['To do'] } },
                            { type: 'schedule', every: { hours: 1 } },
                        ],
                    }
                );
                const other = await d.automate({ status: ['To do'] }, { name: 'Other' });
                await write(d, 'UPDATE automation_versions SET document=$1 WHERE "automationId"=$2', text, id);
                const listed = async () =>
                    d.ok(await d.alice<{ automations: AutomationDetail[] }>('GET', 'automations')).automations;
                expect((await listed()).map(each => [each.name, each.problem])).toEqual([
                    ['Fix', 'unreadable'],
                    ['Other', undefined],
                ]);
                await d.add({ status: 'To do' });
                expect((await d.started()).map(({ automation }) => automation.id)).toEqual([other]);
                expect(await d.get(id)).toMatchObject({ problem: 'unreadable', enabled: true });
                expect(await d.alice('POST', `automations/${id}/runs`, {})).toMatchObject({
                    status: 400,
                    body: { reason: 'document_invalid' },
                });
                // Its schedule moves on and does not hold the loop.
                await d.pass(2 * 60 * 60_000);
                expect((await d.rows('SELECT "nextAt" FROM automation_schedules'))[0]!.nextAt).toBeGreaterThan(
                    d.clock.now
                );

                expect(await d.enable(id, false)).toMatchObject({ enabled: false, endedRuns: 0 });
                expect((await d.alice('PUT', `automations/${id}/enabled`, { enabled: true })).status).toBe(400);
                const document = d.document({ name: 'Fix' });
                const saved = d.ok(
                    await d.alice<AutomationDetail>('PUT', `automations/${id}`, { baseVersion: 1, document })
                );
                expect(saved).toMatchObject({ version: 2 });
                expect(saved.problem).toBeUndefined();
                await write(d, 'UPDATE automation_versions SET document=$1 WHERE "automationId"=$2', text, id);
                d.ok(await d.alice('DELETE', `automations/${id}`));
                expect(await listed()).toHaveLength(1);
            }
        );

        test('a start that cannot be written leaves the change and the starts of the others', async () => {
            const d = await withTasks(dialect);
            const ids = [
                await d.automate({ status: ['To do'] }),
                await d.automate({ status: ['To do'] }, { name: 'Other' }),
            ];
            // The database itself refuses the run of one of them, in the middle of its start.
            const [refuse, allow] =
                dialect === 'sqlite'
                    ? [
                          `CREATE TRIGGER refuse AFTER INSERT ON automation_runs WHEN NEW."automationId"='${ids[0]}' BEGIN SELECT RAISE(ABORT, 'no'); END`,
                          'DROP TRIGGER refuse',
                      ]
                    : [
                          `ALTER TABLE automation_runs ADD CONSTRAINT refuse CHECK ("automationId"<>'${ids[0]}')`,
                          'ALTER TABLE automation_runs DROP CONSTRAINT refuse',
                      ];
            await write(d, refuse!);
            const task = await d.add({ status: 'To do' });
            expect((await d.started()).map(({ automation }) => automation.id)).toEqual([ids[1]!]);
            expect((await d.get(ids[0]!)).problem).toBe('trigger_broken');
            await write(d, allow!);
            await d.change(task.id, { status: 'Done' });
            await d.change(task.id, { status: 'To do' });
            expect(await d.started()).toHaveLength(3);
            expect((await d.get(ids[0]!)).problem).toBeUndefined();
        });
    });

    describe('an agent with limited permissions', () => {
        test.each<Record<string, string>>([{}, { 'x-clowdy-chat-rights': 'limited' }])(
            'starts nothing by itself, and a person can (%j)',
            async headers => {
                const d = await withTasks(dialect);
                await d.automate({ status: ['To do'] });
                const agent = d.agentIn('cht_limited', undefined, headers);
                const task = await d.add({ status: 'To do' }, agent);
                const [run] = await d.started();
                expect(run).toMatchObject({
                    state: 'failed',
                    failure: 'limited_agent',
                    error: 'An agent with limited permissions changed this task',
                    trigger: { type: 'task', by: { kind: 'agent', chatId: 'cht_limited' } },
                    task: { id: task.id },
                });
                expect(await d.waiting()).toMatchObject([{ kind: 'failed', run: { id: run!.id } }]);
                const again = d.ok(
                    await d.alice<AutomationRunListItem>('POST', `automation-runs/${run!.id}/again`, {})
                );
                expect(again).toMatchObject({ state: 'waiting_device', task: { id: task.id } });
            }
        );

        test('says what it may do with the request only, and not in the task', async () => {
            const d = await withTasks(dialect);
            const task = await d.add({}, d.agentIn('cht_full'));
            expect(JSON.stringify(task.createdBy)).not.toContain('rights');
        });
    });

    describe('about one task', () => {
        const again = async (d: Awaited<ReturnType<typeof withTasks>>, id: string) => {
            await d.change(id, { status: 'Done' });
            await d.change(id, { status: 'To do' });
        };

        test('with the same chat a new start takes the place of the one before', async () => {
            const d = await withTasks(dialect);
            await d.automate({ status: ['To do'] }, { where: { device: 'Laptop', chat: 'same' } });
            const [one, two] = [await d.add({ status: 'To do' }), await d.add({ status: 'To do' })];
            await again(d, one.id);
            let runs = await d.started();
            expect(states(runs)).toEqual(['cancelled', 'waiting_device', 'waiting_device']);
            expect(runs[0]!.failure).toBe('replaced');
            expect(runs[1]!.task!.id).toBe(two.id);

            await d.take(runs[2]!.id);
            await d.report(runs[2]!.id);
            await again(d, one.id);
            runs = await d.started();
            expect(runs[2]).toMatchObject({ state: 'running', failure: 'replaced' });
            expect(runs[2]!.cancelRequestedAt).toBeDefined();
            expect((await d.rows('SELECT "runId" FROM automation_stops')).map(({ runId }) => runId)).toEqual([
                runs[2]!.id,
            ]);
            // It may have ended by itself before the stop arrived.
            await d.report(runs[2]!.id, { seq: 2, state: 'succeeded' });
            expect((await d.started())[2]!.failure).toBeUndefined();
        });

        test('otherwise both work', async () => {
            const d = await withTasks(dialect);
            await d.automate({ status: ['To do'] });
            const task = await d.add({ status: 'To do' });
            await again(d, task.id);
            expect(states(await d.started())).toEqual(['waiting_device', 'waiting_device']);
        });

        test('a deleted task leaves its runs with its last words', async () => {
            const d = await withTasks(dialect);
            const id = await d.automate({ status: ['To do'] });
            const task = await d.add({ status: 'To do' });
            await again(d, task.id);
            const [done] = await d.started();
            await d.take(done!.id);
            await d.report(done!.id);
            await d.change(task.id, { title: 'Renamed' });
            const before = (await d.started())[0]!.revision;
            d.ok(await d.alice('DELETE', `tasks/${task.id}`));
            const runs = await d.started(`?task=${task.id}`);
            const gone = { id: task.id, key: task.key, title: 'Renamed', deleted: true };
            expect(runs).toMatchObject([
                { state: 'running', task: gone },
                { state: 'cancelled', failure: 'task_missing', task: gone },
            ]);
            expect(runs[0]!.revision).toBeGreaterThan(before);
            expect((await d.alice('POST', `automation-runs/${done!.id}/again`, {})).body).toMatchObject({
                reason: 'task_missing',
            });
            expect((await d.get(id)).lastRun!.state).toBe('cancelled');
        });
    });

    test('by hand it is started for a task, by key or ID', async () => {
        const d = await withTasks(dialect);
        const id = await d.automate({ status: ['To do'] });
        const plain = await d.create({ name: 'Plain' });
        const task = await d.add();
        const start = (automation: string, body: object) =>
            d.bob<AutomationRunListItem & { reason?: string }>('POST', `automations/${automation}/runs`, body);
        expect(await start(id, {})).toMatchObject({ status: 409, body: { reason: 'task_needed' } });
        expect((await start(id, { task: 'NOPE-9' })).status).toBe(404);
        const run = d.ok(await start(id, { task: task.key }));
        expect(run).toMatchObject({ trigger: { type: 'manual', by: { name: 'Bob Member' } }, task: { id: task.id } });
        expect(d.ok(await start(plain.id, { task: task.id })).task!.key).toBe(task.key);
        expect(d.ok(await start(plain.id, {})).task).toBeUndefined();
        const again = d.ok(await d.alice<AutomationRunListItem>('POST', `automation-runs/${run.id}/again`, {}));
        expect(again).toMatchObject({ trigger: { againOf: run.id }, task: { id: task.id } });
        expect(await d.started(`?task=${task.key}`)).toHaveLength(3);

        d.ok(await d.alice('POST', `tasks/${task.id}/archive`, { cancel: true }));
        expect((await start(id, { task: task.key })).status).toBe(400);
        // Another Space does not learn that there is such a task.
        const other = await d.request(d.people.alice.token, 'POST', `${d.other.id}/automations`, {
            document: d.document(),
        });
        const elsewhere = `${d.other.id}/automations/${other.body.id}/runs`;
        expect((await d.request(d.people.alice.token, 'POST', elsewhere, { task: task.id })).status).toBe(404);
    });

    describe('a chain of runs', () => {
        /** The newest run is on the laptop, and its agent works in this chat. */
        const work = async (d: Awaited<ReturnType<typeof withTasks>>, chatId: string) => {
            const run = (await d.started()).at(-1)!;
            await d.take(run.id);
            await d.report(run.id, { chatIds: [chatId] });
            return run;
        };

        test('a run does not start its own automation again for its task, and can for another one', async () => {
            const d = await withTasks(dialect);
            await d.automate({ status: ['To do'] });
            const task = await d.add({ status: 'To do' });
            const run = await work(d, 'cht_run');
            const agent = d.agentIn('cht_run');
            await d.change(task.id, { status: 'In progress' }, agent);
            await d.change(task.id, { status: 'To do' }, agent);
            expect(await d.started()).toHaveLength(1);
            await d.add({ status: 'To do' }, agent);
            expect((await d.started())[1]!.trigger).toMatchObject({ causedBy: run.id });
            // Any other chat of the same person is no run.
            await d.change(task.id, { status: 'In progress' });
            await d.change(task.id, { status: 'To do' }, d.agentIn('cht_other'));
            const last = (await d.started()).at(-1)!;
            expect(last.trigger).toMatchObject({ by: { kind: 'agent', chatId: 'cht_other' } });
            expect(last.trigger.causedBy).toBeUndefined();
        });

        test('a thread that opened after its run ended is still part of it', async () => {
            const d = await withTasks(dialect);
            await d.automate({ status: ['To do'] });
            const task = await d.add({ status: 'To do' });
            const run = await work(d, 'cht_run');
            await d.report(run.id, { seq: 2, state: 'succeeded' });
            const thread = (runId: string) =>
                d.agentIn('cht_thread', undefined, {
                    'x-clowdy-chat-rights': 'full',
                    'x-clowdy-automation-run': runId,
                });
            await d.change(task.id, { status: 'Done' }, thread(run.id));
            await d.change(task.id, { status: 'To do' }, thread(run.id));
            expect(await d.started()).toHaveLength(1);
            await d.add({ status: 'To do' }, thread(run.id));
            expect((await d.started())[1]!.trigger.causedBy).toBe(run.id);

            // A run that Cloud did not send to this device is only a word.
            await d.c.store.db.write(tx =>
                tx.execute('UPDATE automation_runs SET "machineId"=$1 WHERE id=$2', [d.c.bobs.id, run.id])
            );
            for (const named of [run.id, 'atr_unknown']) {
                await d.change(task.id, { status: 'Done' });
                await d.change(task.id, { status: 'To do' }, thread(named));
            }
            const last = (await d.started()).slice(2);
            expect(last).toHaveLength(2);
            expect(last.map(({ trigger }) => trigger.causedBy)).toEqual([undefined, undefined]);
        });

        test('two automations that change the task of each other stop at five', async () => {
            const d = await withTasks(dialect);
            await d.automate({ status: ['To do'] }, { name: 'Ping' });
            await d.automate({ status: ['Review'] }, { name: 'Pong' });
            const task = await d.add({ status: 'To do' });
            for (let depth = 1; depth <= 5; depth++) {
                await work(d, `cht_${depth}`);
                await d.change(task.id, { status: depth % 2 ? 'Review' : 'To do' }, d.agentIn(`cht_${depth}`));
            }
            const runs = await d.started();
            expect(runs.map(({ automation }) => automation.name)).toEqual([
                'Ping',
                'Pong',
                'Ping',
                'Pong',
                'Ping',
                'Pong',
            ]);
            expect(runs[5]).toMatchObject({
                state: 'failed',
                failure: 'chain_limit',
                trigger: { causedBy: runs[4]!.id },
            });
            // A person may go on from there.
            await d.change(task.id, { status: 'To do' });
            expect((await d.started()).at(-1)!.state).not.toBe('failed');
        });

        test('a chat of the Automations account that nobody reported counts as each run there', async () => {
            const d = await withTasks(dialect);
            await d.automate({ status: ['To do'] });
            const account = (await d.c.store.db.read(tx =>
                findOrganizationServiceUserId(tx, d.org.id, 'automations')
            ))!;
            const task = await d.add({ status: 'To do' });
            const agent = d.agentIn('cht_unknown', account);
            const run = (await d.started())[0]!;
            await d.take(run.id);
            await d.change(task.id, { status: 'Done' }, agent);
            await d.change(task.id, { status: 'To do' }, agent);
            expect(await d.started()).toHaveLength(1);
            await d.add({ status: 'To do' }, agent);
            const next = (await d.started())[1]!;
            expect(next.trigger).toMatchObject({ causedBy: run.id });
            expect(next.trigger.by).toBeUndefined();
        });
    });

    test('a mass change waits in line, and what does not fit in it is kept as failed', async () => {
        const d = await withTasks(dialect);
        const id = await d.automate({ status: ['To do'] }, { where: { device: 'Laptop', chat: 'same' } });
        const tasks: BackendTask[] = [];
        for (let index = 0; index < 20; index++) tasks.push(await d.add({ title: `Task ${index}` }));
        await Promise.all(tasks.map(({ id: each }) => d.change(each, { status: 'To do' })));
        const moved = await d.started();
        expect(states(moved).filter(state => state === 'queued')).toHaveLength(17);
        expect(moved.filter(({ failure }) => failure)).toEqual([]);

        // The rest of a full line, without making it one change at a time.
        const columns = (
            await d.rows(`SELECT * FROM automation_runs WHERE state='queued' ORDER BY position DESC LIMIT 1`)
        )[0]!;
        await d.c.store.db.write(async tx => {
            for (let index = 17; index < MAX_TASK_RUNS_IN_LINE; index++) {
                const row = { ...columns, id: `atr_${index}`, position: 10_000 + index, taskId: `tsk_${index}` };
                await tx.execute(
                    `INSERT INTO automation_runs (${Object.keys(row).map(name => `"${name}"`)}) VALUES (${Object.keys(row).map((_, at) => `$${at + 1}`)})`,
                    Object.values(row) as string[]
                );
            }
            await tx.execute('UPDATE automation_spaces SET runs=20000');
        });
        const late = await d.add({ title: 'Too late', status: 'To do' });
        const [full] = await d.started(`?task=${late.id}`);
        expect(full).toMatchObject({ state: 'failed', failure: 'line_full', task: { title: 'Too late' } });
        expect((await d.waiting())[0]!.run.id).toBe(full!.id);
        // One in line already is only replaced, so there is room for it.
        const queued = moved.find(({ state }) => state === 'queued')!.task!.id;
        await d.change(queued, { status: 'Done' });
        await d.change(queued, { status: 'To do' });
        expect(states(await d.started(`?task=${queued}`))).toEqual(['cancelled', 'queued']);
        // By hand there is a place of its own.
        const again = d.ok(await d.alice<AutomationRunListItem>('POST', `automation-runs/${full!.id}/again`, {}));
        expect(again).toMatchObject({ state: 'queued', automation: { id }, task: { id: late.id } });
    });

    test('switched off, it cancels what its triggers started and no device has', async () => {
        const d = await withTasks(dialect);
        const id = await d.automate({ status: ['To do'] });
        const tasks = [];
        for (let index = 0; index < 5; index++) tasks.push(await d.add({ status: 'To do' }));
        const byHand = d.ok(
            await d.bob<AutomationRunListItem>('POST', `automations/${id}/runs`, { task: tasks[0]!.id })
        );
        const [working] = await d.started();
        await d.take(working!.id);
        await d.report(working!.id);
        const off = d.ok(
            await d.alice<AutomationDetail & { endedRuns: number }>('PUT', `automations/${id}/enabled`, {
                enabled: false,
            })
        );
        expect(off).toMatchObject({ enabled: false, endedRuns: 4 });
        const runs = await d.started();
        expect(runs[0]).toMatchObject({ state: 'running' });
        for (const run of runs.slice(1, 5))
            expect(run).toMatchObject({
                state: 'cancelled',
                failure: 'switched_off',
                error: 'The automation was switched off',
            });
        expect(runs[5]).toMatchObject({ id: byHand.id, state: 'waiting_device' });
        expect(await d.waiting()).toEqual([]);
        const on = d.ok(await d.alice<object>('PUT', `automations/${id}/enabled`, { enabled: true }));
        expect(on).not.toHaveProperty('endedRuns');
    });

    describe('a start that fails before any work', () => {
        const close = (d: Awaited<ReturnType<typeof withTasks>>) =>
            d.c.store.db.write(tx =>
                d.c.store.resourceAccess.setAccess(tx, d.people.alice.principal, d.org.id, 'machine', d.laptop.id, {
                    mode: 'selected',
                    userIds: [],
                })
            );

        test('is kept, and many of them are one row and one push', async () => {
            const d = await withTasks(dialect);
            await d.automate({ status: ['To do'] });
            await close(d);
            const tasks: BackendTask[] = [];
            for (let index = 0; index < 25; index++) tasks.push(await d.add({ status: 'To do' }));
            expect(new Set((await d.started()).map(({ failure }) => failure))).toEqual(new Set(['place_missing']));
            const newest = (await d.started()).at(-1)!;
            expect(await d.waiting()).toMatchObject([{ failures: 25, run: { id: newest.id } }]);
            const cloudWaiting = (
                d.server.automationRunner as unknown as { services: { waiting: BackendAutomationWaiting } }
            ).services.waiting;
            const push = async () => {
                d.clock.now += 31_000;
                const shown = [];
                for (let more = true; more; ) {
                    const taken = await d.c.store.db.write(tx => cloudWaiting.takePushes(tx));
                    shown.push(...taken.pushes.filter(({ show }) => show));
                    more = taken.hasMore;
                }
                return shown.length;
            };
            expect(await push()).toBe(1);
            await d.add({ status: 'To do' });
            expect(await push()).toBe(0);
            expect(await d.waiting()).toMatchObject([{ failures: 26 }]);

            // Taken off the list, the row begins anew with the next one.
            const row = (await d.waiting())[0]!.run.id;
            await fetch(`http://127.0.0.1:${d.server.port}/v1/automations/waiting/${row}/dismiss`, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${d.people.alice.token}`,
                    'x-clowdy-backend-protocol': '1',
                    'content-type': 'application/json',
                },
                body: '{}',
            });
            expect(await d.waiting()).toEqual([]);
            await d.add({ status: 'To do' });
            expect(await d.waiting()).toHaveLength(1);
            expect((await d.waiting())[0]!.failures).toBeUndefined();
            expect(await push()).toBe(1);
        });

        test('stays on the list when the newest of its row leaves', async () => {
            const d = await withTasks(dialect);
            await d.automate({ status: ['To do'] });
            await close(d);
            const tasks = [await d.add({ status: 'To do' }), await d.add({ status: 'To do' })];
            const newest = await d.add({ status: 'To do' });
            const [first, second] = await d.started();
            d.ok(await d.alice('DELETE', `tasks/${newest.id}`));
            expect(await d.waiting()).toMatchObject([{ failures: 2, run: { id: second!.id } }]);
            // Another way to leave: a later run about that task succeeded.
            await d.c.store.db.write(tx =>
                mendEarlier(tx, {
                    ...second!,
                    automationId: second!.automation.id,
                    position: 1e6,
                    subjectKey: tasks[1]!.id,
                })
            );
            expect((await d.waiting()).map(({ run }) => run.id)).toEqual([first!.id]);
        });
    });

    describe('who is called', () => {
        const ask = (d: Awaited<ReturnType<typeof withTasks>>, id: string, seq = 2) =>
            d.report(id, { seq, state: 'waiting_user', wait: { since: d.clock.now, text: 'Stopped' } });

        test('the people of the task, and otherwise whoever changed it', async () => {
            const d = await withTasks(dialect);
            await d.automate({ status: ['To do'] });
            const bob = d.people.bob;
            const task = await d.add({ status: 'To do', assigneeUserId: bob.user.id });
            const [run] = await d.started();
            await d.take(run!.id);
            await ask(d, run!.id);
            expect(await d.waiting()).toEqual([]);
            expect((await d.waiting(bob.credential.token)).map(each => each.run.id)).toEqual([run!.id]);

            await d.change(task.id, { assigneeUserId: d.people.dan.user.id });
            expect(await d.waiting(bob.credential.token)).toEqual([]);
            expect(await d.waiting(d.people.dan.credential.token)).toHaveLength(1);
            await d.change(task.id, { assigneeUserId: null });
            expect(await d.waiting()).toHaveLength(1);
            await d.change(task.id, { assigneeUserId: bob.user.id });
            expect(await d.waiting()).toEqual([]);
            expect(await d.waiting(bob.credential.token)).toHaveLength(1);
            // Somebody who lost the Space is nobody to call.
            await d.c.store.db.write(tx =>
                d.c.store.setMembership(tx, d.people.admin.principal, d.org.id, bob.user.id, null)
            );
            await ask(d, run!.id, 3);
            await d.report(run!.id, { seq: 4, state: 'failed' });
            expect(await d.waiting()).toMatchObject([{ kind: 'failed' }]);
        });

        test('somebody else when the one assigned loses the access while it waits', async () => {
            const d = await withTasks(dialect);
            await d.automate({ status: ['To do'] });
            const { bob, dan, admin } = d.people;
            await d.add({ status: 'To do', assigneeUserId: bob.user.id });
            const [run] = await d.started();
            await d.take(run!.id);
            await ask(d, run!.id);
            expect(await d.waiting(bob.credential.token)).toHaveLength(1);
            expect(await d.waiting()).toEqual([]);
            await d.c.store.db.write(tx => d.c.store.setMembership(tx, admin.principal, d.org.id, bob.user.id, null));
            await d.settle();
            expect(await d.waiting()).toHaveLength(1);
            await d.c.store.db.write(tx =>
                d.c.store.setMembership(tx, admin.principal, d.org.id, bob.user.id, 'member')
            );
            await d.settle();
            expect(await d.waiting()).toEqual([]);
            expect(await d.waiting(bob.credential.token)).toHaveLength(1);
            expect(await d.waiting(dan.credential.token)).toEqual([]);
        });

        test('with one question to the database, however many runs wait', async () => {
            const d = await withTasks(dialect);
            await d.automate({ status: ['To do'] });
            const { bob } = d.people;
            for (let index = 0; index < 3; index++) {
                await d.add({ status: 'To do', ...(index > 0 && { assigneeUserId: bob.user.id }) });
                const run = (await d.started()).at(-1)!;
                await d.take(run.id);
                await ask(d, run.id);
            }
            const look = () =>
                d.c.store.db.read(async tx => {
                    let asked = 0;
                    const counted: typeof tx = {
                        dialect: tx.dialect,
                        one: (query, values) => {
                            asked++;
                            return tx.one(query, values);
                        },
                        all: (query, values) => {
                            asked++;
                            return tx.all(query, values);
                        },
                        execute: (query, values) => tx.execute(query, values),
                        savepoint: work => tx.savepoint(work),
                    };
                    return { ids: await runsToRecall(counted), asked };
                });
            expect(await look()).toEqual({ ids: [], asked: 1 });
            const runs = await d.started();
            await d.c.store.db.write(tx =>
                d.c.store.setMembership(tx, d.people.admin.principal, d.org.id, bob.user.id, null)
            );
            const { ids, asked } = await look();
            expect(ids).toEqual(runs.slice(1).map(({ id }) => id));
            expect(asked).toBe(1);
        });

        test('nobody for a failure about a task that is gone, and no new person for an old one', async () => {
            const d = await withTasks(dialect);
            await d.automate({ status: ['To do'] });
            const { bob, dan } = d.people;
            const task = await d.add({ status: 'To do', assigneeUserId: bob.user.id });
            const [run] = await d.started();
            await d.take(run!.id);
            await d.report(run!.id, { seq: 1, state: 'failed', error: 'No' });
            await d.change(task.id, { assigneeUserId: dan.user.id });
            expect(await d.waiting(dan.credential.token)).toEqual([]);
            expect(await d.waiting(bob.credential.token)).toHaveLength(1);
            d.ok(await d.alice('DELETE', `tasks/${task.id}`));
            expect(await d.waiting(bob.credential.token)).toEqual([]);
            expect(await d.waiting()).toEqual([]);
        });

        test('each person of the list, and no role', async () => {
            const d = await withTasks(dialect);
            await allowRoles(d, 'research');
            await d.automate({ status: ['To do'] });
            const { bob, dan } = d.people;
            const role = { kind: 'role', id: 'research' };
            const people = [bob, dan].map(({ user }) => ({ kind: 'user', id: user.id }));
            const task = await d.add({ status: 'To do', assignees: [role, ...people] });
            const [run] = await d.started();
            await d.take(run!.id);
            await ask(d, run!.id);
            expect(await d.waiting()).toEqual([]);
            expect(await d.waiting(bob.credential.token)).toHaveLength(1);
            expect(await d.waiting(dan.credential.token)).toHaveLength(1);
            // With roles alone it is nobody of the task, so whoever started it.
            await d.change(task.id, { removeAssignees: people });
            expect(await d.waiting(bob.credential.token)).toEqual([]);
            expect(await d.waiting()).toHaveLength(1);
        });

        test('repeated failures about a task are one row, until one about it succeeds', async () => {
            const d = await withTasks(dialect);
            await d.automate({ status: ['To do'] });
            const bob = d.people.bob;
            const fail = async (taskId: string) => {
                await d.change(taskId, { status: 'Done' });
                await d.change(taskId, { status: 'To do' });
                const run = (await d.started()).at(-1)!;
                await d.take(run.id);
                await d.report(run.id, { seq: 1, state: 'failed', error: 'No' });
                return run.id;
            };
            const [one, two] = [
                await d.add({ assigneeUserId: bob.user.id }),
                await d.add({ assigneeUserId: bob.user.id }),
            ];
            await fail(one.id);
            await fail(one.id);
            const newest = await fail(one.id);
            await fail(two.id);
            const rows = async (token?: string) =>
                (await d.waiting(token)).map(({ run, failures = 1 }) => `${run.task!.key} ${failures}`).sort();
            const expected = [`${one.key} 3`, `${two.key} 1`].sort();
            expect(await rows(bob.credential.token)).toEqual(expected);
            const run = d.ok(await d.alice<AutomationRunListItem>('POST', `automation-runs/${newest}/again`, {}));
            await d.take(run.id);
            await d.report(run.id, { seq: 1, state: 'succeeded' });
            expect(await rows(bob.credential.token)).toEqual([`${two.key} 1`]);
        });
    });
});

describe('the device hears which task it is', () => {
    test('the start names the task and the conditions, and one subject for each task', async () => {
        const d = await withTasks('sqlite');
        const device = await playDevice(d.c, (rest, body) => {
            if (rest.endsWith('cloud-runs/start')) return { taken: true, report: reportOf(body.runId) };
            if (rest.endsWith('progress')) return { reports: [], unknown: [] };
            if (rest.endsWith('stop')) return { stopped: body.runs.map((run: { runId: string }) => run.runId) };
            return ready;
        });
        const id = await d.automate({ status: ['To do'] });
        const [one, two] = [await d.add({ status: 'To do' }, d.bob), await d.add({ title: 'B', status: 'To do' })];
        await waitFor(async () => device.asked('cloud-runs/start').length === 2, 'both starts');
        await d.change(one.id, { status: 'Done' });
        await d.change(one.id, { status: 'To do' });
        await waitFor(async () => device.asked('cloud-runs/start').length === 3, 'the third start');
        const starts = device.asked('cloud-runs/start').map(({ body }) => body);
        const of = (key: string) => starts.filter(({ trigger }) => trigger.task.key === key);
        expect(of(one.key)[0].trigger).toMatchObject({
            type: 'task',
            actor: 'Bob Member',
            task: { key: one.key, title: 'A bug' },
            when: { status: ['To do'] },
        });
        expect(of(one.key).map(({ subject }) => subject)).toEqual([of(one.key)[0].subject, of(one.key)[0].subject]);
        expect(of(one.key)[0].subject).toStartWith(`${id}:`);
        expect(of(two.key)[0].subject).not.toBe(of(one.key)[0].subject);
    });

    test('a device that does not know the start refuses it, and people see that', async () => {
        const d = await withTasks('sqlite');
        await playDevice(d.c, rest => {
            if (rest.endsWith('cloud-runs/start')) return Response.json({ error: 'invalid' }, { status: 400 });
            return rest.endsWith('progress') ? { reports: [], unknown: [] } : ready;
        });
        await d.automate({ status: ['To do'] });
        await d.add({ status: 'To do' });
        await waitFor(async () => (await d.started())[0]?.state === 'failed', 'the refusal');
        expect((await d.started())[0]!.failure).toBe('start_refused');
    });
});
