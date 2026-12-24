import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKEND_IDEMPOTENCY_KEY_HEADER } from '@clowdy/protocol';
import { SQL } from 'bun';

import { PostgresBackendDatabase } from '../src/backend/database';
import { IDEMPOTENCY_KEY_TTL_MS } from '../src/backend/idempotency';
import { BackendMachines } from '../src/backend/machines';
import { migratePostgres } from '../src/backend/postgres/schema';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';

import type {
    BackendTask,
    BackendTaskComment,
    BackendTaskLabel,
    BackendTaskLocation,
    MemoryNote,
    MemoryNoteInput,
} from '@clowdy/protocol';

const postgresUrl = process.env.CLOWDY_TEST_POSTGRES_URL;
if (postgresUrl && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(postgresUrl).hostname))
    throw new Error('Idempotency tests on PostgreSQL require a disposable local database');

type Dialect = 'sqlite' | 'postgres';
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    setSystemTime();
    for (const close of cleanup.splice(0).reverse()) await close();
});

async function open(dialect: Dialect, directory: string): Promise<BackendStore> {
    if (dialect === 'sqlite') return await BackendStore.openSqlite(directory);
    const administrator = new SQL({ url: postgresUrl!, max: 1 });
    const name = `clowdy_idem_${crypto.randomUUID().replaceAll('-', '')}`;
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

async function fixture(dialect: Dialect) {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-backend-idempotency-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = await open(dialect, directory);
    cleanup.push(async () => await store.close());
    const { admin, client: alice, user: aliceUser } = (await store.db.write(tx => store.bootstrap(tx)))!;
    const server = startBackend(store);
    cleanup.push(() => server.stop(true));
    const url = `http://127.0.0.1:${server.port}`;

    const call = async <T = unknown>(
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
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: response.status, body: (await response.json()) as T };
    };

    const bob = await store.db.write(tx => store.createUser(tx, admin.principal, 'Bob'));
    const team = await store.db.write(tx => store.createTeam(tx, admin.principal, 'Engineering'));
    await store.db.write(tx => store.setMembership(tx, admin.principal, team.id, aliceUser.id, 'admin'));
    await store.db.write(tx => store.setMembership(tx, admin.principal, team.id, bob.user.id, 'member'));
    const space = await store.db.write(tx => store.createSpace(tx, alice.principal, team.id, 'Alpha'));
    const otherSpace = await store.db.write(tx => store.createSpace(tx, alice.principal, team.id, 'Beta'));

    const machines = new BackendMachines(store);
    const pairing = await store.db.write(tx => machines.createPairing(tx, admin.principal, aliceUser.id));
    const machine = await store.db.write(tx =>
        machines.pair(tx, {
            code: pairing.code,
            machineKey: 'worker-key',
            name: 'Worker',
            platform: 'linux',
            arch: 'x64',
        })
    );

    return { directory, store, server, url, call, admin, alice, aliceUser, bob, team, space, otherSpace, machine };
}

const noteInput = (name: string, extra: Partial<MemoryNoteInput> = {}): MemoryNoteInput => ({
    name,
    description: `Note about ${name}`,
    type: 'project',
    body: `# ${name}\n\nBody`,
    ...extra,
});

