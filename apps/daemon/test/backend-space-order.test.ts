import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { placeInOrder } from '@clowdy/protocol';
import { SQL } from 'bun';

import { PostgresBackendDatabase } from '../src/backend/database';
import { BackendMachines } from '../src/backend/machines';
import { migratePostgres } from '../src/backend/postgres/schema';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';

import type { BackendSpace } from '@clowdy/protocol';

// PostgreSQL runs too when CLOWDY_TEST_POSTGRES_URL names a disposable local server; each case gets a scratch database.
const postgresUrl = process.env.CLOWDY_TEST_POSTGRES_URL;
if (postgresUrl && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(postgresUrl).hostname))
    throw new Error('Space order tests on PostgreSQL require a disposable local database');
type Dialect = 'sqlite' | 'postgres';
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

async function open(dialect: Dialect, directory: string): Promise<BackendStore> {
    if (dialect === 'sqlite') return await BackendStore.openSqlite(directory);
    const administrator = new SQL({ url: postgresUrl!, max: 1 });
    const name = `clowdy_space_order_${crypto.randomUUID().replaceAll('-', '')}`;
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
    return await BackendStore.open(new PostgresBackendDatabase(destination.href), { directory });
}

test('only the named items move, among the places they held', () => {
    expect(placeInOrder(['a', 'b', 'c', 'd'], ['d', 'b'])).toEqual(['a', 'd', 'c', 'b']);
    expect(placeInOrder(['a', 'b'], ['b', 'gone', 'b', 'a'])).toEqual(['b', 'a']);
});

describe.each<Dialect>(postgresUrl ? ['sqlite', 'postgres'] : ['sqlite'])('the order of the Spaces on %s', dialect => {
    test('is each person’s own, survives new and deleted Spaces, and is no machine’s to change', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'clowdy-space-order-'));
        cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
        const store = await open(dialect, directory);
        cleanup.push(() => store.close());
        const { admin, client: ada, user } = (await store.db.write(tx => store.bootstrap(tx)))!;
        const bob = await store.db.write(tx => store.createUser(tx, admin.principal, 'Bob'));
        const team = await store.db.write(tx => store.createTeam(tx, admin.principal, 'Engineering'));
        await store.db.write(async tx => {
            await store.setMembership(tx, admin.principal, team.id, user.id, 'admin');
            await store.setMembership(tx, admin.principal, team.id, bob.user.id, 'member');
        });
        const create = async (name: string) =>
            (await store.db.write(tx => store.createSpace(tx, ada.principal, team.id, name))).id;
        const [web, api, docs] = [await create('Web'), await create('Api'), await create('Docs')];
        const server = startBackend(store);
        cleanup.push(() => server.stop(true));
        const call = async (token: string, method: string, path: string, body?: unknown) => {
            const response = await fetch(`http://127.0.0.1:${server.port}/v1/${path}`, {
                method,
                headers: {
                    authorization: `Bearer ${token}`,
                    'x-clowdy-backend-protocol': '1',
                    'content-type': 'application/json',
                },
                ...(body !== undefined && { body: JSON.stringify(body) }),
            });
            return { status: response.status, body: await response.json() };
        };
        const namesOf = (spaces: unknown) => (spaces as BackendSpace[]).filter(s => !s.personal).map(s => s.name);
        const names = async (token: string) => namesOf((await call(token, 'GET', 'spaces')).body);

        // By name while nobody has chosen.
        expect(await names(ada.token)).toEqual(['Api', 'Docs', 'Web']);
        const offered = await call(ada.token, 'PUT', 'space-order', { spaceIds: [web, docs], onlyIfUnset: true });
        expect(namesOf(offered.body)).toEqual(['Web', 'Docs', 'Api']);
        // A second device offers too late.
        await call(ada.token, 'PUT', 'space-order', { spaceIds: [docs, web, api], onlyIfUnset: true });
        expect(await names(ada.token)).toEqual(['Web', 'Docs', 'Api']);

        const saved = await call(ada.token, 'PUT', 'space-order', { spaceIds: [docs, web, 'nothing', api] });
        expect(saved.status).toBe(200);
        expect(await names(ada.token)).toEqual(['Docs', 'Web', 'Api']);
        expect(await names(bob.credential.token)).toEqual(['Api', 'Docs', 'Web']);

        // New ones go to the end in turn, each with a place.
        await create('Zed');
        await create('Admin');
        const listed = (await call(ada.token, 'GET', 'spaces')).body as BackendSpace[];
        expect(namesOf(listed)).toEqual(['Docs', 'Web', 'Api', 'Zed', 'Admin']);
        expect(listed.every(space => space.personal || space.position !== undefined)).toBe(true);
        expect((await call(ada.token, 'DELETE', `spaces/${web}`)).status).toBe(200);
        expect(await names(ada.token)).toEqual(['Docs', 'Api', 'Zed', 'Admin']);

        expect((await call(ada.token, 'PUT', 'space-order', { spaceIds: 'all' })).status).toBe(400);
        const machines = new BackendMachines(store);
        const { code } = await store.db.write(tx => machines.createPairing(tx, admin.principal, user.id));
        const { credential } = await store.db.write(tx =>
            machines.pair(tx, { code, machineKey: crypto.randomUUID(), name: 'Box', platform: 'linux', arch: 'x64' })
        );
        expect((await call(credential.token, 'PUT', 'space-order', { spaceIds: [api, docs] })).status).toBe(403);
    });
});
