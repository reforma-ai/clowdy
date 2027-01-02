import { Database } from 'bun:sqlite';
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { defaultAutopilotPolicy, preferencesFromAutopilotPolicy } from '@clowdy/protocol';

import { workerStoreFor } from '../src/backend/client';
import { BrowserBroker } from '../src/browser/broker';
import { writeAutopilotProfiles } from '../src/db/appSettings';
import { getChat } from '../src/db/chats';
import { listItems } from '../src/db/items';
import { getProject } from '../src/db/projects';
import { upsertRun } from '../src/db/runs';
import { setChatAutopilot } from '../src/domain/chats';
import { git as runGit } from '../src/domain/git';
import { appendItem } from '../src/domain/items';
import { projectSnapshot } from '../src/domain/snapshots';
import { ToolBridge } from '../src/engine/acp/bridge';
import { AgentRegistry } from '../src/engine/acp/registry';
import { toolsFor } from '../src/runs/tools';
import {
    cleanTempDirs,
    latch,
    restartHarness,
    ScriptEngine,
    scriptEngines,
    startHarness,
    toolDeps,
    untilAborted,
    waitFor,
} from './helpers';

import type { Run } from '@clowdy/protocol';
import type { Harness, Script } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

/** A session that holds until the test releases it, then ends. The runs of these tests use it to stay alive. */
function holding(hold = latch()): { script: Script; hold: ReturnType<typeof latch> } {
    return {
        hold,
        script: async function* ({ options, number }) {
            yield { type: 'session', sessionId: `s-${number}` };
            await hold.wait(options.signal);
            yield { type: 'done', result: 'finished' };
        },
    };
}

async function setup(
    script: Script = holding().script,
    overrides: Parameters<typeof startHarness>[0] = {},
    mode?: 'default' | 'autopilot'
) {
    const engine = new ScriptEngine(script);
    const h = await startHarness(overrides, { engines: scriptEngines(engine) });

    harnesses.push(h);

    const project = h.openRepo();
    const backend = await h.useTaskBackend(project.id);
    const { chat } = h.ok('chat.create', { projectId: project.id, mode });
    const { store, runs, threads } = h.daemon.services;
    const entity = getProject(store.db, project.id)!;
    const orchestrator = runs.createRun({ project: entity, role: 'orchestrator', chatId: chat.id, summary: 'Plan' });
    const toolsOf = (run: Run) => toolsFor(toolDeps(h.daemon.services), run, runs.modeOf(run));
    const exec = async (run: Run, name: string, input: unknown = {}): Promise<any> => {
        const tool = toolsOf(run).find(candidate => candidate.name === name);

        if (!tool) {
            throw new Error(`${run.name} has no ${name} tool`);
        }

        return tool.execute(input, new AbortController().signal);
    };
    const task = async (title: string, extra: Record<string, unknown> = {}) =>
        (await exec(orchestrator, 'task_create', { title, ...extra })).task;

    return { h, engine, project, chat, entity, orchestrator, toolsOf, exec, task };
}

