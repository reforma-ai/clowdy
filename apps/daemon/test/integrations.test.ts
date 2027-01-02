import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_INTEGRATION_EVENT_BYTES, MAX_INTEGRATION_EVENTS_PER_MINUTE } from '@clowdy/protocol';
import { SQL } from 'bun';

import { PostgresBackendDatabase } from '../src/backend/database';
import { BackendIntegrations, connectionById } from '../src/backend/integrations/connections';
import { IntegrationEvents, MAX_REFUSED_PER_SENDER } from '../src/backend/integrations/events';
import { importSqliteSnapshot } from '../src/backend/postgres/importSqlite';
import { BackendSecretBox } from '../src/backend/secretBox';
import { BackendStore } from '../src/backend/store';
import { DAY, DIALECTS, HOUR, MINUTE } from './automation-store-fixture';
import { cleanup, closeFixtures } from './backend-workspace-fixture';
import { courierModule, SECRET, withCourier } from './test-integration';

import type { IntegrationsList } from '@clowdy/protocol';

afterEach(closeFixtures);

describe.each(DIALECTS)('connected services on %s', dialect => {
    test('an administrator connects, checks and disconnects, and everybody else only sees the name', async () => {
        const d = await withCourier(dialect);
        const { alice, bob, carol, dan } = d.people;
        const address = `http://127.0.0.1:${d.server.port}/v1/integrations/${d.connection.id}/events`;
        expect(d.connection).toMatchObject({
            service: 'courier',
            name: 'North depot',
            account: 'North depot',
            address,
        });
        expect(d.courier.addresses).toEqual([address]);

        const seen = d.ok(await d.call<IntegrationsList>(bob.credential.token, 'GET'));
        expect(seen.services.map(({ id }) => id)).toEqual(['courier']);
        expect(seen.connections).toEqual([
            { id: d.connection.id, service: 'courier', name: 'North depot', createdAt: d.clock.now },
        ]);
        expect((await d.call(carol.credential.token, 'GET')).status).toBe(403);

        const give = { service: 'courier', name: 'Mine', fields: { token: 'x' } };
        const agent = { 'x-clowdy-chat': 'cht_agent', 'x-clowdy-chat-rights': 'full' };
        for (const [token, headers] of [
            [bob.credential.token, {}],
            [carol.credential.token, {}],
            [d.laptop.token, agent],
        ] as const) {
            expect((await d.call(token, 'POST', '', give, headers)).status).toBe(403);
            expect((await d.call(token, 'POST', `/${d.connection.id}/check`, {}, headers)).status).toBe(403);
            expect(
                (await d.call(token, 'GET', `/${d.connection.id}/find?for=people&text=a`, undefined, headers)).status
            ).toBe(403);
            expect((await d.call(token, 'DELETE', `/${d.connection.id}`, undefined, headers)).status).toBe(403);
        }
        expect((await d.call(d.laptop.token, 'GET', '', undefined, agent)).status).toBe(403);
        expect(d.courier.addresses).toHaveLength(1);

        const check = () => d.call(dan.credential.token, 'POST', `/${d.connection.id}/check`, {});
        expect((await check()).body).toEqual({ ok: true });
        d.courier.isWorking = false;
        expect((await check()).body).toEqual({ ok: false, message: 'The token was revoked' });
        d.courier.isWorking = true;
        const find = (what: string) => d.call(alice.token, 'GET', `/${d.connection.id}/find?for=${what}&text=an`);
        expect((await find('people')).body).toEqual({ found: [{ id: 'ann', name: 'Ann (an)' }] });
        expect((await find('message.room')).body).toEqual({ found: [{ id: 'r1', name: 'Loading bay' }] });
        expect((await find('parcel.label')).status).toBe(400);

        expect((await d.call(alice.token, 'DELETE', `/${d.connection.id}`)).body).toEqual({
            id: d.connection.id,
            told: true,
        });
        expect(d.courier.disconnected).toEqual([SECRET]);
        expect(d.ok(await d.call<IntegrationsList>(alice.token, 'GET')).connections).toEqual([]);
        expect((await d.deliver(JSON.stringify(d.eventOf()))).status).toBe(401);
    });

    test('a service that refuses, answers nothing or has a name already leaves no connection', async () => {
        const d = await withCourier(dialect, { callMs: 50 });
        const give = (fields: Record<string, string>, name = 'Second') =>
            d.call(d.people.alice.token, 'POST', '', { service: 'courier', name, fields });
        expect(await give({ token: 'wrong' })).toMatchObject({
            status: 409,
            body: { reason: 'service_refused', message: 'The token is not valid' },
        });
        expect((await give({ token: 'loud' })).body.message).toBe('The service could not be reached');
        expect((await give({ token: 'broken' })).body.message).toBe('The service could not be reached');
        expect((await give({})).body.message).toBe('Token is missing');
        expect((await give({ token: 'x', colour: 'red' })).status).toBe(400);
        expect((await give({ token: 'x' }, 'NORTH depot')).body.reason).toBe('name_taken');
        d.courier.connect = () => new Promise(() => undefined);
        expect((await give({ token: 'x' })).body.message).toBe('The service did not answer in time');
        // The rights can go while the service answers. What was set up there is taken back.
        d.courier.connect = async () => {
            await d.store.db.write(tx =>
                tx.execute(`UPDATE memberships SET role='member' WHERE "teamId"=$1 AND "userId"=$2`, [
                    d.org.id,
                    d.user.id,
                ])
            );
        };
        expect((await give({ token: 'late' })).status).toBe(403);
        expect(d.courier.disconnected).toEqual(['late']);
        expect(await d.rows('SELECT name FROM integration_connections')).toEqual([{ name: 'North depot' }]);
    });

    test('a secret is encrypted in the database and stands in no answer, error, log or audit', async () => {
        const logs: string[] = [];
        const spies = (['error', 'warn', 'log'] as const).map(level =>
            spyOn(console, level).mockImplementation((...all) => void logs.push(all.map(String).join(' ')))
        );
        try {
            const d = await withCourier(dialect);
            const answers: unknown[] = [d.connection];
            const call = async (method: string, path = '', body?: unknown) =>
                answers.push((await d.call(d.people.alice.token, method, path, body)).body);
            await call('GET');
            d.courier.isWorking = false;
            await call('POST', `/${d.connection.id}/check`, {});
            await d.automate({ who_can_start: 'team' });
            d.courier.onTeam = async () => {
                throw new Error(`Bad answer for ${SECRET}`);
            };
            await d.send();
            answers.push(
                await d.started(),
                await d.c.ok(await d.alice('GET', `automation-runs/${(await d.started())[0]!.id}`))
            );
            answers.push(await d.deliver('not json'));
            await call('DELETE', `/${d.connection.id}`);
            expect(JSON.stringify(answers)).not.toContain(SECRET);
            expect(logs.join('\n')).not.toContain(SECRET);

            await d.connect();
            const tables = ['integration_connections', 'integration_events', 'audit_events', 'automation_runs'];
            for (const table of tables)
                expect(Bun.inspect(await d.rows(`SELECT * FROM ${table}`))).not.toContain(SECRET);
            expect(
                (await d.rows<{ values: string }>('SELECT "values" FROM integration_connections'))[0]!.values
            ).toStartWith('enc:v1:');
        } finally {
            for (const spy of spies) spy.mockRestore();
        }
    });

    test('a forged event and an unknown connection get the same answer, and nothing is read before the signature', async () => {
        const d = await withCourier(dialect);
        await d.automate();
        const body = JSON.stringify(d.eventOf());
        const forged = await d.deliver(body, { seal: 'guess' });
        expect(forged.status).toBe(401);
        const others = [
            await d.deliver(body, { id: 'int_nobody' }),
            await d.deliver('hello:me', { seal: 'guess' }),
            await d.deliver('{', { seal: 'guess' }),
            await d.deliver(body, { headers: { 'x-courier-seal': 'zz' } }),
        ];
        for (const other of others) expect(other).toEqual(forged);
        // One byte more than what was signed.
        const response = await fetch(`http://127.0.0.1:${d.server.port}/v1/integrations/${d.connection.id}/events`, {
            method: 'POST',
            headers: { 'x-courier-seal': '00'.repeat(32) },
            body: `${body} `,
        });
        expect(response.status).toBe(401);
        // Keys that cannot be opened are the same again.
        await d.store.db.write(tx => tx.execute(`UPDATE integration_connections SET "values"='enc:v1:AAAA'`));
        expect(await d.deliver(body)).toEqual(forged);
        await d.settle();
        expect(await d.started()).toEqual([]);
        expect(await d.rows('SELECT * FROM integration_events')).toEqual([]);
    });

    test('an event counts once: by its delivery, by its body, and after a restart', async () => {
        const d = await withCourier(dialect);
        await d.automate();
        const body = JSON.stringify(d.eventOf());
        const first = await d.deliver(body, { delivery: 'one' });
        expect(first).toMatchObject({ status: 200, text: '{"ok":true}' });
        expect(await d.deliver(body, { delivery: 'one' })).toEqual(first);
        // The ID of a delivery can be something that the signature does not cover.
        expect(await d.deliver(body, { delivery: 'two' })).toEqual(first);
        expect(await d.deliver(JSON.stringify(d.eventOf({ text: 'Another' })), { delivery: 'one' })).toEqual(first);
        await d.settle();
        expect(await d.started()).toHaveLength(1);
        await d.restart();
        expect(await d.deliver(body, { delivery: 'one' })).toEqual(first);
        expect(await d.deliver(body, { delivery: 'three' })).toEqual(first);
        await d.settle();
        expect(await d.started()).toHaveLength(1);
        expect(await d.rows('SELECT event, "tryAt" FROM integration_events')).toEqual([{ event: null, tryAt: null }]);
        // It is known for far longer than an old event is taken.
        await d.pass(DAY + HOUR);
        expect(await d.rows('SELECT 1 FROM integration_events')).toEqual([]);
        expect((await d.deliver(body, { delivery: 'one' })).status).toBe(400);
    });

    test('an old event, one from the future, one too large and one that cannot be read are refused', async () => {
        const d = await withCourier(dialect);
        await d.automate();
        const at = (time: number) => d.deliver(JSON.stringify(d.eventOf({ at: time })));
        expect((await at(d.clock.now - HOUR - 1)).status).toBe(400);
        expect((await at(d.clock.now + 6 * MINUTE)).status).toBe(400);
        expect((await at(Number.NaN)).status).toBe(400);
        expect((await d.deliver('not json')).status).toBe(400);
        expect((await d.deliver(JSON.stringify(d.eventOf()), { delivery: 'x'.repeat(301) })).status).toBe(400);
        const large = ' '.repeat(MAX_INTEGRATION_EVENT_BYTES + 1);
        expect((await d.deliver(large)).status).toBe(413);
        expect((await d.deliver(large, { id: 'int_nobody' })).status).toBe(413);
        // Without a length the body is counted as it comes.
        const piece = new Uint8Array(256 * 1024);
        let sent = 0;
        const streamed = await fetch(`http://127.0.0.1:${d.server.port}/v1/integrations/${d.connection.id}/events`, {
            method: 'POST',
            body: new ReadableStream({
                pull: stream => (++sent > 6 ? stream.close() : stream.enqueue(piece)),
            }),
        });
        expect(streamed.status).toBe(413);
        expect(await d.rows('SELECT * FROM integration_events')).toEqual([]);
        // Nearly as old as it can be, and more than a request of the app may be.
        expect(
            (await d.deliver(JSON.stringify(d.eventOf({ at: d.clock.now - HOUR + 1000 })).padEnd(900_000))).status
        ).toBe(200);
    });

    test('a flood is refused, and it is that connection alone that waits', async () => {
        const d = await withCourier(dialect);
        const other = await d.connect({ name: 'South depot', fields: { token: 'south' } });
        const many = async (count: number, more: object) => {
            const counts: Record<number, number> = {};
            for (let sent = 0; sent < count; sent += 50)
                for (const { status } of await Promise.all(
                    Array.from({ length: 50 }, () => d.deliver('{"on":"nothing"}', more))
                ))
                    counts[status] = (counts[status] ?? 0) + 1;
            return counts;
        };
        // Forged ones do not use up what the service may send.
        expect(await many(200, { seal: 'guess' })).toEqual({ 401: 200 });
        expect(await many(MAX_INTEGRATION_EVENTS_PER_MINUTE + 50, {})).toEqual({
            200: MAX_INTEGRATION_EVENTS_PER_MINUTE,
            429: 50,
        });
        expect(await many(100, { id: 'int_nobody' })).toEqual({ 401: 100 });
        expect((await d.deliver('{"on":"nothing"}', { id: other.id, seal: 'seal-south' })).status).toBe(200);
        // Before the signature there is a limit as well, the same for an address that is nobody's.
        const flood = { ...(await many(600, { id: 'int_flood' })) };
        expect(flood).toEqual({ 401: 600 });
        expect((await d.deliver('{}', { id: 'int_flood' })).status).toBe(429);
    });

    test('refused requests of one sender have a limit, and a service with the same address is heard still', async () => {
        const d = await withCourier(dialect);
        const { module } = courierModule();
        const integrations = new BackendIntegrations(d.store, { modules: [module] });
        const events = new IntegrationEvents(d.store, integrations, () => undefined);
        const ask = (peer: string, id: string, seal = 'guess') => {
            const body = '{"on":"nothing"}';
            const headers = { 'x-courier-seal': createHmac('sha256', seal).update(body).digest('hex') };
            return events
                .receive(new Request('http://cloud.test', { method: 'POST', body, headers }), id, peer)
                .then(() => 'ok')
                .catch(({ code }) => code);
        };
        for (let sent = 0; sent < MAX_REFUSED_PER_SENDER; sent += 500)
            expect(
                new Set(await Promise.all(Array.from({ length: 500 }, (_, at) => ask('a', `int_${sent + at}`))))
            ).toEqual(new Set(['unauthorized']));
        expect(await ask('a', 'int_new')).toBe('rate_limited');
        // A wrong signature looks the same as an unknown address, here too.
        expect(await ask('a', d.connection.id)).toBe('rate_limited');
        expect(await ask('a', d.connection.id, `seal-${SECRET}`)).toBe('ok');
        expect(await ask('b', 'int_new')).toBe('unauthorized');
    });

    test('a body for nobody is not kept, and is not looked at when there is no service', async () => {
        const d = await withCourier(dialect);
        const concat = spyOn(Buffer, 'concat');
        try {
            const events = (modules: Parameters<typeof BackendIntegrations.prototype.describe>[0][] | object[]) =>
                new IntegrationEvents(
                    d.store,
                    new BackendIntegrations(d.store, { modules: modules as never }),
                    () => undefined
                );
            const request = () =>
                new Request('http://cloud.test', { method: 'POST', body: new Uint8Array(900_000).fill(32) });
            const nobody = request();
            await expect(events([courierModule().module]).receive(nobody, 'int_nobody', 'a')).rejects.toMatchObject({
                code: 'unauthorized',
            });
            expect(concat).not.toHaveBeenCalled();
            expect(nobody.bodyUsed).toBe(true);
            const unheard = request();
            await expect(events([]).receive(unheard, d.connection.id, 'a')).rejects.toMatchObject({
                code: 'unauthorized',
            });
            expect(unheard.bodyUsed).toBe(false);
        } finally {
            concat.mockRestore();
        }
    });

    test('a signature that takes too long to check is a wrong one', async () => {
        const d = await withCourier(dialect, { callMs: 50 });
        d.courier.verify = () => new Promise(() => undefined);
        expect((await d.deliver('{"on":"nothing"}')).status).toBe(401);
    });

    test('what was set up in the service is taken back when the secrets cannot be encrypted', async () => {
        const d = await withCourier(dialect);
        const seal = spyOn(BackendSecretBox.prototype, 'sealJson').mockImplementation(() => {
            throw new Error('no key');
        });
        try {
            const { status } = await d.call(d.people.alice.token, 'POST', '', {
                service: 'courier',
                name: 'Second',
                fields: { token: 'second' },
            });
            expect(status).toBeGreaterThanOrEqual(400);
            expect(d.courier.disconnected).toEqual(['second']);
        } finally {
            seal.mockRestore();
        }
    });

    test('the service gets back the words it asks for, never as a page', async () => {
        const d = await withCourier(dialect);
        expect(await d.deliver('hello:challenge')).toMatchObject({
            status: 200,
            text: 'challenge',
            type: 'text/plain',
        });
        expect(await d.deliver('{"on":"nothing"}')).toMatchObject({ status: 200, text: '{"ok":true}' });
    });
});

