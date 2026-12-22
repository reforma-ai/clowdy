import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MEMORY_LIMITS, MEMORY_RESERVED_NAMES } from '@clowdy/protocol';
import { SQL } from 'bun';

import { PostgresBackendDatabase } from '../src/backend/database';
import { BackendMachines } from '../src/backend/machines';
import { isUniqueViolation } from '../src/backend/memory';
import { migratePostgres } from '../src/backend/postgres/schema';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';

import type { MemoryNote, MemoryNoteInput, MemoryNoteSummary } from '@clowdy/protocol';
import type { BackendTransaction } from '../src/backend/database';

// PostgreSQL runs too when CLOWDY_TEST_POSTGRES_URL names a disposable local server; each case gets a scratch database.
const postgresUrl = process.env.CLOWDY_TEST_POSTGRES_URL;
if (postgresUrl && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(postgresUrl).hostname))
    throw new Error('Memory tests on PostgreSQL require a disposable local database');
type Dialect = 'sqlite' | 'postgres';
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
/** Alice administers a team with Bob as a member; Eve is in another team; Alice owns a paired machine. */
async function open(dialect: Dialect, directory: string): Promise<BackendStore> {
    if (dialect === 'sqlite') return await BackendStore.openSqlite(directory);
    const administrator = new SQL({ url: postgresUrl!, max: 1 });
    const name = `clowdy_memory_${crypto.randomUUID().replaceAll('-', '')}`;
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
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-backend-memory-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = await open(dialect, directory);
    cleanup.push(async () => await store.close());
    const { admin, client: alice, user: aliceUser } = (await store.db.write(async tx => store.bootstrap(tx)))!;
    const server = startBackend(store);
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
                'content-type': 'application/json',
                ...headers,
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
    };
    const bob = await store.db.write(async tx => store.createUser(tx, admin.principal, 'Bob'));
    const eve = await store.db.write(async tx => store.createUser(tx, admin.principal, 'Eve'));
    const team = await store.db.write(async tx => store.createTeam(tx, admin.principal, 'Engineering'));
    await store.db.write(async tx => store.setMembership(tx, admin.principal, team.id, aliceUser.id, 'admin'));
    await store.db.write(async tx => store.setMembership(tx, admin.principal, team.id, bob.user.id, 'member'));
    const evesTeam = await store.db.write(async tx => store.createTeam(tx, admin.principal, 'Elsewhere'));
    await store.db.write(async tx => store.setMembership(tx, admin.principal, evesTeam.id, eve.user.id, 'admin'));
    const space = await store.db.write(async tx => store.createSpace(tx, alice.principal, team.id, 'Clowdy'));
    const evesSpace = await store.db.write(async tx =>
        store.createSpace(tx, eve.credential.principal, evesTeam.id, 'Secret')
    );
    const machines = new BackendMachines(store);
    const pairing = await store.db.write(async tx => machines.createPairing(tx, admin.principal, aliceUser.id));
    const machine = await store.db.write(async tx =>
        machines.pair(tx, {
            code: pairing.code,
            machineKey: 'laptop-key',
            name: 'Laptop',
            platform: 'linux',
            arch: 'x64',
        })
    );
    return { store, machines, admin, call, alice, aliceUser, bob, eve, team, space, evesSpace, machine };
}
const input = (name: string, extra: Partial<MemoryNoteInput> = {}): MemoryNoteInput => ({
    name,
    description: `About ${name}`,
    type: 'project',
    body: `# ${name}\n\nDetails`,
    ...extra,
});

