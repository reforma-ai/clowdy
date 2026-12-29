import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQL } from 'bun';

import { PostgresBackendDatabase } from '../src/backend/database';
import { BackendAccountLimits } from '../src/backend/http/accountLimits';
import { BackendIdempotency } from '../src/backend/idempotency';
import { readBackendLimits } from '../src/backend/limitOptions';
import { BackendMachines } from '../src/backend/machines';
import { migratePostgres } from '../src/backend/postgres/schema';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { BackendTasks } from '../src/backend/tasks';
import { interactiveClient } from './backend-interactive-helper';

import type { BackendRequestLimits } from '../src/backend/http/accountLimits';
import type { BackendStoreLimits } from '../src/backend/store';

// PostgreSQL runs too when CLOWDY_TEST_POSTGRES_URL names a disposable local server; each case gets a scratch database.
const postgresUrl = process.env.CLOWDY_TEST_POSTGRES_URL;
if (postgresUrl && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(postgresUrl).hostname))
    throw new Error('Limit tests on PostgreSQL require a disposable local database');

type Dialect = 'sqlite' | 'postgres';
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    setSystemTime();
    for (const close of cleanup.splice(0).reverse()) await close();
});

async function open(dialect: Dialect, directory: string, limits: BackendStoreLimits): Promise<BackendStore> {
    if (dialect === 'sqlite') return await BackendStore.openSqlite(directory, limits);
    const administrator = new SQL({ url: postgresUrl!, max: 1 });
    const name = `clowdy_limits_${crypto.randomUUID().replaceAll('-', '')}`;
    await administrator.unsafe(`CREATE DATABASE "${name}" TEMPLATE template0`);
    cleanup.push(async () => {
        await administrator.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`);
        await administrator.close();
    });
    const destination = new URL(postgresUrl!);
    destination.pathname = name;
    const migration = new SQL({ url: destination.href, bigint: true, max: 1 });
    await migratePostgres(migration);
    await migration.close();
    return await BackendStore.open(new PostgresBackendDatabase(destination.href), { directory, ...limits });
}

async function fixture(dialect: Dialect, limits: BackendStoreLimits, requestLimits?: BackendRequestLimits) {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-backend-limits-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = await open(dialect, directory, limits);
    cleanup.push(async () => await store.close());
    const { admin, client: alice, user } = (await store.db.write(tx => store.bootstrap(tx)))!;
    const server = startBackend(store, { ...(requestLimits && { requestLimits }) });
    cleanup.push(() => server.stop(true));
    const url = `http://127.0.0.1:${server.port}`;
    const call = async (
        token: string,
        method: string,
        path: string,
        body?: unknown,
        headers: Record<string, string> = {}
    ) => {
        const response = await fetch(`${url}/v1/${path}`, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                ...(body !== undefined && { 'content-type': 'application/json' }),
                ...headers,
            },
            body:
                body === undefined ? undefined : body instanceof Uint8Array ? (body as BodyInit) : JSON.stringify(body),
        });
        return { status: response.status, headers: response.headers, body: (await response.json()) as any };
    };
    const eve = await store.db.write(tx => store.createUser(tx, admin.principal, 'Eve'));
    const { team, other, space } = await store.db.write(async tx => {
        const team = await store.createTeam(tx, admin.principal, 'Engineering');
        const other = await store.createTeam(tx, admin.principal, 'Elsewhere');
        await store.setMembership(tx, admin.principal, team.id, user.id, 'admin');
        await store.setMembership(tx, admin.principal, other.id, user.id, 'admin');
        return { team, other, space: await store.createSpace(tx, alice.principal, team.id, 'Main') };
    });
    const machines = new BackendMachines(store);
    const pair = () =>
        store.db.write(async tx =>
            machines.pair(tx, {
                code: (await machines.createPairing(tx, alice.principal)).code,
                machineKey: crypto.randomUUID(),
                name: 'Laptop',
                platform: 'linux',
                arch: 'x64',
            })
        );
    return { store, url, call, admin, alice, user, eve, team, other, space, machines, pair };
}

const TEXT_LIMIT = 100_000;
/** After a change made past the API the size has to be measured again. */
const forgetSizes = (store: BackendStore) =>
    (store.textQuota as unknown as { known: Map<string, unknown> }).known.clear();
const FULL = 'This organization has no space left for tasks and comments. Delete old ones to add more.';

