import { afterAll, afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';

import { executeCommandAsync } from '../src/commands';
import { getChat } from '../src/db/chats';
import { openDatabase } from '../src/db/connection';
import { MIGRATIONS } from '../src/db/migrations';
import { getProject } from '../src/db/projects';
import { foldUsage, recordUsage, usageRows, usageStatistics } from '../src/db/usage';
import { DAY_MS } from '../src/domain/archiveRetention';
import { ArchiveRetentionService } from '../src/retention';
import {
    cleanTempDirs,
    command,
    restartHarness,
    ScriptEngine,
    scriptEngines,
    startHarness,
    tempDir,
    waitFor,
} from './helpers';

import type { Chat, UsageStatistics } from '@clowdy/protocol';
import type { Harness } from './helpers';

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(harness => harness.stop()));
});
afterAll(cleanTempDirs);

async function start(...args: Parameters<typeof startHarness>): Promise<Harness> {
    const harness = await startHarness(...args);
    harnesses.push(harness);
    return harness;
}

const NOW = Date.parse('2026-12-30T12:00:00Z');

const at = (text: string) => Date.parse(text);

test('counts by day, model and Space, and keeps what was removed since', async () => {
    const h = await start();
    const { db } = h.store;
    const project = h.openRepo();
    const [before, noon] = [at('2026-12-28T12:00:00Z'), at('2026-12-29T12:00:00Z')];
    const spent = { projectId: project.id, engine: 'claude', model: 'opus' };

    recordUsage(db, {
        ...spent,
        at: before,
        inputTokens: 100,
        cacheInputTokens: 100,
        cacheReadTokens: 90,
        costUsd: 0.5,
    });
    recordUsage(db, { ...spent, at: noon, inputTokens: 200, outputTokens: 10, costUsd: 1 });
    recordUsage(db, { ...spent, at: noon, engine: 'codex', model: undefined, inputTokens: 7 });
    recordUsage(db, {
        projectId: project.id,
        at: noon,
        chats: 1,
        messages: 1,
        worktrees: 1,
        runs: 1,
        pullRequests: 2,
        agentPullRequests: 1,
    });
    recordUsage(db, { projectId: 'prj_gone', at: noon, chats: 1, threads: 1 });

    expect(usageStatistics(db)).toEqual({
        sourceId: expect.any(String),
        startedAt: expect.any(Number),
        counts: expect.arrayContaining([
            {
                ...spent,
                period: '2026-12-28',
                inputTokens: 100,
                cacheInputTokens: 100,
                cacheReadTokens: 90,
                costUsd: 0.5,
            },
            { ...spent, period: '2026-12-29', inputTokens: 200, outputTokens: 10, costUsd: 1 },
            { projectId: project.id, period: '2026-12-29', engine: 'codex', inputTokens: 7 },
            {
                projectId: project.id,
                period: '2026-12-29',
                chats: 1,
                messages: 1,
                worktrees: 1,
                runs: 1,
                pullRequests: 2,
                agentPullRequests: 1,
            },
            { projectId: 'prj_gone', period: '2026-12-29', chats: 1, threads: 1 },
        ]),
        spaceNames: { [project.id]: 'repo' },
    });
    expect(usageStatistics(db).counts).toHaveLength(5);
});

test('keeps three full months by day and folds the older ones, late counts included', async () => {
    const h = await start();
    const { db } = h.store;
    const send = (time: string) => recordUsage(db, { projectId: 'prj', at: at(time), messages: 1, costUsd: 0.5 });
    for (const day of ['2026-01-31', '2026-08-01', '2026-08-31', '2026-09-01', '2026-12-30']) send(`${day}T12:00:00Z`);

    foldUsage(db, NOW);
    send('2026-08-15T12:00:00Z');
    foldUsage(db, NOW);
    foldUsage(db, NOW);

    expect(usageRows(db).map(({ period, messages, costUsd }) => [period, messages, costUsd])).toEqual([
        ['2026-01', 1, 0.5],
        ['2026-08', 3, 1.5],
        ['2026-09-01', 1, 0.5],
        ['2026-12-30', 1, 0.5],
    ]);
});

test('counts real work once and keeps it after the chat is deleted and the daemon restarted', async () => {
    const engine = new ScriptEngine(async function* () {
        yield {
            type: 'usage',
            inputTokens: 120,
            outputTokens: 8,
            cache: { inputTokens: 120, readTokens: 90, writeTokens: 4 },
            costUsd: 0.02,
        };
        yield { type: 'usage', inputTokens: 20, outputTokens: 3 };
        yield { type: 'done', result: 'Reply text' };
    });
    const h = await start({}, { engines: scriptEngines(engine), archiveRetention: false });
    const project = h.openRepo();
    const create = command('chat.create', { projectId: project.id, workspace: { mode: 'new' } });
    const first = await executeCommandAsync(h.daemon.services, create);
    expect(await executeCommandAsync(h.daemon.services, create)).toEqual(first);
    if (!first.ok) throw new Error(first.error.message);
    const { id: chatId } = (first.data as { chat: Chat }).chat;
    h.ok('chat.send', { chatId, text: 'Private prompt text' });
    await waitFor(() => {
        const runId = getChat(h.store.db, chatId)?.orchestratorRunId;
        return runId && h.run(runId).status === 'succeeded';
    }, 'the worktree and agent run to finish');
    h.ok('chat.setArchived', { chatId, archived: true });

    const before = usageRows(h.store.db);
    expect(before).toHaveLength(2);
    expect(before.find(({ engine }) => !engine)).toMatchObject({
        chats: 1,
        threads: 0,
        messages: 1,
        runs: 1,
        worktrees: 1,
    });
    expect(before.find(({ engine }) => engine)).toMatchObject({
        engine: 'fake',
        inputTokens: 140,
        cacheInputTokens: 120,
        cacheReadTokens: 90,
        outputTokens: 11,
        costUsd: 0.02,
    });

    h.store.db.query('UPDATE chats SET archived_at = ? WHERE id = ?').run(Date.now() - 10 * DAY_MS, chatId);
    const retention = new ArchiveRetentionService(h.store, () => h.daemon.services, { log: () => undefined });
    expect((await retention.sweep()).chats).toBe(1);
    expect(getChat(h.store.db, chatId)).toBeUndefined();
    await h.stop();
    harnesses.pop();

    const restarted = await restartHarness(h, { archiveRetention: false });
    harnesses.push(restarted);
    expect(usageRows(restarted.store.db)).toEqual(before);
});

