import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LAST_USED } from '@clowdy/protocol';

import { getChat } from '../src/db/chats';
import { infoPath, lockPath } from '../src/instance';
import {
    boundNote,
    computerUsePrompt,
    firstMessage,
    skillPrompt,
    systemPrompt,
    taskMessage,
} from '../src/runs/prompts';
import { toolsFor } from '../src/runs/tools';
import { isolated } from './gitRepos';
import {
    cleanTempDirs,
    git,
    latch,
    restartHarness,
    ScriptEngine,
    scriptEngines,
    startHarness,
    tempDir,
    toolDeps,
    untilAborted,
    waitFor,
    withAttribution,
} from './helpers';

import type { Chat, Project, Task } from '@clowdy/protocol';
import type { Harness, Script } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

/** A turn's system prompt before the system skill catalog after it, whose descriptions may name commands themselves. */
const framed = (prompt: string | undefined) => prompt?.split('System skills are plain files')[0];

/** What the agent is told of the task its chat is bound to. */
const bound = (key: string) => boundNote({ key } as Task);

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

const holding: Script = async function* ({ number, signal }) {
    yield { type: 'session', sessionId: `s${number}` };
    await untilAborted(signal);
};

async function setup(
    script: Script = holding,
    overrides: Parameters<typeof startHarness>[0] = {},
    options: Parameters<typeof startHarness>[1] = {}
) {
    const engine = new ScriptEngine(script);
    const h = await startHarness(overrides, { engines: scriptEngines(engine), ...options });

    harnesses.push(h);

    const project = h.openRepo();
    const task = (title: string, extra: Record<string, unknown> = {}) =>
        h.ok('task.create', { projectId: project.id, title, ...extra }).task as Task;

    return { h, engine, project, task };
}

describe('system skill delivery', () => {
    test('new runs omit disabled entry instructions and restore them when re-enabled', async () => {
        const { h, engine, task } = await setup();

        h.ok('skills.setEnabled', { name: 'clowdy:orchestrate', enabled: false });
        h.ok('task.start', { taskId: task('First').id });
        await waitFor(() => engine.turns.length === 1, 'first run');
        expect(engine.turns[0].systemPrompt).not.toContain('clowdy:orchestrate');
        expect(engine.turns[0].prompt).not.toContain('Follow clowdy:orchestrate');

        h.ok('skills.setEnabled', { name: 'clowdy:orchestrate', enabled: true });
        h.ok('task.start', { taskId: task('Second').id });
        await waitFor(() => engine.turns.length === 2, 'second run');
        expect(engine.turns[1].systemPrompt).toContain('- clowdy:orchestrate: ');
        expect(engine.turns[1].prompt).toStartWith('<clowdy-instruction>Follow clowdy:orchestrate');
    });

    test('new runs do not direct agents to a disabled supporting skill', async () => {
        const { h, engine, task } = await setup();

        h.ok('skills.setEnabled', { name: 'clowdy:thread', enabled: false });
        h.ok('task.start', { taskId: task('Inspect').id });
        await waitFor(() => engine.turns.length === 1, 'run');
        expect(engine.turns[0].systemPrompt).not.toContain('clowdy:thread');
        expect(engine.turns[0].systemPrompt).toContain('- clowdy:orchestrate: ');
    });
});

