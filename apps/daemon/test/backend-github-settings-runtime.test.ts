import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQL } from 'bun';

import { PostgresBackendDatabase } from '../src/backend/database';
import { BackendGitHub } from '../src/backend/github';
import { BackendMachines } from '../src/backend/machines';
import { migratePostgres } from '../src/backend/postgres/schema';
import { BackendSettingsService } from '../src/backend/settings';
import { BackendStore } from '../src/backend/store';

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

        test('serializes settings revisions and resolves team policy above space and user', async () => {
            const settings = new BackendSettingsService(store);
            const actor = boot.client.principal;
            const space = await store.db.write(tx => store.createSpace(tx, actor, boot.team.id, 'Space'));
            await store.db.write(tx =>
                settings.put(tx, actor, 'user', undefined, { revision: 0, values: { branchPrefix: 'user' } })
            );
            await store.db.write(tx =>
                settings.put(tx, actor, 'space', space.id, { revision: 0, values: { branchPrefix: 'space' } })
            );
            const results = await Promise.allSettled([
                store.db.write(tx =>
                    settings.put(tx, actor, 'team', boot.team.id, { revision: 0, values: { branchPrefix: 'team' } })
                ),
                store.db.write(tx =>
                    settings.put(tx, actor, 'team', boot.team.id, { revision: 0, values: { branchPrefix: 'team' } })
                ),
            ]);
            expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
            expect(await store.db.read(tx => settings.resolved(tx, actor, space.id))).toMatchObject({
                values: { branchPrefix: 'team' },
                sources: { branchPrefix: 'team' },
                canEditPolicy: true,
                team: { revision: 1 },
            });
        });

        test('rechecks revoked grants after token issuance and consumes the lease once', async () => {
            const github = new BackendGitHub(store);
            const machines = new BackendMachines(store);
            const actor = boot.client.principal;
            const space = await store.db.write(tx => store.createSpace(tx, actor, boot.team.id, 'Space'));
            const pairing = await store.db.write(tx => machines.createPairing(tx, actor));
            const worker = await store.db.write(tx =>
                machines.pair(tx, {
                    code: pairing.code,
                    machineKey: crypto.randomUUID(),
                    name: 'Worker',
                    platform: 'linux',
                    arch: 'x64',
                })
            );
            await store.db.write(tx => machines.setSpaceGrant(tx, actor, worker.machine.id, space.id, true));
            await store.db.write(tx => github.bindInstallation(tx, boot.admin.principal, 1, boot.team.id));
            await store.db.write(tx =>
                github.put(tx, actor, space.id, {
                    repository: 'org/repo',
                    installationId: 1,
                    repositoryId: 2,
                    operations: ['push'],
                    revision: 0,
                })
            );
            const lease = await store.db.write(tx =>
                github.authorize(tx, actor, space.id, {
                    identity: 'team',
                    machineId: worker.machine.id,
                    operation: 'push',
                    repository: 'org/repo',
                })
            );
            let forwarded = false;
            const issuer = {
                async withToken<T>(_input: unknown, use: (token: string) => Promise<T>): Promise<T> {
                    await store.db.write(tx => github.bindInstallation(tx, boot.admin.principal, 1, null));
                    return use('fixture-token');
                },
            };
            const use = async () => {
                forwarded = true;
            };
            await expect(
                github.execute(worker.credential.principal, lease.authorization, issuer, use)
            ).rejects.toMatchObject({ code: 'forbidden' });
            await expect(
                github.execute(worker.credential.principal, lease.authorization, issuer, use)
            ).rejects.toMatchObject({ code: 'forbidden' });
            expect(forwarded).toBe(false);
        });
        test('persists grants and revokes them when an installation is rebound', async () => {
            const github = new BackendGitHub(store);
            const actor = boot.client.principal;
            const space = await store.db.write(tx => store.createSpace(tx, actor, boot.team.id, 'Space'));
            await store.db.write(tx => github.bindInstallation(tx, boot.admin.principal, 1, boot.team.id));
            const grant = {
                repository: 'org/repo',
                installationId: 1,
                repositoryId: 2,
                operations: ['push' as const],
                revision: 0,
            };
            await store.db.write(tx => github.put(tx, actor, space.id, grant));
            await expect(store.db.write(tx => github.put(tx, actor, space.id, grant))).rejects.toMatchObject({
                code: 'conflict',
            });
            expect(await store.db.read(tx => github.get(tx, actor, space.id))).toEqual([
                { ...grant, spaceId: space.id, revision: 1 },
            ]);
            await store.db.write(tx => github.bindInstallation(tx, boot.admin.principal, 1, boot.team.id));
            expect(await store.db.read(tx => github.get(tx, actor, space.id))).toEqual([]);
        });
    });
}
