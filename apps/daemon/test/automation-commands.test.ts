import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { defaultAutopilotPolicy, formatAutomationYaml } from '@clowdy/protocol';

import { setChatAutopilot } from '../src/domain/chats';
import { toolsFor } from '../src/runs/tools';
import { type CloudAutomations, cloudAutomations } from './automation-cloud-fixture';
import { closeFixtures } from './backend-workspace-fixture';
import { cleanTempDirs, toolDeps, waitFor } from './helpers';

import type { AutomationDocument, AutopilotPolicy } from '@clowdy/protocol';

afterEach(closeFixtures);
afterAll(cleanTempDirs);

/** Runs `clowdy automation <name>` in a chat of the owner of the device or of a member. */
async function agentIn(c: CloudAutomations, actor: 'owner' | 'member', policy?: AutopilotPolicy) {
    const { chatId } = await c.worktree(c.actors[actor], `of-${actor}`);
    if (policy)
        c.h.store.db.query('UPDATE chats SET autopilot_policy=? WHERE id=?').run(JSON.stringify(policy), chatId);
    const run = { id: `run_${actor}`, projectId: c.projectId, chatId, role: 'orchestrator', engine: 'fake' } as never;
    return async (name: string, input: object = {}): Promise<any> => {
        const tool = toolsFor(toolDeps(c.h.daemon.services), run, 'default').find(
            each => each.name === `automation_${name.replaceAll('-', '_')}`
        );
        if (!tool) throw new Error(`No command ${name}`);
        return tool.execute(input, new AbortController().signal);
    };
}
const yaml = (c: CloudAutomations, more: Partial<AutomationDocument> = {}) => formatAutomationYaml(c.document(more));
const refusal = (work: Promise<unknown>) =>
    work.then(
        () => 'done',
        (error: Error) => error.message
    );

test('the agent of an admin writes automations that wait for the admin, and works with their runs', async () => {
    const c = await cloudAutomations();
    const clowdy = await agentIn(c, 'owner');
    expect(await clowdy('list')).toEqual({ automations: [] });
    expect(await clowdy('new', { content: yaml(c) })).toMatchObject({
        name: 'Upkeep',
        version: 1,
        verified: false,
        problem: expect.stringContaining('admin has to confirm'),
    });
    expect(await refusal(clowdy('run', { automation: 'Upkeep' }))).toContain('confirm');
    expect(await refusal(clowdy('on', { automation: 'Upkeep' }))).toContain('confirm');

    const { id } = (await clowdy('list')).automations[0];
    const confirm = (version: number) => c.request(c.admin, 'POST', `automations/${id}/verify`, { version }).then(c.ok);
    await confirm(1);
    const started = await clowdy('run', { automation: 'upkeep' });
    await c.until(started.runId, 'succeeded');
    expect(await clowdy('run-get', { run: started.runId })).toMatchObject({
        state: 'succeeded',
        steps: '1/1',
        stepList: [{ stepId: 'work', state: 'succeeded' }],
    });
    const log = await clowdy('log', { run: started.runId, step: 'work' });
    expect(log.content).toContain('done');
    expect(log.logPath).toBeUndefined();
    const again = await clowdy('again', { run: started.runId });
    await c.until(again.runId, 'succeeded');
    expect((await clowdy('runs', { name: 'Upkeep', state: 'succeeded' })).runs.map((run: any) => run.runId)).toEqual([
        again.runId,
        started.runId,
    ]);
    expect(await clowdy('runs', { local: true })).toMatchObject({ runs: [] });

    const read = await clowdy('get', { automation: 'Upkeep' });
    expect(read.yaml).toContain('echo done');
    const changed = read.yaml.replace('echo done', 'sleep 60');
    expect(await clowdy('save', { automation: 'Upkeep', base: 1, content: changed })).toMatchObject({
        version: 2,
        verified: false,
        changes: [expect.anything()],
    });
    expect(await refusal(clowdy('save', { automation: 'Upkeep', base: 1, content: changed }))).toContain('version 2');
    expect((await clowdy('history', { automation: 'Upkeep' })).versions).toMatchObject([
        { version: 2, savedBy: expect.stringContaining('(agent)') },
        { version: 1, confirmedBy: 'Local user' },
    ]);
    expect((await clowdy('history', { automation: 'Upkeep', from: 1, to: 2 })).changes).toHaveLength(1);
    expect((await clowdy('get', { automation: 'Upkeep', version: 1 })).yaml).toContain('echo done');
    expect(await refusal(clowdy('delete', { automation: 'Upkeep' }))).toContain('admin');

    await confirm(2);
    expect(await clowdy('on', { automation: 'Upkeep' })).toMatchObject({ enabled: true });
    expect(await clowdy('off', { automation: 'Upkeep' })).toMatchObject({ enabled: false });
    const long = await clowdy('run', { automation: 'Upkeep' });
    await c.until(long.runId, 'running');
    expect(await clowdy('cancel', { run: long.runId })).toMatchObject({ cancelRequested: true });
    await c.until(long.runId, 'cancelled');
    expect(await refusal(clowdy('retry', { run: long.runId }))).toContain('failed');

    await clowdy('new', { content: yaml(c, { name: 'Draft' }) });
    expect(await clowdy('delete', { automation: 'Draft' })).toMatchObject({ deleted: 'Draft' });
});