describe('task.start', () => {
    test('opens a new chat named after the task, linked to it, with an orchestrator bound to the task', async () => {
        const { h, engine, project, task } = await setup();
        const fix = task('Fix the footer', { description: 'Outcome: the footer shows the year.\nCheck: the page.' });
        const { runId, chatId } = h.ok('task.start', { taskId: fix.id });

        await waitFor(() => engine.turns.length === 1, 'the orchestrator to start');

        const chat = h.store.db.query('SELECT * FROM chats WHERE id = ?').get(chatId) as {
            title: string;
            mode: string;
            orchestrator_run_id: string;
        };

        expect(chat).toMatchObject({ title: 'Fix the footer', mode: 'autopilot', orchestrator_run_id: runId });
        expect(h.run(runId)).toMatchObject({
            role: 'orchestrator',
            chatId,
            rootRunId: runId,
            summary: 'Fix the footer',
            status: 'running',
        });
        expect(h.store.db.query('SELECT chat_id FROM chat_task_links WHERE task_id = ?').all(fix.id)).toEqual([
            { chat_id: chatId },
        ]);
        expect(h.store.db.query('SELECT run_id, relation FROM run_task_links WHERE task_id = ?').all(fix.id)).toEqual([
            { run_id: runId, relation: 'assigned' },
        ]);

        // The first message is the task with the instruction to complete it; the chat shows it as the user's message.
        const message = [
            'Complete task REP-1: Fix the footer',
            'Description:\nOutcome: the footer shows the year.\nCheck: the page.',
            bound('REP-1'),
        ].join('\n\n');

        expect(engine.turns[0].prompt).toBe(
            withAttribution(`<clowdy-instruction>Follow clowdy:orchestrate.</clowdy-instruction>\n\n${message}`)
        );
        expect(
            h.store.db
                .query('SELECT body FROM stream_items WHERE run_id = ?')
                .all(runId)
                .map(row => JSON.parse((row as { body: string }).body))
        ).toEqual([{ kind: 'user', text: message }]);
        expect(
            h
                .events()
                .filter(event => event.data.type === 'chat.upserted')
                .map(event => (event.data as { chat: { orchestratorRunId?: string } }).chat.orchestratorRunId)
        ).toEqual([undefined, runId]);
        expect(project.id).toBeTruthy();
    });

    test('new chats ignore the legacy project mode and respect explicit mode', async () => {
        const { h, engine, project, task } = await setup();

        h.ok('project.update', { projectId: project.id, settings: { chatMode: 'default' } });

        const { chatId } = h.ok('task.start', { taskId: task('A').id });

        await waitFor(() => engine.turns.length === 1, 'the orchestrator to start');
        expect((h.store.db.query('SELECT mode FROM chats WHERE id = ?').get(chatId) as { mode: string }).mode).toBe(
            'autopilot'
        );
        expect(engine.turns[0].tools.map(tool => tool.name)).not.toContain('ask_user');
        expect(h.ok('chat.create', { projectId: project.id }).chat.mode).toBe('default');
        expect(h.ok('chat.create', { projectId: project.id, mode: 'autopilot' }).chat.mode).toBe('autopilot');
    });

    test('a project that keeps the last used agent and mode names neither to the daemon, which only the app can resolve', async () => {
        const { h, engine, project, task } = await setup();

        h.ok('project.update', { projectId: project.id, settings: { engine: LAST_USED, chatMode: LAST_USED } });

        const { chatId } = h.ok('task.start', { taskId: task('A').id });

        await waitFor(() => engine.turns.length === 1, 'the orchestrator to start');
        expect((h.store.db.query('SELECT mode FROM chats WHERE id = ?').get(chatId) as { mode: string }).mode).toBe(
            'autopilot'
        );
        expect(h.ok('chat.create', { projectId: project.id }).chat.mode).toBe('default');
    });

    test('refuses a task that already has an active run unless forced, and then opens a second chat', async () => {
        const { h, task } = await setup();
        const fix = task('Fix it');
        const first = h.ok('task.start', { taskId: fix.id });

        expect(h.send('task.start', { taskId: fix.id })).toMatchObject({
            ok: false,
            error: {
                code: 'already_running',
                message: expect.stringContaining('already has an active run (Orchestrator 01)'),
            },
        });
        expect(h.store.db.query('SELECT COUNT(*) AS n FROM chats').get()).toEqual({ n: 1 });

        const forced = h.ok('task.start', { taskId: fix.id, force: true });

        expect(forced.chatId).not.toBe(first.chatId);
        expect(
            h.store.db.query('SELECT chat_id FROM chat_task_links WHERE task_id = ? ORDER BY rowid').all(fix.id)
        ).toEqual([{ chat_id: first.chatId }, { chat_id: forced.chatId }]);
    });

    test('a long title is shortened for the chat, and a later message continues the same chat', async () => {
        const { h, engine, task } = await setup(async function* ({ number }) {
            yield { type: 'session', sessionId: `s${number}` };
            yield { type: 'done', result: `turn ${number}` };
        });
        const { runId, chatId } = h.ok('task.start', { taskId: task('x'.repeat(100)).id });
        h.ok('chat.setMode', { chatId, mode: 'default' });

        await waitFor(() => h.run(runId).status === 'succeeded', 'the first turn');
        expect((h.store.db.query('SELECT title FROM chats WHERE id = ?').get(chatId) as { title: string }).title).toBe(
            `${'x'.repeat(59)}…`
        );
        expect(h.ok('chat.send', { chatId, text: 'And the header?' })).toEqual({ chatId, runId });
        await waitFor(() => engine.turns.length === 2, 'the second turn');
        expect(engine.turns[1]).toMatchObject({
            resumeSessionId: 's1',
            prompt: withAttribution('And the header?'),
        });
    });
});

