import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQL } from 'bun';

import { PostgresBackendDatabase } from '../src/backend/database';
import { migratePostgres } from '../src/backend/postgres/schema';
import { BackendStore } from '../src/backend/store';
import { BackendTaskFileEffects, BackendTasks } from '../src/backend/tasks';

import type { BackendTransaction } from '../src/backend/database';
import type { BackendBootstrap } from '../src/backend/store';

const url = process.env.CLOWDY_TEST_POSTGRES_URL;
if (url && new URL(url).hostname !== '127.0.0.1') throw new Error('Scratch PostgreSQL must use loopback');
for (const dialect of ['sqlite', 'postgres'] as const) {
    describe.skipIf(dialect === 'postgres' && !url)(`async tasks ${dialect}`, () => {
        let store: BackendStore;
        let boot: BackendBootstrap;
        let tasks: BackendTasks;
        let spaceId: string;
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
            tasks = new BackendTasks(store);
            spaceId = (await store.db.write(tx => store.createSpace(tx, boot.client.principal, boot.team.id, 'Tasks')))
                .id;
            await store.db.write(tx => tasks.prepare(tx, boot.client.principal, spaceId));
        });
        afterEach(async () => {
            await store?.close();
            if (databaseName) await adminSql.unsafe(`DROP DATABASE "${databaseName}"`);
            await adminSql?.close();
            rmSync(directory, { recursive: true, force: true });
        });
        async function fileWrite<T>(
            work: (tx: BackendTransaction, effects: BackendTaskFileEffects) => Promise<T>
        ): Promise<T> {
            const effects = new BackendTaskFileEffects();
            const result = await store.db.write(async tx => {
                try {
                    return await work(tx, effects);
                } catch (error) {
                    effects.rollback();
                    throw error;
                }
            });
            effects.commit();
            return result;
        }
        test('allocates unique numbers and rejects a stale concurrent update', async () => {
            const create = (title: string) =>
                store.db.write(tx => tasks.create(tx, boot.client.principal, spaceId, { title }));
            const created = await Promise.all([create('One'), create('Two'), create('Three')]);
            expect(created.map(task => task.number).sort()).toEqual([1, 2, 3]);
            const task = created[0]!;
            const update = (title: string) =>
                store.db.write(tx =>
                    tasks.update(tx, boot.client.principal, spaceId, task.id, {
                        title,
                        expectedRevision: task.revision,
                    })
                );
            const results = await Promise.allSettled([update('Winner A'), update('Winner B')]);
            expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
            const failure = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
            expect(failure.reason).toMatchObject({ code: 'conflict' });
            const detail = await store.db.read(tx => tasks.detail(tx, boot.client.principal, spaceId, task.id));
            expect(detail.task.revision).toBe(2);
            expect(
                (results.find(result => result.status === 'fulfilled') as PromiseFulfilledResult<{ title: string }>)
                    .value.title
            ).toBe(detail.task.title);
            expect(await store.db.read(tx => tasks.revision(tx, boot.client.principal, spaceId))).toEqual({
                revision: 4,
            });
        });
        test('rejects graph cycles without changing stored dependencies or revision', async () => {
            const first = await store.db.write(tx =>
                tasks.create(tx, boot.client.principal, spaceId, { title: 'First' })
            );
            const second = await store.db.write(tx =>
                tasks.create(tx, boot.client.principal, spaceId, { title: 'Second', dependsOn: [first.id] })
            );
            await expect(
                store.db.write(tx =>
                    tasks.update(tx, boot.client.principal, spaceId, first.id, { dependsOn: [second.id] })
                )
            ).rejects.toMatchObject({ code: 'invalid' });
            const detail = await store.db.read(tx => tasks.detail(tx, boot.client.principal, spaceId, first.id));
            expect({ dependencies: detail.task.dependsOn, revision: detail.task.revision }).toEqual({
                dependencies: [],
                revision: 1,
            });
            await expect(
                store.db.write(tx => tasks.update(tx, boot.client.principal, spaceId, first.id, { parent: first.id }))
            ).rejects.toMatchObject({ code: 'invalid' });
        });
        test('returns comments and attachments in insertion order without private ordering fields', async () => {
            const task = await store.db.write(tx =>
                tasks.create(tx, boot.client.principal, spaceId, { title: 'Files' })
            );
            const one = await store.db.write(tx => tasks.comment(tx, boot.client.principal, spaceId, task.id, 'First'));
            const two = await store.db.write(tx =>
                tasks.comment(tx, boot.client.principal, spaceId, task.id, 'Second')
            );
            const first = await fileWrite((tx, effects) =>
                tasks.uploadAttachment(tx, effects, boot.client.principal, spaceId, task.id, {
                    name: 'one.txt',
                    bytes: new Uint8Array([1]),
                    createdAt: 123,
                })
            );
            const second = await fileWrite((tx, effects) =>
                tasks.uploadAttachment(tx, effects, boot.client.principal, spaceId, task.id, {
                    name: 'two.txt',
                    bytes: new Uint8Array([2]),
                    createdAt: 123,
                })
            );
            const detail = await store.db.read(tx => tasks.detail(tx, boot.client.principal, spaceId, task.id));
            expect(detail.comments).toEqual([one, two]);
            expect(detail.attachments).toEqual([first, second]);
            await store.db.write(tx => tasks.detachAttachment(tx, boot.client.principal, spaceId, task.id, first.id));
            expect(
                (await store.db.read(tx => tasks.detail(tx, boot.client.principal, spaceId, task.id))).attachments
            ).toEqual([second]);
        });
        test('cleans rolled-back uploads and removes existing payload only after confirmed commit', async () => {
            const task = await store.db.write(tx =>
                tasks.create(tx, boot.client.principal, spaceId, { title: 'Files' })
            );
            const effects = new BackendTaskFileEffects();
            await expect(
                store.db.write(async tx => {
                    try {
                        await tasks.uploadAttachment(tx, effects, boot.client.principal, spaceId, task.id, {
                            name: 'abort.txt',
                            bytes: new Uint8Array([1]),
                        });
                        throw new Error('abort');
                    } catch (error) {
                        effects.rollback();
                        throw error;
                    }
                })
            ).rejects.toThrow('abort');
            expect(readdirSync(join(directory, 'task-attachments'))).toEqual([]);
            const attachment = await fileWrite((tx, files) =>
                tasks.uploadAttachment(tx, files, boot.client.principal, spaceId, task.id, {
                    name: 'kept.txt',
                    bytes: new Uint8Array([2]),
                })
            );
            const path = join(directory, 'task-attachments', attachment.id, 'kept.txt');
            await expect(
                fileWrite(async (tx, files) => {
                    await tasks.remove(tx, files, boot.client.principal, spaceId, task.id);
                    throw new Error('rollback deletion');
                })
            ).rejects.toThrow('rollback deletion');
            expect(existsSync(path)).toBe(true);
            const deletion = new BackendTaskFileEffects();
            await store.db.write(tx => tasks.remove(tx, deletion, boot.client.principal, spaceId, task.id));
            expect(existsSync(path)).toBe(true);
            deletion.commit();
            expect(existsSync(path)).toBe(false);
            deletion.commit();
            expect(existsSync(path)).toBe(false);
        });
        test('keeps one live claim, retries idempotently, and settles it', async () => {
            await store.db.write(async tx => {
                await tx.execute(
                    'INSERT INTO machines (id,"machineKey",name,"ownerUserId",platform,arch,"createdAt") VALUES ($1,$2,$3,$4,$5,$6,$7)',
                    ['machine', 'key', 'Laptop', boot.user.id, 'linux', 'x64', 123]
                );
                await tx.execute('INSERT INTO machine_grants ("machineId","spaceId") VALUES ($1,$2)', [
                    'machine',
                    spaceId,
                ]);
            });
            const worker = { kind: 'worker' as const, backendId: store.backendId, machineId: 'machine' };
            await store.db.write(tx => tasks.registerMachineChat(tx, worker, spaceId, 'chat_one', {}, {}));
            await store.db.write(tx => tasks.registerMachineChat(tx, worker, spaceId, 'chat_two', {}, {}));
            const task = await store.db.write(tx =>
                tasks.create(tx, boot.client.principal, spaceId, { title: 'Claim me' })
            );
            const firstLocation = await store.db.write(tx =>
                tasks.addLocation(tx, worker, spaceId, task.id, { path: '/tmp/first' }, { chatId: 'chat_one' })
            );
            const secondLocation = await store.db.write(tx =>
                tasks.addLocation(tx, worker, spaceId, task.id, { path: '/tmp/second' }, { chatId: 'chat_one' })
            );
            expect(
                (await store.db.read(tx => tasks.detail(tx, boot.client.principal, spaceId, task.id))).task.locations
            ).toEqual([firstLocation, secondLocation]);
            const results = await Promise.allSettled([
                store.db.write(tx => tasks.claim(tx, worker, spaceId, task.id, { chatId: 'chat_one' })),
                store.db.write(tx => tasks.claim(tx, worker, spaceId, task.id, { chatId: 'chat_two' })),
            ]);
            expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
            const won = (
                results.find(result => result.status === 'fulfilled') as PromiseFulfilledResult<
                    import('@clowdy/protocol').BackendTaskClaim
                >
            ).value;
            expect(
                await store.db.write(tx => tasks.claim(tx, worker, spaceId, task.id, { chatId: won.chatId }))
            ).toEqual(won);
            expect(
                (
                    await store.db.write(tx =>
                        tasks.settleClaim(tx, worker, spaceId, won.id, 'accepted', undefined, { chatId: won.chatId })
                    )
                ).state
            ).toBe('accepted');
            expect(
                (
                    await store.db.write(tx =>
                        tasks.settleClaim(tx, worker, spaceId, won.id, 'released', undefined, { chatId: won.chatId })
                    )
                ).state
            ).toBe('released');
            expect(
                (await store.db.read(tx => tasks.detail(tx, boot.client.principal, spaceId, task.id))).task.claim
            ).toBeNull();
        });
        test('imports once, preserves dependency order, and continues numbering', async () => {
            const payload: import('@clowdy/protocol').BackendSpaceImport = {
                prefix: 'IMP',
                nextNumber: 10,
                statuses: [{ id: 'status', name: 'To do', category: 'todo', position: 0 }],
                labels: [],
                aiMembers: [],
                tasks: [
                    {
                        id: 'a',
                        number: 1,
                        title: 'A',
                        description: '',
                        statusId: 'status',
                        createdAt: 1,
                        updatedAt: 1,
                        labelIds: [],
                        dependsOn: [],
                    },
                    {
                        id: 'b',
                        number: 2,
                        title: 'B',
                        description: '',
                        statusId: 'status',
                        createdAt: 1,
                        updatedAt: 1,
                        labelIds: [],
                        dependsOn: [],
                    },
                    {
                        id: 'c',
                        number: 3,
                        title: 'C',
                        description: '',
                        statusId: 'status',
                        createdAt: 1,
                        updatedAt: 1,
                        labelIds: [],
                        dependsOn: ['b', 'a'],
                    },
                ],
                comments: [
                    { id: 'z', taskId: 'c', body: 'First', createdAt: 1 },
                    { id: 'y', taskId: 'c', body: 'Second', createdAt: 1 },
                ],
                locations: [],
                localChats: [],
            };
            expect(await store.db.write(tx => tasks.importSpace(tx, boot.client.principal, spaceId, payload))).toEqual({
                imported: 3,
                skipped: false,
            });
            expect(await store.db.write(tx => tasks.importSpace(tx, boot.client.principal, spaceId, payload))).toEqual({
                imported: 0,
                skipped: true,
            });
            const detail = await store.db.read(tx => tasks.detail(tx, boot.client.principal, spaceId, 'c'));
            expect(detail.task.dependsOn).toEqual(['b', 'a']);
            expect(detail.comments.map(comment => comment.id)).toEqual(['z', 'y']);
            expect(
                (await store.db.write(tx => tasks.create(tx, boot.client.principal, spaceId, { title: 'Continued' })))
                    .key
            ).toBe('IMP-10');
        });
        test('isolates task reads from another space and rolls back numbering', async () => {
            const task = await store.db.write(tx =>
                tasks.create(tx, boot.client.principal, spaceId, { title: 'Private' })
            );
            const outsider = await store.db.write(tx => store.createUser(tx, boot.admin.principal, 'Outsider'));
            await expect(
                store.db.read(tx => tasks.detail(tx, outsider.credential.principal, spaceId, task.id))
            ).rejects.toMatchObject({ code: 'forbidden' });
            await expect(
                store.db.write(async tx => {
                    await tasks.create(tx, boot.client.principal, spaceId, { title: 'Abort' });
                    throw new Error('abort');
                })
            ).rejects.toThrow('abort');
            expect(
                (await store.db.write(tx => tasks.create(tx, boot.client.principal, spaceId, { title: 'Next' }))).number
            ).toBe(2);
        });
    });
}