test.skipIf(!DIALECTS.includes('postgres'))(
    'a connection moves to PostgreSQL as it is encrypted, and works there with the key of the old Cloud alone',
    async () => {
        const d = await withCourier('sqlite');
        await d.automate();
        await d.send();
        const snapshot = join(d.directory, 'export.sqlite');
        const source = new Database(join(d.directory, 'backend.sqlite'));
        source.run('VACUUM INTO ?', [snapshot]);
        source.close();
        expect(readFileSync(snapshot).includes(SECRET)).toBe(false);

        const administrator = new SQL({ url: process.env.CLOWDY_TEST_POSTGRES_URL!, max: 1 });
        const name = `clowdy_integrations_${crypto.randomUUID().replaceAll('-', '')}`;
        await administrator.unsafe(`CREATE DATABASE "${name}" TEMPLATE template0`);
        cleanup.push(async () => {
            await administrator.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`);
            await administrator.close();
        });
        const url = new URL(process.env.CLOWDY_TEST_POSTGRES_URL!);
        url.pathname = name;
        const sql = new SQL({ url: url.href, bigint: true, max: 1 });
        await importSqliteSnapshot(sql, snapshot);
        await sql.close();

        const other = mkdtempSync(join(tmpdir(), 'clowdy-other-key-'));
        cleanup.push(() => rmSync(other, { recursive: true, force: true }));
        const { module } = courierModule();
        for (const [directory, isOpen] of [
            [d.directory, true],
            [other, false],
        ] as const) {
            const store = await BackendStore.open(new PostgresBackendDatabase(url.href), { directory });
            const integrations = new BackendIntegrations(store, { modules: [module] });
            const row = (await store.db.read(tx => connectionById(tx, d.connection.id)))!;
            const opened = integrations.open(row);
            if (isOpen) expect(opened).toMatchObject({ values: { token: SECRET } });
            else expect(opened).toBe('The keys of this connection cannot be read, so connect the service again');
            // What was accepted there is not accepted again here.
            expect(await store.db.read(tx => tx.all('SELECT event FROM integration_events'))).toEqual([
                { event: null },
            ]);
            await store.close();
        }
    }
);

test('Cloud is built with no service, so nobody sees anything new', async () => {
    const { automationStore } = await import('./automation-store-fixture');
    const c = await automationStore('sqlite');
    const response = await fetch(`http://127.0.0.1:${c.server.port}/v1/organizations/${c.org.id}/integrations`, {
        headers: { authorization: `Bearer ${c.people.alice.token}`, 'x-clowdy-backend-protocol': '1' },
    });
    expect(await response.json()).toEqual({ services: [], connections: [] });
});