describe('chat.create with a taskId', () => {
    test('links a chat to the task and runs nothing until its first message assigns the orchestrator', async () => {
        const { h, engine, task } = await setup();
        const fix = task('Fix the footer');
        const { chat } = h.ok('chat.create', { projectId: fix.projectId, taskId: fix.id });

        expect(chat).toMatchObject({ title: 'Fix the footer' });
        expect(chat.orchestratorRunId).toBeUndefined();
        expect(h.store.db.query('SELECT chat_id FROM chat_task_links WHERE task_id = ?').all(fix.id)).toEqual([
            { chat_id: chat.id },
        ]);
        expect(h.store.db.query('SELECT COUNT(*) AS n FROM runs').get()).toEqual({ n: 0 });

        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Complete task REP-1' });

        await waitFor(() => engine.turns.length === 1, 'the orchestrator to start');
        expect(h.store.db.query('SELECT run_id, relation FROM run_task_links WHERE task_id = ?').all(fix.id)).toEqual([
            { run_id: runId, relation: 'assigned' },
        ]);
        // The agent is told the chat is bound to the task; the stream shows only what the person wrote.
        expect(engine.turns[0].prompt).toBe(
            withAttribution(
                `<clowdy-instruction>Follow clowdy:orchestrate.</clowdy-instruction>\n\nComplete task REP-1\n\n${bound('REP-1')}`
            )
        );
        expect(
            h.store.db
                .query('SELECT body FROM stream_items WHERE run_id = ?')
                .all(runId)
                .map(row => JSON.parse((row as { body: string }).body))
        ).toEqual([{ kind: 'user', text: 'Complete task REP-1' }]);
    });

    test('keeps the title the caller gave', async () => {
        const { h, task } = await setup();
        const fix = task('Fix the footer');

        expect(h.ok('chat.create', { projectId: fix.projectId, taskId: fix.id, title: 'Footer chat' }).chat.title).toBe(
            'Footer chat'
        );
    });

    test('a chat started on a task runs even with an unfinished dependency', async () => {
        const { h, task, engine } = await setup();
        const first = task('First');
        const second = task('Second', { dependsOn: [first.id] });
        const { chat } = h.ok('chat.create', { projectId: second.projectId, taskId: second.id });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'Complete task REP-2' });

        await waitFor(() => engine.turns.length > 0, 'the chat to start');
        expect(h.run(runId).status).toBe('running');
    });

    test('refuses a task that an agent works on, an archived one, one that is gone and one of another space', async () => {
        const { h, project, task } = await setup();
        const busy = task('Busy');

        h.ok('task.start', { taskId: busy.id });
        expect(h.send('chat.create', { projectId: project.id, taskId: busy.id })).toMatchObject({
            ok: false,
            error: { code: 'already_running' },
        });

        const done = task('Done');

        h.ok('task.update', {
            taskId: done.id,
            statusId: h.statuses(project.id).find(status => status.category === 'done')!.id,
        });
        h.ok('task.archive', { taskId: done.id });
        expect(h.send('chat.create', { projectId: project.id, taskId: done.id })).toMatchObject({
            ok: false,
            error: { code: 'invalid', message: expect.stringContaining('is archived') },
        });
        expect(h.send('chat.create', { projectId: project.id, taskId: 'tsk_missing' })).toMatchObject({
            ok: false,
            error: { code: 'not_found' },
        });

        const other = h.openRepo('other');
        const elsewhere = h.ok('task.create', { projectId: other.id, title: 'Elsewhere' }).task as Task;

        expect(h.send('chat.create', { projectId: project.id, taskId: elsewhere.id })).toMatchObject({
            ok: false,
            error: { code: 'invalid', message: expect.stringContaining('belongs to another space') },
        });
        // Only the started task's chat exists: a refusal makes none.
        expect(h.store.db.query('SELECT COUNT(*) AS n FROM chats').get()).toEqual({ n: 1 });
    });

    test('a chat that works in a new worktree is made for the task as well', async () => {
        const { h, project, task } = await setup();
        const fix = task('Fix the footer');
        const { chat } = await h.okAsync('chat.create', {
            projectId: project.id,
            taskId: fix.id,
            workspace: { mode: 'new' },
        });

        expect(chat.workspace).toMatchObject({ managed: true, ready: false });
        expect(h.store.db.query('SELECT chat_id FROM chat_task_links WHERE task_id = ?').all(fix.id)).toEqual([
            { chat_id: chat.id },
        ]);
    });

    test('a refusal leaves the folder on its branch when the chat was to switch it', async () => {
        const { h, project, task } = await setup(holding, {}, { gitEnvironment: isolated() });
        const archived = task('Archived');

        git(project.path, 'branch', 'other');
        h.ok('task.update', {
            taskId: archived.id,
            statusId: h.statuses(project.id).find(status => status.category === 'done')!.id,
        });
        h.ok('task.archive', { taskId: archived.id });

        expect(
            await h.sendAsync('chat.create', {
                projectId: project.id,
                taskId: archived.id,
                workspace: { mode: 'main', branch: 'other' },
            })
        ).toMatchObject({ ok: false, error: { code: 'invalid', message: expect.stringContaining('is archived') } });
        expect(git(project.path, 'branch', '--show-current')).toBe('main');
        expect(h.store.db.query('SELECT COUNT(*) AS n FROM chats').get()).toEqual({ n: 0 });
    });

    test('the first message judges the task again: it may have been taken by an agent or archived since the chat was made', async () => {
        const { h, engine, project, task } = await setup();
        const taken = task('Taken');
        const shelved = task('Shelved');
        const first = h.ok('chat.create', { projectId: project.id, taskId: taken.id }).chat as Chat;
        const second = h.ok('chat.create', { projectId: project.id, taskId: shelved.id }).chat as Chat;

        h.ok('task.start', { taskId: taken.id });
        h.ok('task.update', {
            taskId: shelved.id,
            statusId: h.statuses(project.id).find(status => status.category === 'done')!.id,
        });
        h.ok('task.archive', { taskId: shelved.id });

        expect(h.send('chat.send', { chatId: first.id, text: 'Complete task REP-1' })).toMatchObject({
            ok: false,
            error: { code: 'already_running' },
        });
        expect(h.send('chat.send', { chatId: second.id, text: 'Complete task REP-2' })).toMatchObject({
            ok: false,
            error: { code: 'invalid', message: expect.stringContaining('is archived') },
        });
        // Neither chat got an orchestrator, and the one task that is being worked on has one run.
        expect([first.id, second.id].map(id => getChat(h.store.db, id)?.orchestratorRunId)).not.toContainEqual(
            expect.any(String)
        );
        expect(h.store.db.query('SELECT COUNT(*) AS n FROM runs').get()).toEqual({ n: 1 });
        await waitFor(() => engine.turns.length === 1, 'the started task to run');
    });

    test('a task that was deleted since leaves an ordinary first message', async () => {
        const { h, engine, project, task } = await setup();
        const gone = task('Gone');
        const { chat } = h.ok('chat.create', { projectId: project.id, taskId: gone.id });

        h.ok('task.delete', { taskId: gone.id });
        h.ok('chat.send', { chatId: chat.id, text: 'Anything else' });

        await waitFor(() => engine.turns.length === 1, 'the orchestrator to start');
        expect(engine.turns[0].prompt).toBe(
            withAttribution('<clowdy-instruction>Follow clowdy:orchestrate.</clowdy-instruction>\n\nAnything else')
        );
        expect(h.store.db.query('SELECT COUNT(*) AS n FROM run_task_links').get()).toEqual({ n: 0 });
    });

    test('a chat that works on a task already is not assigned again by its later messages', async () => {
        const { h, engine, project, task } = await setup();
        const fix = task('Fix the footer');
        const { chat } = h.ok('chat.create', { projectId: project.id, taskId: fix.id });

        h.ok('chat.send', { chatId: chat.id, text: 'Complete task REP-1' });
        await waitFor(() => engine.turns.length === 1, 'the orchestrator to start');
        h.ok('chat.send', { chatId: chat.id, text: 'And the header too' });

        expect(h.store.db.query('SELECT COUNT(*) AS n FROM run_task_links').get()).toEqual({ n: 1 });
    });
});

