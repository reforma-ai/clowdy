import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQL } from 'bun';

import { PostgresBackendDatabase } from '../src/backend/database';
import { BackendMachines } from '../src/backend/machines';
import { migratePostgres } from '../src/backend/postgres/schema';
import { BackendStore } from '../src/backend/store';
import { BackendTasks } from '../src/backend/tasks';

import type { BackendBootstrap } from '../src/backend/store';

const url = process.env.CLOWDY_TEST_POSTGRES_URL;
if (url && new URL(url).hostname !== '127.0.0.1') throw new Error('Scratch PostgreSQL must use loopback');
for (const dialect of ['sqlite', 'postgres'] as const) {
    describe.skipIf(dialect === 'postgres' && !url)(`async store ${dialect}`, () => {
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
        test('rolls back failed bootstrap persistence and elects one concurrent bootstrap', async () => {
            let fresh: BackendStore | undefined;
            const freshName = `${databaseName}_fresh`;
            try {
                if (dialect === 'sqlite') fresh = await BackendStore.openSqlite(join(directory, 'fresh'));
                else {
                    await adminSql.unsafe(`CREATE DATABASE "${freshName}"`);
                    const destination = new URL(url!);
                    destination.pathname = freshName;
                    const migration = new SQL(destination.href, { bigint: true, max: 1 });
                    try {
                        await migratePostgres(migration);
                    } finally {
                        await migration.close();
                    }
                    fresh = await BackendStore.open(new PostgresBackendDatabase(destination.href), { directory });
                }
                const active = fresh;
                await expect(
                    active.db.write(tx =>
                        active.bootstrap(tx, () => {
                            throw new Error('persist failed');
                        })
                    )
                ).rejects.toThrow('persist failed');
                expect(await active.db.read(tx => tx.all('SELECT id FROM users'))).toEqual([]);
                expect(await active.db.read(tx => tx.all('SELECT seq FROM audit_events'))).toEqual([]);
                const results = await Promise.all([
                    active.db.write(tx => active.bootstrap(tx)),
                    active.db.write(tx => active.bootstrap(tx)),
                ]);
                expect(results.filter(Boolean)).toHaveLength(1);
                expect(await active.db.read(tx => active.authenticate(tx, results.find(Boolean)!.admin.token))).toEqual(
                    results.find(Boolean)!.admin.principal
                );
            } finally {
                await fresh?.close();
                if (dialect === 'postgres') await adminSql.unsafe(`DROP DATABASE IF EXISTS "${freshName}"`);
            }
        });
        test('resolves bootstrap credentials and bootstraps only once', async () => {
            expect(await store.db.read(tx => store.authenticate(tx, boot.client.token))).toEqual(boot.client.principal);
            expect(await store.db.write(tx => store.bootstrap(tx))).toBeNull();
            expect(await store.db.read(tx => store.teams(tx, boot.client.principal))).toEqual([
                { ...boot.team, role: 'admin' },
            ]);
        });
        test('preserves identity and one-time bootstrap after reopening', async () => {
            const identity = store.backendId;
            await store.close();
            if (dialect === 'sqlite') store = await BackendStore.openSqlite(directory);
            else {
                const destination = new URL(url!);
                destination.pathname = databaseName;
                store = await BackendStore.open(new PostgresBackendDatabase(destination.href), { directory });
            }
            expect(store.backendId).toBe(identity);
            expect(await store.db.write(tx => store.bootstrap(tx))).toBeNull();
            expect(await store.db.read(tx => store.authenticate(tx, boot.admin.token))).toEqual(boot.admin.principal);
        });
        test('rolls back domain changes and their audit together', async () => {
            const before = await store.db.read(tx => store.auditEvents(tx, boot.admin.principal, {}));
            await expect(
                store.db.write(async tx => {
                    await store.createUser(tx, boot.admin.principal, 'Rolled back');
                    throw new Error('abort');
                })
            ).rejects.toThrow('abort');
            expect(await store.db.read(tx => store.users(tx, boot.admin.principal))).toEqual([boot.user]);
            expect(await store.db.read(tx => store.auditEvents(tx, boot.admin.principal, {}))).toEqual(before);
        });
        test('keeps one administrator under concurrent demotions', async () => {
            const other = await store.db.write(tx => store.createUser(tx, boot.admin.principal, 'Second'));
            await store.db.write(tx =>
                store.setMembership(tx, boot.admin.principal, boot.team.id, other.user.id, 'admin')
            );
            const results = await Promise.allSettled([
                store.db.write(tx =>
                    store.setMembership(tx, boot.admin.principal, boot.team.id, boot.user.id, 'member')
                ),
                store.db.write(tx =>
                    store.setMembership(tx, boot.admin.principal, boot.team.id, other.user.id, 'member')
                ),
            ]);
            expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
            const memberships = await store.db.read(tx => store.memberships(tx, boot.admin.principal, boot.team.id));
            expect(memberships.filter(member => member.role === 'admin')).toHaveLength(1);
        });
        test('revokes old credentials on reset and disables new credentials with the account', async () => {
            const person = await store.db.write(tx => store.createUser(tx, boot.admin.principal, 'Member'));
            const replacement = await store.db.write(tx =>
                store.resetCredential(tx, boot.admin.principal, person.user.id)
            );
            await expect(store.db.read(tx => store.authenticate(tx, person.credential.token))).rejects.toMatchObject({
                code: 'unauthorized',
            });
            expect(await store.db.read(tx => store.authenticate(tx, replacement.credential.token))).toEqual(
                person.credential.principal
            );
            await store.db.write(tx => store.setUserDisabled(tx, boot.admin.principal, person.user.id, true));
            await expect(
                store.db.read(tx => store.authenticate(tx, replacement.credential.token))
            ).rejects.toMatchObject({ code: 'unauthorized' });
        });
        test('filters account audit events and hides other organization IDs', async () => {
            const person = await store.db.write(tx => store.createUser(tx, boot.admin.principal, 'Account'));
            const otherTeam = await store.db.write(tx =>
                store.createTeam(tx, boot.admin.principal, 'Other', boot.user.id)
            );
            await store.db.write(async tx => {
                await store.setMembership(tx, boot.admin.principal, boot.team.id, person.user.id, 'member');
                await store.setMembership(tx, boot.admin.principal, otherTeam.id, person.user.id, 'member');
                await store.setUserDisabled(tx, boot.admin.principal, person.user.id, true);
            });
            const scoped = await store.db.read(tx =>
                store.auditEvents(tx, boot.client.principal, { teamId: boot.team.id })
            );
            expect(scoped.events.filter(event => event.action === 'user.disabled').map(event => event.detail)).toEqual([
                { teamIds: [boot.team.id] },
            ]);
            const page = await store.db.read(tx => store.auditEvents(tx, boot.admin.principal, { limit: '1' }));
            expect(page.events).toHaveLength(1);
            expect(page.nextAfter).toBe(page.events[0]!.seq);
            expect(typeof page.events[0]!.at).toBe('number');
        });
        test('revokes Space access and releases live machine claims when membership is removed', async () => {
            const person = await store.db.write(tx => store.createUser(tx, boot.admin.principal, 'Owner'));
            const space = await store.db.write(tx =>
                store.createSpace(tx, boot.client.principal, boot.team.id, 'Shared')
            );
            const machines = new BackendMachines(store);
            const tasks = new BackendTasks(store);
            await store.db.write(tx =>
                store.setMembership(tx, boot.admin.principal, boot.team.id, person.user.id, 'member')
            );
            const paired = await store.db.write(async tx =>
                machines.pair(tx, {
                    code: (await machines.createPairing(tx, person.credential.principal)).code,
                    machineKey: 'member-key',
                    name: 'Laptop',
                    platform: 'linux',
                    arch: 'x64',
                })
            );
            const task = await store.db.write(tx =>
                tasks.create(tx, boot.client.principal, space.id, { title: 'Work' })
            );
            await store.db.write(async tx => {
                await tasks.registerMachineChat(tx, paired.credential.principal, space.id, 'cht_1', {}, {});
                await tasks.claim(tx, paired.credential.principal, space.id, task.key, { chatId: 'cht_1' });
            });
            await store.db.write(tx =>
                store.setMembership(tx, boot.admin.principal, boot.team.id, person.user.id, null)
            );
            await expect(
                store.db.read(tx => store.spaceFor(tx, paired.credential.principal, space.id))
            ).rejects.toMatchObject({ code: 'forbidden' });
            expect(
                (await store.db.read(tx => tasks.detail(tx, boot.client.principal, space.id, task.key))).task.claim
            ).toBeNull();
            const audit = await store.db.read(tx =>
                store.auditEvents(tx, boot.admin.principal, { teamId: boot.team.id })
            );
            expect(
                audit.events.filter(event => event.action === 'membership.removed').map(event => event.userId)
            ).toEqual([person.user.id]);
            // Re-adding membership restores Space access for the owner's machine without restoring the released claim.
            await store.db.write(tx =>
                store.setMembership(tx, boot.admin.principal, boot.team.id, person.user.id, 'member')
            );
            expect(
                (await store.db.read(tx => store.spaceFor(tx, paired.credential.principal, space.id))).space.id
            ).toBe(space.id);
            expect(
                (await store.db.read(tx => tasks.detail(tx, boot.client.principal, space.id, task.key))).task.claim
            ).toBeNull();
        });
        test('enforces selected space membership and rejects foreign space grants atomically', async () => {
            const person = await store.db.write(tx => store.createUser(tx, boot.admin.principal, 'Scoped'));
            const space = await store.db.write(tx =>
                store.createSpace(tx, boot.client.principal, boot.team.id, 'Allowed')
            );
            await store.db.write(tx =>
                store.setMembership(tx, boot.admin.principal, boot.team.id, person.user.id, {
                    role: 'member',
                    spaceAccess: 'selected',
                    spaceIds: [space.id],
                })
            );
            expect(await store.db.read(tx => store.spaces(tx, person.credential.principal))).toEqual([space]);
            await expect(
                store.db.write(tx =>
                    store.setMembership(tx, boot.admin.principal, boot.team.id, person.user.id, {
                        role: 'member',
                        spaceAccess: 'selected',
                        spaceIds: ['foreign'],
                    })
                )
            ).rejects.toMatchObject({ code: 'invalid' });
            expect(await store.db.read(tx => store.spaces(tx, person.credential.principal))).toEqual([space]);
            await store.db.write(tx =>
                store.setMembership(tx, boot.admin.principal, boot.team.id, person.user.id, null)
            );
            expect(await store.db.read(tx => store.spaces(tx, person.credential.principal))).toEqual([]);
        });
    });
}