describe.each<Dialect>(postgresUrl ? ['sqlite', 'postgres'] : ['sqlite'])('limits on %s', dialect => {
    // Break: let an Organization grow without a bound, stop its edits at once, or keep it full after a deletion.
    test('a full Organization takes nothing new, still edits a little, and goes on after a deletion', async () => {
        const { store, call, alice, eve, space } = await fixture(dialect, { textLimitBytes: TEXT_LIMIT });
        const path = `spaces/${space.id}`;
        const big = (
            await call(alice.token, 'POST', `${path}/tasks`, { title: 'Big', description: 'я'.repeat(40_000) })
        ).body;
        const small = (await call(alice.token, 'POST', `${path}/tasks`, { title: 'Small' })).body;
        const usage = async () => (await call(alice.token, 'GET', `${path}/task-attachment-usage`)).body;
        expect(await usage()).toMatchObject({ usedBytes: 0, limitBytes: null, text: { limitBytes: TEXT_LIMIT } });
        // Bytes, not characters.
        expect((await usage()).text.usedBytes).toBeGreaterThan(80_000);

        for (const [route, body] of [
            ['tasks', { title: 'More', description: 'x'.repeat(20_000) }],
            [`tasks/${small.id}/comments`, { body: 'x'.repeat(20_000) }],
            ['memory', { name: 'note', description: 'Note', type: 'project', body: 'x'.repeat(19_990) }],
        ] as const) {
            const refused = await call(alice.token, 'POST', `${path}/${route}`, body);
            expect([refused.status, refused.body.error, refused.body.message]).toEqual([413, 'too_large', FULL]);
        }
        // A refused write left nothing behind.
        const detail = await call(alice.token, 'GET', `${path}/tasks/${small.id}`);
        expect(detail.body.comments).toEqual([]);
        // An outsider hears about the Space, not about its Organization.
        expect((await call(eve.credential.token, 'POST', `${path}/tasks`, { title: 'x' })).status).toBe(403);

        // Edits have a tenth more.
        const edit = (description: string) => call(alice.token, 'PATCH', `${path}/tasks/${small.id}`, { description });
        expect((await edit('x'.repeat(20_000))).status).toBe(200);
        expect((await call(alice.token, 'POST', `${path}/tasks`, { title: 'One more' })).status).toBe(413);
        expect((await call(alice.token, 'PATCH', `${path}/tasks/${small.id}`, { status: 'done' })).status).toBe(200);
        expect((await edit('x'.repeat(60_000))).status).toBe(413);

        // As after a slow measurement: the next one is far off, and only a deletion brings it forward.
        const { known } = store.textQuota as unknown as { known: Map<string, { nextMeasureAt: number }> };
        for (const size of known.values()) size.nextMeasureAt = Number.POSITIVE_INFINITY;
        expect((await call(alice.token, 'POST', `${path}/tasks`, { title: 'One more' })).status).toBe(413);
        expect((await call(alice.token, 'DELETE', `${path}/tasks/${big.id}`)).status).toBe(200);
        expect((await call(alice.token, 'POST', `${path}/tasks`, { title: 'One more' })).status).toBe(200);
        expect((await usage()).text.usedBytes).toBeLessThan(30_000);
    });

    // Break: store the answers of repeated requests for free, or refuse to repeat one that was already made.
    test('stored answers count, and a repeated request gets its answer in a full Organization', async () => {
        const { call, alice, space } = await fixture(dialect, { textLimitBytes: TEXT_LIMIT });
        const path = `spaces/${space.id}`;
        const first = { title: 'Big', description: 'x'.repeat(20_000) };
        const key = (value: string) => ({ 'idempotency-key': value });
        const made = await call(alice.token, 'POST', `${path}/tasks`, first, key('first'));
        expect(made.status).toBe(200);
        // Each small change stores the whole task again.
        const statuses: number[] = [];
        for (let i = 0; i < 6; i++)
            statuses.push(
                (
                    await call(
                        alice.token,
                        'PATCH',
                        `${path}/tasks/${made.body.id}`,
                        { priority: i % 2 ? 'low' : 'high' },
                        key(`edit-${i}`)
                    )
                ).status
            );
        expect(statuses.slice(0, 3)).toEqual([200, 200, 200]);
        expect(statuses.at(-1)).toBe(413);
        const again = await call(alice.token, 'POST', `${path}/tasks`, first, key('first'));
        expect([again.status, again.body.id]).toEqual([200, made.body.id]);
    });

    // Break: carry text into another Organization past its limit by moving a Space, importing, or adding icons and Spaces.
    test('moves, imports, icons and new Spaces are charged to the Organization that gets them', async () => {
        const { call, alice, space, other } = await fixture(dialect, { textLimitBytes: TEXT_LIMIT });
        const fill = (spaceId: string) =>
            call(alice.token, 'POST', `spaces/${spaceId}/tasks`, { title: 'Big', description: 'x'.repeat(70_000) });
        expect((await fill(space.id)).status).toBe(200);
        const second = (await call(alice.token, 'POST', 'spaces', { teamId: other.id, name: 'Second' })).body;
        expect((await fill(second.id)).status).toBe(200);

        const moved = await call(alice.token, 'PATCH', `spaces/${space.id}`, { teamId: other.id });
        expect([moved.status, moved.body.message]).toEqual([413, FULL]);
        expect((await call(alice.token, 'GET', `spaces/${space.id}`)).body.teamId).toBe(space.teamId);
        const task = {
            id: 'tsk_imported',
            number: 90,
            title: 'Imported',
            description: 'x'.repeat(50_000),
            statusId: 'sts',
            createdAt: 1,
            updatedAt: 1,
            labelIds: [],
        };
        const load = {
            mode: 'merge',
            prefix: 'IMP',
            statuses: [{ id: 'sts', name: 'Todo', category: 'todo', position: 0 }],
            tasks: [task],
        };
        expect((await call(alice.token, 'POST', `spaces/${second.id}/import`, load)).status).toBe(413);
        expect((await call(alice.token, 'GET', `spaces/${second.id}/tasks/tsk_imported`)).status).toBe(404);
        const icon = new Uint8Array(40_000);
        icon.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        expect(
            (await call(alice.token, 'PUT', `spaces/${second.id}/icon`, icon, { 'content-type': 'image/png' })).status
        ).toBe(413);

        // The other Organization goes on once there is room.
        const [big] = (await call(alice.token, 'GET', `spaces/${second.id}/tasks`)).body.tasks;
        expect((await call(alice.token, 'DELETE', `spaces/${second.id}/tasks/${big.id}`)).status).toBe(200);
        expect((await call(alice.token, 'PATCH', `spaces/${space.id}`, { teamId: other.id })).status).toBe(200);
    });

    // Break: refuse in a full Organization what stores nothing or makes room, or measure again for a move that moves nothing.
    test('a full Organization still links its Spaces, archives, and changes how long it keeps tasks', async () => {
        const { store, call, alice, space, team } = await fixture(dialect, { textLimitBytes: TEXT_LIMIT });
        const path = `spaces/${space.id}`;
        const source = { teamId: team.id, name: 'Copied', sourceBackendId: 'bkd_local', sourceSpaceId: 'spc_local' };
        const copied = await call(alice.token, 'POST', 'spaces/transfer', source);
        expect(copied.status).toBe(200);
        const task = (
            await call(alice.token, 'POST', `${path}/tasks`, { title: 'Big', description: 'x'.repeat(90_000) })
        ).body;
        expect((await call(alice.token, 'PATCH', `${path}/tasks/${task.id}`, { status: 'done' })).status).toBe(200);
        await store.db.write(tx =>
            tx.execute('UPDATE tasks SET description=$1 WHERE id=$2', ['x'.repeat(150_000), task.id])
        );
        forgetSizes(store);
        expect((await call(alice.token, 'POST', 'spaces', { teamId: team.id, name: 'New' })).status).toBe(413);
        expect((await call(alice.token, 'PATCH', `${path}/tasks/${task.id}`, { title: 'Bigger' })).status).toBe(413);

        const again = await call(alice.token, 'POST', 'spaces/transfer', source);
        expect([again.status, again.body.id]).toEqual([200, copied.body.id]);
        const retention = { archiveAfterDays: 30, deleteAfterDays: 'never' };
        const { revision } = (await call(alice.token, 'GET', `${path}/task-retention`)).body;
        expect((await call(alice.token, 'PUT', `${path}/task-retention`, { ...retention, revision })).status).toBe(200);
        expect((await call(alice.token, 'POST', `${path}/tasks/${task.id}/archive`, {})).status).toBe(200);

        let measured = 0;
        const quota = store.textQuota as unknown as { measure: (...args: unknown[]) => Promise<number> };
        const measure = quota.measure.bind(quota);
        quota.measure = (...args) => {
            measured++;
            return measure(...args);
        };
        await store.db.write(tx => tx.execute("UPDATE tasks SET description='' WHERE id=$1", [task.id]));
        await call(alice.token, 'PATCH', path, { name: 'Renamed' });
        measured = 0;
        for (let i = 0; i < 3; i++)
            expect((await call(alice.token, 'PATCH', path, { teamId: team.id })).status).toBe(200);
        expect(measured).toBe(0);
    });

    // Break: count an import only by its titles, or keep answers that fill an Organization until they expire.
    test('an import hides no text, and old stored answers make room when an Organization is full', async () => {
        const { store, call, alice, space, user } = await fixture(dialect, { textLimitBytes: TEXT_LIMIT });
        const path = `spaces/${space.id}`;
        const task = {
            id: 'tsk_one',
            number: 1,
            title: 'One',
            description: '',
            statusId: 'sts',
            createdAt: 1,
            updatedAt: 1,
            labelIds: [],
        };
        const load = {
            prefix: 'IMP',
            nextNumber: 2,
            statuses: [{ id: 'sts', name: 'Todo', category: 'todo', position: 0 }],
            labels: [{ id: 'lbl', name: 'Bug', color: 'red' }],
            tasks: [task],
        };
        const long = 'x'.repeat(5000);
        for (const hidden of [
            { labels: [{ ...load.labels[0], color: long }] },
            { statuses: [{ ...load.statuses[0], name: long }] },
            { tasks: [{ ...task, id: long }] },
            { localChats: [{ taskId: 'tsk_one', machineId: 'm', localChatId: long, createdAt: 1, updatedAt: 1 }] },
        ])
            expect((await call(alice.token, 'POST', `${path}/import`, { ...load, ...hidden })).status).toBe(400);
        expect((await call(alice.token, 'POST', `${path}/import`, load)).status).toBe(200);

        const answer = (key: string, createdAt: number) =>
            store.db.write(tx =>
                tx.execute(
                    `INSERT INTO idempotency_keys (scope,"principalKey",key,route,"requestHash",response,"createdAt","expiresAt")
                    VALUES ($1,$2,$3,'r','h',$4,$5,$6)`,
                    [`space:${space.id}`, user.id, key, 'x'.repeat(60_000), createdAt, Date.now() + 1e8]
                )
            );
        await answer('old', Date.now() - 2 * 60 * 60_000);
        await answer('recent', Date.now());
        forgetSizes(store);
        expect((await call(alice.token, 'POST', `${path}/tasks`, { title: 'Two' })).status).toBe(200);
        await answer('recent-too', Date.now());
        forgetSizes(store);
        expect((await call(alice.token, 'POST', `${path}/tasks`, { title: 'Three' })).status).toBe(413);
    });

    // Break: hold up a machine's other messages, or close its connection, when it reports its chats too often.
    test('a machine that reports its chats too often stays connected and gets them all written', async () => {
        const { store, url, space, pair } = await fixture(dialect, {}, { readsPerMinute: null, writesPerMinute: 5 });
        const { credential, machine } = await pair();
        const socket = new WebSocket(`${url.replace('http', 'ws')}/v1/worker/connect`, {
            headers: { authorization: `Bearer ${credential.token}`, 'x-clowdy-backend-protocol': '1' },
        } as never);
        cleanup.push(() => socket.close());
        let closed = 0;
        const acknowledged = new Set<string>();
        const welcome = Promise.withResolvers<void>();
        socket.onclose = event => {
            closed = event.code;
        };
        socket.onmessage = event => {
            const message = JSON.parse(String(event.data));
            if (message.type === 'welcome') welcome.resolve();
            if (message.type === 'chat-activity-ack') acknowledged.add(message.id);
        };
        await new Promise(resolve => {
            socket.onopen = resolve;
        });
        socket.send(
            JSON.stringify({
                type: 'hello',
                platform: 'linux',
                arch: 'x64',
                capabilities: { version: '1.0.0', ops: [] },
            })
        );
        await welcome.promise;
        for (let i = 0; i < 100; i++) {
            const entry = { id: `cht_${i % 50}`, spaceId: space.id, createdAt: 1, updatedAt: i, runStatus: 'running' };
            socket.send(JSON.stringify({ type: 'chat-activity', id: `a${i}`, entries: [entry] }));
            await Bun.sleep(5);
        }
        const until = Date.now() + 5000;
        const written = () =>
            store.db.read(tx =>
                tx.all<{ updatedAt: number | bigint }>('SELECT "updatedAt" FROM machine_chats WHERE "machineId"=$1', [
                    machine.id,
                ])
            );
        while (Date.now() < until && (await written()).filter(row => Number(row.updatedAt) >= 50).length < 50)
            await Bun.sleep(50);
        expect((await written()).map(row => Number(row.updatedAt)).toSorted((a, b) => a - b)).toEqual(
            Array.from({ length: 50 }, (_, i) => i + 50)
        );
        expect([closed, acknowledged.size]).toEqual([0, 100]);

        // A deletion past the limit is written before it is acknowledged, and what waits has a bound.
        const report = (id: string, entries: object[]) =>
            socket.send(JSON.stringify({ type: 'chat-activity', id, entries }));
        const chat = (id: string, more = {}) => ({ id, spaceId: space.id, createdAt: 1, updatedAt: 200, ...more });
        report('gone', [chat('cht_0'), chat('cht_0', { deleted: true })]);
        while (Date.now() < until + 5000 && !acknowledged.has('gone')) await Bun.sleep(20);
        expect(await written()).toHaveLength(49);
        for (let i = 0; i < 40 && !closed; i++) {
            report(
                `big${i}`,
                Array.from({ length: 50 }, (_, n) =>
                    chat(`big_${i}_${n}`, {
                        taskIds: Array.from({ length: 500 }, (_, t) => `tsk_${t}`.padEnd(36, 'x')),
                        junk: 'x'.repeat(100),
                    })
                )
            );
            await Bun.sleep(5);
        }
        while (Date.now() < until + 8000 && !closed) await Bun.sleep(20);
        expect(closed).toBe(1013);
    });

    // Break: count windows or machines of one account apart, or let one account use up what another has.
    test('one account has one allowance over HTTP, its socket and its machines', async () => {
        const { call, url, alice, eve, admin, space, pair } = await fixture(
            dialect,
            {},
            { readsPerMinute: 10, writesPerMinute: 6 }
        );
        const { credential } = await pair();
        const path = `spaces/${space.id}`;
        const create = (token: string) => call(token, 'POST', `${path}/tasks`, { title: 'Task' });
        const socket = await interactiveClient(url, alice.token);
        cleanup.push(() => socket.socket.close());
        expect((await create(alice.token)).status).toBe(200);
        expect((await create(alice.token)).status).toBe(200);
        for (let i = 0; i < 2; i++)
            expect(await socket.request('POST', `/v1/${path}/tasks`, { title: 'Task' })).toMatchObject({ status: 200 });
        const named = { 'x-clowdy-chat': 'chat', 'x-clowdy-run': 'run' };
        for (let i = 0; i < 2; i++) await call(credential.token, 'POST', `${path}/tasks`, { title: 'Task' }, named);

        for (const token of [alice.token, credential.token]) {
            const limited = await call(token, 'POST', `${path}/tasks`, { title: 'Task' }, named);
            expect([limited.status, limited.body.error, limited.headers.get('retry-after')]).toEqual([
                429,
                'rate_limited',
                '60',
            ]);
        }
        expect(await socket.request('POST', `/v1/${path}/tasks`, { title: 'Task' })).toMatchObject({
            status: 429,
            body: { error: 'rate_limited', message: 'Too many requests. Try again in a minute.' },
        });
        // Reads have their own allowance, and so has everyone else.
        expect((await call(alice.token, 'GET', 'identity')).status).toBe(200);
        expect((await create(eve.credential.token)).status).toBe(403);
        for (let i = 0; i < 15; i++) expect((await call(admin.token, 'GET', 'users')).status).toBe(200);
        setSystemTime(new Date(Date.now() + 61_000));
        expect((await create(alice.token)).status).toBe(200);
    });

    // Break: let one account pair any number of machines, count removed ones, or lock out a machine that pairs again.
    test('an account has a limited number of machines, and removing one makes room', async () => {
        const { store, call, alice, eve, machines } = await fixture(dialect, { machineLimit: 2 });
        const pair = async (token: string, machineKey: string) =>
            call(token, 'POST', 'pair', {
                code: (await call(token, 'POST', 'pairings', {})).body.code,
                machineKey,
                name: machineKey,
                platform: 'linux',
                arch: 'x64',
            });
        const first = await pair(alice.token, 'first');
        expect([first.status, (await pair(alice.token, 'second')).status]).toEqual([200, 200]);
        const refused = await pair(alice.token, 'third');
        expect([refused.status, refused.body]).toEqual([
            409,
            {
                error: 'conflict',
                message:
                    'This account has reached its limit of 2 devices. Remove one you no longer use to add another.',
                messageDescriptor: { key: 'daemon_device_limit', values: { limit: 2 } },
            },
        ]);
        // The same machine again is no new one, and other accounts have their own limit.
        const again = await pair(alice.token, 'first');
        expect([again.status, again.body.machine.id]).toEqual([200, first.body.machine.id]);
        expect((await pair(eve.credential.token, 'eve')).status).toBe(200);

        await store.db.write(tx => machines.revoke(tx, alice.principal, first.body.machine.id));
        expect((await pair(alice.token, 'third')).status).toBe(200);
        // A removed machine that comes back takes a place again.
        expect((await pair(alice.token, 'first')).status).toBe(409);
    });

    // Break: keep every answer of personal notes, every finished machine request or every chat a machine reports.
    test('answers of personal notes, machine requests and registered chats are bounded', async () => {
        const { store, alice, user, space, machines, pair } = await fixture(dialect, {});
        const { machine } = await pair();
        const count = async (table: string) =>
            Number(
                (await store.db.read(tx => tx.one<{ n: number | bigint }>(`SELECT count(*) AS n FROM ${table}`)))!.n
            );
        const idempotency = new BackendIdempotency();
        const start = Date.now();
        await store.db.write(async tx => {
            for (let i = 0; i < 230; i++) {
                setSystemTime(new Date(start + i));
                await idempotency.run(tx, {
                    scope: `personal:${user.id}`,
                    actor: alice.principal,
                    key: `key-${i}`,
                    route: 'POST /v1/memory',
                    payload: { i },
                    work: async () => ({ i }),
                });
            }
        });
        setSystemTime();
        expect(await count('idempotency_keys')).toBe(200);

        const ask = (id: string) =>
            store.db.write(tx =>
                machines.createRequest(tx, alice.principal, machine.id, {
                    requestId: id,
                    op: 'machine.ping',
                    payload: {},
                })
            );
        await store.db.write(tx =>
            tx.execute('UPDATE machines SET capabilities=$1 WHERE id=$2', [
                JSON.stringify({ ops: ['machine.ping'] }),
                machine.id,
            ])
        );
        for (let i = 0; i < 100; i++) await ask(`first-${i}`);
        await expect(ask('one-too-many')).rejects.toThrow('The machine has too many waiting requests');
        await store.db.write(tx => tx.execute("UPDATE machine_requests SET state='completed'"));
        for (let i = 0; i < 50; i++) await ask(`second-${i}`);
        await store.db.write(tx => tx.execute("UPDATE machine_requests SET state='completed'"));
        await ask('last');
        expect(await count('machine_requests')).toBe(101);
        // The newest ones stay.
        expect((await ask('second-49')).state).toBe('completed');

        await store.db.write(tx =>
            tx.execute(
                `INSERT INTO machine_chats (id,"spaceId","machineId","projectId","ownerUserId","createdAt","updatedAt")
                WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<49999)
                SELECT 'made_' || i, $1, $2, '', $3, 0, 0 FROM n`,
                [space.id, machine.id, user.id]
            )
        );
        const tasks = new BackendTasks(store, machines);
        const entry = (id: string) => ({ id, spaceId: space.id, createdAt: 1, updatedAt: 1 }) as never;
        await store.db.write(tx =>
            tasks.upsertMachineChats(tx, machine.id, [entry('chat_a'), entry('chat_b'), entry('made_1')])
        );
        expect(await count('machine_chats')).toBe(50_000);

        // Requests that ran out on a machine that is off make room, and what finished last stays longest.
        await store.db.write(tx => tx.execute('DELETE FROM machine_requests'));
        for (let i = 0; i < 100; i++) await ask(`off-${i}`);
        await store.db.write(tx => tx.execute('UPDATE machine_requests SET "expiresAt"=1'));
        expect((await ask('after')).state).toBe('pending');
        await store.db.write(tx =>
            tx.execute(
                "UPDATE machine_requests SET state='completed', \"updatedAt\"=CASE id WHEN 'off-0' THEN 9 ELSE 1 END"
            )
        );
        await ask('next');
        expect((await ask('off-0')).state).toBe('completed');

        // Another machine of the account, even in place of a removed one, does not start over.
        await store.db.write(tx => machines.revoke(tx, alice.principal, machine.id));
        const { machine: replacement } = await pair();
        await store.db.write(tx => tasks.upsertMachineChats(tx, replacement.id, [entry('chat_c')]));
        expect(await count('machine_chats')).toBe(50_000);
        await store.db.write(tx => tx.execute("DELETE FROM machine_chats WHERE id='made_2'"));
        await store.db.write(tx => tasks.upsertMachineChats(tx, replacement.id, [entry('chat_c')]));
        expect(await count('machine_chats')).toBe(50_000);
    }, 30_000);
});

