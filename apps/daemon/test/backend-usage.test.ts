import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isUsageName } from '@clowdy/protocol';
import { SQL } from 'bun';

import { PostgresBackendDatabase } from '../src/backend/database';
import { BackendMachines } from '../src/backend/machines';
import { migratePostgres } from '../src/backend/postgres/schema';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { WorkerStore } from '../src/backend/worker/store';
import { UsageSync, usagePeriods } from '../src/backend/worker/usageSync';
import { foldUsage, recordUsage, usageSource } from '../src/db/usage';
import { startHarness } from './helpers';

import type { AccountUsage, UsageRecord } from '@clowdy/protocol';

const SOURCE = 'a'.repeat(32);
const digest = (letter: string) => letter.repeat(64);

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

for (const dialect of ['sqlite', 'postgres'] as const) {
    describe.skipIf(dialect === 'postgres' && !process.env.CLOWDY_TEST_POSTGRES_URL)(dialect, () => {
        async function openStore(directory: string): Promise<BackendStore> {
            if (dialect === 'sqlite') return BackendStore.openSqlite(directory);
            const administrator = new SQL({ url: process.env.CLOWDY_TEST_POSTGRES_URL!, max: 1 });
            const name = `clowdy_usage_${crypto.randomUUID().replaceAll('-', '')}`;
            await administrator.unsafe(`CREATE DATABASE "${name}" TEMPLATE template0`);
            cleanup.push(async () => {
                await administrator.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`);
                await administrator.close();
            });
            const url = new URL(process.env.CLOWDY_TEST_POSTGRES_URL!);
            url.pathname = name;
            const migration = new SQL({ url: url.href, bigint: true, max: 1 });
            await migratePostgres(migration);
            await migration.close();
            return BackendStore.open(new PostgresBackendDatabase(url.href), { directory });
        }

        async function backend() {
            const directory = mkdtempSync(join(tmpdir(), 'clowdy-usage-'));
            cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
            const store = await openStore(directory);
            cleanup.push(() => store.close());
            const { admin, client, user, team } = (await store.db.write(tx => store.bootstrap(tx)))!;
            const bob = await store.db.write(tx => store.createUser(tx, admin.principal, 'Bob'));
            const space = await store.db.write(tx => store.createSpace(tx, client.principal, team.id, 'Website'));
            const machines = new BackendMachines(store);
            const { code } = await store.db.write(tx => machines.createPairing(tx, admin.principal, user.id));
            const paired = await store.db.write(tx =>
                machines.pair(tx, {
                    code,
                    machineKey: crypto.randomUUID(),
                    name: 'Box',
                    platform: 'linux',
                    arch: 'x64',
                })
            );
            const server = startBackend(store);
            cleanup.push(() => server.stop(true));
            const url = `http://127.0.0.1:${server.port}`;
            const as =
                (token: string) =>
                async <T = unknown>(method: string, path: string, body?: unknown) => {
                    const response = await fetch(`${url}${path}`, {
                        method,
                        headers: {
                            authorization: `Bearer ${token}`,
                            'x-clowdy-backend-protocol': '1',
                            'content-type': 'application/json',
                        },
                        ...(body !== undefined && { body: JSON.stringify(body) }),
                    });
                    return { status: response.status, body: (await response.json()) as T };
                };
            const ada = as(client.token);
            const machine = as(paired.credential.token);
            return {
                url,
                store,
                space,
                paired,
                ada,
                machine,
                admin: as(admin.token),
                bob: as(bob.credential.token),
                usage: async () => (await ada<AccountUsage>('GET', '/v1/usage/counts')).body,
                send: (period: string, letter: string, ...records: UsageRecord[]) =>
                    machine('PUT', `/v1/usage/sources/${SOURCE}`, {
                        startedAt: 5,
                        periods: [{ period, digest: digest(letter), records }],
                    }),
            };
        }

        test('keeps the periods of a device for its owner alone, and a month in place of its days', async () => {
            const { usage, send, machine, space, paired, bob, admin, ada } = await backend();
            expect(await usage()).toEqual({ sync: true, sources: [] });

            await send('2026-08-01', 'a', { messages: 1 });
            await send('2026-08-31', 'b', { spaceId: space.id, engine: 'claude', model: 'opus', inputTokens: 7 });
            await send('2026-09-01', 'c', { messages: 4 }, { spaceId: 'space_gone', chats: 2 });
            await send('2026-09-01', 'd', { messages: 5 }, { spaceId: 'space_gone', chats: 2 });
            await send(
                '2026-08',
                'e',
                { messages: 1 },
                { spaceId: space.id, engine: 'claude', model: 'opus', inputTokens: 7 }
            );

            expect((await machine('GET', `/v1/usage/sources/${SOURCE}`)).body).toEqual({
                enabled: true,
                periods: { '2026-08': digest('e'), '2026-09-01': digest('d') },
            });
            const { sources } = await usage();
            expect(sources).toHaveLength(1);
            expect(sources[0]).toMatchObject({
                sourceId: SOURCE,
                machineId: paired.machine.id,
                startedAt: 5,
                counts: [
                    { period: '2026-08', messages: 1 },
                    { period: '2026-08', spaceId: space.id, engine: 'claude', model: 'opus', inputTokens: 7 },
                    { period: '2026-09-01', messages: 5 },
                    { period: '2026-09-01', spaceId: 'space_gone', chats: 2 },
                ],
            });
            expect(sources[0]!.spaceNames).toEqual({ [space.id]: 'Website' });

            expect((await bob<AccountUsage>('GET', '/v1/usage/counts')).body.sources).toEqual([]);
            expect((await admin('GET', '/v1/usage/counts')).status).toBe(403);
            expect((await machine('GET', '/v1/usage/counts')).status).toBe(403);
            expect((await machine('PATCH', '/v1/usage', { sync: true })).status).toBe(403);
            expect((await ada('GET', `/v1/usage/sources/${SOURCE}`)).status).toBe(403);
        });

        test('switching it off deletes what was sent and takes nothing more', async () => {
            const { usage, send, ada, machine } = await backend();
            await send('2026-09-01', 'a', { messages: 1 });

            expect((await ada('PATCH', '/v1/usage', { sync: false })).body).toEqual({ sync: false });
            expect(await usage()).toEqual({ sync: false, sources: [] });
            expect((await send('2026-09-01', 'a', { messages: 1 })).body).toEqual({ enabled: false });
            expect((await machine('GET', `/v1/usage/sources/${SOURCE}`)).body).toEqual({ enabled: false, periods: {} });

            await ada('PATCH', '/v1/usage', { sync: true });
            expect(await usage()).toEqual({ sync: true, sources: [] });
            await send('2026-09-01', 'a', { messages: 1 });
            expect((await usage()).sources).toHaveLength(1);
        });

        test('refuses everything that is not a count', async () => {
            const { send, usage } = await backend();
            for (const record of [
                { messages: 1, title: 'Fix the login' },
                { messages: -1 },
                { messages: 1.5 },
                { model: '/Users/ada/models/secret.gguf', inputTokens: 1 },
                { model: 'file:///Users/ada/secret.gguf', inputTokens: 1 },
                { model: 'C:/Users/ada/secret.gguf', inputTokens: 1 },
                { spaceId: 'My Space', chats: 1 },
            ])
                expect((await send('2026-09-01', 'a', record)).status, JSON.stringify(record)).toBe(400);
            for (const period of ['2026-13', '2026-09-32', 'September', '2026'])
                expect((await send(period, 'a', { messages: 1 })).status, period).toBe(400);
            expect((await usage()).sources).toEqual([]);
        });

        test('a daemon sends what the backend lacks', async () => {
            const { url, usage, space, paired, store } = await backend();
            const h = await startHarness();
            cleanup.push(() => h.stop());
            const directory = mkdtempSync(join(tmpdir(), 'clowdy-usage-worker-'));
            const worker = new WorkerStore(directory);
            cleanup.push(() => {
                worker.close();
                rmSync(directory, { recursive: true, force: true });
            });
            worker.saveMembership({
                backendId: store.backendId,
                url,
                machineId: paired.machine.id,
                token: paired.credential.token,
                ca: null,
            });
            worker.link('prj_site', store.backendId, space.id);
            const { db } = h.store;
            const noon = (date: string) => Date.parse(`${date}T12:00:00Z`);
            recordUsage(db, {
                projectId: 'prj_site',
                at: noon('2026-08-01'),
                messages: 1,
                pullRequests: 2,
                agentPullRequests: 1,
            });
            recordUsage(db, { projectId: 'prj_own', at: noon('2026-08-02'), messages: 2 });
            recordUsage(db, { projectId: 'prj_other', at: noon('2026-12-30'), messages: 3 });

            const sync = new UsageSync(h.store, worker);
            await sync.sync();
            const [source] = (await usage()).sources;
            expect(source).toMatchObject(usageSource(db));
            expect(source!.counts).toEqual([
                { period: '2026-08-01', spaceId: space.id, messages: 1, pullRequests: 2, agentPullRequests: 1 },
                { period: '2026-08-02', messages: 2 },
                { period: '2026-12-30', messages: 3 },
            ]);
            expect(source!.spaceNames).toEqual({ [space.id]: 'Website' });

            const requests = spyOn(globalThis, 'fetch');
            try {
                await sync.sync();
                expect(requests.mock.calls.map(([, init]) => init?.method)).toEqual(['GET']);

                requests.mockClear();
                foldUsage(db, noon('2026-12-30'));
                await sync.sync();
                const [, put] = requests.mock.calls;
                const { periods } = JSON.parse(String(put![1]!.body)) as { periods: { period: string }[] };
                expect(periods.map(({ period }) => period)).toEqual(['2026-08']);
            } finally {
                requests.mockRestore();
            }
            const [folded] = (await usage()).sources;
            expect(folded!.counts).toEqual([
                { period: '2026-08', messages: 2 },
                { period: '2026-08', spaceId: space.id, messages: 1, pullRequests: 2, agentPullRequests: 1 },
                { period: '2026-12-30', messages: 3 },
            ]);
        });

        test('falls back to legacy counts when an older backend refuses pull request fields', async () => {
            const h = await startHarness();
            cleanup.push(() => h.stop());
            const directory = mkdtempSync(join(tmpdir(), 'clowdy-usage-legacy-worker-'));
            const worker = new WorkerStore(directory);
            cleanup.push(() => {
                worker.close();
                rmSync(directory, { recursive: true, force: true });
            });
            const sent: UsageRecord[][] = [];
            const storedDigests: Record<string, string> = {};
            const legacyServer = Bun.serve({
                port: 0,
                async fetch(req) {
                    if (req.method === 'GET') {
                        return Response.json({ enabled: true, periods: storedDigests });
                    }
                    const body = (await req.json()) as {
                        periods: { period: string; digest: string; records: UsageRecord[] }[];
                    };
                    const hasPr = body.periods.some(({ records }) =>
                        records.some(r => 'pullRequests' in r || 'agentPullRequests' in r)
                    );
                    if (hasPr) return Response.json({ error: 'invalid', message: 'Unrecognized key' }, { status: 400 });
                    for (const p of body.periods) {
                        storedDigests[p.period] = p.digest;
                        sent.push(p.records);
                    }
                    return Response.json({ enabled: true });
                },
            });
            cleanup.push(() => legacyServer.stop(true));
            worker.saveMembership({
                backendId: 'legacy-backend',
                url: `http://127.0.0.1:${legacyServer.port}`,
                machineId: 'm_legacy',
                token: 'tok',
                ca: null,
            });
            const { db } = h.store;
            const noon = (date: string) => Date.parse(`${date}T12:00:00Z`);
            recordUsage(db, { projectId: 'prj_a', at: noon('2026-12-29'), messages: 4, pullRequests: 1 });
            recordUsage(db, { projectId: 'prj_a', at: noon('2026-12-30'), pullRequests: 1, agentPullRequests: 1 });

            const sync = new UsageSync(h.store, worker);
            await sync.sync();
            expect(sent).toEqual([[{ messages: 4 }]]);
            await sync.sync();
            expect(sent).toEqual([[{ messages: 4 }]]);
        });
    });
}

test('a model is named only when its name says nothing of a person or a place', () => {
    for (const name of [
        'claude-opus-5-6[1m]',
        'gpt-6.2-sol',
        'openrouter/anthropic/claude-opus-5.6:beta',
        'us.anthropic.claude-opus-5-6-v1:0',
        'claude-opus-5-6@20261001',
        'hf.co/unsloth/llama:Q4_K_M',
    ])
        expect(isUsageName(name), name).toBe(true);
    for (const name of [
        '/Users/ada/model',
        'Users/ada/secret/model',
        'models/llama.gguf',
        'C:/Users/ada/model',
        'file:///ada/model',
        'localhost:8080/v1',
        'box.lan:8080/model',
        'ada@corp.com',
        'arn:aws:bedrock:us-east-1:123456789012:inference-profile/x',
    ])
        expect(isUsageName(name), name).toBe(false);
});

test('what leaves the device names no local Space and no path', () => {
    const none = {
        inputTokens: 0,
        cacheInputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        chats: 0,
        threads: 0,
        messages: 0,
        runs: 0,
        worktrees: 0,
        pullRequests: 0,
        agentPullRequests: 0,
    };
    const [day] = usagePeriods(
        [
            { ...none, period: '2026-12-30', projectId: 'prj_a', messages: 1 },
            { ...none, period: '2026-12-30', projectId: 'prj_b', messages: 2 },
            {
                ...none,
                period: '2026-12-30',
                projectId: 'prj_a',
                engine: 'pi',
                model: '/Users/ada/models/secret.gguf',
                inputTokens: 9.4,
            },
        ],
        new Map()
    );
    expect(day!.records).toEqual([{ messages: 3 }, { engine: 'pi', inputTokens: 9 }]);
});