for (const dialect of ['sqlite', 'postgres'] as const)
    describe.skipIf(dialect === 'postgres' && !postgresUrl)(dialect, () => {
        test('deduplicates task create, update (with expectedRevision), archive, unarchive, and delete', async () => {
            const { call, alice, space } = await fixture(dialect);
            const base = `spaces/${space.id}`;

            // POST create via body idempotencyKey; retry via header with reordered keys returns identical task.
            const createKey = 'tsk-create-1';
            const first = await call<BackendTask>(alice.token, 'POST', `${base}/tasks`, {
                title: 'Ship outbox',
                description: 'Retry safe',
                idempotencyKey: createKey,
            });
            expect(first.status).toBe(200);
            expect(first.body.key).toBe('ALP-1');

            const retryBody = await call<BackendTask>(alice.token, 'POST', `${base}/tasks`, {
                description: 'Retry safe',
                title: 'Ship outbox',
                idempotencyKey: createKey,
            });
            expect(retryBody.status).toBe(200);
            expect(retryBody.body).toEqual(first.body);

            const retryHeader = await call<BackendTask>(
                alice.token,
                'POST',
                `${base}/tasks`,
                { title: 'Ship outbox', description: 'Retry safe' },
                { [BACKEND_IDEMPOTENCY_KEY_HEADER]: createKey }
            );
            expect(retryHeader.status).toBe(200);
            expect(retryHeader.body).toEqual(first.body);

            const board = await call<{ tasks: BackendTask[] }>(alice.token, 'GET', `${base}/tasks`);
            expect(board.body.tasks).toHaveLength(1);

            // PATCH update with expectedRevision=1 succeeds and retry returns rev 2 even after rev 3 exists.
            const patchKey = 'tsk-patch-1';
            const patched = await call<BackendTask>(alice.token, 'PATCH', `${base}/tasks/${first.body.id}`, {
                title: 'Ship outbox v2',
                expectedRevision: 1,
                idempotencyKey: patchKey,
            });
            expect(patched.status).toBe(200);
            expect(patched.body.revision).toBe(2);

            const newer = await call<BackendTask>(alice.token, 'PATCH', `${base}/tasks/${first.body.id}`, {
                title: 'Ship outbox v3',
                expectedRevision: 2,
            });
            expect(newer.status).toBe(200);
            expect(newer.body.revision).toBe(3);

            const retriedPatch = await call<BackendTask>(alice.token, 'PATCH', `${base}/tasks/${first.body.id}`, {
                title: 'Ship outbox v2',
                expectedRevision: 1,
                idempotencyKey: patchKey,
            });
            expect(retriedPatch.status).toBe(200);
            expect(retriedPatch.body).toEqual(patched.body);

            // Current task stayed at rev 3 (retry did not clobber newer edit).
            const current = await call<{ task: BackendTask }>(alice.token, 'GET', `${base}/tasks/${first.body.id}`);
            expect(current.body.task.title).toBe('Ship outbox v3');
            expect(current.body.task.revision).toBe(3);

            // POST archive & unarchive deduplicate cleanly.
            const archived = await call<{ task: BackendTask; archived: string[]; canceled: string[] }>(
                alice.token,
                'POST',
                `${base}/tasks/${first.body.id}/archive`,
                { cancel: true, idempotencyKey: 'tsk-archive-1' }
            );
            expect(archived.status).toBe(200);
            expect(archived.body.archived).toEqual([first.body.id]);
            const archivedRetry = await call(alice.token, 'POST', `${base}/tasks/${first.body.id}/archive`, {
                cancel: true,
                idempotencyKey: 'tsk-archive-1',
            });
            expect(archivedRetry.status).toBe(200);
            expect(archivedRetry.body).toEqual(archived.body);

            const unarchived = await call<{ task: BackendTask; restored: string[] }>(
                alice.token,
                'POST',
                `${base}/tasks/${first.body.id}/unarchive`,
                { idempotencyKey: 'tsk-unarchive-1' }
            );
            expect(unarchived.status).toBe(200);
            expect(unarchived.body.restored).toEqual([first.body.id]);
            const unarchivedRetry = await call(alice.token, 'POST', `${base}/tasks/${first.body.id}/unarchive`, {
                idempotencyKey: 'tsk-unarchive-1',
            });
            expect(unarchivedRetry.status).toBe(200);
            expect(unarchivedRetry.body).toEqual(unarchived.body);

            // DELETE via Idempotency-Key header returns original { taskId } on retry instead of 404.
            const deleted = await call<{ taskId: string }>(
                alice.token,
                'DELETE',
                `${base}/tasks/${first.body.id}`,
                undefined,
                { [BACKEND_IDEMPOTENCY_KEY_HEADER]: 'tsk-delete-1' }
            );
            expect(deleted.status).toBe(200);
            expect(deleted.body).toEqual({ taskId: first.body.id });

            const deletedRetry = await call<{ taskId: string }>(
                alice.token,
                'DELETE',
                `${base}/tasks/${first.body.id}`,
                undefined,
                { [BACKEND_IDEMPOTENCY_KEY_HEADER]: 'tsk-delete-1' }
            );
            expect(deletedRetry.status).toBe(200);
            expect(deletedRetry.body).toEqual({ taskId: first.body.id });
        });

        test('deduplicates comments, labels, and worker task locations across retries', async () => {
            const { call, alice, machine, space } = await fixture(dialect);
            const base = `spaces/${space.id}`;
            const task = (await call<BackendTask>(alice.token, 'POST', `${base}/tasks`, { title: 'Work item' })).body;

            // Comments: POST, PATCH, DELETE.
            const comment = await call<BackendTaskComment>(alice.token, 'POST', `${base}/tasks/${task.id}/comments`, {
                body: 'Initial note',
                idempotencyKey: 'c-post-1',
            });
            expect(comment.status).toBe(200);
            expect(
                await call(alice.token, 'POST', `${base}/tasks/${task.id}/comments`, {
                    body: 'Initial note',
                    idempotencyKey: 'c-post-1',
                })
            ).toEqual(comment);

            const edited = await call<BackendTaskComment>(
                alice.token,
                'PATCH',
                `${base}/tasks/${task.id}/comments/${comment.body.id}`,
                { body: 'Edited note', idempotencyKey: 'c-patch-1' }
            );
            expect(edited.status).toBe(200);
            expect(
                await call(alice.token, 'PATCH', `${base}/tasks/${task.id}/comments/${comment.body.id}`, {
                    body: 'Edited note',
                    idempotencyKey: 'c-patch-1',
                })
            ).toEqual(edited);

            const delComment = await call<{ commentId: string }>(
                alice.token,
                'DELETE',
                `${base}/tasks/${task.id}/comments/${comment.body.id}`,
                undefined,
                { [BACKEND_IDEMPOTENCY_KEY_HEADER]: 'c-del-1' }
            );
            expect(delComment.status).toBe(200);
            expect(
                await call(alice.token, 'DELETE', `${base}/tasks/${task.id}/comments/${comment.body.id}`, undefined, {
                    [BACKEND_IDEMPOTENCY_KEY_HEADER]: 'c-del-1',
                })
            ).toEqual(delComment);

            // Labels: POST (without failing on duplicate name), PATCH, DELETE.
            const label = await call<BackendTaskLabel>(alice.token, 'POST', `${base}/labels`, {
                name: 'Urgent',
                idempotencyKey: 'lbl-post-1',
            });
            expect(label.status).toBe(200);
            expect(
                await call(alice.token, 'POST', `${base}/labels`, {
                    name: 'Urgent',
                    idempotencyKey: 'lbl-post-1',
                })
            ).toEqual(label);

            const updatedLabel = await call<BackendTaskLabel>(alice.token, 'PATCH', `${base}/labels/${label.body.id}`, {
                name: 'Critical',
                idempotencyKey: 'lbl-patch-1',
            });
            expect(updatedLabel.status).toBe(200);
            expect(
                await call(alice.token, 'PATCH', `${base}/labels/${label.body.id}`, {
                    name: 'Critical',
                    idempotencyKey: 'lbl-patch-1',
                })
            ).toEqual(updatedLabel);

            const deletedLabel = await call<{ labelId: string }>(
                alice.token,
                'DELETE',
                `${base}/labels/${label.body.id}`,
                undefined,
                { [BACKEND_IDEMPOTENCY_KEY_HEADER]: 'lbl-del-1' }
            );
            expect(deletedLabel.status).toBe(200);
            expect(
                await call(alice.token, 'DELETE', `${base}/labels/${label.body.id}`, undefined, {
                    [BACKEND_IDEMPOTENCY_KEY_HEADER]: 'lbl-del-1',
                })
            ).toEqual(deletedLabel);

            // Worker task locations: POST, PATCH, DELETE.
            const workerHeaders = { 'x-clowdy-chat': 'cht_worker_1' };
            const loc = await call<BackendTaskLocation>(
                machine.credential.token,
                'POST',
                `${base}/tasks/${task.id}/locations`,
                { path: '/tmp/repo', idempotencyKey: 'loc-post-1' },
                workerHeaders
            );
            expect(loc.status).toBe(200);
            expect(
                await call(
                    machine.credential.token,
                    'POST',
                    `${base}/tasks/${task.id}/locations`,
                    { path: '/tmp/repo', idempotencyKey: 'loc-post-1' },
                    workerHeaders
                )
            ).toEqual(loc);

            const locDel = await call(
                machine.credential.token,
                'DELETE',
                `${base}/tasks/${task.id}/locations/${loc.body.id}`,
                undefined,
                { ...workerHeaders, [BACKEND_IDEMPOTENCY_KEY_HEADER]: 'loc-del-1' }
            );
            expect(locDel.status).toBe(200);
            expect(
                await call(
                    machine.credential.token,
                    'DELETE',
                    `${base}/tasks/${task.id}/locations/${loc.body.id}`,
                    undefined,
                    { ...workerHeaders, [BACKEND_IDEMPOTENCY_KEY_HEADER]: 'loc-del-1' }
                )
            ).toEqual(locDel);
        });

        test('deduplicates Space and personal memory writes across retries', async () => {
            const { call, alice, space } = await fixture(dialect);

            for (const prefix of [`spaces/${space.id}/memory`, 'memory']) {
                const created = await call<MemoryNote>(alice.token, 'POST', prefix, {
                    ...noteInput('build-guide'),
                    idempotencyKey: 'mem-post-1',
                });
                expect(created.status).toBe(200);
                expect(created.body.revision).toBe(1);

                // Retry does not fail with 409 name conflict; returns original note.
                const retriedCreate = await call<MemoryNote>(alice.token, 'POST', prefix, {
                    ...noteInput('build-guide'),
                    idempotencyKey: 'mem-post-1',
                });
                expect(retriedCreate.status).toBe(200);
                expect(retriedCreate.body).toEqual(created.body);

                const updated = await call<MemoryNote>(alice.token, 'PATCH', `${prefix}/${created.body.id}`, {
                    body: 'Updated guide',
                    expectedRevision: 1,
                    idempotencyKey: 'mem-patch-1',
                });
                expect(updated.status).toBe(200);
                expect(updated.body.revision).toBe(2);

                const retriedUpdate = await call<MemoryNote>(alice.token, 'PATCH', `${prefix}/${created.body.id}`, {
                    body: 'Updated guide',
                    expectedRevision: 1,
                    idempotencyKey: 'mem-patch-1',
                });
                expect(retriedUpdate.status).toBe(200);
                expect(retriedUpdate.body).toEqual(updated.body);

                const deleted = await call<{ noteId: string }>(
                    alice.token,
                    'DELETE',
                    `${prefix}/${created.body.id}`,
                    undefined,
                    { [BACKEND_IDEMPOTENCY_KEY_HEADER]: 'mem-del-1' }
                );
                expect(deleted.status).toBe(200);
                expect(deleted.body).toEqual({ noteId: created.body.id });

                const retriedDelete = await call<{ noteId: string }>(
                    alice.token,
                    'DELETE',
                    `${prefix}/${created.body.id}`,
                    undefined,
                    { [BACKEND_IDEMPOTENCY_KEY_HEADER]: 'mem-del-1' }
                );
                expect(retriedDelete.status).toBe(200);
                expect(retriedDelete.body).toEqual({ noteId: created.body.id });
            }
        });

        test('returns 409 on payload or route mismatch, 400 on malformed/mismatched keys, and isolates principals and scopes', async () => {
            const { call, alice, bob, space, otherSpace, store, admin, team } = await fixture(dialect);
            const key = 'shared-key:001';

            // Create task in space A as Alice.
            const first = await call<BackendTask>(alice.token, 'POST', `spaces/${space.id}/tasks`, {
                title: 'Task A',
                idempotencyKey: key,
            });
            expect(first.status).toBe(200);

            // Same key, same route, different payload -> 409 conflict.
            const diffPayload = await call(alice.token, 'POST', `spaces/${space.id}/tasks`, {
                title: 'Task B',
                idempotencyKey: key,
            });
            expect(diffPayload.status).toBe(409);

            // Same key, different route in same Space -> 409 conflict.
            const diffRoute = await call(alice.token, 'POST', `spaces/${space.id}/labels`, {
                name: 'Bug',
                idempotencyKey: key,
            });
            expect(diffRoute.status).toBe(409);

            // Same key, different Space (scope) as Alice -> allowed and independent.
            const otherScope = await call<BackendTask>(alice.token, 'POST', `spaces/${otherSpace.id}/tasks`, {
                title: 'Task in Beta',
                idempotencyKey: key,
            });
            expect(otherScope.status).toBe(200);
            expect(otherScope.body.id).not.toBe(first.body.id);

            // Same key, same Space, different principal (Bob) -> allowed and independent.
            const otherPrincipal = await call<BackendTask>(bob.credential.token, 'POST', `spaces/${space.id}/tasks`, {
                title: 'Bob task',
                idempotencyKey: key,
            });
            expect(otherPrincipal.status).toBe(200);
            expect(otherPrincipal.body.id).not.toBe(first.body.id);

            // Malformed keys and header/body mismatch -> 400 invalid.
            for (const badKey of ['', 'has space', 'bad/slash', 'a'.repeat(129)]) {
                const bodyBad = await call(alice.token, 'POST', `spaces/${space.id}/tasks`, {
                    title: 'Bad',
                    idempotencyKey: badKey,
                });
                expect(bodyBad.status).toBe(400);

                const headerBad = await call(
                    alice.token,
                    'POST',
                    `spaces/${space.id}/tasks`,
                    { title: 'Bad' },
                    { [BACKEND_IDEMPOTENCY_KEY_HEADER]: badKey }
                );
                expect(headerBad.status).toBe(400);
            }

            const mismatch = await call(
                alice.token,
                'POST',
                `spaces/${space.id}/tasks`,
                { title: 'Mismatch', idempotencyKey: 'key-a' },
                { [BACKEND_IDEMPOTENCY_KEY_HEADER]: 'key-b' }
            );
            expect(mismatch.status).toBe(400);

            // Failed writes do not consume the key: a subsequent valid write with the same key succeeds.
            const failedWrite = await call(alice.token, 'POST', `spaces/${space.id}/tasks`, {
                title: '   ',
                idempotencyKey: 'recoverable-key',
            });
            expect(failedWrite.status).toBe(400);

            const recoveredWrite = await call<BackendTask>(alice.token, 'POST', `spaces/${space.id}/tasks`, {
                title: 'Valid title',
                idempotencyKey: 'recoverable-key',
            });
            expect(recoveredWrite.status).toBe(200);

            // Revoked member cannot read back a cached idempotent response.
            const bobKey = 'bob-revoked-key';
            const bobTask = await call<BackendTask>(bob.credential.token, 'POST', `spaces/${space.id}/tasks`, {
                title: 'Before removal',
                idempotencyKey: bobKey,
            });
            expect(bobTask.status).toBe(200);
            await store.db.write(tx => store.setMembership(tx, admin.principal, team.id, bob.user.id, null));
            const afterRemoval = await call(bob.credential.token, 'POST', `spaces/${space.id}/tasks`, {
                title: 'Before removal',
                idempotencyKey: bobKey,
            });
            expect(afterRemoval.status).toBe(403);
        });
    });