describe('the record of a conversation for an agent that lost its session', () => {
    test('a turn that resumes can tell what was said, without the message it is sent with', async () => {
        const { h, engine, task } = await setup(async function* ({ number }) {
            yield { type: 'session', sessionId: `s${number}` };
            yield { type: 'text', delta: `Answer ${number}`, done: true };
            yield { type: 'done' };
        });
        const { runId, chatId } = h.ok('task.start', { taskId: task('Fix the footer').id });
        h.ok('chat.setMode', { chatId, mode: 'default' });

        await waitFor(() => h.run(runId).status === 'succeeded', 'the first turn');
        h.ok('chat.send', { chatId, text: 'And the header?' });
        await waitFor(() => engine.turns.length === 2, 'the second turn');

        // The first turn has no session to lose.
        expect(engine.turns[0]!.history).toBeUndefined();

        const record = engine.turns[1]!.history!()!;

        expect(record).toContain('Complete task');
        expect(record).toContain('You: Answer 1');
        expect(record).not.toContain('And the header?');
    });
});

describe('the prompts of a run', () => {
    const project: Project = {
        id: 'prj_1',
        name: 'Car Rental',
        folders: [{ id: 'fld_1', path: '/work/cars' }],
        taskPrefix: 'CAR',
        settings: {},
        createdAt: 1,
        position: 1,
    };

    test('the first message names the entry skill and no mode, then the content', () => {
        expect(firstMessage('Add dark mode')).toBe(
            '<clowdy-instruction>Follow clowdy:orchestrate.</clowdy-instruction>\n\nAdd dark mode'
        );
    });

    test('the system prompt points to the skill, says whether to ask the person and states the project facts, and stays short', () => {
        const prompt = systemPrompt('default', project);

        expect(prompt).toContain('Follow clowdy:orchestrate');
        expect(prompt).toContain('ask_user');
        expect(prompt).not.toContain('Mode:');
        // The project's name, folder and task keys; any folder can be a project's, so none is called a repository.
        expect(prompt).toContain('Car Rental');
        expect(prompt).toContain('/work/cars');
        expect(prompt).toContain('CAR-<number>');
        expect(prompt).not.toContain('repository');
        expect(prompt).toContain('clowdy MCP ask_user for significant decisions, even with workflow templates');
        expect(prompt).toContain('If deferred, load it via tool search');
        expect(prompt).toContain('Use chat only if discovery or the call fails or the user requests text');
        expect(prompt).toContain('Never use native CLI question tools');
        // The budget includes the CLI guidance, execution rule, recap rule, Off policy and rtk hint every run carries.
        expect(prompt.length).toBeLessThan(2200);
        // Autopilot has no one to ask: it is told to report its assumptions instead.
        expect(systemPrompt('autopilot', project)).not.toContain('ask_user');
        expect(systemPrompt('autopilot', project)).toContain('assumption');
    });

    test('both modes retain their instructions when the orchestrator skill is disabled', () => {
        const noSkills = tempDir();
        const handsOn = systemPrompt('default', project, undefined, undefined, undefined, noSkills);
        const handsOff = systemPrompt('autopilot', project, undefined, undefined, undefined, noSkills);

        expect(handsOn).toContain('Start authorized work in the same turn');
        expect(handsOff).toContain('Start authorized work in the same turn');
        expect(handsOn).toContain('workflow skill/guide');
        expect(handsOff).toContain('workflow skill/guide');
        expect(handsOn).toContain('ask_user');
        expect(handsOff).not.toContain('ask_user');
        expect(handsOff).toContain('assumption');
        expect(handsOn).not.toContain('assumption');
        expect(handsOn).not.toContain('Treat actionable suggestions');
        expect(handsOff).toContain('Treat actionable suggestions');
        expect(handsOn).not.toContain('Follow clowdy:orchestrate');
        expect(handsOff).not.toContain('Follow clowdy:orchestrate');
    });

    test('the system prompt names the terminal logs when it is told where they are', () => {
        const logs = '/data/terminals/prj_1';
        const prompt = systemPrompt('default', project, '/work/cars', undefined, logs);

        expect(prompt).toContain(logs);
        expect(systemPrompt('default', project)).not.toContain('terminal');
    });

    test('a project of several folders names each by path, marks the main one and the one the run works in, and says where instructions and documents are', () => {
        const several = {
            ...project,
            folders: [
                { id: 'fld_1', path: '/work/cars' },
                { id: 'fld_2', path: '/work/cars-api' },
                { id: 'fld_3', path: '/notes/fleet' },
            ],
        };
        const prompt = systemPrompt('default', several);

        expect(prompt).toContain('Car Rental');
        expect(prompt).toContain('CAR-<number>');
        expect(prompt).toContain(
            ['- /work/cars (main, you work here)', '- /work/cars-api', '- /notes/fleet\n'].join('\n')
        );
        expect(prompt).toContain('AGENTS.md');
        expect(prompt).toContain('CLAUDE.md');
        expect(prompt).not.toContain('repository');
        expect(prompt.length).toBeLessThan(2400);
        // A run whose `cwd` is another folder of the project works there, and one in a copy outside the project works in none of them.
        expect(systemPrompt('default', several, '/notes/fleet')).toContain(
            '- /work/cars (main)\n- /work/cars-api\n- /notes/fleet (you work here)\n'
        );
        expect(systemPrompt('default', several, '/tmp/cars-copy')).toContain(
            '- /work/cars (main)\n- /work/cars-api\n- /notes/fleet\n'
        );
    });

    test('the system skills are listed with their descriptions and paths, entry skill first, without their text', () => {
        const dir = tempDir();
        const empty = tempDir();

        for (const [name, description] of [
            ['orchestrate', 'Run the chat'],
            ['servers', 'Launch files'],
            ['computer-use', 'Drive the browser'],
            ['broken', ''],
        ]) {
            mkdirSync(join(dir, 'skills', name), { recursive: true });
            writeFileSync(
                join(dir, 'skills', name, 'SKILL.md'),
                `---\nname: ${name}\n${description ? `description: ${description}\n` : ''}---\n\n# ${name}\n\nRead the request first.\n`
            );
        }

        const prompt = skillPrompt(dir);

        expect(prompt).toContain(`${join(dir, 'skills', '<name>', 'SKILL.md')}`);
        expect(prompt).toContain('read clowdy:orchestrate and follow it');
        expect(prompt).toContain('- clowdy:orchestrate: Run the chat\n- clowdy:servers: Launch files');
        // A skill without a description is not offered; no body is inlined.
        expect(prompt).not.toContain('clowdy:broken');
        // Routed by its own line only when the run has the computer CLI.
        expect(prompt).not.toContain('clowdy:computer-use');
        expect(prompt).not.toContain('Read the request first.');
        expect(prompt).not.toContain('<skill');
        expect(prompt.length).toBeLessThan(800);
        // A folder without skills: the pointer stays, no entry instruction and no catalog.
        expect(skillPrompt(empty)).toContain(`${join(empty, 'skills', '<name>', 'SKILL.md')}`);
        expect(skillPrompt(empty)).not.toContain('read clowdy:');
        expect(skillPrompt(empty)).not.toContain('Available:');
        expect(skillPrompt(undefined)).toBe('');
    });

    test('computer routing requires both the registered CLI and the materialized skill', () => {
        const dir = tempDir();
        expect(computerUsePrompt(dir, true)).toBe('');
        mkdirSync(join(dir, 'skills', 'computer-use'), { recursive: true });
        writeFileSync(join(dir, 'skills', 'computer-use', 'SKILL.md'), '---\nname: computer-use\n---\n');
        expect(computerUsePrompt(dir, true)).toBe('');
        writeFileSync(join(dir, 'skills', 'computer-use', 'SKILL.md'), '# Computer use');
        expect(computerUsePrompt(dir, false)).toBe('');
        const prompt = computerUsePrompt(dir, true);
        expect(prompt).toContain(join(dir, 'skills', 'computer-use', 'SKILL.md'));
        expect(prompt).toContain('unless the user chose another browser');
        expect(prompt).toContain('Web search remains available');
    });

    test("a run of a chat is told about threads and the command, and a thread's run whose thread it is, how to report and whom it may write to", () => {
        const parent = { id: 'cht_parent', title: 'Plan the release' };
        const none = systemPrompt('autopilot', project);
        const chat = systemPrompt('autopilot', project, undefined, {});
        const thread = systemPrompt('autopilot', project, undefined, { parent });

        // A run without a chat has no thread commands, and every run is told how to reach the task tools.
        expect(none).not.toContain('clowdy thread');
        expect(none).not.toContain('clowdy chat read');
        expect(none).toContain('`clowdy task`');
        expect(none).toContain('`task_get`');

        expect(chat).toContain('`clowdy thread`');
        expect(chat).toContain('`clowdy thread --help`');
        expect(chat).toContain('`"$CLOWDY_CLI"`');
        expect(chat).toContain('`EPERM`');
        expect(chat).toContain('`clowdy chat read <id>`');
        expect(chat).toContain('`cht_<id>`');
        expect(chat).toContain(':::recap');
        expect(chat).toContain('use ordinary Markdown between `:::recap` and `:::` on their own lines');
        expect(chat).toContain('Skip focused answers and proposals even across paragraphs');
        expect(chat).toContain('send follow-ups to that agent');
        expect(chat).not.toContain('clowdy thread tell');
        expect(chat.length).toBeLessThan(3150);

        // A thread's run is told whose it is and whom to ask, before the project facts, and has the paragraph on threads as well.
        expect(thread).toContain('"Plan the release"');
        expect(thread).toContain('cht_parent');
        expect(thread).toContain('`clowdy thread tell cht_parent "<question>"`');
        expect(thread).toContain('clowdy:thread');
        expect(thread).toContain('`clowdy thread --help`');
        expect(thread).not.toContain(':::recap');
        expect(thread.indexOf('cht_parent')).toBeLessThan(thread.indexOf('Car Rental'));
        expect(thread.length).toBeLessThan(3400);

        const withoutNativeSubagents = systemPrompt(
            'autopilot',
            project,
            undefined,
            {},
            undefined,
            undefined,
            undefined,
            true,
            false
        );
        expect(withoutNativeSubagents).not.toContain('Prefer native sub-agents');
        expect(withoutNativeSubagents).not.toContain('advisor sub-agent');
        expect(withoutNativeSubagents).toContain('advisor thread');
        expect(withoutNativeSubagents).toContain('`clowdy thread`');
    });

    test("a thread's run is pointed to the thread skill too", () => {
        const dir = tempDir();

        for (const [name, body] of [
            ['orchestrate', 'Read the request first.'],
            ['thread', 'Report to your parent.'],
        ]) {
            mkdirSync(join(dir, 'skills', name), { recursive: true });
            writeFileSync(
                join(dir, 'skills', name, 'SKILL.md'),
                `---\nname: ${name}\ndescription: The ${name} skill\n---\n\n${body}\n`
            );
        }

        // Outside a thread the thread skill is only listed, not required.
        expect(skillPrompt(dir)).toContain('read clowdy:orchestrate and follow it');
        expect(skillPrompt(dir)).toContain('- clowdy:thread: The thread skill');
        expect(skillPrompt(dir, true)).toContain('read clowdy:orchestrate and clowdy:thread and follow them');
        expect(skillPrompt(dir, true)).not.toContain('Report to your parent.');
    });

    test('every turn of a thread is told whose thread it is, with the thread skill, and its parent only about threads', async () => {
        const { h, engine, project: opened } = await setup();
        const { store, runs, threads } = h.daemon.services;
        const { chat } = h.ok('chat.create', { projectId: opened.id, title: 'Plan the release' }) as { chat: Chat };

        h.ok('chat.send', { chatId: chat.id, text: 'Hello' });
        await waitFor(() => engine.turns.length === 1, 'the parent to start');

        const parent = runs.require(getChat(store.db, chat.id)?.orchestratorRunId as string);
        const spawn = toolsFor(toolDeps(h.daemon.services), parent, 'autopilot').find(
            candidate => candidate.name === 'thread_spawn'
        );

        await spawn?.execute({ prompt: 'Look into the cache' }, new AbortController().signal);
        await waitFor(() => engine.turns.length === 2, 'the thread to start');

        expect(framed(engine.turns[0].systemPrompt)).toContain('`clowdy thread --help`');
        expect(framed(engine.turns[0].systemPrompt)).not.toContain('clowdy thread tell');
        expect(engine.turns[0].systemPrompt).not.toContain('read clowdy:orchestrate and clowdy:thread');
        expect(framed(engine.turns[1].systemPrompt)).toContain('"Plan the release"');
        expect(framed(engine.turns[1].systemPrompt)).toContain(chat.id);
        expect(framed(engine.turns[1].systemPrompt)).toContain(`clowdy thread tell ${chat.id}`);
        expect(engine.turns[1].systemPrompt).toContain('read clowdy:orchestrate and clowdy:thread');
        expect(engine.turns[1].systemPrompt).toContain('- clowdy:thread: ');
        // On demand: neither body is inlined.
        expect(engine.turns[1].systemPrompt).not.toContain('# Orchestrate');
        expect(engine.turns[1].systemPrompt).not.toContain('# Thread');
    });

    test('disables native sub-agents in the system prompt for providers without integration and when turned off', async () => {
        const engine = new ScriptEngine(holding);
        const h = await startHarness(
            {},
            {
                engines: new Map([
                    ['fake', engine],
                    ['antigravity', engine],
                    ['claude', engine],
                    ['cursor', engine],
                ]),
            }
        );
        harnesses.push(h);

        const folder = tempDir();
        const { project } = h.ok('project.add', { name: 'Demo', folders: [folder] }) as { project: Project };
        const agyChat = h.ok('chat.create', {
            projectId: project.id,
            engine: 'antigravity',
            mode: 'autopilot',
        }).chat as Chat;
        h.ok('chat.send', { chatId: agyChat.id, text: 'Hello' });
        await waitFor(() => engine.turns.length === 1, 'antigravity turn');
        expect(framed(engine.turns[0].systemPrompt)).not.toContain('Prefer native sub-agents');
        expect(framed(engine.turns[0].systemPrompt)).not.toContain('advisor sub-agent');
        expect(framed(engine.turns[0].systemPrompt)).toContain('advisor thread');
        expect(framed(engine.turns[0].systemPrompt)).toContain('Native sub-agents are disabled for this provider');
        expect(framed(engine.turns[0].systemPrompt)).toContain('clowdy thread spawn');

        const claudeChat = h.ok('chat.create', { projectId: project.id, engine: 'claude', mode: 'autopilot' })
            .chat as Chat;
        h.ok('chat.send', { chatId: claudeChat.id, text: 'Hello' });
        await waitFor(() => engine.turns.length === 2, 'claude enabled turn');
        expect(framed(engine.turns[1].systemPrompt)).toContain('Prefer native sub-agents');
        expect(framed(engine.turns[1].systemPrompt)).toContain('advisor sub-agent');
        expect(framed(engine.turns[1].systemPrompt)).not.toContain('Native sub-agents are disabled');

        h.daemon.services.agents.setSharedSetting('subagents', false);
        const claudeOffChat = h.ok('chat.create', { projectId: project.id, engine: 'claude' }).chat as Chat;
        h.ok('chat.send', { chatId: claudeOffChat.id, text: 'Hello' });
        await waitFor(() => engine.turns.length === 3, 'claude disabled turn');
        expect(framed(engine.turns[2].systemPrompt)).not.toContain('Prefer native sub-agents');
        expect(framed(engine.turns[2].systemPrompt)).toContain('Native sub-agents are disabled.');
        expect(framed(engine.turns[2].systemPrompt)).toContain('clowdy thread spawn');

        const cursorOffChat = h.ok('chat.create', { projectId: project.id, engine: 'cursor' }).chat as Chat;
        h.ok('chat.send', { chatId: cursorOffChat.id, text: 'Hello' });
        await waitFor(() => engine.turns.length === 4, 'cursor disabled turn');
        expect(framed(engine.turns[3].systemPrompt)).not.toContain('Prefer native sub-agents');
        expect(framed(engine.turns[3].systemPrompt)).toContain('Native sub-agents are disabled.');
        expect(framed(engine.turns[3].systemPrompt)).not.toContain('does not report child sessions');
        expect(framed(engine.turns[3].systemPrompt)).toContain('clowdy thread spawn');

        // A chatless run has no `thread_spawn` tool and must not be told to use `clowdy thread spawn`.
        const { runs, driver } = h.daemon.services;
        const chatless = runs.createRun({
            project,
            engine: 'antigravity',
            role: 'orchestrator',
            summary: 'Chatless',
            nextPrompt: 'Hello',
        });
        driver.launch(chatless.id);
        await waitFor(() => engine.turns.length === 5, 'chatless turn');
        expect(framed(engine.turns[4].systemPrompt)).toContain('Native sub-agents are disabled for this provider');
        expect(framed(engine.turns[4].systemPrompt)).not.toContain('clowdy thread spawn');

        // A workflow worker has no `clowdy thread spawn` guidance even when native sub-agents are off.
        const workerPrompt = systemPrompt(
            'autopilot',
            project,
            undefined,
            { worker: { name: 'wf', index: 0, structured: false } },
            undefined,
            undefined,
            undefined,
            true,
            false
        );
        expect(workerPrompt).not.toContain('clowdy thread');
        expect(workerPrompt).not.toContain('Prefer native sub-agents');
    });

    test('a task becomes the first message of its chat', () => {
        const task = { key: 'CAR-3', title: 'Fix the footer', description: '' } as Task;
        const message = taskMessage(task);

        expect(message).toContain('CAR-3');
        expect(message).toContain('Fix the footer');
        expect(message).toContain('`clowdy task get CAR-3`');
        // No description and no references: nothing of either is written.
        expect(message.split('\n\n')).toHaveLength(2);
    });

    test("every turn of a run is told its system prompt, with what the chat's mode says about asking", async () => {
        const { h, engine, project: opened } = await setup();
        const { chat } = h.ok('chat.create', { projectId: opened.id, mode: 'default' });

        h.ok('chat.send', { chatId: chat.id, text: 'Hello' });
        await waitFor(() => engine.turns.length === 1, 'the orchestrator to start');
        expect(framed(engine.turns[0].systemPrompt)).toContain('ask_user');
        expect(engine.turns[0].systemPrompt).toContain(opened.path);
        // A project of one folder has no other folder to hand the agent.
        expect(engine.turns[0].additionalDirectories).toEqual([]);
    });

    test("a turn gets the project's other folders that are still there, in order, but not the one it works in", async () => {
        const { h, engine } = await setup();
        const parent = tempDir();

        for (const name of ['web', 'api', 'notes']) {
            mkdirSync(join(parent, name));
        }

        const { project } = h.ok('project.add', {
            name: 'Shop',
            folders: ['web', 'api', 'notes'].map(name => join(parent, name)),
        }) as { project: Project };
        const [web, api, notes] = project.folders.map(folder => folder.path);

        rmSync(api, { recursive: true });

        const { chat } = h.ok('chat.create', { projectId: project.id });

        h.ok('chat.send', { chatId: chat.id, text: 'Hello' });
        await waitFor(() => engine.turns.length === 1, 'the orchestrator to start');

        // The orchestrator works in the main folder; the missing folder is left out of what the agent gets, not of what it is told.
        expect(engine.turns[0]).toMatchObject({ cwd: web, additionalDirectories: [notes] });
        expect(engine.turns[0].systemPrompt).toContain(`- ${web} (main, you work here)\n- ${api}\n- ${notes}\n`);

        // A run that works in another folder of the project (`cwd`) gets the main folder instead of its own, and is told where it works.
        const { runs, driver } = h.daemon.services;
        const elsewhere = runs.createRun({
            project,
            role: 'orchestrator',
            summary: 'Tidy the notes',
            cwd: notes,
            nextPrompt: 'Tidy the notes',
        });

        driver.launch(elsewhere.id);
        await waitFor(() => engine.turns.length === 2, 'the run in the notes folder to start');
        expect(engine.turns[1]).toMatchObject({ cwd: notes, additionalDirectories: [web] });
        expect(engine.turns[1].systemPrompt).toContain(`- ${web} (main)\n- ${api}\n- ${notes} (you work here)\n`);
    });
});