for (const dialect of ['sqlite', 'postgres'] as const)
    describe.skipIf(dialect === 'postgres' && !postgresUrl)(dialect, () => {
        test('members share Space notes: create, list sorted, read by ID or name, edit with revisions, conflicts and delete', async () => {
            const { call, alice, bob, eve, aliceUser, space } = await fixture(dialect);
            const path = `spaces/${space.id}/memory`;
            const created = await call(alice.token, 'POST', path, input('build-steps'));
            expect(created.status).toBe(200);
            expect(created.body).toMatchObject({
                name: 'build-steps',
                type: 'project',
                revision: 1,
                body: '# build-steps\n\nDetails',
                author: { kind: 'user', userId: aliceUser.id },
            });
            expect(created.body.id).toMatch(/^mem_/);
            expect(
                (await call(bob.credential.token, 'POST', path, input('api-docs', { type: 'reference' }))).status
            ).toBe(200);
            expect((await call(bob.credential.token, 'POST', path, input('alpha', { type: 'user' }))).status).toBe(200);
            expect((await call(alice.token, 'POST', path, input('build-steps'))).status).toBe(409);

            const listed = await call(bob.credential.token, 'GET', path);
            expect(listed.status).toBe(200);
            expect(listed.body.notes.map((note: MemoryNoteSummary) => [note.type, note.name])).toEqual([
                ['user', 'alpha'],
                ['project', 'build-steps'],
                ['reference', 'api-docs'],
            ]);
            expect(listed.body.notes[0]).not.toHaveProperty('body');

            expect((await call(bob.credential.token, 'GET', `${path}/${created.body.id}`)).body).toEqual(created.body);
            expect((await call(bob.credential.token, 'GET', `${path}/build-steps`)).body.id).toBe(created.body.id);
            expect((await call(bob.credential.token, 'GET', `${path}/missing`)).status).toBe(404);

            const edited = await call(bob.credential.token, 'PATCH', `${path}/build-steps`, {
                body: 'Run bun install first',
                expectedRevision: 1,
            });
            expect(edited.status).toBe(200);
            expect(edited.body).toMatchObject({
                revision: 2,
                body: 'Run bun install first',
                description: 'About build-steps',
                author: { kind: 'user', userId: bob.user.id },
                createdAt: created.body.createdAt,
            });
            // Alice still holds revision 1: her edit is refused rather than overwriting Bob's.
            const stale = await call(alice.token, 'PATCH', `${path}/${created.body.id}`, {
                body: 'x',
                expectedRevision: 1,
            });
            expect(stale.status).toBe(409);
            expect((await call(alice.token, 'PATCH', `${path}/build-steps`, { name: 'api-docs' })).status).toBe(409);
            const renamed = await call(alice.token, 'PATCH', `${path}/build-steps`, { name: 'build-and-test' });
            expect(renamed.body).toMatchObject({ name: 'build-and-test', revision: 3 });

            expect((await call(eve.credential.token, 'GET', path)).status).toBe(403);
            expect((await call(eve.credential.token, 'POST', path, input('intruder'))).status).toBe(403);

            expect((await call(alice.token, 'DELETE', `${path}/build-and-test`)).body).toEqual({
                noteId: created.body.id,
            });
            expect((await call(alice.token, 'GET', `${path}/${created.body.id}`)).status).toBe(404);
            expect((await call(alice.token, 'DELETE', `${path}/build-and-test`)).status).toBe(404);
        });

        test('note input is validated against the limits', async () => {
            const { call, alice, space } = await fixture(dialect);
            const path = `spaces/${space.id}/memory`;
            for (const bad of [
                input('Not-Kebab'),
                input('double--hyphen'),
                input('x'.repeat(MEMORY_LIMITS.name + 1)),
                input('ok', { description: '' }),
                input('ok', { description: 'two\nlines' }),
                input('ok', { description: 'd'.repeat(MEMORY_LIMITS.description + 1) }),
                input('ok', { type: 'secret' as never }),
                input('ok', { body: 'b'.repeat(MEMORY_LIMITS.body + 1) }),
                { ...input('ok'), extra: true },
                { name: 'ok', description: 'd', type: 'user' },
            ])
                expect((await call(alice.token, 'POST', path, bad)).status).toBe(400);
            expect((await call(alice.token, 'POST', path, input('n'.repeat(MEMORY_LIMITS.name)))).status).toBe(200);
            expect((await call(alice.token, 'POST', path, input('ok'))).status).toBe(200);
            for (const bad of [
                {},
                { expectedRevision: 1 },
                { body: 'x', expectedRevision: -1 },
                { body: 'x', owner: 'me' },
            ])
                expect((await call(alice.token, 'PATCH', `${path}/ok`, bad)).status).toBe(400);
        });

        test('route names are refused as note names, so no note hides behind a route', async () => {
            const { call, alice, space } = await fixture(dialect);
            for (const scope of ['memory', `spaces/${space.id}/memory`])
                for (const reserved of MEMORY_RESERVED_NAMES) {
                    expect((await call(alice.token, 'POST', scope, input(reserved))).status).toBe(400);
                    expect(
                        (await call(alice.token, 'POST', `${scope}/import`, { notes: [input(reserved)] })).status
                    ).toBe(400);
                    expect((await call(alice.token, 'POST', scope, input(`kept-${reserved}`))).status).toBe(200);
                    expect(
                        (await call(alice.token, 'PATCH', `${scope}/kept-${reserved}`, { name: reserved })).status
                    ).toBe(400);
                }
            expect((await call(alice.token, 'GET', 'memory/summary')).body.personal).toBe(MEMORY_RESERVED_NAMES.length);
        });

        test('a unique violation is recognized in this dialect, for renames that race past the name check', async () => {
            const { store, aliceUser } = await fixture(dialect);
            const insert = (tx: BackendTransaction, id: string) =>
                tx.execute(
                    `INSERT INTO memory_notes (id,scope,"subjectId",name,description,type,body,revision,author,"createdAt","updatedAt")
                        VALUES ($1,'personal',$2,'same','d','user','',1,'{}',0,0)`,
                    [id, aliceUser.id]
                );
            const error = await store.db
                .write(async tx => {
                    await insert(tx, 'mem_a');
                    await insert(tx, 'mem_b');
                })
                .catch(caught => caught);
            expect(isUniqueViolation(error)).toBe(true);
            expect(isUniqueViolation(new Error('other'))).toBe(false);
        });

        test('personal notes belong to each user, and the summary counts them with every reachable Space', async () => {
            const { call, alice, bob, space, admin, aliceUser } = await fixture(dialect);
            expect((await call(alice.token, 'POST', 'memory', input('prefers-bun', { type: 'feedback' }))).status).toBe(
                200
            );
            // The same name is free in another user's memory.
            const bobs = await call(bob.credential.token, 'POST', 'memory', input('prefers-bun', { type: 'user' }));
            expect(bobs.status).toBe(200);
            expect((await call(alice.token, 'POST', 'memory', input('prefers-bun'))).status).toBe(409);
            expect((await call(alice.token, 'GET', 'memory')).body.notes).toEqual([
                expect.objectContaining({
                    name: 'prefers-bun',
                    type: 'feedback',
                    author: { kind: 'user', userId: aliceUser.id },
                }),
            ]);
            expect((await call(alice.token, 'GET', `memory/${bobs.body.id}`)).status).toBe(404);
            expect((await call(alice.token, 'DELETE', `memory/${bobs.body.id}`)).status).toBe(404);
            expect((await call(admin.token, 'GET', 'memory')).status).toBe(403);

            await call(alice.token, 'POST', `spaces/${space.id}/memory`, input('one'));
            await call(alice.token, 'POST', `spaces/${space.id}/memory`, input('two'));
            const summary = await call(alice.token, 'GET', 'memory/summary');
            expect(summary.status).toBe(200);
            expect(summary.body.personal).toBe(1);
            expect(summary.body.spaces).toContainEqual({ spaceId: space.id, count: 2 });
            expect(summary.body.spaces.every((entry: { count: number }) => typeof entry.count === 'number')).toBe(true);
            expect((await call(bob.credential.token, 'GET', 'memory/summary')).body).toMatchObject({
                personal: 1,
                spaces: [{ spaceId: space.id, count: 2 }],
            });
        });

        test('a worker writes Space notes as an agent, and personal notes only for its owner', async () => {
            const { call, store, machines, admin, alice, aliceUser, bob, space, evesSpace, machine } =
                await fixture(dialect);
            const worker = machine.credential.token;
            const path = `spaces/${space.id}/memory`;
            const run = { 'x-clowdy-chat': 'cht_1', 'x-clowdy-run': 'run_1' };
            // A worker cannot reach a Space its owner cannot access.
            expect((await call(worker, 'GET', `spaces/${evesSpace.id}/memory`)).status).toBe(403);
            // Alice's paired machine automatically works in every unarchived Space Alice can use.
            const written = await call(worker, 'POST', path, input('agent-note'), run);
            expect(written.status).toBe(200);
            expect(written.body.author).toEqual({
                kind: 'agent',
                machineId: machine.machine.id,
                ownerUserId: aliceUser.id,
                chatId: 'cht_1',
                runId: 'run_1',
            });
            expect((await call(alice.token, 'GET', `${path}/agent-note`)).body.body).toBe(written.body.body);
            // Alice edits; the agent reads her revision and updates on top of it.
            await call(alice.token, 'PATCH', `${path}/agent-note`, { description: 'Edited by Alice' });
            expect((await call(worker, 'PATCH', `${path}/agent-note`, { body: 'x', expectedRevision: 1 })).status).toBe(
                409
            );
            expect((await call(worker, 'PATCH', `${path}/agent-note`, { body: 'x', expectedRevision: 2 })).status).toBe(
                200
            );

            // Personal memory: the machine's owner without a chat owner header.
            expect((await call(worker, 'POST', 'memory', input('owner-note'), run)).status).toBe(200);
            expect((await call(alice.token, 'GET', 'memory')).body.notes.map((note: MemoryNote) => note.name)).toEqual([
                'owner-note',
            ]);
            // Machines are strictly owner-only: Bob cannot be named as the chat owner on Alice's machine.
            const asBob = { ...run, 'x-clowdy-chat-owner': bob.user.id };
            expect((await call(worker, 'GET', 'memory', undefined, asBob)).status).toBe(403);
            expect((await call(worker, 'GET', path, undefined, asBob)).status).toBe(403);
            // Bob writes personal notes through his own paired machine.
            const bobPairing = await store.db.write(async tx =>
                machines.createPairing(tx, admin.principal, bob.user.id)
            );
            const bobMachine = await store.db.write(async tx =>
                machines.pair(tx, {
                    code: bobPairing.code,
                    machineKey: 'bob-laptop-key',
                    name: 'Bob Laptop',
                    platform: 'linux',
                    arch: 'x64',
                })
            );
            const bobWorker = bobMachine.credential.token;
            const bobsNote = await call(bobWorker, 'POST', 'memory', input('bob-note'), asBob);
            expect(bobsNote.status).toBe(200);
            expect(bobsNote.body.author).toMatchObject({ kind: 'agent', ownerUserId: bob.user.id });
            expect(
                (await call(bob.credential.token, 'GET', 'memory')).body.notes.map((note: MemoryNote) => note.name)
            ).toEqual(['bob-note']);
            expect((await call(bobWorker, 'GET', 'memory', undefined, asBob)).body.notes).toHaveLength(1);
            expect((await call(worker, 'GET', 'memory/summary')).status).toBe(403);
        });

        test('an archived Space keeps its notes readable and refuses writes', async () => {
            const { call, store, alice, team, space } = await fixture(dialect);
            const path = `spaces/${space.id}/memory`;
            await call(alice.token, 'POST', path, input('kept'));
            await store.db.write(async tx =>
                store.updateSpace(tx, alice.principal, team.id, space.id, { archived: true })
            );
            expect((await call(alice.token, 'GET', path)).body.notes).toHaveLength(1);
            expect((await call(alice.token, 'GET', `${path}/kept`)).status).toBe(200);
            expect((await call(alice.token, 'POST', path, input('new'))).status).toBe(409);
            expect((await call(alice.token, 'PATCH', `${path}/kept`, { body: 'x' })).status).toBe(409);
            expect((await call(alice.token, 'DELETE', `${path}/kept`)).status).toBe(409);
            expect((await call(alice.token, 'POST', `${path}/import`, { notes: [input('more')] })).status).toBe(409);
            expect((await call(alice.token, 'GET', 'memory/summary')).body.spaces).toContainEqual({
                spaceId: space.id,
                count: 1,
            });
        });

        test('import skips names already present, repeated names and notes past the limit', async () => {
            const { call, alice, space } = await fixture(dialect);
            const path = `spaces/${space.id}/memory`;
            await call(alice.token, 'POST', path, input('existing'));
            const imported = await call(alice.token, 'POST', `${path}/import`, {
                notes: [input('existing', { body: 'replacement' }), input('fresh'), input('fresh', { body: 'again' })],
            });
            expect(imported.body).toEqual({ imported: 1, skipped: ['existing', 'fresh'] });
            expect((await call(alice.token, 'GET', `${path}/existing`)).body.body).toBe('# existing\n\nDetails');
            expect((await call(alice.token, 'POST', `${path}/import`, { notes: [input('Bad Name')] })).status).toBe(
                400
            );
            expect((await call(alice.token, 'POST', `${path}/import`, { notes: 'none' })).status).toBe(400);

            // Full notes up to the limit fit in one import, beyond the ordinary request size.
            const full = Array.from({ length: MEMORY_LIMITS.notes }, (_, index) =>
                input(`note-${index}`, { body: 'b'.repeat(MEMORY_LIMITS.body) })
            );
            const personal = await call(alice.token, 'POST', 'memory/import', { notes: full });
            expect(personal.status).toBe(200);
            expect(personal.body).toEqual({ imported: MEMORY_LIMITS.notes, skipped: [] });
            expect((await call(alice.token, 'POST', 'memory', input('one-more'))).status).toBe(400);
            expect((await call(alice.token, 'POST', 'memory/import', { notes: [input('one-more')] })).body).toEqual({
                imported: 0,
                skipped: ['one-more'],
            });
            const many = Array.from({ length: MEMORY_LIMITS.notes + 1 }, (_, index) =>
                input(`n-${index}`, { body: '' })
            );
            expect((await call(alice.token, 'POST', `${path}/import`, { notes: many })).status).toBe(400);
        });
    });