test('every problem of a document is told with its place', async () => {
    const c = await cloudAutomations();
    const clowdy = await agentIn(c, 'owner');
    expect(await refusal(clowdy('new', { content: 'name: Broken\nflow: []\nsecret: yes\n' }))).toMatch(/line \d/);
    expect(await refusal(clowdy('new', { content: yaml(c, { where: { device: 'Nowhere' } }) }))).toContain(
        'where.device'
    );
    expect(await refusal(clowdy('get', { automation: 'Nothing' }))).toContain('does not exist');
    expect(await refusal(clowdy('run', {}))).toContain('either');
    expect(await refusal(clowdy('run', { automation: 'x', content: 'y' }))).toContain('either');
    expect(await refusal(clowdy('save', { automation: 'x', base: 1 }))).toContain('either');
});

test('the agent of a member reads and starts, and changes nothing', async () => {
    const c = await cloudAutomations();
    const automation = await c.create();
    const clowdy = await agentIn(c, 'member');
    expect((await clowdy('list')).automations).toMatchObject([{ name: 'Upkeep', verified: true }]);
    const { runId } = await clowdy('run', { automation: 'Upkeep' });
    expect(await c.until(runId, 'succeeded')).toMatchObject({
        trigger: { by: { kind: 'agent', name: 'Bob Member' } },
    });
    const refused = [
        () => clowdy('new', { content: yaml(c, { name: 'Mine' }) }),
        () => clowdy('save', { automation: 'Upkeep', base: 1, content: yaml(c, { description: 'x' }) }),
        () => clowdy('on', { automation: 'Upkeep' }),
        () => clowdy('off', { automation: 'Upkeep' }),
        () => clowdy('delete', { automation: 'Upkeep' }),
        // A file runs with the rights of the device, which are not theirs.
        () => clowdy('run', { content: yaml(c, { where: undefined }) }),
    ];
    for (const work of refused.slice(0, -1)) {
        const message = await refusal(work());
        expect(message).not.toContain('refused the request');
        expect(message).toMatch(/Only an agent on your own device|Only administrators of the Organization/);
    }
    expect(await refusal(refused.at(-1)!())).toContain('Member chats');

    // A non-admin on their own device (demoted owner) gets the clear administrator refusal reason.
    await c.f.store.db.write(tx =>
        tx.execute('UPDATE memberships SET role=\'member\' WHERE "userId"=$1 AND "teamId"=$2', [c.f.user.id, c.org.id])
    );
    const demoted = await agentIn(c, 'owner');
    expect(await refusal(demoted('new', { content: yaml(c, { name: 'NoAdmin' }) }))).toBe(
        'Only administrators of the Organization can change automations'
    );
    expect(
        await refusal(demoted('save', { automation: 'Upkeep', base: 1, content: yaml(c, { description: 'y' }) }))
    ).toBe('Only administrators of the Organization can change automations');
    await c.f.store.db.write(tx =>
        tx.execute('UPDATE memberships SET role=\'admin\' WHERE "userId"=$1 AND "teamId"=$2', [c.f.user.id, c.org.id])
    );
    expect((await c.request<any>(c.admin, 'GET', `automations/${automation.id}`)).body).toMatchObject({
        version: 1,
        enabled: false,
    });
    expect(c.h.daemon.services.automations.listRuns({ projectId: c.projectId }).runs.map(run => run.id)).toEqual([
        runId,
    ]);
});

test('an agent without full permissions starts nothing in Cloud either', async () => {
    const c = await cloudAutomations({ script: undefined });
    const automation = await c.create({ flow: [{ script: 'work', run: 'exit 3' }] });
    const { id } = await c.start(automation.id);
    await c.until(id, 'failed');
    const clowdy = await agentIn(c, 'owner', { ...defaultAutopilotPolicy('safe'), permissions: 'auto' });
    for (const work of [
        () => clowdy('run', { automation: 'Upkeep' }),
        () => clowdy('on', { automation: 'Upkeep' }),
        () => clowdy('again', { run: id }),
        () => clowdy('retry', { run: id }),
    ])
        expect(await refusal(work())).toContain('permissions');
    await waitFor(async () => (await c.runs()).length === 1, 'the runs');
});

