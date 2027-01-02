import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQL } from 'bun';

import { PostgresBackendDatabase } from '../src/backend/database';
import { BackendInvitations } from '../src/backend/invitations';
import { BackendMachines } from '../src/backend/machines';
import { migratePostgres } from '../src/backend/postgres/schema';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';

// PostgreSQL runs too when CLOWDY_TEST_POSTGRES_URL names a disposable local server; each case gets a scratch database.
const postgresUrl = process.env.CLOWDY_TEST_POSTGRES_URL;
if (postgresUrl && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(postgresUrl).hostname))
    throw new Error('Space deletion tests on PostgreSQL require a disposable local database');
type Dialect = 'sqlite' | 'postgres';
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

async function open(dialect: Dialect, directory: string): Promise<BackendStore> {
    if (dialect === 'sqlite') return await BackendStore.openSqlite(directory);
    const administrator = new SQL({ url: postgresUrl!, max: 1 });
    const name = `clowdy_space_delete_${crypto.randomUUID().replaceAll('-', '')}`;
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
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-space-delete-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = await open(dialect, directory);
    cleanup.push(async () => await store.close());
    const { admin, client: alice, user } = (await store.db.write(async tx => store.bootstrap(tx)))!;
    const bob = await store.db.write(async tx => store.createUser(tx, admin.principal, 'Bob'));
    const team = await store.db.write(async tx => store.createTeam(tx, admin.principal, 'Engineering'));
    await store.db.write(async tx => store.setMembership(tx, admin.principal, team.id, user.id, 'admin'));
    const server = startBackend(store);
    cleanup.push(() => server.stop(true));
    const call = async (
        token: string,
        method: string,
        path: string,
        body?: unknown,
        headers: Record<string, string> = {}
    ) => {
        const response = await fetch(`http://127.0.0.1:${server.port}/v1/${path}`, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
                ...headers,
            },
            body: body instanceof Uint8Array ? body.slice() : JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
    };
    const machines = new BackendMachines(store);
    const pairing = await store.db.write(async tx => machines.createPairing(tx, admin.principal, user.id));
    const machine = await store.db.write(async tx =>
        machines.pair(tx, { code: pairing.code, machineKey: 'key', name: 'Laptop', platform: 'linux', arch: 'x64' })
    );
    await store.db.write(tx =>
        tx.execute('UPDATE machines SET capabilities=$1', [JSON.stringify({ ops: ['machine.ping'] })])
    );
    /** Every row of every table, as text. */
    const dump = () =>
        store.db.read(async tx => {
            const tables = await tx.all<{ name: string }>(
                dialect === 'sqlite'
                    ? "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
                    : "SELECT tablename AS name FROM pg_tables WHERE schemaname='public'"
            );
            const rows = new Map<string, string[]>();
            for (const { name } of tables)
                rows.set(
                    name,
                    (await tx.all(`SELECT * FROM "${name}"`)).map(row =>
                        JSON.stringify(row, (_, value) => (typeof value === 'bigint' ? value.toString() : value))
                    )
                );
            return rows;
        });
    return { store, directory, admin, alice, user, bob, team, call, machine, dump };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A Space with something in every table that can hold a part of one. */
async function fullSpace(f: Fixture, name: string) {
    const { store, call, alice, bob, team, machine } = f;
    const ok = async (...args: Parameters<typeof call>) => {
        const answer = await call(...args);
        if (answer.status !== 200) throw new Error(`${args[1]} ${args[2]}: ${JSON.stringify(answer)}`);
        return answer.body;
    };
    const space = await ok(alice.token, 'POST', 'spaces', { teamId: team.id, name });
    const path = `spaces/${space.id}`;
    const worker = machine.credential.token;
    const inChat = { 'x-clowdy-chat': `cht_${name}` };

    const folder = await ok(alice.token, 'POST', `${path}/folders`, { name: 'web' });
    const label = await ok(alice.token, 'POST', `${path}/labels`, { name: 'Bug' });
    const first = await ok(alice.token, 'POST', `${path}/tasks`, { title: 'First', idempotencyKey: `key-${name}` });
    const task = await ok(alice.token, 'POST', `${path}/tasks`, {
        title: 'Second',
        parent: first.id,
        dependsOn: [first.id],
        labels: ['Bug'],
        assigneeUserId: f.user.id,
        references: [{ folderId: folder.id, path: 'README.md' }],
    });
    const closed = await ok(alice.token, 'POST', `${path}/tasks`, { title: 'Closed', status: 'done' });
    const restored = await ok(alice.token, 'POST', `${path}/tasks`, { title: 'Restored', status: 'done' });
    await ok(alice.token, 'POST', `${path}/tasks/${closed.key}/archive`, {});
    await ok(alice.token, 'POST', `${path}/tasks/${restored.key}/archive`, {});
    await ok(alice.token, 'POST', `${path}/tasks/${restored.key}/unarchive`, {});
    const comment = await ok(alice.token, 'POST', `${path}/tasks/${task.key}/comments`, { body: 'Look' });
    await ok(alice.token, 'PATCH', `${path}/tasks/${task.key}/comments/${comment.id}`, { body: 'Look here' });
    const attachment = await ok(
        alice.token,
        'POST',
        `${path}/tasks/${task.key}/attachments?name=notes.txt`,
        new TextEncoder().encode('hello'),
        { 'content-type': 'application/octet-stream' }
    );
    await ok(worker, 'PUT', `${path}/machine-chats/cht_${name}`, { projectId: 'prj', runStatus: 'running' });
    await ok(worker, 'POST', `${path}/tasks/${first.key}/claims`, undefined, inChat);
    await ok(worker, 'POST', `${path}/tasks/${first.key}/locations`, { path: '/srv/web' }, inChat);
    await ok(worker, 'POST', `${path}/tasks/${task.key}/local-chats`, { runStatus: 'running' }, inChat);
    await ok(alice.token, 'POST', `${path}/memory`, {
        name: 'build',
        description: 'How to build',
        type: 'project',
        body: 'make',
    });
    await ok(alice.token, 'PUT', `${path}/task-retention`, { archiveAfterDays: 30, deleteAfterDays: 90, revision: 0 });
    await ok(alice.token, 'PUT', `${path}/settings`, { values: { branchPrefix: 'web' }, revision: 0 });
    await ok(alice.token, 'POST', `machines/${machine.machine.id}/requests`, {
        requestId: `req-${name}`,
        op: 'machine.ping',
        spaceId: space.id,
    });
    await store.db.write(async tx => {
        await new BackendInvitations(store).issue(tx, alice.principal, {
            teamId: team.id,
            role: 'member',
            spaceAccess: 'selected',
            spaceIds: [space.id],
        });
        const { user: guest } = await store.createUser(tx, f.admin.principal, `Guest ${name}`);
        await store.setMembership(tx, f.admin.principal, team.id, guest.id, {
            role: 'member',
            spaceAccess: 'selected',
            spaceIds: [space.id],
        });
        await store.setMembership(tx, f.admin.principal, team.id, bob.user.id, 'member');
        // What only GitHub, an older version or another backend writes.
        const grant = JSON.stringify({ spaceId: space.id, repository: 'acme/web' });
        await tx.execute('INSERT INTO github_grants ("spaceId",repository,value,revision) VALUES ($1,$2,$3,1)', [
            space.id,
            'acme/web',
            grant,
        ]);
        await tx.execute('INSERT INTO github_authorizations (hash,value) VALUES ($1,$2)', [`hash-${name}`, grant]);
        await tx.execute(
            'INSERT INTO task_local_chats ("taskId","spaceId","machineId","ownerUserId","localChatId","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,1,1)',
            [task.id, space.id, machine.machine.id, f.user.id, `old-${name}`]
        );
        await tx.execute('INSERT INTO space_icons ("spaceId",icon,"updatedAt") VALUES ($1,$2,1)', [space.id, '{}']);
        await tx.execute(
            `INSERT INTO organization_mcp_servers
             (id,"teamId","spaceId","scopeKey",name,"nameLower",transport,"createdByUserId","createdAt","updatedAt")
             VALUES ($1,$2,$3,$3,'Docs','docs','http',$4,1,1)`,
            [`mcp-${name}`, team.id, space.id, f.user.id]
        );
        await tx.execute('INSERT INTO automation_device_checks VALUES ($1,$2,$3,$4,1)', [
            space.teamId,
            f.machine.machine.id,
            space.id,
            '{}',
        ]);
        await tx.execute(
            `INSERT INTO automations (id,"spaceId",name,"nameKey",enabled,version,"createdAt","updatedAt","updatedBy")
             VALUES ($1,$2,'Nightly','nightly',1,1,1,1,'{}')`,
            [`automation-${name}`, space.id]
        );
        await tx.execute(
            `INSERT INTO automation_versions ("automationId",version,document,names,"savedAt","savedBy")
             VALUES ($1,1,'{}','{}',1,'{}')`,
            [`automation-${name}`]
        );
        await tx.execute('INSERT INTO automation_schedules VALUES ($1,0,$2,99999999999999)', [
            `automation-${name}`,
            '{}',
        ]);
        await tx.execute(
            `INSERT INTO automation_runs
             (id,"spaceId","automationId",position,name,version,"machineId",state,"triggerType","plannedAt","stepsTotal",depth,
              "sentAt","takenAt","deviceSeq","createdAt",revision,"finishedAt")
             VALUES ($1,$2,$3,1,'Nightly',1,$4,$5,'schedule',1,1,1,1,1,1,1,1,$6)`,
            [
                `run-${name}`,
                space.id,
                `automation-${name}`,
                machine.machine.id,
                // One that works would be ended at once, since this device is not open to automations.
                name === 'Gone' ? 'running' : 'succeeded',
                name === 'Gone' ? null : Date.now(),
            ]
        );
        await tx.execute('INSERT INTO automation_task_triggers VALUES ($1,1,$2,$3,0)', [
            `automation-${name}`,
            space.id,
            '{}',
        ]);
        await tx.execute('INSERT INTO automation_event_triggers VALUES ($1,2,$2,$3,$4,$5,$6,0)', [
            `automation-${name}`,
            space.id,
            'connection',
            'parcel',
            '{}',
            '"team"',
        ]);
        await tx.execute('INSERT INTO automation_run_links VALUES ($1,$2)', [`run-${name}`, 'courier.test/1']);
        await tx.execute('INSERT INTO automation_chats VALUES ($1,$2,$3)', [
            machine.machine.id,
            `chat-${name}`,
            `run-${name}`,
        ]);
        await tx.execute('INSERT INTO automation_spaces VALUES ($1,1,1)', [space.id]);
        await tx.execute('INSERT INTO machine_grants ("machineId","spaceId") VALUES ($1,$2)', [
            machine.machine.id,
            space.id,
        ]);
        await tx.execute('INSERT INTO scoped_settings (scope,"subjectId",value,revision) VALUES ($1,$2,$3,1)', [
            'space-transfer',
            `old-${name}`,
            space.id,
        ]);
    });
    const ids: string[] = [space.id, first.id, task.id, closed.id, restored.id, comment.id, attachment.id, label.id];
    return { space, ids, attachment };
}

for (const dialect of ['sqlite', 'postgres'] as const)
    describe.skipIf(dialect === 'postgres' && !postgresUrl)(dialect, () => {
        test('deleting a Space erases every trace of it and nothing of another', async () => {
            const f = await fixture(dialect);
            const gone = await fullSpace(f, 'Gone');
            const kept = await fullSpace(f, 'Kept');
            const of = (rows: Map<string, string[]>, ids: string[]) =>
                [...rows].flatMap(([table, all]) =>
                    all.filter(row => ids.some(id => row.includes(id))).map(row => `${table} ${row}`)
                );
            const before = await f.dump();
            // The check is worth something only while the fixture fills each table that names a Space or a task.
            const filled = new Set(of(before, gone.ids).map(row => row.split(' ')[0]));
            const columns = await f.store.db.read(tx =>
                tx.all<{ name: string }>(
                    dialect === 'sqlite'
                        ? `SELECT DISTINCT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c
                           WHERE m.type='table' AND c.name IN ('spaceId','taskId')`
                        : `SELECT DISTINCT table_name AS name FROM information_schema.columns
                           WHERE table_schema='public' AND column_name IN ('spaceId','taskId')`
                )
            );
            expect(columns.map(({ name }) => name).filter(name => !filled.has(name))).toEqual(['personal_spaces']);
            const files = join(f.directory, 'task-attachments');
            expect(existsSync(join(files, gone.attachment.id))).toBe(true);

            expect(await f.call(f.alice.token, 'DELETE', `spaces/${gone.space.id}`)).toEqual({
                status: 200,
                body: { spaceId: gone.space.id },
            });

            const after = await f.dump();
            expect(of(after, gone.ids).filter(row => !row.startsWith('audit_events '))).toEqual([]);
            expect(after.get('audit_events')!.at(-1)).toContain('space.deleted');
            expect(of(after, kept.ids)).toEqual(of(before, kept.ids));
            // Nothing says anymore whose the run was, and its device is still told to stop it.
            expect(after.get('automation_stops')).toHaveLength(1);
            expect(after.get('automation_stops')![0]).toContain('run-Gone');
            expect(after.get('automations')).toHaveLength(1);
            expect(after.get('automation_versions')).toHaveLength(1);
            expect(after.get('automation_schedules')).toHaveLength(1);
            expect(after.get('automation_task_triggers')).toHaveLength(1);
            expect(after.get('automation_event_triggers')).toHaveLength(1);
            expect(after.get('automation_run_links')).toHaveLength(1);
            expect(after.get('automation_chats')).toHaveLength(1);
            expect(after.get('task_attachment_deletions')).toEqual([]);
            expect(readdirSync(files)).toEqual([kept.attachment.id]);
            if (dialect === 'sqlite')
                expect(await f.store.db.read(tx => tx.all('PRAGMA foreign_key_check'))).toEqual([]);
            expect((await f.call(f.alice.token, 'GET', `spaces/${gone.space.id}`)).status).toBe(404);
            // The machine that worked in it is told that it is gone, not that it may not enter.
            expect(
                await f.call(f.machine.credential.token, 'GET', `spaces/${gone.space.id}/settings/resolved`)
            ).toMatchObject({ status: 404, body: { error: 'not_found' } });
        });

        test('only an administrator deletes a Space, and never the Personal one', async () => {
            const f = await fixture(dialect);
            const { space } = await fullSpace(f, 'Shared');
            expect((await f.call(f.bob.credential.token, 'DELETE', `spaces/${space.id}`)).status).toBe(403);
            expect((await f.call(f.machine.credential.token, 'DELETE', `spaces/${space.id}`)).status).toBe(403);

            await f.store.db.write(tx =>
                tx.execute('INSERT INTO personal_spaces ("userId","spaceId") VALUES ($1,$2)', [f.user.id, space.id])
            );
            expect((await f.call(f.alice.token, 'DELETE', `spaces/${space.id}`)).status).toBe(409);
            expect((await f.call(f.alice.token, 'GET', `spaces/${space.id}`)).status).toBe(200);
        });
    });