test('an upgrade folds the journal of events and drops it', () => {
    const path = join(tempDir('usage-upgrade'), 'clowdy.db');
    const old = openDatabase(
        path,
        MIGRATIONS.filter(({ version }) => version < 85)
    );
    const insert = old.query('INSERT INTO activity_events (at, kind, project_id, data) VALUES (?, ?, ?, ?)');
    const noon = at('2026-12-29T12:00:00Z');
    for (const [kind, data] of [
        ['run.usage', { engine: 'claude', model: 'opus', inputTokens: 10, outputTokens: 2, costUsd: 0.25 }],
        ['run.usage', { engine: 'claude', model: 'opus', inputTokens: 5 }],
        ['run.created', { engine: 'claude', runKind: 'thread' }],
        ['run.transition', { engine: 'claude', from: 'queued', to: 'running' }],
        ['chat.created', { chatKind: 'root' }],
        ['chat.created', { chatKind: 'thread' }],
        ['chat.archived', {}],
        ['chat.message', {}],
        ['workspace.ready', {}],
    ] as const)
        insert.run(noon, kind, 'prj', JSON.stringify(data));
    old.query('UPDATE activity_collection SET started_at = ?').run(noon);
    old.close();

    const db = openDatabase(path, MIGRATIONS);
    try {
        const { counts, ...source } = usageStatistics(db);
        expect(source).toMatchObject({ sourceId: expect.stringMatching(/^[0-9a-f]{32}$/), startedAt: noon });
        const spent = { period: '2026-12-29', projectId: 'prj' };
        expect(counts).toEqual([
            { ...spent, chats: 2, threads: 1, messages: 1, runs: 1, worktrees: 1 },
            { ...spent, engine: 'claude', model: 'opus', inputTokens: 15, outputTokens: 2, costUsd: 0.25 },
        ]);
        expect(db.query("SELECT name FROM sqlite_schema WHERE name LIKE 'activity_%'").all()).toEqual([]);
    } finally {
        db.close();
    }
});

test('answers over HTTP', async () => {
    const h = await start();
    const response = await h.fetch('/v1/usage/counts');

    expect(response.status).toBe(200);
    expect((await response.json()) as UsageStatistics).toEqual({
        sourceId: expect.any(String),
        startedAt: expect.any(Number),
        counts: [],
        spaceNames: {},
    });
});

test('counts pull requests created through the HTTP endpoint on success only', async () => {
    const h = await start();
    const project = h.openRepo();
    const folderId = getProject(h.store.db, project.id)!.folders[0]!.id;
    let shouldFail = false;
    Object.assign(h.daemon.services.createPullRequests, {
        create: async () => {
            if (shouldFail) throw new Error('GitHub unavailable');
            return { url: 'https://github.com/acme/app/pull/42' };
        },
    });
    const post = () =>
        h.fetch(`/v1/projects/${project.id}/git/pull-request/create`, {
            method: 'POST',
            body: JSON.stringify({
                folderId,
                branch: 'feature',
                commit: 'a'.repeat(40),
                base: { name: 'main', commit: 'b'.repeat(40) },
            }),
        });

    expect((await post()).status).toBe(200);
    shouldFail = true;
    expect((await post()).status).toBe(500);

    const rows = usageRows(h.store.db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ projectId: project.id, pullRequests: 1, agentPullRequests: 0 });
});

test('upgrading from v86 keeps existing usage rows with zero pull requests', () => {
    const path = join(tempDir('usage-v87'), 'clowdy.db');
    const old = openDatabase(
        path,
        MIGRATIONS.filter(({ version }) => version < 87)
    );
    old.query(
        `INSERT INTO usage_totals (
            period, project_id, engine, model,
            input_tokens, cache_input_tokens, cache_read_tokens, output_tokens, cost_usd,
            chats, threads, messages, runs, worktrees
        ) VALUES ('2026-12-29', 'prj', '', '', 0, 0, 0, 0, 0, 1, 0, 2, 1, 0)`
    ).run();
    old.close();

    const db = openDatabase(path, MIGRATIONS);
    try {
        expect(usageRows(db)).toEqual([
            expect.objectContaining({
                period: '2026-12-29',
                projectId: 'prj',
                chats: 1,
                messages: 2,
                runs: 1,
                pullRequests: 0,
                agentPullRequests: 0,
            }),
        ]);
        recordUsage(db, { projectId: 'prj', at: at('2026-12-29T12:00:00Z'), pullRequests: 1, agentPullRequests: 1 });
        expect(usageStatistics(db).counts).toEqual([
            {
                period: '2026-12-29',
                projectId: 'prj',
                chats: 1,
                messages: 2,
                runs: 1,
                pullRequests: 1,
                agentPullRequests: 1,
            },
        ]);
    } finally {
        db.close();
    }
});
