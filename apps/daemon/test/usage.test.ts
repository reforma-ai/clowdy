import { afterAll, afterEach, expect, test } from 'bun:test';

import { recordActivity } from '../src/db/activity';
import { usageStatistics } from '../src/db/usage';
import { cleanTempDirs, startHarness } from './helpers';

import type { UsageStatistics } from '@clowdy/protocol';
import type { Harness } from './helpers';

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(harness => harness.stop()));
});
afterAll(cleanTempDirs);

async function start(): Promise<Harness> {
    const harness = await startHarness();
    harnesses.push(harness);
    return harness;
}

const NOW = Date.parse('2026-12-30T12:00:00Z');
const NEW_YORK = 'America/New_York';

test('sums the journal by local day, model and Space, and keeps what was removed since', async () => {
    const h = await start();
    const { db } = h.store;
    const project = h.openRepo();
    // 03:00 UTC is still the evening before in New York.
    const late = Date.parse('2026-12-29T03:00:00Z');
    const noon = Date.parse('2026-12-29T17:00:00Z');
    const spent = { kind: 'run.usage', projectId: project.id, engine: 'claude', model: 'opus' } as const;

    recordActivity(db, {
        ...spent,
        at: late,
        inputTokens: 100,
        cacheInputTokens: 100,
        cacheReadTokens: 90,
        outputTokens: 5,
        costUsd: 0.5,
    });
    recordActivity(db, { ...spent, at: noon, inputTokens: 200, outputTokens: 10, costUsd: 1 });
    recordActivity(db, { ...spent, at: noon, engine: 'codex', model: undefined, inputTokens: 7 });
    recordActivity(db, { kind: 'chat.created', chatKind: 'root', projectId: project.id, at: noon });
    recordActivity(db, { kind: 'chat.created', chatKind: 'thread', projectId: 'prj_gone', at: noon });
    recordActivity(db, { kind: 'chat.message', projectId: project.id, at: noon });
    recordActivity(db, { kind: 'workspace.ready', projectId: project.id, at: noon });
    recordActivity(db, {
        kind: 'run.created',
        runKind: 'native',
        status: 'running',
        engine: 'claude',
        projectId: project.id,
        at: noon,
    });

    const usage = usageStatistics(db, { timeZone: NEW_YORK }, NOW);

    expect(usage.days).toMatchObject([
        { date: '2026-12-28', inputTokens: 100, cacheReadTokens: 90, outputTokens: 5, costUsd: 0.5, chats: 0 },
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
    expect(usage.models).toHaveLength(2);
    expect(usage.models).toContainEqual({
        engine: 'claude',
        model: 'opus',
        inputTokens: 300,
        cacheInputTokens: 100,
        cacheReadTokens: 90,
        outputTokens: 15,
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

test('counts the last days from the start of the first one', async () => {
    const h = await start();
    const { db } = h.store;
    const project = h.openRepo();
    const send = (at: string) =>
        recordActivity(db, { kind: 'chat.message', projectId: project.id, at: Date.parse(at) });

    send('2026-12-29T04:59:00Z');
    send('2026-12-29T05:00:00Z');
    send('2026-12-30T11:00:00Z');

    const days = (count: number) =>
        usageStatistics(db, { days: count, timeZone: NEW_YORK }, NOW).days.map(({ date }) => date);

    expect(days(1)).toEqual(['2026-12-30']);
    expect(days(2)).toEqual(['2026-12-29', '2026-12-30']);
    expect(days(3)).toEqual(['2026-12-28', '2026-12-29', '2026-12-30']);
});

test('answers over HTTP and refuses a period or a time zone it does not know', async () => {
    const h = await start();
    const ok = await h.fetch('/v1/usage?days=7&timeZone=America%2FNew_York');

    expect(ok.status).toBe(200);
    expect((await ok.json()) as UsageStatistics).toMatchObject({ startedAt: expect.any(Number), days: [], models: [] });
    for (const query of ['days=0&timeZone=UTC', 'days=x&timeZone=UTC', 'days=7', 'timeZone=Mars%2FBase'])
        expect((await h.fetch(`/v1/usage?${query}`)).status, query).toBe(400);
});