describe('health and shutdown', () => {
    test('health counts the runs that are still at work', async () => {
        const gate = latch();
        const { h, task } = await setup(async function* ({ signal }) {
            yield { type: 'session', sessionId: 's1' };
            await gate.wait(signal);
            yield { type: 'done' };
        });
        const health = async () =>
            ((await (await fetch(`${h.url}/v1/health`)).json()) as { activeRuns: number }).activeRuns;

        expect(await health()).toBe(0);

        const first = h.ok('task.start', { taskId: task('A').id }).runId as string;

        h.ok('task.start', { taskId: task('B', { dependsOn: [] }).id });
        await waitFor(() => h.run(first).status === 'running', 'the run to start');
        expect(await health()).toBe(2);
        gate.release();
        await waitFor(() => h.daemon.services.runs.activeCount() === 0, 'the runs to finish');
        expect(await health()).toBe(0);
    });

    test('POST /v1/shutdown needs the token, answers, then stops the daemon without cancelling anything', async () => {
        let stopped = false;
        const { h, engine, task } = await setup(holding, {}, { onShutdown: () => void (stopped = true) });
        const runId = h.ok('task.start', { taskId: task('A').id }).runId as string;

        await waitFor(() => engine.turns.length === 1, 'the run to start');
        expect((await fetch(`${h.url}/v1/shutdown`, { method: 'POST' })).status).toBe(401);
        expect(
            (await fetch(`${h.url}/v1/shutdown`, { headers: { authorization: `Bearer ${h.config.token}` } })).status
        ).toBe(405);
        expect(stopped).toBe(false);

        const response = await fetch(`${h.url}/v1/shutdown`, {
            method: 'POST',
            headers: { authorization: `Bearer ${h.config.token}` },
        });

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ ok: true });
        await waitFor(() => stopped, 'the daemon to stop');
        expect(existsSync(infoPath(h.config.dataDir))).toBe(false);
        expect(existsSync(lockPath(h.config.dataDir))).toBe(false);
        expect(existsSync(join(h.config.dataDir, 'clowdy.db'))).toBe(true);
        await expect(fetch(`${h.url}/v1/health`)).rejects.toThrow();

        // Nothing was cancelled: the run is left for the next start to mark.
        const next = await restartHarness(h, { engines: scriptEngines(new ScriptEngine(holding)) });

        harnesses.push(next);
        expect(next.run(runId)).toMatchObject({ status: 'interrupted', statusReason: 'Daemon restarted' });
        expect(
            next
                .events()
                .some(
                    event =>
                        event.data.type === 'run.upserted' &&
                        event.data.run.id === runId &&
                        event.data.run.status === 'cancelled'
                )
        ).toBe(false);
    });
});