test('a machine that sends too much is slowed down, and long messages weigh more', () => {
    const limits = new BackendAccountLimits({ readsPerMinute: null, writesPerMinute: 12 });
    expect([limits.worker('a', 500), limits.worker('a', 100), limits.worker('a', 1)]).toEqual([true, true, false]);
    // Its other messages, and other machines, have allowances of their own.
    for (let i = 0; i < 12; i++) expect(limits.worker('a')).toBe(true);
    expect([limits.worker('a'), limits.worker('b')]).toEqual([false, true]);
    expect(new BackendAccountLimits().worker('a', 100_000)).toBe(true);
    // An import weighs as much as many writes, and still passes on a small limit.
    limits.user('alice', 'POST', '/v1/spaces/one/import');
    expect(() => limits.user('alice', 'POST', '/v1/spaces/one/tasks')).toThrow('Too many requests');
});

test('limits are on for a public cloud, off elsewhere, and set by the environment', () => {
    const cloud = {
        textLimitBytes: 256 * 1024 ** 2,
        machineLimit: 5,
        requestLimits: { readsPerMinute: 1200, writesPerMinute: 300 },
    };
    const off = {
        textLimitBytes: null,
        machineLimit: null,
        requestLimits: { readsPerMinute: null, writesPerMinute: null },
    };
    expect(readBackendLimits({}, true)).toEqual(cloud);
    expect(readBackendLimits({}, false)).toEqual(off);
    const env = {
        CLOWDY_BACKEND_TEXT_QUOTA_BYTES: '0',
        CLOWDY_BACKEND_READS_PER_MINUTE: '0',
        CLOWDY_BACKEND_WRITES_PER_MINUTE: '5',
        CLOWDY_BACKEND_MACHINES_PER_ACCOUNT: '9',
    };
    for (const publicCloud of [true, false])
        expect(readBackendLimits(env, publicCloud)).toEqual({
            textLimitBytes: null,
            machineLimit: 9,
            requestLimits: { readsPerMinute: null, writesPerMinute: 5 },
        });
    expect(() => readBackendLimits({ CLOWDY_BACKEND_WRITES_PER_MINUTE: '-1' }, true)).toThrow(
        'CLOWDY_BACKEND_WRITES_PER_MINUTE must be a nonnegative integer'
    );
});

test('the journal says once a window which routes used an allowance up, without ids', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    cleanup.push(() => warn.mockRestore());
    const limits = new BackendAccountLimits({ readsPerMinute: 3, writesPerMinute: null });
    const read = (path: string) => limits.user('alice', 'GET', path);
    setSystemTime(1_000_000);
    read('/v1/spaces/8f14e45f-ceea-467f-a0e6-b2f3a1c9d7e4/tasks/CLO-12');
    read('/v1/identity');
    read('/v1/spaces/acme-layoffs/tasks/john-smith');
    for (let i = 0; i < 3; i++) expect(() => read('/v1/identity')).toThrow('Too many requests');
    expect(warn.mock.calls).toEqual([
        ['Account alice used up its 3 reads a minute: GET /v1/spaces/:id/tasks/:id 2, GET /v1/identity 1'],
    ]);

    setSystemTime(1_060_000);
    for (let i = 0; i < 3; i++) read('/v1/identity');
    expect(() => read('/v1/identity')).toThrow('Too many requests');
    expect(warn).toHaveBeenCalledTimes(2);
});