describe('the tool vocabulary', () => {
    const sharedShellTools = ['board_post', 'board_list', 'lock_acquire', 'lock_release', 'computer_cleanup'];
    test('an unlinked legacy project exposes no task tools', async () => {
        const h = await startHarness();
        harnesses.push(h);
        const project = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: project.id });
        const run = h.daemon.services.runs.createRun({
            project: getProject(h.store.db, project.id)!,
            role: 'orchestrator',
            chatId: chat.id,
            summary: 'Legacy chat',
        });
        const names = toolsFor(toolDeps(h.daemon.services), run, 'default').map(tool => tool.name);
        expect(names.some(name => name.startsWith('task_'))).toBe(false);
        expect(names).toContain('thread_spawn');
    });

    test('computer CLI remains registered when the desktop is disconnected', async () => {
        const { h, orchestrator } = await setup();
        const broker = new BrowserBroker();
        const tools = toolsFor({ ...toolDeps(h.daemon.services), browser: broker }, orchestrator, 'default');
        const computer = tools.find(tool => tool.name === 'computer_js');
        expect(computer?.cli).toBeDefined();
        expect(tools.some(tool => tool.name === 'browser')).toBe(false);
        await expect(
            computer!.execute({ title: 'Browser', code: 'await cua.getBrowser()' }, new AbortController().signal)
        ).rejects.toThrow('unavailable');
        broker.stop();
    });
    test('an agent reads the current attribution preference each time it consults the command', async () => {
        const { h, exec, orchestrator } = await setup();
        expect(await exec(orchestrator, 'git_pr_attribution')).toEqual({ enabled: true });
        h.daemon.services.store.db
            .query("INSERT INTO app_settings (key, value) VALUES ('pullRequestAttribution', 'false')")
            .run();
        expect(await exec(orchestrator, 'git_pr_attribution')).toEqual({ enabled: false });
    });

    test('an attribution conflict is an error rather than an enabled preference', async () => {
        const { h, exec, orchestrator } = await setup();
        h.daemon.services.store.db
            .query("INSERT INTO app_settings (key, value) VALUES ('pullRequestAttributionConflict', 'true')")
            .run();
        await expect(exec(orchestrator, 'git_pr_attribution')).rejects.toMatchObject({ code: 'conflict' });
    });

    test("a board note names the chat of its author, a sub-agent's included, and shows the state that chat is in when the board is read", async () => {
        const { h, exec, orchestrator, toolsOf, project, chat } = await setup();
        const child: Run = {
            ...orchestrator,
            id: 'run_child',
            parentRunId: orchestrator.id,
            rootRunId: orchestrator.id,
            chatId: undefined,
            role: 'executor',
            origin: 'native',
            name: 'Sub-agent',
        };
        upsertRun(h.store.db, child);
        h.store.db.query('UPDATE chats SET orchestrator_run_id = ? WHERE id = ?').run(orchestrator.id, chat.id);
        const posted = await exec(orchestrator, 'board_post', { text: 'Editing the config', cwd: project.path });
        expect(posted).toMatchObject({ chatId: chat.id, title: chat.title, state: 'working' });
        const nested = toolsOf(child).find(tool => tool.name === 'board_post');
        expect(
            await nested?.execute({ text: 'Reading the config', cwd: project.path }, new AbortController().signal)
        ).toMatchObject({
            chatId: chat.id,
        });

        upsertRun(h.store.db, { ...h.run(orchestrator.id), status: 'succeeded' });

        const { notes } = await exec(orchestrator, 'board_list');
        expect(notes.map((note: { text: string; state: string }) => [note.text, note.state])).toEqual([
            ['Editing the config', 'idle'],
            ['Reading the config', 'idle'],
        ]);
    });

    test('board_post with broadcast live-steers only currently running steerable peers in the same canonical worktree', async () => {
        const { script, hold } = holding();
        const { h, engine, project, chat, orchestrator, toolsOf, exec } = await setup(script);
        engine.steerAnswer = () => true;
        h.store.db.query('UPDATE chats SET orchestrator_run_id = ? WHERE id = ?').run(orchestrator.id, chat.id);
        upsertRun(h.store.db, { ...h.run(orchestrator.id), status: 'running' });

        // Running peer in a nested folder of the same worktree (should be live-steered).
        const nested = join(project.path, 'packages', 'sub');
        mkdirSync(nested, { recursive: true });
        const peerSame = h.ok('chat.create', { projectId: project.id, title: 'Peer same' }).chat;
        const peerSameSent = h.ok('chat.send', { chatId: peerSame.id, text: 'Work in main checkout' });
        await waitFor(() => h.run(peerSameSent.runId).status === 'running', 'same-worktree peer running');
        h.store.db.query('UPDATE runs SET cwd = ? WHERE id = ?').run(nested, peerSameSent.runId);

        // Running peer with a paused queue in the same worktree (must NOT be steered).
        const peerPaused = h.ok('chat.create', { projectId: project.id, title: 'Peer paused' }).chat;
        const peerPausedSent = h.ok('chat.send', { chatId: peerPaused.id, text: 'Work paused' });
        await waitFor(() => h.run(peerPausedSent.runId).status === 'running', 'paused peer running');
        h.store.db.query("UPDATE chats SET queue_paused = 'stopped' WHERE id = ?").run(peerPaused.id);

        // Running peer in a separate git worktree of the same repo (must NOT be steered).
        const otherWorktree = join(project.path, '..', 'other-wt');
        await runGit(project.path, ['worktree', 'add', '-b', 'peer-other-branch', otherWorktree]);
        const peerOther = h.ok('chat.create', { projectId: project.id, title: 'Peer other worktree' }).chat;
        const peerOtherSent = h.ok('chat.send', { chatId: peerOther.id, text: 'Work in other worktree' });
        await waitFor(() => h.run(peerOtherSent.runId).status === 'running', 'other-worktree peer running');
        h.store.db.query('UPDATE runs SET cwd = ? WHERE id = ?').run(otherWorktree, peerOtherSent.runId);

        // Idle (succeeded) peer in the same worktree (must NOT be woken).
        const peerIdle = h.ok('chat.create', { projectId: project.id, title: 'Peer idle' }).chat;
        const idleRun = h.daemon.services.runs.createRun({
            project: getProject(h.store.db, project.id)!,
            role: 'orchestrator',
            chatId: peerIdle.id,
            summary: 'Idle',
        });
        h.store.db.query('UPDATE chats SET orchestrator_run_id = ? WHERE id = ?').run(idleRun.id, peerIdle.id);
        upsertRun(h.store.db, { ...h.run(idleRun.id), status: 'succeeded' });

        // Waiting-for-user peer in the same worktree (must NOT be steered).
        const peerAsking = h.ok('chat.create', { projectId: project.id, title: 'Peer asking' }).chat;
        const askingRun = h.daemon.services.runs.createRun({
            project: getProject(h.store.db, project.id)!,
            role: 'orchestrator',
            chatId: peerAsking.id,
            summary: 'Asking',
        });
        h.store.db.query('UPDATE chats SET orchestrator_run_id = ? WHERE id = ?').run(askingRun.id, peerAsking.id);
        upsertRun(h.store.db, { ...h.run(askingRun.id), status: 'running', awaitingUser: true });

        // Waiting-background peer in the same worktree (must NOT be woken).
        const peerBg = h.ok('chat.create', { projectId: project.id, title: 'Peer bg' }).chat;
        const bgRun = h.daemon.services.runs.createRun({
            project: getProject(h.store.db, project.id)!,
            role: 'orchestrator',
            chatId: peerBg.id,
            summary: 'Bg',
        });
        h.store.db.query('UPDATE chats SET orchestrator_run_id = ? WHERE id = ?').run(bgRun.id, peerBg.id);
        upsertRun(h.store.db, { ...h.run(bgRun.id), status: 'waiting_background' });

        // Archived running peer in the same worktree (must NOT be steered).
        const peerArchived = h.ok('chat.create', { projectId: project.id, title: 'Peer archived' }).chat;
        const archivedRun = h.daemon.services.runs.createRun({
            project: getProject(h.store.db, project.id)!,
            role: 'orchestrator',
            chatId: peerArchived.id,
            summary: 'Archived',
        });
        h.store.db
            .query('UPDATE chats SET orchestrator_run_id = ?, archived_at = ? WHERE id = ?')
            .run(archivedRun.id, Date.now(), peerArchived.id);
        upsertRun(h.store.db, { ...h.run(archivedRun.id), status: 'running' });

        // Broadcast from a nested directory of the main worktree.
        const result = await exec(orchestrator, 'board_post', {
            text: 'Regenerated protocol types',
            cwd: nested,
            broadcast: true,
        });

        expect(result.broadcast).toEqual({
            worktree: realpathSync(project.path),
            delivered: [{ chatId: peerSame.id, title: 'Peer same', delivery: 'steered' }],
        });

        // Delivered live into the active turn with informational framing, leaving the queue untouched.
        expect(engine.steered).toHaveLength(1);
        expect(engine.steered[0]).toContain('Worktree broadcast');
        expect(engine.steered[0]).toContain('Regenerated protocol types');
        expect(engine.steered[0]).toContain('do not reply or broadcast an acknowledgement');
        expect(getChat(h.store.db, peerSame.id)?.queue ?? []).toHaveLength(0);
        const peerItems = listItems(h.store.db, peerSameSent.runId, 0);
        expect(peerItems.at(-1)?.body).toMatchObject({
            kind: 'user',
            text: 'Regenerated protocol types',
            from: { kind: 'chat', chatId: chat.id, title: chat.title },
        });

        // Sender and every excluded peer remain untouched.
        expect(getChat(h.store.db, chat.id)?.queue ?? []).toHaveLength(0);
        expect(listItems(h.store.db, peerPausedSent.runId, 0)).toHaveLength(1);
        expect(listItems(h.store.db, peerOtherSent.runId, 0)).toHaveLength(1);
        expect(h.run(idleRun.id).status).toBe('succeeded');
        expect(getChat(h.store.db, peerIdle.id)?.queue ?? []).toHaveLength(0);
        expect(getChat(h.store.db, peerAsking.id)?.queue ?? []).toHaveLength(0);
        expect(h.run(bgRun.id).status).toBe('waiting_background');
        expect(getChat(h.store.db, peerBg.id)?.queue ?? []).toHaveLength(0);
        expect(getChat(h.store.db, peerArchived.id)?.queue ?? []).toHaveLength(0);

        // The note is still published on the 30-minute space board.
        const { notes } = await exec(orchestrator, 'board_list');
        expect(notes).toMatchObject([{ text: 'Regenerated protocol types', chatId: chat.id }]);

        // A native sub-agent broadcasting still excludes its own root chat and delivers to peers.
        const subagent: Run = {
            ...orchestrator,
            id: 'run_sub_broadcast',
            parentRunId: orchestrator.id,
            rootRunId: orchestrator.id,
            chatId: undefined,
            role: 'executor',
            origin: 'native',
            name: 'Sub-agent',
            status: 'running',
        };
        upsertRun(h.store.db, subagent);
        const subResult = (await toolsOf(subagent)
            .find(tool => tool.name === 'board_post')!
            .execute(
                { text: 'Schema updated by sub-agent', cwd: project.path, broadcast: true },
                new AbortController().signal
            )) as {
            broadcast: { delivered: { chatId: string; title: string; delivery: string }[] };
        };
        expect(subResult.broadcast.delivered).toEqual([
            { chatId: peerSame.id, title: 'Peer same', delivery: 'steered' },
        ]);
        expect(getChat(h.store.db, chat.id)?.queue ?? []).toHaveLength(0);

        hold.release();
    });

    test('board_post with broadcast never queues or wakes peers when steering is unsupported or refused', async () => {
        // 1. Engine without steering support (`cannotSteer === true`).
        const holdUnsupported = latch();
        const unsupported = await setup(holding(holdUnsupported).script);
        unsupported.h.store.db
            .query('UPDATE chats SET orchestrator_run_id = ? WHERE id = ?')
            .run(unsupported.orchestrator.id, unsupported.chat.id);
        upsertRun(unsupported.h.store.db, { ...unsupported.h.run(unsupported.orchestrator.id), status: 'running' });

        const nonSteerPeer = unsupported.h.ok('chat.create', {
            projectId: unsupported.project.id,
            title: 'Non-steerable peer',
        }).chat;
        const nonSteerSent = unsupported.h.ok('chat.send', { chatId: nonSteerPeer.id, text: 'First turn' });
        await waitFor(() => unsupported.h.run(nonSteerSent.runId).status === 'running', 'non-steerable peer running');

        const skipped = await unsupported.exec(unsupported.orchestrator, 'board_post', {
            text: 'Schema changed',
            cwd: unsupported.project.path,
            broadcast: true,
        });
        expect(skipped.broadcast.delivered).toEqual([]);
        expect(unsupported.engine.steered).toEqual([]);
        expect(getChat(unsupported.h.store.db, nonSteerPeer.id)?.queue ?? []).toEqual([]);

        const turnsBeforeFinish = unsupported.engine.turns.length;
        holdUnsupported.release();
        await waitFor(
            () => unsupported.h.run(nonSteerSent.runId).status === 'succeeded',
            'non-steerable peer finished'
        );
        await Bun.sleep(30);
        expect(unsupported.engine.turns.length).toBe(turnsBeforeFinish);

        // 2. Steerable engine that refuses the steer (`steerAnswer` returns false).
        const holdRefused = latch();
        const refused = await setup(holding(holdRefused).script);
        refused.engine.steerAnswer = () => false;
        refused.h.store.db
            .query('UPDATE chats SET orchestrator_run_id = ? WHERE id = ?')
            .run(refused.orchestrator.id, refused.chat.id);
        upsertRun(refused.h.store.db, { ...refused.h.run(refused.orchestrator.id), status: 'running' });

        const refusedPeer = refused.h.ok('chat.create', {
            projectId: refused.project.id,
            title: 'Refusing peer',
        }).chat;
        const refusedSent = refused.h.ok('chat.send', { chatId: refusedPeer.id, text: 'First turn' });
        await waitFor(() => refused.h.run(refusedSent.runId).status === 'running', 'refusing peer running');

        const refusedResult = await refused.exec(refused.orchestrator, 'board_post', {
            text: 'Build broken',
            cwd: refused.project.path,
            broadcast: true,
        });
        expect(refusedResult.broadcast.delivered).toEqual([]);
        expect(refused.engine.steered).toHaveLength(1);
        expect(getChat(refused.h.store.db, refusedPeer.id)?.queue ?? []).toEqual([]);
        expect(listItems(refused.h.store.db, refusedSent.runId, 0)).toHaveLength(1);

        const refusedTurnsBeforeFinish = refused.engine.turns.length;
        holdRefused.release();
        await waitFor(() => refused.h.run(refusedSent.runId).status === 'succeeded', 'refusing peer finished');
        await Bun.sleep(30);
        expect(refused.engine.turns.length).toBe(refusedTurnsBeforeFinish);
    });

    test('board_post rate-limits broadcasts to 3 per minute per chat, resets after 60s, and never blocks plain posts', async () => {
        const { h, project, chat, orchestrator, exec } = await setup();
        h.store.db.query('UPDATE chats SET orchestrator_run_id = ? WHERE id = ?').run(orchestrator.id, chat.id);
        upsertRun(h.store.db, { ...h.run(orchestrator.id), status: 'running' });

        for (let index = 1; index <= 3; index++) {
            const posted = await exec(orchestrator, 'board_post', {
                text: `Broadcast ${index}`,
                cwd: project.path,
                broadcast: true,
            });
            expect(posted.broadcast).toEqual({ worktree: realpathSync(project.path), delivered: [] });
        }

        await expect(
            exec(orchestrator, 'board_post', {
                text: 'Broadcast 4',
                cwd: project.path,
                broadcast: true,
            })
        ).rejects.toMatchObject({ code: 'conflict' });

        // Refused broadcast is not posted, while a plain board_post still succeeds.
        const plain = await exec(orchestrator, 'board_post', {
            text: 'Plain note after limit',
            cwd: project.path,
        });
        expect(plain.broadcast).toBeUndefined();

        // Advancing past the 60-second window allows broadcasting again.
        const realNow = Date.now;
        try {
            Date.now = () => realNow() + 60_001;
            const afterWindow = await exec(orchestrator, 'board_post', {
                text: 'Broadcast after cooldown',
                cwd: project.path,
                broadcast: true,
            });
            expect(afterWindow.broadcast).toEqual({ worktree: realpathSync(project.path), delivered: [] });
        } finally {
            Date.now = realNow;
        }

        const { notes } = await exec(orchestrator, 'board_list');
        expect(notes.map((note: { text: string }) => note.text)).toEqual([
            'Broadcast 1',
            'Broadcast 2',
            'Broadcast 3',
            'Plain note after limit',
            'Broadcast after cooldown',
        ]);
    });
    test('an orchestrator has the task, thread, workflow and chat tools, and ask_user only when Grill is enabled', async () => {
        const { h, orchestrator, toolsOf } = await setup(undefined, {}, 'autopilot');
        const names = (run: Run) => toolsOf(run).map(tool => tool.name);
        const threads = [
            'thread_spawn',
            'thread_tell',
            'thread_stop',
            'thread_archive',
            'thread_wait',
            'thread_output',
            'thread_log',
            'thread_list',
        ];
        const workflows = [
            'workflow_validate',
            'workflow_run',
            'workflow_status',
            'workflow_history',
            'workflow_list',
            'workflow_stop',
        ];
        const automations = [
            'automation_check',
            'automation_run',
            'automation_runs',
            'automation_run_get',
            'automation_log',
            'automation_cancel',
            'automation_retry',
            'automation_list',
            'automation_get',
            'automation_new',
            'automation_save',
            'automation_history',
            'automation_on',
            'automation_off',
            'automation_delete',
            'automation_again',
        ];

        // Copilot (safe) has Grill enabled by default, so ask_user is exposed; disabling Grill omits it.
        expect(names(orchestrator)).toContain('ask_user');
        setChatAutopilot(h.daemon.services.store, orchestrator.chatId!, defaultAutopilotPolicy('full'));

        expect(names(orchestrator)).toEqual([
            'git_pr_attribution',
            'git_post_commit',
            'git_carry',
            'git_pr_create',
            'git_pr_list',
            'git_pr_comment',
            'git_pr_merge',
            'git_workflow_run',
            ...sharedShellTools,
            'task_list',
            'task_get',
            'task_assignees',
            'task_create',
            'task_update',
            'task_attach',
            'task_detach',
            'task_comment',
            'task_comments',
            'task_claim',
            'task_release',
            'task_location_add',
            'task_link',
            'task_archive',
            'task_unarchive',
            'task_location_update',
            'task_location_remove',
            'memory_list',
            'memory_read',
            'memory_write',
            'memory_delete',
            'plan_update',
            ...threads,
            ...workflows,
            ...automations,
            'chat_read',
            'chat_find',
            'chat_field',
            'chat_search',
            'chat_tell',
            'chat_pr_link',
            'chat_pr_unlink',
            'chat_share_image',
            'chat_output_add',
            'chat_output_remove',
            'chat_output_list',
            'chat_ci_follow',
            'chat_ci_unfollow',
            'worktree_move',
            'automation_devices',
        ]);

        const asking = await setup(undefined, {}, 'default');

        expect(asking.toolsOf(asking.orchestrator).map(tool => tool.name)).toEqual([
            'git_pr_attribution',
            'git_post_commit',
            'git_carry',
            'git_pr_create',
            'git_pr_list',
            'git_pr_comment',
            'git_pr_merge',
            'git_workflow_run',
            ...sharedShellTools,
            'task_list',
            'task_get',
            'task_assignees',
            'task_create',
            'task_update',
            'task_attach',
            'task_detach',
            'task_comment',
            'task_comments',
            'task_claim',
            'task_release',
            'task_location_add',
            'task_link',
            'task_archive',
            'task_unarchive',
            'task_location_update',
            'task_location_remove',
            'memory_list',
            'memory_read',
            'memory_write',
            'memory_delete',
            'plan_update',
            ...threads,
            ...workflows,
            ...automations,
            'chat_read',
            'chat_find',
            'chat_field',
            'chat_search',
            'chat_tell',
            'chat_pr_link',
            'chat_pr_unlink',
            'chat_share_image',
            'chat_output_add',
            'chat_output_remove',
            'chat_output_list',
            'chat_ci_follow',
            'chat_ci_unfollow',
            'worktree_move',
            'automation_devices',
            'ask_user',
        ]);

        // Every tool brings its schema in both forms and says how to use it.
        for (const tool of toolsOf(orchestrator)) {
            expect(tool.description.length).toBeGreaterThan(40);
            expect(tool.inputSchema).toMatchObject({ type: 'object' });
            expect(tool.schema).toBeDefined();
        }

        // Enabling Grill in global Safe/Off profiles controls ask_user exposure, while divergent caller mode stays aligned.
        const chatId = asking.orchestrator.chatId!;
        writeAutopilotProfiles(asking.h.daemon.services.store.db, {
            safe: { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')), grill: true },
            off: { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('off')), grill: false },
        });
        setChatAutopilot(asking.h.daemon.services.store, chatId, defaultAutopilotPolicy('safe'));
        expect(
            toolsFor(toolDeps(asking.h.daemon.services), asking.orchestrator, 'autopilot').map(t => t.name)
        ).toContain('ask_user');

        setChatAutopilot(asking.h.daemon.services.store, chatId, defaultAutopilotPolicy('off'));
        expect(
            toolsFor(toolDeps(asking.h.daemon.services), asking.orchestrator, 'default').map(t => t.name)
        ).not.toContain('ask_user');

        // Divergent caller mode still stays aligned via resolveAutopilotPolicy.
        writeAutopilotProfiles(asking.h.daemon.services.store.db, {
            safe: { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')), grill: false },
            off: { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('off')), grill: true },
        });
        setChatAutopilot(asking.h.daemon.services.store, chatId, defaultAutopilotPolicy('off'));
        expect(
            toolsFor(toolDeps(asking.h.daemon.services), asking.orchestrator, 'autopilot').map(t => t.name)
        ).not.toContain('ask_user');
    });

    test('the task tools are shell commands unless the agent uses MCP; the thread, workflow and chat tools are always shell commands', async () => {
        const { h, orchestrator } = await setup();
        const { store, runs, threads } = h.daemon.services;
        const tools = (channel?: 'cli' | 'mcp', planChannel: 'cli' | 'mcp' = 'mcp') =>
            toolsFor(toolDeps(h.daemon.services), orchestrator, 'default', channel, planChannel);
        const shell = (channel?: 'cli' | 'mcp', planChannel: 'cli' | 'mcp' = 'mcp') =>
            tools(channel, planChannel)
                .filter(tool => tool.cli)
                .map(tool => tool.name);
        const taskTools = [
            'task_list',
            'task_get',
            'task_assignees',
            'task_create',
            'task_update',
            'task_attach',
            'task_detach',
            'task_comment',
            'task_comments',
            'task_claim',
            'task_release',
            'task_location_add',
            'task_link',
            'task_archive',
            'task_unarchive',
            'task_location_update',
            'task_location_remove',
            'memory_list',
            'memory_read',
            'memory_write',
            'memory_delete',
        ];
        const chatTools = [
            'thread_spawn',
            'thread_tell',
            'thread_stop',
            'thread_archive',
            'thread_wait',
            'thread_output',
            'thread_log',
            'thread_list',
            'workflow_validate',
            'workflow_run',
            'workflow_status',
            'workflow_history',
            'workflow_list',
            'workflow_stop',
            'automation_check',
            'automation_run',
            'automation_runs',
            'automation_run_get',
            'automation_log',
            'automation_cancel',
            'automation_retry',
            'automation_list',
            'automation_get',
            'automation_new',
            'automation_save',
            'automation_history',
            'automation_on',
            'automation_off',
            'automation_delete',
            'automation_again',
            'chat_read',
            'chat_find',
            'chat_field',
            'chat_search',
            'chat_tell',
            'chat_pr_link',
            'chat_pr_unlink',
            'chat_share_image',
            'chat_output_add',
            'chat_output_remove',
            'chat_output_list',
            'chat_ci_follow',
            'chat_ci_unfollow',
            'worktree_move',
            'automation_devices',
        ];

        expect(shell()).toEqual([
            'git_pr_attribution',
            'git_post_commit',
            'git_carry',
            'git_pr_create',
            'git_pr_list',
            'git_pr_comment',
            'git_pr_merge',
            'git_workflow_run',
            ...sharedShellTools,
            ...taskTools,
            ...chatTools,
        ]);
        expect(shell('cli', 'cli')).toEqual([
            'git_pr_attribution',
            'git_post_commit',
            'git_carry',
            'git_pr_create',
            'git_pr_list',
            'git_pr_comment',
            'git_pr_merge',
            'git_workflow_run',
            ...sharedShellTools,
            ...taskTools,
            'plan_update',
            ...chatTools,
        ]);
        expect(shell('mcp', 'mcp')).toEqual([
            'git_pr_attribution',
            'git_post_commit',
            'git_carry',
            'git_pr_create',
            'git_pr_list',
            'git_pr_comment',
            'git_pr_merge',
            'git_workflow_run',
            ...sharedShellTools,
            ...chatTools,
        ]);
        expect(tools('mcp').map(tool => tool.name)).toEqual(tools('cli').map(tool => tool.name));
        expect(tools('mcp').find(tool => tool.name === 'task_get')?.cli).toBeUndefined();
        expect(tools('cli', 'mcp').find(tool => tool.name === 'plan_update')?.cli).toBeUndefined();
        expect(tools('cli', 'cli').find(tool => tool.name === 'plan_update')?.cli).toBeDefined();

        // A bridge lists each door its own tools: when Grill is off, an agent on the shell route has no MCP server at all.
        setChatAutopilot(h.daemon.services.store, orchestrator.chatId!, defaultAutopilotPolicy('full'));
        const bridge = new ToolBridge();

        try {
            const signal = new AbortController().signal;
            const viaShell = bridge.register(
                toolsFor(toolDeps(h.daemon.services), orchestrator, 'autopilot', 'cli', 'cli'),
                signal
            );
            const viaMcp = bridge.register(
                toolsFor(toolDeps(h.daemon.services), orchestrator, 'autopilot', 'mcp', 'mcp'),
                signal
            );
            const listed = async (url: string, auth: string, path: string) =>
                (
                    (await (await fetch(`${url}${path}`, { headers: { authorization: `Bearer ${auth}` } })).json()) as {
                        tools: { name: string }[];
                    }
                ).tools.map(tool => tool.name);

            expect(viaShell.server).toBeUndefined();
            expect(viaMcp.server).toBeDefined();
            expect(viaShell.cli && (await listed(viaShell.cli.url, viaShell.cli.auth, '/cli/tools'))).toEqual([
                'git_pr_attribution',
                'git_post_commit',
                'git_carry',
                'git_pr_create',
                'git_pr_list',
                'git_pr_comment',
                'git_pr_merge',
                'git_workflow_run',
                ...sharedShellTools,
                ...taskTools,
                'plan_update',
                ...chatTools,
            ]);
            expect(viaMcp.cli && (await listed(viaMcp.cli.url, viaMcp.cli.auth, '/cli/tools'))).toEqual([
                'git_pr_attribution',
                'git_post_commit',
                'git_carry',
                'git_pr_create',
                'git_pr_list',
                'git_pr_comment',
                'git_pr_merge',
                'git_workflow_run',
                ...sharedShellTools,
                ...chatTools,
            ]);
            expect(viaMcp.cli && (await listed(viaMcp.cli.url, viaMcp.cli.auth, '/tools'))).toEqual([
                ...taskTools,
                'plan_update',
            ]);
        } finally {
            bridge.stop();
        }
    });

    test('plan_update updates rich run workPlan and uses MCP by default with CLI fallback for Pi', async () => {
        const { h, exec, orchestrator } = await setup();
        const registry = h.daemon.services.agents;
        expect(registry.planChannel('claude')).toBe('mcp');
        expect(registry.planChannel('codex')).toBe('mcp');
        expect(registry.planChannel('antigravity')).toBe('mcp');
        expect(registry.planChannel('omp')).toBe('mcp');
        expect(registry.planChannel('pi')).toBe('cli');

        await exec(orchestrator, 'plan_update', {
            explanation: 'Investigating ACP checklist parity',
            steps: [
                {
                    id: 's1',
                    title: 'Run tests',
                    activeTitle: 'Running tests',
                    status: 'in_progress',
                    priority: 'high',
                    description: 'Check daemon tools and CLI',
                },
                { title: 'Report results', status: 'pending' },
            ],
        });
        expect(h.run(orchestrator.id).workPlan).toEqual({
            explanation: 'Investigating ACP checklist parity',
            steps: [
                {
                    id: 's1',
                    title: 'Run tests',
                    activeTitle: 'Running tests',
                    status: 'in_progress',
                    priority: 'high',
                    description: 'Check daemon tools and CLI',
                },
                { title: 'Report results', status: 'pending' },
            ],
        });

        await exec(orchestrator, 'plan_update', { steps: [] });
        expect(h.run(orchestrator.id).workPlan).toBeUndefined();

        h.daemon.services.runs.setWorkPlan(orchestrator.id, {
            id: 'acp-main',
            steps: [{ title: 'Provider step', status: 'in_progress' }],
        });
        await exec(orchestrator, 'plan_update', { steps: [] });
        expect(h.run(orchestrator.id).workPlan).toBeUndefined();
    });

    test('a task created by an orchestrator records a durable backend chat link', async () => {
        const { h, task, chat, orchestrator } = await setup();
        const created = await task('Linked');

        const worker = workerStoreFor(h.config.dataDir);
        expect(worker.linkOf(orchestrator.projectId)).toBeDefined();
        const backendId = worker.linkOf(orchestrator.projectId)!.membership.backendId;
        expect(worker.localTasks(backendId, chat.id)).toEqual([created.id]);
        expect(projectSnapshot(h.store, orchestrator.projectId, undefined, worker).chatTaskLinks).toEqual([
            { chatId: chat.id, taskId: created.id },
        ]);
        expect(projectSnapshot(h.store, orchestrator.projectId).runTaskLinks).toEqual([]);
    });
});