describe('a task that an agent changes', () => {
    /** Runs `task_create` or `task_update` in a chat of the owner. */
    const tasksOf = (c: CloudAutomations, chatId: string) => async (name: string, input: object) => {
        const run = { id: 'run_tasks', projectId: c.projectId, chatId, role: 'orchestrator', engine: 'fake' } as never;
        const tool = toolsFor(toolDeps(c.h.daemon.services), run, 'default').find(each => each.name === name)!;
        return (await tool.execute(input, new AbortController().signal)) as any;
    };
    const permit = (c: CloudAutomations, chatId: string, permissions: 'auto' | 'full') =>
        c.h.store.db
            .query('UPDATE chats SET autopilot_policy=? WHERE id=?')
            .run(JSON.stringify({ ...defaultAutopilotPolicy('full'), permissions }), chatId);

    test('starts an automation only under full permissions, as they are at that moment', async () => {
        const c = await cloudAutomations();
        const { id } = await c.create({ triggers: [{ type: 'task', when: { priority: ['urgent'] } }] });
        await c.enable(id);
        const { chatId } = await c.worktree(c.actors.owner, 'of-owner');
        const tasks = tasksOf(c, chatId);
        permit(c, chatId, 'auto');
        await tasks('task_create', { title: 'Sneaky', priority: 'urgent' });
        expect(await c.runs()).toMatchObject([{ state: 'failed', failure: 'limited_agent' }]);
        permit(c, chatId, 'full');
        await tasks('task_create', { title: 'Honest', priority: 'urgent' });
        await c.until((await c.runs())[0]!.id, 'succeeded');
    });

    test('in a thread of a run that has ended does not start the same automation again', async () => {
        const c = await cloudAutomations();
        const { id } = await c.create({ triggers: [{ type: 'task', when: { priority: ['urgent'] } }] });
        await c.enable(id);
        const { chatId: parent } = await c.worktree(c.actors.owner, 'of-owner');
        const { chatId: thread } = await c.worktree(c.actors.owner, 'of-owner-2');
        permit(c, parent, 'full');
        permit(c, thread, 'full');
        await tasksOf(c, parent)('task_create', { title: 'A bug', priority: 'urgent' });
        const run = (await c.runs())[0]!;
        await c.until(run.id, 'succeeded');
        const { db } = c.h.store;
        db.query('UPDATE chats SET automation_run_id=? WHERE id=?').run(run.id, parent);
        db.query('UPDATE chats SET parent_chat_id=? WHERE id=?').run(parent, thread);
        const reference = (await c.runs())[0]!.task!.key;
        for (const priority of ['low', 'urgent', 'low', 'urgent'])
            await tasksOf(c, thread)('task_update', { taskId: reference, priority });
        expect(await c.runs()).toHaveLength(1);
    });

    test('in a run and in its threads replies to what the run is about, and elsewhere has no such command', async () => {
        const c = await cloudAutomations();
        const { id } = await c.create({ triggers: [{ type: 'task', when: { priority: ['urgent'] } }] });
        await c.enable(id);
        const { chatId: root } = await c.worktree(c.actors.owner, 'of-owner');
        permit(c, root, 'full');
        await tasksOf(c, root)('task_create', { title: 'A bug', priority: 'urgent' });
        const run = (await c.runs())[0]!;
        await c.until(run.id, 'succeeded');
        const reply = async (text: string) => {
            const caller = {
                id: 'run_owner',
                projectId: c.projectId,
                chatId: root,
                role: 'orchestrator',
                engine: 'fake',
            } as never;
            const tool = toolsFor(toolDeps(c.h.daemon.services), caller, 'default').find(
                each => each.name === 'automation_reply'
            );
            return tool && tool.execute({ text } as never, new AbortController().signal);
        };
        expect(await reply('Too early')).toBeUndefined();
        c.h.store.db.query('UPDATE chats SET automation_run_id=? WHERE id=?').run(run.id, root);
        expect(await reply('Fixed')).toEqual({ to: run.task!.key });
        const { task } = await tasksOf(c, root)('task_get', { taskId: run.task!.key });
        expect(task.comments.map(({ body }: { body: string }) => body)).toEqual(['Fixed']);
    });
});
