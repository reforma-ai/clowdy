import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';

import { parseCommand } from '../src/cli/args';
import { getTask } from '../src/db/tasks';
import { projectSnapshot } from '../src/domain/snapshots';
import { orchestratorTaskTools } from '../src/runs/task-tools';
import { cleanTempDirs, startHarness, toolDeps } from './helpers';

import type { CliTool } from '../src/cli/args';
import type { Harness } from './helpers';

let h: Harness;
beforeEach(async () => {
    h = await startHarness();
});
afterEach(async () => {
    await h.stop();
});
afterAll(cleanTempDirs);

test('commands persist values in snapshots and events, preserve omitted fields and clear nulls', () => {
    const project = h.openRepo();
    const task = h.ok('task.create', { projectId: project.id, title: 'Ship', priority: 'urgent', estimate: 'xl' }).task;
    expect(getTask(h.store.db, task.id)).toMatchObject({ priority: 'urgent', estimate: 'xl' });
    expect(projectSnapshot(h.store, project.id).tasks[0]).toMatchObject({ priority: 'urgent', estimate: 'xl' });
    h.ok('task.update', { taskId: task.id, priority: 'low', estimate: 's' });
    h.ok('task.update', { taskId: task.id, title: 'Ship soon' });
    expect(getTask(h.store.db, task.id)).toMatchObject({ priority: 'low', estimate: 's' });
    expect(
        h
            .events()
            .map(event => event.data)
            .filter(event => event.type === 'task.upserted')[0]
    ).toMatchObject({ task: { priority: 'urgent', estimate: 'xl' } });
    h.ok('task.update', { taskId: task.id, priority: null, estimate: null });
    expect(getTask(h.store.db, task.id)?.priority).toBeUndefined();
    expect(getTask(h.store.db, task.id)?.estimate).toBeUndefined();
});

test('generated CLI flags create, filter, read, update and clear values', async () => {
    const project = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId: project.id });
    const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Plan' });
    const run = h.run(runId);
    const deps = toolDeps(h.daemon.services);
    const tools = orchestratorTaskTools(deps, run);
    const call = async (name: string, words: string[]) => {
        const tool = tools.find(tool => tool.name === name)!;
        const parsed = parseCommand(
            {
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema,
                positional: tool.cli?.positional,
            } as CliTool,
            words
        );
        return (await tool.execute(parsed.arguments, new AbortController().signal)) as {
            task: { key: string; priority?: string; estimate?: string };
            tasks: { key: string; priority?: string; estimate?: string }[];
        };
    };
    const created = await call('task_create', ['Ship', '--priority', 'high', '--estimate', 'm']);
    expect(created.task).toMatchObject({ priority: 'high', estimate: 'm' });
    const empty = await call('task_create', ['Later', '--priority', 'none', '--estimate', 'none']);
    expect(empty.task.priority).toBeUndefined();
    const listing = await call('task_list', ['--priority', 'high', '--priority', 'none']);
    expect(listing.tasks.map(task => task.key).sort()).toEqual([created.task.key, empty.task.key].sort());
    expect(listing.tasks.find(task => task.key === created.task.key)).toMatchObject({
        priority: 'high',
        estimate: 'm',
    });
    expect((await call('task_list', ['--priority', 'high'])).tasks).toHaveLength(1);
    expect((await call('task_get', [created.task.key])).task).toMatchObject({ priority: 'high', estimate: 'm' });
    expect(
        (await call('task_update', [created.task.key, '--priority', 'medium', '--estimate', 'xs'])).task
    ).toMatchObject({ priority: 'medium', estimate: 'xs' });
    const cleared = await call('task_update', [created.task.key, '--priority', 'none', '--estimate', 'none']);
    expect(cleared.task.priority).toBeUndefined();
    expect(cleared.task.estimate).toBeUndefined();
});
