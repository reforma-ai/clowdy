import { afterAll, afterEach, expect, test } from 'bun:test';
import { join } from 'node:path';

import { executeCommandAsync } from '../src/commands';
import { getChat } from '../src/db/chats';
import { openDatabase } from '../src/db/connection';
import { MIGRATIONS } from '../src/db/migrations';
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
const NEW_YORK = 'America/New_York';

const ALL = { timeZone: 'UTC' };
const at = (text: string) => Date.parse(text);

test('sums by day, model and Space, and keeps what was removed since', async () => {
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
    recordUsage(db, { projectId: project.id, at: noon, chats: 1, messages: 1, worktrees: 1, runs: 1 });
    recordUsage(db, { projectId: 'prj_gone', at: noon, chats: 1, threads: 1 });

    const usage = usageStatistics(db, ALL, NOW);

    expect(usage.days).toMatchObject([
        { date: '2026-12-28', inputTokens: 100, cacheReadTokens: 90, costUsd: 0.5, chats: 0 },
        {
            date: '2026-12-29',
            inputTokens: 207,
            outputTokens: 10,
            chats: 2,
            threads: 1,
            messages: 1,
            runs: 1,
            worktrees: 1,
        },
    ]);
    expect(usage.months).toEqual([]);
    expect(usage.models).toHaveLength(2);
    expect(usage.models).toContainEqual({
        engine: 'claude',
        model: 'opus',
        inputTokens: 300,
        cacheInputTokens: 100,
        cacheReadTokens: 90,
        outputTokens: 10,
        costUsd: 1.5,
    });
    expect(usage.models).toContainEqual(expect.objectContaining({ engine: 'codex', inputTokens: 7, costUsd: 0 }));
    expect(usage.spaces.find(({ projectId }) => projectId === project.id)).toMatchObject({
        name: 'repo',
        inputTokens: 307,
        chats: 1,
    });
    const gone = usage.spaces.find(({ projectId }) => projectId === 'prj_gone')!;
    expect(gone).toMatchObject({ chats: 1, threads: 1 });
    expect(gone.name).toBeUndefined();
});

test('counts the last days of the reader, and a day the reader has not reached as today', async () => {
    const h = await start();
    const send = (time: string) => recordUsage(h.store.db, { projectId: 'prj', at: at(time), messages: 1 });
    send('2026-12-28T12:00:00Z');
    send('2026-12-29T12:00:00Z');
    send('2026-12-30T02:00:00Z');

    // 21:00 on the 29th in New York, while the device is in the 30th.
    const now = at('2026-12-30T02:00:00Z');
    const days = (count: number, timeZone: string) =>
        usageStatistics(h.store.db, { days: count, timeZone }, now).days.map(({ date, messages }) => [date, messages]);

    expect(days(2, 'UTC')).toEqual([
        ['2026-12-29', 1],
        ['2026-12-30', 1],
    ]);
    expect(days(1, NEW_YORK)).toEqual([['2026-12-29', 2]]);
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
    const year = usageStatistics(db, { days: 333, timeZone: 'UTC' }, NOW);
    expect(year.months.map(({ month }) => month)).toEqual(['2026-08']);
    expect(year.days.map(({ date }) => date)).toEqual(['2026-09-01', '2026-12-30']);
    expect(year.spaces).toMatchObject([{ messages: 5 }]);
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
        const usage = usageStatistics(db, ALL, NOW);
        expect(usage).toMatchObject({ sourceId: expect.stringMatching(/^[0-9a-f]{32}$/), startedAt: noon });
        expect(usage.days).toEqual([
            {
                date: '2026-12-29',
                inputTokens: 15,
                cacheInputTokens: 0,
                cacheReadTokens: 0,
                outputTokens: 2,
                costUsd: 0.25,
                chats: 2,
                threads: 1,
                messages: 1,
                runs: 1,
                worktrees: 1,
            },
        ]);
        expect(usage.models).toMatchObject([{ engine: 'claude', model: 'opus', inputTokens: 15 }]);
        expect(db.query("SELECT name FROM sqlite_schema WHERE name LIKE 'activity_%'").all()).toEqual([]);
    } finally {
        db.close();
    }
});

test('answers over HTTP and refuses a period or a time zone it does not know', async () => {
    const h = await start();
    const ok = await h.fetch('/v1/usage?days=7&timeZone=America%2FNew_York');

    expect(ok.status).toBe(200);
    expect((await ok.json()) as UsageStatistics).toMatchObject({ startedAt: expect.any(Number), days: [], models: [] });
    for (const query of ['days=0&timeZone=UTC', 'days=x&timeZone=UTC', 'days=7', 'timeZone=Mars%2FBase'])
        expect((await h.fetch(`/v1/usage?${query}`)).status, query).toBe(400);
});
