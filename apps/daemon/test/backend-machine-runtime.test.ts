import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQL } from 'bun';

import { PostgresBackendDatabase } from '../src/backend/database';
import { BackendMachines } from '../src/backend/machines';
import { migratePostgres } from '../src/backend/postgres/schema';
import { BackendStore } from '../src/backend/store';

import type { BackendBootstrap } from '../src/backend/store';

const url = process.env.CLOWDY_TEST_POSTGRES_URL;
if (url && new URL(url).hostname !== '127.0.0.1') throw new Error('Scratch PostgreSQL must use loopback');
for (const dialect of ['sqlite', 'postgres'] as const) {
    describe.skipIf(dialect === 'postgres' && !url)(`machine runtime ${dialect}`, () => {
        let store: BackendStore;
        let boot: BackendBootstrap;
        let directory: string;
        let adminSql: SQL;
        let databaseName: string;
        beforeEach(async () => {
            directory = mkdtempSync(join(tmpdir(), 'clowdy-store-runtime-'));
            if (dialect === 'sqlite') store = await BackendStore.openSqlite(directory);
            else {
                adminSql = new SQL(url!);
                databaseName = `runtime_${crypto.randomUUID().replaceAll('-', '')}`;
                await adminSql.unsafe(`CREATE DATABASE "${databaseName}"`);
                const destination = new URL(url!);
                destination.pathname = databaseName;
                const migration = new SQL(destination.href, { bigint: true, max: 1 });
                await migratePostgres(migration);
                await migration.close();
                store = await BackendStore.open(new PostgresBackendDatabase(destination.href), { directory });
            }
            boot = (await store.db.write(tx => store.bootstrap(tx)))!;
        });
        afterEach(async () => {
            await store?.close();
            if (databaseName) await adminSql.unsafe(`DROP DATABASE "${databaseName}"`);
            await adminSql?.close();
            rmSync(directory, { recursive: true, force: true });
        });
        // Removing code consumption must permit the second pairing and fail this test.
        test('consumes pairing once and preserves durable request delivery and revocation', async () => {
            const machines = new BackendMachines(store);
            const pairing = await store.db.write(tx => machines.createPairing(tx, boot.client.principal));
            const body = { code: pairing.code, machineKey: 'key', name: 'Laptop', platform: 'linux', arch: 'x64' };
            const paired = await store.db.write(tx => machines.pair(tx, body));
            await expect(store.db.write(tx => machines.pair(tx, body))).rejects.toMatchObject({ code: 'unauthorized' });
            expect(await store.db.read(tx => store.authenticate(tx, paired.credential.token))).toEqual(
                paired.credential.principal
            );
            await store.db.write(tx =>
                machines.hello(tx, paired.machine.id, {
                    type: 'hello',
                    platform: 'linux',
                    arch: 'x64',
                    capabilities: { version: '1', ops: ['machine.ping'] },
                } as never)
            );
            const request = await store.db.write(tx =>
                machines.createRequest(tx, boot.client.principal, paired.machine.id, {
                    requestId: 'request',
                    op: 'machine.ping',
                    payload: {},
                })
            );
            expect(request.state).toBe('pending');
            const outgoing = await store.db.write(tx => machines.outgoing(tx, paired.machine.id));
            expect(outgoing.map(row => row.op)).toEqual(['machine.ping']);
            await store.db.write(tx => machines.delivered(tx, paired.machine.id, outgoing[0]!.id));
            await store.db.write(tx => machines.ack(tx, paired.machine.id, outgoing[0]!.id, 'accepted'));
            await store.db.write(tx =>
                machines.result(tx, paired.machine.id, {
                    type: 'result',
                    id: outgoing[0]!.id,
                    ok: true,
                    result: { opened: true },
                } as never)
            );
            expect(
                await store.db.write(tx => machines.getRequest(tx, boot.client.principal, paired.machine.id, 'request'))
            ).toMatchObject({ state: 'completed', result: { opened: true } });
            await store.db.write(tx => machines.revoke(tx, boot.client.principal, paired.machine.id));
            await expect(store.db.read(tx => store.authenticate(tx, paired.credential.token))).rejects.toMatchObject({
                code: 'unauthorized',
            });
            expect(await store.db.read(tx => machines.list(tx, boot.client.principal, () => false))).toEqual([]);
        });
        // Machines are strictly owner-only; queued Space-scoped work fails when the owner loses the Space.
        test('isolates machines to their owner and fails queued work when Space access ends', async () => {
            const machines = new BackendMachines(store);
            const space = await store.db.write(tx => store.createSpace(tx, boot.client.principal, boot.team.id, 'Ops'));
            const member = await store.db.write(tx => store.createUser(tx, boot.admin.principal, 'Member'));
            await store.db.write(tx =>
                store.setMembership(tx, boot.admin.principal, boot.team.id, member.user.id, 'member')
            );
            const pairing = await store.db.write(tx => machines.createPairing(tx, member.credential.principal));
            const paired = await store.db.write(tx =>
                machines.pair(tx, {
                    code: pairing.code,
                    machineKey: 'member-machine',
                    name: 'Member Box',
                    platform: 'linux',
                    arch: 'x64',
                })
            );
            await store.db.write(tx =>
                machines.hello(tx, paired.machine.id, {
                    type: 'hello',
                    platform: 'linux',
                    arch: 'x64',
                    capabilities: { version: '1', ops: ['machine.ping'] },
                } as never)
            );
            // Even an Organization administrator cannot see, authorize, or request another member's machine.
            expect(await store.db.read(tx => machines.list(tx, boot.client.principal, () => false))).toEqual([]);
            await expect(
                store.db.write(tx => machines.authorizeWorkspace(tx, boot.client.principal, paired.machine.id))
            ).rejects.toMatchObject({ code: 'not_found' });
            await expect(
                store.db.write(tx =>
                    machines.createRequest(tx, boot.client.principal, paired.machine.id, {
                        requestId: 'denied',
                        op: 'machine.ping',
                    })
                )
            ).rejects.toMatchObject({ code: 'not_found' });
            // The owner has workspace access and can queue a Space-scoped request without any Space grant.
            expect(
                await store.db.write(tx =>
                    machines.authorizeWorkspace(tx, member.credential.principal, paired.machine.id)
                )
            ).toMatchObject({ access: 'owner' });
            await store.db.write(tx =>
                machines.createRequest(tx, member.credential.principal, paired.machine.id, {
                    requestId: 'queued',
                    op: 'machine.ping',
                    spaceId: space.id,
                })
            );
            // Removing the owner from the Organization fails their queued Space-scoped request before delivery.
            await store.db.write(tx =>
                store.setMembership(tx, boot.admin.principal, boot.team.id, member.user.id, null)
            );
            expect(await store.db.write(tx => machines.outgoing(tx, paired.machine.id))).toEqual([]);
            await expect(
                store.db.write(tx => machines.getRequest(tx, member.credential.principal, paired.machine.id, 'queued'))
            ).rejects.toMatchObject({ code: 'not_found' });
        });
    });
}