describe('ask_user', () => {
    const questionInput = (prompt = 'Which?', option = { id: 'a', label: 'A' }, description?: string) => ({
        questions: [{ id: 'decision', prompt, description, options: [option] }],
    });

    test.each([
        { question: 'Old field?', options: [{ id: 'a', label: 'A' }] },
        questionInput('  '),
        questionInput('Title\nContext'),
    ])('rejects invalid input before opening a question', async input => {
        const { exec, orchestrator, h } = await setup(holding().script, {}, 'default');

        await expect(exec(orchestrator, 'ask_user', input)).rejects.toThrow('Invalid input for ask_user');
        const questions = h.store.db
            .query("SELECT body FROM stream_items WHERE json_extract(body, '$.kind') = 'question'")
            .all();
        expect(questions).toEqual([]);
    });
    test('a delayed empty message close does not interrupt a live question', async () => {
        const engine = new ScriptEngine(async function* ({ options }) {
            yield { type: 'session', sessionId: 's-1' };
            const pending = options.tools
                .find(tool => tool.name === 'ask_user')!
                .execute(questionInput('Which?', undefined, 'Context\n\n- Detail'), options.signal);
            yield { type: 'text', delta: '', done: true };
            await pending;
            yield { type: 'done', result: 'done' };
        });
        const h = await startHarness({}, { engines: scriptEngines(engine) });
        harnesses.push(h);
        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'go' });
        await waitFor(() => h.run(runId).status === 'waiting_user', 'the live question');
        await Bun.sleep(50);
        expect(engine.closed).toBe(0);
        const question = h.store.db
            .query('SELECT body FROM stream_items WHERE run_id = ?')
            .all(runId)
            .map((row: any) => JSON.parse(row.body))
            .find((body: any) => body.kind === 'question');
        expect(question).toMatchObject({ title: 'Which?', description: 'Context\n\n- Detail' });
        expect(question.durable).toBeUndefined();
        h.ok('run.answer', { runId, questionId: question.questionId, answer: 'A' });
        await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to finish');
    });
    test('stops an agent that continues while its question call is still pending', async () => {
        const engine = new ScriptEngine(async function* ({ options, number }) {
            yield { type: 'session', sessionId: 's-1' };
            if (number === 1) {
                void options.tools
                    .find(tool => tool.name === 'ask_user')!
                    .execute(questionInput(), options.signal)
                    .catch(() => undefined);
                yield { type: 'text', delta: 'continued without an answer', done: true };
                yield { type: 'done', result: 'wrong' };
            } else {
                yield { type: 'done', result: 'done' };
            }
        });
        const h = await startHarness({}, { engines: scriptEngines(engine) });
        harnesses.push(h);
        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'go' });
        const readQuestion = () =>
            h.store.db
                .query('SELECT body FROM stream_items WHERE run_id = ?')
                .all(runId)
                .map((row: any) => JSON.parse(row.body))
                .find((body: any) => body.kind === 'question');
        await waitFor(
            () =>
                readQuestion()?.durable === true &&
                readQuestion()?.state === undefined &&
                h.run(runId).status === 'waiting_user',
            'the transferred question'
        );
        expect(engine.closed).toBe(1);
        expect(
            h.store.db
                .query('SELECT body FROM stream_items WHERE run_id = ?')
                .all(runId)
                .some((row: any) => JSON.parse(row.body).text === 'continued without an answer')
        ).toBe(false);
        h.ok('run.answer', { runId, questionId: readQuestion().questionId, answer: 'A' });
        await waitFor(() => h.run(runId).status === 'succeeded', 'the continued turn');
        expect(engine.turns[1].prompt).toContain("The user's answer: A");
    });

    test('a foreground tool event during a live question safely transfers the question', async () => {
        const engine = new ScriptEngine(async function* ({ options }) {
            yield { type: 'session', sessionId: 's-1' };
            void options.tools
                .find(tool => tool.name === 'ask_user')!
                .execute(questionInput(), options.signal)
                .catch(() => undefined);
            yield { type: 'tool', toolCallId: 'wrapper', name: 'Execute', input: {}, state: 'running' };
            yield { type: 'done', result: 'wrong' };
        });
        const h = await startHarness({}, { engines: scriptEngines(engine) });
        harnesses.push(h);
        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'go' });
        const readQuestion = () =>
            h.store.db
                .query('SELECT body FROM stream_items WHERE run_id = ?')
                .all(runId)
                .map((row: any) => JSON.parse(row.body))
                .find((body: any) => body.kind === 'question');
        await waitFor(
            () =>
                readQuestion()?.durable === true &&
                readQuestion()?.state === undefined &&
                h.run(runId).status === 'waiting_user',
            'the transferred question'
        );
        expect(engine.closed).toBe(1);
        expect(h.run(runId).result).toBeUndefined();
    });

    test("the agent's own call of the question tool is a card, not a tool item in the stream", async () => {
        const engine = new ScriptEngine(async function* ({ options }) {
            yield { type: 'session', sessionId: 's-1' };
            yield { type: 'tool', toolCallId: 'q', name: 'ask_user', input: {}, state: 'running' };
            yield { type: 'tool', toolCallId: 'other', name: 'MCP: tool', input: {}, state: 'done' };
            await options.tools.find(tool => tool.name === 'ask_user')!.execute(questionInput(), options.signal);
        });
        const h = await startHarness({}, { engines: scriptEngines(engine) });
        harnesses.push(h);
        const project = h.openRepo();
        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'go' });
        await waitFor(() => h.run(runId).status === 'waiting_user', 'the question');
        const bodies = h.store.db
            .query<{ body: string }, [string]>('SELECT body FROM stream_items WHERE run_id = ?')
            .all(runId)
            .map(row => JSON.parse(row.body) as { kind: string; name?: string });
        expect(bodies.some(body => body.kind === 'question')).toBe(true);
        expect(bodies.filter(body => body.kind === 'tool').map(body => body.name)).toEqual(['MCP: tool']);
    });

    test('an agent without elicitation stops before the question opens and continues after the answer', async () => {
        const engine = new ScriptEngine(async function* ({ options, number }) {
            yield { type: 'session', sessionId: 's-1' };
            if (number === 1) {
                const ask = options.tools.find(tool => tool.name === 'ask_user')!;
                await ask.execute(questionInput(), options.signal);
                yield { type: 'text', delta: 'should not happen', done: true };
            }
            yield { type: 'done', result: 'done' };
        });
        const agents = new AgentRegistry();
        agents.questionElicitation = () => false;
        const h = await startHarness({}, { engines: scriptEngines(engine), agents });
        harnesses.push(h);
        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'go' });
        await waitFor(() => h.run(runId).status === 'waiting_user', 'the durable question');
        expect(engine.closed).toBe(1);
        const body = h.store.db
            .query('SELECT body FROM stream_items WHERE run_id = ?')
            .all(runId)
            .map((row: any) => JSON.parse(row.body))
            .find((item: any) => item.kind === 'question');
        expect(body.durable).toBe(true);
        expect(typeof body.questionId).toBe('string');
        expect(body.state).toBeUndefined();
        h.ok('run.answer', { runId, questionId: body.questionId, answer: 'my own answer' });
        await waitFor(() => h.run(runId).status === 'succeeded', 'the continued turn');
        expect(engine.turns).toHaveLength(2);
        expect(engine.turns[1].prompt).toContain('my own answer');
        expect(
            h.store.db
                .query('SELECT body FROM stream_items WHERE run_id = ?')
                .all(runId)
                .some((row: any) => JSON.parse(row.body).text === 'should not happen')
        ).toBe(false);
    });

    test('a durable question survives daemon restart and continues after an answer', async () => {
        const engine = new ScriptEngine(async function* ({ options, number }) {
            yield { type: 'session', sessionId: 's-1' };
            if (number === 1) {
                await options.tools.find(tool => tool.name === 'ask_user')!.execute(questionInput(), options.signal);
            }
            yield { type: 'done', result: 'done' };
        });
        const agents = new AgentRegistry();
        agents.questionElicitation = () => false;
        const engines = scriptEngines(engine);
        const h = await startHarness({}, { engines, agents });
        harnesses.push(h);
        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'go' });
        await waitFor(() => h.run(runId).status === 'waiting_user', 'the question');
        const question = h.store.db
            .query('SELECT body FROM stream_items WHERE run_id = ?')
            .all(runId)
            .map((row: any) => JSON.parse(row.body))
            .find((body: any) => body.kind === 'question');
        await h.stop();
        const restarted = await restartHarness(h, { engines, agents });
        harnesses.push(restarted);
        expect(restarted.run(runId).status).toBe('waiting_user');
        restarted.ok('run.answer', { runId, questionId: question.questionId, answer: 'A' });
        await waitFor(() => restarted.run(runId).status === 'succeeded', 'the resumed turn');
        expect(engine.turns[1].prompt).toContain("The user's answer: A");
    });

    test('recovery opens a preparing question after the old session is gone', async () => {
        const engine = new ScriptEngine(async function* ({ options, number }) {
            yield { type: 'session', sessionId: 's-1' };
            if (number === 1) await untilAborted(options.signal);
            yield { type: 'done', result: 'done' };
        });
        const agents = new AgentRegistry();
        agents.questionElicitation = () => false;
        const engines = scriptEngines(engine);
        const h = await startHarness({}, { engines, agents });
        harnesses.push(h);
        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'go' });
        await waitFor(() => h.run(runId).status === 'running', 'the agent');
        appendItem(h.store, runId, { kind: 'assistant', text: 'Partial answer', done: false });
        appendItem(h.store, runId, {
            kind: 'question',
            questionId: 'q-prepared',
            title: 'Which?',
            options: [{ id: 'a', label: 'A' }],
            durable: true,
            state: 'preparing',
        });
        await h.stop();
        const restarted = await restartHarness(h, { engines, agents });
        harnesses.push(restarted);
        expect(restarted.run(runId).status).toBe('waiting_user');
        const partial = restarted.store.db
            .query('SELECT body FROM stream_items WHERE run_id = ?')
            .all(runId)
            .map((row: any) => JSON.parse(row.body))
            .find((body: any) => body.kind === 'assistant' && body.text === 'Partial answer');
        expect(partial.done).toBe(true);
        const question = restarted.store.db
            .query('SELECT body FROM stream_items WHERE run_id = ?')
            .all(runId)
            .map((row: any) => JSON.parse(row.body))
            .find((body: any) => body.questionId === 'q-prepared');
        expect(question.state).toBeUndefined();
        restarted.ok('run.answer', { runId, questionId: 'q-prepared', answer: 'A' });
        await waitFor(() => restarted.run(runId).status === 'succeeded', 'the continued turn');
        expect(engine.turns[1].prompt).toContain("The user's answer: A");
    });

    test('recovery does not open a preparing question while an unverified process may still be alive', async () => {
        const engine = new ScriptEngine(async function* ({ options }) {
            yield { type: 'session', sessionId: 's-1' };
            await untilAborted(options.signal);
        });
        const agents = new AgentRegistry();
        agents.questionElicitation = () => false;
        const engines = scriptEngines(engine);
        const h = await startHarness({}, { engines, agents });
        harnesses.push(h);
        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'go' });
        await waitFor(() => h.run(runId).status === 'running', 'the agent');
        appendItem(h.store, runId, {
            kind: 'question',
            questionId: 'q-prepared',
            title: 'Which?',
            options: [{ id: 'a', label: 'A' }],
            durable: true,
            state: 'preparing',
        });
        await h.stop();
        const db = new Database(join(h.config.dataDir, 'clowdy.db'));
        db.query('UPDATE runs SET pid = ?, pgid = NULL, process_started_at = NULL WHERE id = ?').run(
            process.pid,
            runId
        );
        db.close();
        const restarted = await restartHarness(h, { engines, agents });
        harnesses.push(restarted);
        expect(restarted.run(runId).status).toBe('interrupted');
        const question = restarted.store.db
            .query('SELECT body FROM stream_items WHERE run_id = ?')
            .all(runId)
            .map((row: any) => JSON.parse(row.body))
            .find((body: any) => body.questionId === 'q-prepared');
        expect(question.state).toBe('expired');
        // The fake reference names this test process without a start time, so recovery never signals it.
        restarted.daemon.services.runs.setProcess(runId, null);
    });

    test('replays an answered durable question after the continuation fails to start', async () => {
        const engine = new ScriptEngine(async function* ({ options, number }) {
            if (number === 2) {
                yield { type: 'error', message: 'Cannot start agent', retryable: false };
                return;
            }
            yield { type: 'session', sessionId: 's-1' };
            if (number === 1)
                await options.tools
                    .find(tool => tool.name === 'ask_user')!
                    .execute(questionInput('Which?', undefined, 'Context for the decision'), options.signal);
            yield { type: 'done', result: 'done' };
        });
        const agents = new AgentRegistry();
        agents.questionElicitation = () => false;
        const h = await startHarness({}, { engines: scriptEngines(engine), agents });
        harnesses.push(h);
        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'go' });
        await waitFor(() => h.run(runId).status === 'waiting_user', 'the question');
        const readQuestion = () =>
            h.store.db
                .query('SELECT body FROM stream_items WHERE run_id = ?')
                .all(runId)
                .map((row: any) => JSON.parse(row.body))
                .find((body: any) => body.kind === 'question');
        expect(readQuestion()).toMatchObject({ title: 'Which?', description: 'Context for the decision' });
        const questionId = readQuestion().questionId;
        h.ok('run.answer', { runId, questionId, answer: 'A' });
        await waitFor(() => h.run(runId).status === 'failed', 'the continuation failure');
        expect(readQuestion().delivered).toBeUndefined();
        h.ok('chat.send', { chatId: chat.id, text: 'Please retry' });
        await waitFor(() => h.run(runId).status === 'succeeded', 'the retry');
        expect(engine.turns[2].prompt).toContain('Which?\n\nContext for the decision');
        expect(engine.turns[2].prompt).toContain("The user's answer: A");
        expect(engine.turns[2].prompt).toContain('Please retry');
        expect(readQuestion().delivered).toBe(true);
    });

    test('an explicit stop retires an unanswered continuation before a later message', async () => {
        const engine = new ScriptEngine(async function* ({ options, number }) {
            yield { type: 'session', sessionId: 's-1' };
            if (number === 1)
                await options.tools.find(tool => tool.name === 'ask_user')!.execute(questionInput(), options.signal);
            if (number === 2)
                await new Promise<void>(resolve => {
                    if (options.signal.aborted) resolve();
                    else options.signal.addEventListener('abort', () => resolve(), { once: true });
                });
            yield { type: 'done', result: 'done' };
        });
        const agents = new AgentRegistry();
        agents.questionElicitation = () => false;
        const h = await startHarness({}, { engines: scriptEngines(engine), agents });
        harnesses.push(h);
        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'go' });
        await waitFor(() => h.run(runId).status === 'waiting_user', 'the question');
        const readQuestion = () =>
            h.store.db
                .query('SELECT body FROM stream_items WHERE run_id = ?')
                .all(runId)
                .map((row: any) => JSON.parse(row.body))
                .find((body: any) => body.kind === 'question');
        h.ok('run.answer', { runId, questionId: readQuestion().questionId, answer: 'A' });
        await waitFor(() => engine.turns.length === 2 && h.run(runId).status === 'running', 'the continuation');
        h.ok('run.cancel', { runId });
        expect(readQuestion().abandoned).toBe(true);
        h.ok('chat.send', { chatId: chat.id, text: 'A new request' });
        await waitFor(() => engine.turns.length === 3 && h.run(runId).status === 'succeeded', 'the new turn');
        expect(engine.turns[2].prompt).not.toContain("The user's answer: A");
    });

    test('expires an orphaned legacy card before preparing a durable question', async () => {
        const gate = Promise.withResolvers<void>();
        const engine = new ScriptEngine(async function* ({ options }) {
            yield { type: 'session', sessionId: 's-1' };
            await gate.promise;
            await options.tools
                .find(tool => tool.name === 'ask_user')!
                .execute(questionInput('New?', { id: 'b', label: 'B' }), options.signal);
        });
        const agents = new AgentRegistry();
        agents.questionElicitation = () => false;
        const h = await startHarness({}, { engines: scriptEngines(engine), agents });
        harnesses.push(h);
        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'go' });
        await waitFor(() => h.run(runId).status === 'running', 'the first turn');
        appendItem(h.store, runId, {
            kind: 'question',
            questionId: 'old',
            title: 'Old?',
            options: [{ id: 'a', label: 'A' }],
        });
        gate.resolve();
        await waitFor(() => h.run(runId).status === 'waiting_user', 'the new question');
        const questions = h.store.db
            .query('SELECT body FROM stream_items WHERE run_id = ?')
            .all(runId)
            .map((row: any) => JSON.parse(row.body))
            .filter((body: any) => body.kind === 'question');
        expect(questions[0].state).toBe('expired');
        expect(questions[1].state).toBeUndefined();
    });

    test('does not open a durable question when stopping the agent fails', async () => {
        const engine = new ScriptEngine(async function* ({ options }) {
            yield { type: 'session', sessionId: 's-1' };
            await options.tools.find(tool => tool.name === 'ask_user')!.execute(questionInput(), options.signal);
        });
        const start = engine.start.bind(engine);
        engine.start = options => {
            const session = start(options);
            return {
                ...session,
                close: async () => {
                    await session.close();
                    throw new Error('could not stop');
                },
            };
        };
        const agents = new AgentRegistry();
        agents.questionElicitation = () => false;
        const h = await startHarness({}, { engines: scriptEngines(engine), agents });
        harnesses.push(h);
        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'go' });
        await waitFor(() => h.run(runId).status === 'failed', 'the failed stop');
        const question = h.store.db
            .query('SELECT body FROM stream_items WHERE run_id = ?')
            .all(runId)
            .map((row: any) => JSON.parse(row.body))
            .find((body: any) => body.kind === 'question');
        expect(question.state).toBe('cancelled');
        expect(h.send('run.answer', { runId, questionId: question.questionId, answer: 'A' }).ok).toBe(false);
    });

    test('stopping a run while a durable question is open withdraws it', async () => {
        const engine = new ScriptEngine(async function* ({ options }) {
            yield { type: 'session', sessionId: 's-1' };
            await options.tools.find(tool => tool.name === 'ask_user')!.execute(questionInput(), options.signal);
        });
        const agents = new AgentRegistry();
        agents.questionElicitation = () => false;
        const h = await startHarness({}, { engines: scriptEngines(engine), agents });
        harnesses.push(h);
        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'go' });
        await waitFor(() => h.run(runId).status === 'waiting_user', 'the question');
        h.ok('run.cancel', { runId });
        const question = h.store.db
            .query('SELECT body FROM stream_items WHERE run_id = ?')
            .all(runId)
            .map((row: any) => JSON.parse(row.body))
            .find((body: any) => body.kind === 'question');
        expect(question.state).toBe('cancelled');
        expect(h.send('run.answer', { runId, questionId: question.questionId, answer: 'A' }).ok).toBe(false);
    });

    test('stopping while the agent is closing never opens the durable question', async () => {
        const gate = Promise.withResolvers<void>();
        const engine = new ScriptEngine(async function* ({ options }) {
            yield { type: 'session', sessionId: 's-1' };
            await options.tools.find(tool => tool.name === 'ask_user')!.execute(questionInput(), options.signal);
        });
        const start = engine.start.bind(engine);
        engine.start = options => {
            const session = start(options);
            return {
                ...session,
                close: async () => {
                    await session.close();
                    await gate.promise;
                },
            };
        };
        const agents = new AgentRegistry();
        agents.questionElicitation = () => false;
        const h = await startHarness({}, { engines: scriptEngines(engine), agents });
        harnesses.push(h);
        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'go' });
        const readQuestion = () =>
            h.store.db
                .query('SELECT body FROM stream_items WHERE run_id = ?')
                .all(runId)
                .map((row: any) => JSON.parse(row.body))
                .find((body: any) => body.kind === 'question');
        await waitFor(() => readQuestion()?.state === 'preparing', 'the question to prepare');
        const approval = h.daemon.services.runs.askApproval(
            runId,
            {
                title: 'Run pwd',
                subject: { kind: 'command', command: 'pwd' },
                decisions: ['allow_once'],
                key: 'command:pwd',
            },
            AbortSignal.timeout(500)
        );
        expect(await approval).toBeUndefined();
        expect(readQuestion().state).toBe('preparing');
        h.ok('run.cancel', { runId });
        gate.resolve();
        await waitFor(() => engine.closed === 1, 'the session to close');
        expect(h.run(runId).status).toBe('cancelled');
        expect(readQuestion().state).toBe('cancelled');
    });

    test('an answered durable question waits for a free execution slot before continuing', async () => {
        const gate = Promise.withResolvers<void>();
        const engine = new ScriptEngine(async function* ({ options, number }) {
            yield { type: 'session', sessionId: `s-${number}` };
            if (options.prompt.includes('hold the slot')) await gate.promise;
            else if (number === 1)
                await options.tools.find(tool => tool.name === 'ask_user')!.execute(questionInput(), options.signal);
            yield { type: 'done', result: 'done' };
        });
        const agents = new AgentRegistry();
        agents.questionElicitation = () => false;
        const h = await startHarness({ engineCaps: { fake: 1 } }, { engines: scriptEngines(engine), agents });
        harnesses.push(h);
        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const first = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat;
        const second = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat;
        const firstRun = h.ok('chat.send', { chatId: first.id, text: 'ask' }).runId;
        await waitFor(() => h.run(firstRun).status === 'waiting_user', 'first question');
        const question = h.store.db
            .query('SELECT body FROM stream_items WHERE run_id = ?')
            .all(firstRun)
            .map((row: any) => JSON.parse(row.body))
            .find((body: any) => body.kind === 'question');
        const secondRun = h.ok('chat.send', { chatId: second.id, text: 'hold the slot' }).runId;
        await waitFor(() => h.run(secondRun).status === 'running' && engine.turns.length === 2, 'second run');
        h.ok('run.answer', { runId: firstRun, questionId: question.questionId, answer: 'A' });
        expect(h.run(firstRun).status).toBe('queued');
        expect(engine.turns).toHaveLength(2);
        gate.resolve();
        await waitFor(() => h.run(firstRun).status === 'succeeded', 'the continued turn');
        expect(engine.turns).toHaveLength(3);
    });

    test('an answer queued for a slot is replayed after a daemon restart', async () => {
        const engine = new ScriptEngine(async function* ({ options, number }) {
            yield { type: 'session', sessionId: `s-${number}` };
            if (options.prompt.includes('hold the slot')) await untilAborted(options.signal);
            else if (number === 1)
                await options.tools.find(tool => tool.name === 'ask_user')!.execute(questionInput(), options.signal);
            yield { type: 'done', result: 'done' };
        });
        const agents = new AgentRegistry();
        agents.questionElicitation = () => false;
        const engines = scriptEngines(engine);
        const h = await startHarness({ engineCaps: { fake: 1 } }, { engines, agents });
        harnesses.push(h);
        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const first = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat;
        const second = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat;
        const firstRun = h.ok('chat.send', { chatId: first.id, text: 'ask' }).runId;
        await waitFor(() => h.run(firstRun).status === 'waiting_user', 'first question');
        const question = h.store.db
            .query('SELECT body FROM stream_items WHERE run_id = ?')
            .all(firstRun)
            .map((row: any) => JSON.parse(row.body))
            .find((body: any) => body.kind === 'question');
        const secondRun = h.ok('chat.send', { chatId: second.id, text: 'hold the slot' }).runId;
        await waitFor(() => h.run(secondRun).status === 'running', 'second run');
        h.ok('run.answer', { runId: firstRun, questionId: question.questionId, answer: 'A' });
        expect(h.run(firstRun).status).toBe('queued');
        await h.stop();
        const restarted = await restartHarness(h, { engines, agents });
        harnesses.push(restarted);
        await waitFor(() => restarted.run(firstRun).status === 'succeeded', 'continuation after restart');
        expect(engine.turns.at(-1)!.prompt).toContain("The user's answer: A");
    });

    test('a durable pause tells the person and the continued agent when background work was stopped', async () => {
        const engine = new ScriptEngine(async function* ({ options, number }) {
            yield { type: 'session', sessionId: 's-1' };
            if (number === 1) {
                yield { type: 'background', items: [{ id: 'job', kind: 'command', title: 'long test' }] };
                await options.tools.find(tool => tool.name === 'ask_user')!.execute(questionInput(), options.signal);
            }
            yield { type: 'done', result: 'done' };
        });
        const agents = new AgentRegistry();
        agents.questionElicitation = () => false;
        const h = await startHarness({}, { engines: scriptEngines(engine), agents });
        harnesses.push(h);
        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'go' });
        await waitFor(() => h.run(runId).status === 'waiting_user', 'the question');
        const items = h.store.db
            .query('SELECT body FROM stream_items WHERE run_id = ?')
            .all(runId)
            .map((row: any) => JSON.parse(row.body));
        expect(
            items.some(
                (body: any) =>
                    body.kind === 'note' && body.text === 'Background work stopped while waiting for your answer'
            )
        ).toBe(true);
        const questionId = items.find((body: any) => body.kind === 'question').questionId;
        h.ok('run.answer', { runId, questionId, answer: 'A' });
        await waitFor(() => h.run(runId).status === 'succeeded', 'the continuation');
        expect(engine.turns[1].prompt).toContain('long test');
        expect(engine.turns[1].prompt).toContain('lost');
    });

    test('keeps the stopped background work in context if the continuation fails', async () => {
        const engine = new ScriptEngine(async function* ({ options, number }) {
            if (number === 2) {
                yield { type: 'background', items: [{ id: 'job-2', kind: 'command', title: 'another test' }] };
                yield { type: 'error', message: 'Cannot start agent', retryable: false };
                return;
            }
            yield { type: 'session', sessionId: 's-1' };
            if (number === 1) {
                yield { type: 'background', items: [{ id: 'job', kind: 'command', title: 'long test' }] };
                await options.tools.find(tool => tool.name === 'ask_user')!.execute(questionInput(), options.signal);
            }
            yield { type: 'done', result: 'done' };
        });
        const agents = new AgentRegistry();
        agents.questionElicitation = () => false;
        const h = await startHarness({}, { engines: scriptEngines(engine), agents });
        harnesses.push(h);
        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'go' });
        await waitFor(() => h.run(runId).status === 'waiting_user', 'the question');
        const question = h.store.db
            .query('SELECT body FROM stream_items WHERE run_id = ?')
            .all(runId)
            .map((row: any) => JSON.parse(row.body))
            .find((body: any) => body.kind === 'question');
        h.ok('run.answer', { runId, questionId: question.questionId, answer: 'A' });
        await waitFor(() => h.run(runId).status === 'failed', 'the failed continuation');
        h.ok('chat.send', { chatId: chat.id, text: 'Please retry' });
        await waitFor(() => h.run(runId).status === 'succeeded', 'the retry');
        expect(engine.turns[2].prompt).toContain('long test');
        expect(engine.turns[2].prompt).toContain('another test');
        expect(engine.turns[2].prompt).toContain("The user's answer: A");
    });

    test('preserving a question when the turn ends does not require another execution slot', async () => {
        const finishQuestionTurn = Promise.withResolvers<void>();
        const finishOtherTurn = Promise.withResolvers<void>();
        const engine = new ScriptEngine(async function* ({ options }) {
            yield { type: 'session', sessionId: 's-1' };
            if (options.prompt.includes('hold the slot')) {
                await finishOtherTurn.promise;
            } else {
                const ask = options.tools.find(tool => tool.name === 'ask_user')!;
                void ask.execute(questionInput('First?'), options.signal).catch(() => {});
                await finishQuestionTurn.promise;
            }
            yield { type: 'done', result: 'done' };
        });
        const h = await startHarness({ engineCaps: { fake: 1 } }, { engines: scriptEngines(engine) });
        harnesses.push(h);
        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const first = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat;
        const second = h.ok('chat.create', { projectId: project.id, mode: 'default' }).chat;
        const firstRun = h.ok('chat.send', { chatId: first.id, text: 'ask' }).runId;
        await waitFor(() => h.run(firstRun).status === 'waiting_user', 'first question');
        const secondRun = h.ok('chat.send', { chatId: second.id, text: 'hold the slot' }).runId;
        await waitFor(() => h.run(secondRun).status === 'running', 'second run');
        finishQuestionTurn.resolve();
        await waitFor(
            () =>
                h.store.db
                    .query('SELECT body FROM stream_items WHERE run_id = ?')
                    .all(firstRun)
                    .map((row: any) => JSON.parse(row.body))
                    .some((body: any) => body.kind === 'question' && body.durable && body.state === undefined),
            'the durable question'
        );
        expect(h.run(firstRun).status).toBe('waiting_user');
        expect(h.run(secondRun).status).toBe('running');
        finishOtherTurn.resolve();
        await waitFor(() => h.run(secondRun).status === 'succeeded', 'second turn to finish');
    });

    test('preserves a question when the agent ends its turn without waiting', async () => {
        const gate = Promise.withResolvers<void>();
        const engine = new ScriptEngine(async function* ({ options }) {
            yield { type: 'session', sessionId: 's-1' };
            const ask = options.tools.find(tool => tool.name === 'ask_user')!;
            void ask.execute(questionInput('First?'), options.signal).catch(() => {});
            await gate.promise;
            yield { type: 'done', result: 'done without an answer' };
        });
        const h = await startHarness({}, { engines: scriptEngines(engine) });
        harnesses.push(h);
        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'go' });
        await waitFor(() => h.run(runId).status === 'waiting_user', 'the question');
        gate.resolve();
        await waitFor(
            () =>
                h.store.db
                    .query('SELECT body FROM stream_items WHERE run_id = ?')
                    .all(runId)
                    .map((row: any) => JSON.parse(row.body))
                    .some((body: any) => body.kind === 'question' && body.durable && body.state === undefined),
            'the question to become durable'
        );
        expect(h.run(runId).status).toBe('waiting_user');
    });

    test('withdrawing a question closes its card and releases the waiting state', async () => {
        const withdrawal = new AbortController();
        const gate = Promise.withResolvers<void>();
        const engine = new ScriptEngine(async function* ({ options }) {
            yield { type: 'session', sessionId: 's-1' };
            const ask = options.tools.find(tool => tool.name === 'ask_user')!;
            const pending = ask.execute(questionInput('First?'), withdrawal.signal);
            await pending.catch(() => undefined);
            await gate.promise;
            yield { type: 'done', result: 'ok' };
        });
        const h = await startHarness({}, { engines: scriptEngines(engine) });
        harnesses.push(h);
        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'go' });
        await waitFor(() => h.run(runId).status === 'waiting_user', 'the question');
        withdrawal.abort();
        await waitFor(() => h.run(runId).status === 'running', 'the agent to resume');
        const question = h.store.db
            .query('SELECT body FROM stream_items WHERE run_id = ?')
            .all(runId)
            .map((row: any) => JSON.parse(row.body))
            .find((body: any) => body.kind === 'question');
        expect(question.state).toBe('cancelled');
        expect(h.run(runId).awaitingUser).not.toBe(true);
        gate.resolve();
        await waitFor(() => h.run(runId).status === 'succeeded', 'the run to finish');
    });

    test('a second question while one is open is refused at once, so the first stays answerable', async () => {
        const outcomes: string[] = [];
        const engine = new ScriptEngine(async function* ({ options }) {
            yield { type: 'session', sessionId: 's-1' };

            const ask = options.tools.find(tool => tool.name === 'ask_user')!;
            const first = ask.execute(questionInput('First?'), options.signal);
            const second = await ask
                .execute(questionInput('Second?', { id: 'b', label: 'B' }), options.signal)
                .catch((error: Error) => error.message);

            outcomes.push(`second: ${second}`);
            outcomes.push(`first: ${JSON.stringify(await first)}`);
            yield { type: 'done', result: 'ok' };
        });
        const h = await startHarness({}, { engines: scriptEngines(engine) });

        harnesses.push(h);

        const project = h.openRepo();
        const backend = await h.useTaskBackend(project.id);
        const { chat } = h.ok('chat.create', { projectId: project.id, mode: 'default' });
        const { runId } = h.ok('chat.send', { chatId: chat.id, text: 'go' });

        await waitFor(() => h.run(runId).status === 'waiting_user', 'the first question');

        const [question] = h.store.db
            .query('SELECT body FROM stream_items WHERE run_id = ? ORDER BY seq')
            .all(runId)
            .map((row: any) => JSON.parse(row.body))
            .filter((body: any) => body.kind === 'question');

        expect(h.ok('run.answer', { runId, questionId: question.questionId, answer: 'A' })).toEqual({ runId });
        await waitFor(() => h.run(runId).status === 'succeeded', 'the run to finish');
        expect(outcomes).toEqual([
            'second: Another question is waiting for the user. Ask one question at a time and wait for its answer.',
            'first: {"answer":"A","answers":{"First?":"A"}}',
        ]);
        expect(
            h.store.db
                .query('SELECT body FROM stream_items WHERE run_id = ?')
                .all(runId)
                .filter((row: any) => JSON.parse(row.body).kind === 'question')
        ).toHaveLength(1);
    });
});