test('sqlite idempotency keys persist across server restarts and expire after TTL', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-backend-idem-restart-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));

    const now = 1_800_000_000_000;
    setSystemTime(new Date(now));

    let store = await BackendStore.openSqlite(directory);
    const { client, team } = (await store.db.write(tx => store.bootstrap(tx)))!;
    const space = await store.db.write(tx => store.createSpace(tx, client.principal, team.id, 'Durable'));
    let server = startBackend(store);

    const postTask = (port: number, title: string, idempotencyKey: string) =>
        fetch(`http://127.0.0.1:${port}/v1/spaces/${space.id}/tasks`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${client.token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
            },
            body: JSON.stringify({ title, idempotencyKey }),
        });

    const firstRes = await postTask(server.port!, 'Survives restart', 'restart-key-1');
    expect(firstRes.status).toBe(200);
    const first = (await firstRes.json()) as BackendTask;

    await server.stop(true);
    await store.close();

    // Reopen fresh BackendStore + server on the same SQLite database.
    store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    server = startBackend(store);
    cleanup.push(() => server.stop(true));

    const retryRes = await postTask(server.port!, 'Survives restart', 'restart-key-1');
    expect(retryRes.status).toBe(200);
    expect(await retryRes.json()).toEqual(first);

    // Advance past TTL: the expired row is replaced instead of colliding or returning stale cache.
    setSystemTime(new Date(now + IDEMPOTENCY_KEY_TTL_MS + 1000));
    const afterExpiryRes = await postTask(server.port!, 'After expiry', 'restart-key-1');
    expect(afterExpiryRes.status).toBe(200);
    const afterExpiry = (await afterExpiryRes.json()) as BackendTask;
    expect(afterExpiry.id).not.toBe(first.id);
    expect(afterExpiry.title).toBe('After expiry');

    using db = new Database(join(directory, 'backend.sqlite'), { readonly: true });
    expect(db.query('SELECT COUNT(*) AS n FROM idempotency_keys').get()).toEqual({ n: 1 });
});
