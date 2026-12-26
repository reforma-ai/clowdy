import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQL } from 'bun';

import { BackendAttachmentQuota } from '../src/backend/attachmentQuota';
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
            const attachmentQuota = { limitBytes: 24_576, reserveBytes: 0 };
            if (dialect === 'sqlite') store = await BackendStore.openSqlite(directory, { attachmentQuota });
            else {
                adminSql = new SQL(url!);
                databaseName = `runtime_${crypto.randomUUID().replaceAll('-', '')}`;
                await adminSql.unsafe(`CREATE DATABASE "${databaseName}"`);
                const destination = new URL(url!);
                destination.pathname = databaseName;
                const migration = new SQL(destination.href, { bigint: true, max: 1 });
                await migratePostgres(migration);
                await migration.close();
                store = await BackendStore.open(new PostgresBackendDatabase(destination.href), {
                    directory,
                    attachmentQuota,
                });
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
            const { queuedIds } = effects.commit();
            if (queuedIds.length) await store.db.write(tx => store.attachmentQuota.cleanupRemoved(tx, queuedIds));
            return result;
        }
        const upload = (targetSpace: string, taskId: string, size: number) =>
            fileWrite((tx, files) =>
                tasks.uploadAttachment(tx, files, boot.client.principal, targetSpace, taskId, {
                    name: 'quota.txt',
                    bytes: new Uint8Array(size),
                })
            );
        const usage = (teamId: string) => store.db.read(tx => store.attachmentQuota.usage(tx, teamId));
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
            expect(await usage(boot.team.id)).toEqual({ usedBytes: 24_576, limitBytes: 24_576 });
        });
        test('shares the quota across Spaces and admits only one concurrent upload at the limit', async () => {
            const secondSpace = await store.db.write(tx =>
                store.createSpace(tx, boot.client.principal, boot.team.id, 'Other Space')
            );
            const first = await store.db.write(tx =>
                tasks.create(tx, boot.client.principal, spaceId, { title: 'First' })
            );
            const second = await store.db.write(tx =>
                tasks.create(tx, boot.client.principal, secondSpace.id, { title: 'Second' })
            );
            await upload(spaceId, first.id, 4);
            const writes = await Promise.allSettled([
                upload(spaceId, first.id, 2),
                upload(secondSpace.id, second.id, 2),
            ]);
            expect(writes).toContainEqual({
                status: 'rejected',
                reason: expect.objectContaining({ code: 'too_large' }),
            });
            expect(await usage(boot.team.id)).toEqual({ usedBytes: 24_576, limitBytes: 24_576 });
        });
        test('refuses a Space move when detached files would exceed the destination quota', async () => {
            const destination = await store.db.write(tx =>
                store.createTeam(tx, boot.admin.principal, 'Second Organization', boot.user.id)
            );
            const destinationSpace = await store.db.write(tx =>
                store.createSpace(tx, boot.client.principal, destination.id, 'Destination')
            );
            const source = await store.db.write(tx =>
                tasks.create(tx, boot.client.principal, spaceId, { title: 'Moving' })
            );
            const resident = await store.db.write(tx =>
                tasks.create(tx, boot.client.principal, destinationSpace.id, { title: 'Resident' })
            );
            const detached = await upload(spaceId, source.id, 3);
            await store.db.write(tx =>
                tasks.detachAttachment(tx, boot.client.principal, spaceId, source.id, detached.id)
            );
            await upload(destinationSpace.id, resident.id, 4097);
            await expect(
                store.db.write(tx =>
                    store.updateSpace(tx, boot.client.principal, boot.team.id, spaceId, {
                        targetTeamId: destination.id,
                    })
                )
            ).rejects.toMatchObject({ code: 'too_large' });
            expect(await Promise.all([usage(boot.team.id), usage(destination.id)])).toEqual([
                { usedBytes: 12_288, limitBytes: 24_576 },
                { usedBytes: 16_384, limitBytes: 24_576 },
            ]);
        });
        test('holds the deleted attachment charge until physical cleanup can be recorded, then retries after rollback', async () => {
            const task = await store.db.write(tx =>
                tasks.create(tx, boot.client.principal, spaceId, { title: 'Files' })
            );
            const file = await upload(spaceId, task.id, 3);
            const deletion = new BackendTaskFileEffects();
            await store.db.write(tx => tasks.remove(tx, deletion, boot.client.principal, spaceId, task.id));
            const path = join(directory, 'task-attachments', file.id, file.name);
            expect({ exists: existsSync(path), usage: await usage(boot.team.id) }).toEqual({
                exists: true,
                usage: { usedBytes: 12_288, limitBytes: 24_576 },
            });
            await expect(
                store.db.write(async tx => {
                    await store.attachmentQuota.cleanupRemoved(tx, [file.id]);
                    throw new Error('cleanup bookkeeping rolled back');
                })
            ).rejects.toThrow('cleanup bookkeeping rolled back');
            expect({ exists: existsSync(path), usage: await usage(boot.team.id) }).toEqual({
                exists: false,
                usage: { usedBytes: 12_288, limitBytes: 24_576 },
            });
            await store.db.write(tx => store.attachmentQuota.cleanup(tx));
            expect(await usage(boot.team.id)).toEqual({ usedBytes: 0, limitBytes: 24_576 });
        });
        test('leaves the payload alive when an older queued deletion references a live attachment', async () => {
            const task = await store.db.write(tx =>
                tasks.create(tx, boot.client.principal, spaceId, { title: 'Files' })
            );
            const file = await upload(spaceId, task.id, 3);
            await store.db.write(tx => store.attachmentQuota.enqueueTaskDeletion(tx, spaceId, task.id));
            const cleanup = await store.db.write(tx => store.attachmentQuota.cleanupRemoved(tx, [file.id]));
            const attachment = await store.db.read(tx =>
                tasks.readAttachment(tx, boot.client.principal, spaceId, task.id, file.id)
            );
            expect({ cleanup, attachment: attachment.record }).toEqual({
                cleanup: { removed: 0, failed: 0 },
                attachment: file,
            });
        });
        test('refuses new uploads when the attachment volume is below the configured reserve', async () => {
            const quota = new BackendAttachmentQuota(directory, {
                limitBytes: null,
                reserveBytes: Number.MAX_SAFE_INTEGER,
            });
            await expect(store.db.write(tx => quota.checkUpload(tx, spaceId, 1))).rejects.toMatchObject({
                code: 'conflict',
            });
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
            const { queuedIds } = deletion.commit();
            await store.db.write(tx => store.attachmentQuota.cleanupRemoved(tx, queuedIds));
            expect(existsSync(path)).toBe(false);
            expect(deletion.commit().queuedIds).toEqual([]);
            expect(existsSync(path)).toBe(false);
        });
        test('keeps one live claim, retries idempotently, and settles it', async () => {
            await store.db.write(async tx => {
                await tx.execute(
                    'INSERT INTO machines (id,"machineKey",name,"ownerUserId",platform,arch,"createdAt") VALUES ($1,$2,$3,$4,$5,$6,$7)',
                    ['machine', 'key', 'Laptop', boot.user.id, 'linux', 'x64', 123]
                );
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
            expect(detail.events).toEqual([
                {
                    id: expect.any(String),
                    taskId: 'c',
                    actor: { kind: 'user', userId: boot.user.id },
                    kind: 'created',
                    createdAt: 1,
                },
            ]);
            expect(
                (await store.db.write(tx => tasks.create(tx, boot.client.principal, spaceId, { title: 'Continued' })))
                    .key
            ).toBe('IMP-10');
        });
        const history = async (taskId: string) =>
            (await store.db.read(tx => tasks.detail(tx, boot.client.principal, spaceId, taskId))).events!.map(
                ({ kind, field, from, to }) => [kind, field, from, to].filter(value => value !== undefined).join(' | ')
            );
        test('records one attributed event per changed field and none for a no-op or a refused update', async () => {
            const principal = boot.client.principal;
            const create = (title: string) => store.db.write(tx => tasks.create(tx, principal, spaceId, { title }));
            const other = await create('Other');
            const task = await create('Before');
            const input = {
                title: 'After',
                description: 'Text',
                status: 'In progress',
                priority: 'high' as const,
                estimate: 'm' as const,
                assigneeUserId: boot.user.id,
                parent: other.key,
                labels: ['ui', 'api'],
                dependsOn: [other.key],
                references: [{ folderId: 'app', path: 'src' }],
            };
            const update = (value: Parameters<typeof tasks.update>[4]) =>
                store.db.write(tx => tasks.update(tx, principal, spaceId, task.id, value));
            await update(input);
            const recorded = [
                'created',
                'edited | title | Before | After',
                'edited | description',
                'edited | status | To do | In progress',
                'edited | priority | high',
                'edited | estimate | m',
                `edited | assignee | ${boot.user.name}`,
                `edited | parent | ${other.key}`,
                'edited | labels | ui, api',
                `edited | dependencies | ${other.key}`,
                'edited | references',
            ];
            expect(await history(task.id)).toEqual(recorded);
            await update(input);
            await update({ title: ' After ', labels: ['api', 'ui'] });
            await expect(update({ title: 'Lost', dependsOn: [task.id] })).rejects.toMatchObject({ code: 'invalid' });
            await expect(update({ title: 'Lost', expectedRevision: 1 })).rejects.toMatchObject({ code: 'conflict' });
            expect(await history(task.id)).toEqual(recorded);
            await update({ priority: null });
            expect((await history(task.id)).at(-1)).toBe('edited | priority | high');
            const { events } = await store.db.read(tx => tasks.detail(tx, principal, spaceId, task.id));
            expect(events!.at(-1)).toEqual({
                id: expect.any(String),
                taskId: task.id,
                actor: { kind: 'user', userId: boot.user.id },
                kind: 'edited',
                field: 'priority',
                from: 'high',
                createdAt: expect.any(Number),
            });
        });
        test('records cancel, archive and restore for the whole batch, and nothing for the retention sweep', async () => {
            const principal = boot.client.principal;
            const parent = await store.db.write(tx => tasks.create(tx, principal, spaceId, { title: 'Parent' }));
            const child = await store.db.write(tx =>
                tasks.create(tx, principal, spaceId, { title: 'Child', parent: parent.id, status: 'done' })
            );
            await store.db.write(tx => tasks.archive(tx, principal, spaceId, parent.id, true));
            await store.db.write(tx => tasks.archive(tx, principal, spaceId, parent.id, true));
            await store.db.write(tx => tasks.unarchive(tx, principal, spaceId, parent.id));
            await store.db.write(tx => tasks.unarchive(tx, principal, spaceId, parent.id));
            const recorded = ['created', 'edited | status | To do | Canceled', 'archived', 'restored'];
            expect(await history(parent.id)).toEqual(recorded);
            expect(await history(child.id)).toEqual(['created', 'archived', 'restored']);
            await store.db.write(tx => tasks.archiveForRetention(tx, spaceId, [parent.id], Date.now()));
            expect(await history(parent.id)).toEqual(recorded);
        });
        test('deleting a task or a label records what the other tasks lose and drops the deleted history', async () => {
            const principal = boot.client.principal;
            const create = (input: Parameters<typeof tasks.create>[3]) =>
                store.db.write(tx => tasks.create(tx, principal, spaceId, input));
            const top = await create({ title: 'Top' });
            const middle = await create({ title: 'Middle', parent: top.id });
            const child = await create({ title: 'Child', parent: middle.id, labels: ['ui'] });
            const dependent = await create({ title: 'Dependent', dependsOn: [middle.id] });
            await fileWrite((tx, files) => tasks.remove(tx, files, principal, spaceId, middle.id));
            await store.db.write(tx => tasks.deleteLabel(tx, principal, spaceId, child.labelIds[0]!));
            expect(await history(child.id)).toEqual([
                'created',
                `edited | parent | ${middle.key} | ${top.key}`,
                'edited | labels | ui',
            ]);
            expect(await history(dependent.id)).toEqual(['created', `edited | dependencies | ${middle.key}`]);
            expect(
                await store.db.read(tx => tx.all('SELECT id FROM task_events WHERE "taskId"=$1', [middle.id]))
            ).toEqual([]);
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
        test('bulk hydration matches single-task detail across board, archive, and chatTasks with exact ordering', async () => {
            const otherSpaceId = (
                await store.db.write(tx => store.createSpace(tx, boot.client.principal, boot.team.id, 'Other'))
            ).id;
            await store.db.write(tx => tasks.prepare(tx, boot.client.principal, otherSpaceId));
            await store.db.write(async tx => {
                await tx.execute(
                    'INSERT INTO machines (id,"machineKey",name,"ownerUserId",platform,arch,"createdAt") VALUES ($1,$2,$3,$4,$5,$6,$7)',
                    ['machine_h', 'key_h', 'Laptop', boot.user.id, 'linux', 'x64', 123]
                );
            });
            const worker = { kind: 'worker' as const, backendId: store.backendId, machineId: 'machine_h' };
            await store.db.write(tx => tasks.registerMachineChat(tx, worker, spaceId, 'chat_h', {}, {}));
            const ai = await store.db.write(tx =>
                tasks.saveAiMember(tx, boot.client.principal, spaceId, {
                    id: `ai_${crypto.randomUUID()}`,
                    name: 'Ada',
                    role: 'Reviewer',
                    instructions: 'Check carefully',
                })
            );
            const depB = await store.db.write(tx =>
                tasks.create(tx, boot.client.principal, spaceId, { title: 'Dep B' })
            );
            const depA = await store.db.write(tx =>
                tasks.create(tx, boot.client.principal, spaceId, { title: 'Dep A' })
            );
            const live = await store.db.write(tx =>
                tasks.create(tx, boot.client.principal, spaceId, {
                    title: 'Hydrated live',
                    description: 'Full relations',
                    priority: 'high',
                    estimate: 'm',
                    assigneeUserId: ai.id,
                    dependsOn: [depB.id, depA.id],
                    labels: ['zebra', 'alpha'],
                    references: [
                        { folderId: 'fld_2', path: 'b.ts' },
                        { folderId: 'fld_1', path: 'a.ts' },
                    ],
                })
            );
            await store.db.write(tx =>
                tasks.addLocation(
                    tx,
                    worker,
                    spaceId,
                    live.id,
                    { path: '/tmp/loc-2', prUrl: 'https://github.com/o/r/pull/2' },
                    { chatId: 'chat_h', runId: 'run_2' }
                )
            );
            await store.db.write(tx =>
                tasks.addLocation(tx, worker, spaceId, live.id, { path: '/tmp/loc-1' }, { chatId: 'chat_h' })
            );
            const firstClaim = await store.db.write(tx =>
                tasks.claim(tx, worker, spaceId, live.id, { chatId: 'chat_h', runId: 'run_1' })
            );
            await store.db.write(tx =>
                tasks.settleClaim(tx, worker, spaceId, firstClaim.id, 'released', 'done', { chatId: 'chat_h' })
            );
            const activeClaim = await store.db.write(tx =>
                tasks.claim(tx, worker, spaceId, live.id, { chatId: 'chat_h', runId: 'run_2' })
            );
            await store.db.write(tx =>
                tasks.settleClaim(tx, worker, spaceId, activeClaim.id, 'accepted', undefined, { chatId: 'chat_h' })
            );
            const done = await store.db.write(tx =>
                tasks.create(tx, boot.client.principal, spaceId, {
                    title: 'Hydrated archived',
                    status: 'done',
                    assigneeUserId: boot.user.id,
                    dependsOn: [depA.id],
                    labels: ['alpha'],
                    references: [{ folderId: 'fld_3', path: 'c.ts' }],
                })
            );
            await store.db.write(tx =>
                tasks.recordLocalChat(tx, worker, spaceId, live.id, { chatId: 'chat_h' }, { runStatus: 'running' })
            );
            await store.db.write(tx =>
                tasks.recordLocalChat(tx, worker, spaceId, done.id, { chatId: 'chat_h' }, { runStatus: 'running' })
            );
            await store.db.write(tx => tasks.archive(tx, boot.client.principal, spaceId, done.id));
            // A task in another Space must not leak into this Space's board.
            await store.db.write(tx => tasks.create(tx, boot.client.principal, otherSpaceId, { title: 'Foreign' }));

            const liveDetail = (await store.db.read(tx => tasks.detail(tx, boot.client.principal, spaceId, live.id)))
                .task;
            const doneDetail = (await store.db.read(tx => tasks.detail(tx, boot.client.principal, spaceId, done.id)))
                .task;
            const board = await store.db.read(tx =>
                tasks.board(tx, boot.client.principal, spaceId, { readOnly: true })
            );
            expect(board.tasks.map(t => t.id)).toEqual([depB.id, depA.id, live.id]);
            const boardLive = board.tasks.find(t => t.id === live.id)!;
            expect(boardLive).toEqual(liveDetail);
            expect(boardLive.dependsOn).toEqual([depB.id, depA.id]);
            expect(boardLive.references).toEqual([
                { folderId: 'fld_2', path: 'b.ts' },
                { folderId: 'fld_1', path: 'a.ts' },
                // The pull request of a location is listed with the references.
                { kind: 'url', url: 'https://github.com/o/r/pull/2' },
            ]);
            expect(boardLive.locations.map(l => l.path)).toEqual(['/tmp/loc-2', '/tmp/loc-1']);
            expect(boardLive.assigneeUserId).toBe(ai.id);
            expect(boardLive.claim).toMatchObject({ id: activeClaim.id, state: 'accepted', runId: 'run_2' });
            expect(boardLive.archivedAt).toBeNull();

            const archived = await store.db.read(tx =>
                tasks.archived(tx, boot.client.principal, spaceId, { limit: '10' }, { readOnly: true })
            );
            expect(archived.tasks).toEqual([doneDetail]);
            expect(archived.tasks[0]!.archivedAt).toBeNumber();

            const linked = await store.db.read(tx =>
                tasks.linkedTasks(tx, boot.client.principal, spaceId, 'chat_h', { readOnly: true })
            );
            expect(linked).toEqual([liveDetail, doneDetail]);
        });
        test('board uses O(1) SQL queries for 1,100 tasks and chatTasks chunks cleanly over 550 linked tasks', async () => {
            const statuses = (
                await store.db.read(tx => tasks.board(tx, boot.client.principal, spaceId, { readOnly: true }))
            ).statuses;
            const todoId = statuses.find(s => s.category === 'todo')!.id;
            const label = await store.db.write(tx =>
                tasks.createLabel(tx, boot.client.principal, spaceId, { name: 'Scale' })
            );
            await store.db.write(async tx => {
                await tx.execute(
                    'INSERT INTO machines (id,"machineKey",name,"ownerUserId",platform,arch,"createdAt") VALUES ($1,$2,$3,$4,$5,$6,$7)',
                    ['machine_s', 'key_s', 'ScaleBox', boot.user.id, 'linux', 'x64', 100]
                );
                await tx.execute(
                    'INSERT INTO machine_chats (id,"spaceId","machineId","projectId","ownerUserId","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$7)',
                    ['chat_scale', spaceId, 'machine_s', '', boot.user.id, 100, 100]
                );
                const actorJson = JSON.stringify({ kind: 'user', userId: boot.user.id });
                for (let n = 1; n <= 1100; n++) {
                    const id = `tsk_scale_${n}`;
                    await tx.execute(
                        'INSERT INTO tasks (id,"spaceId",number,title,description,"statusId","parentId","assigneeUserId","createdBy","createdAt","updatedAt","closedAt",revision) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)',
                        [id, spaceId, n, `Task ${n}`, '', todoId, null, null, actorJson, n, n, null, 1]
                    );
                    if (n % 2 === 0) {
                        await tx.execute(
                            'INSERT INTO task_label_links ("taskId","labelId",position) VALUES ($1,$2,0)',
                            [id, label.id]
                        );
                    }
                    if (n <= 550) {
                        await tx.execute('INSERT INTO machine_chat_tasks ("chatId","taskId") VALUES ($1,$2)', [
                            'chat_scale',
                            id,
                        ]);
                    }
                }
                await tx.execute('UPDATE task_spaces SET "nextNumber"=1101, revision=1 WHERE "spaceId"=$1', [spaceId]);
            });

            let boardQueries = 0;
            const board = await store.db.read(tx => {
                const counted: BackendTransaction = {
                    dialect: tx.dialect,
                    one: (q, b) => {
                        boardQueries++;
                        return tx.one(q, b);
                    },
                    all: (q, b) => {
                        boardQueries++;
                        return tx.all(q, b);
                    },
                    execute: (q, b) => {
                        boardQueries++;
                        return tx.execute(q, b);
                    },
                };
                return tasks.board(counted, boot.client.principal, spaceId, { readOnly: true });
            });
            expect(board.tasks).toHaveLength(1100);
            expect(board.tasks[1]!.labelIds).toEqual([label.id]);
            expect(board.tasks[0]!.labelIds).toEqual([]);
            expect(boardQueries).toBeLessThanOrEqual(20);

            const linked = await store.db.read(tx =>
                tasks.linkedTasks(tx, boot.client.principal, spaceId, 'chat_scale', { readOnly: true })
            );
            expect(linked).toHaveLength(550);
            expect(linked[549]!.labelIds).toEqual([label.id]);
        });
    });
}
