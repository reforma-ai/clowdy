import { Database } from 'bun:sqlite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQL } from 'bun';

import { PostgresBackendDatabase } from '../src/backend/database';
import { importSqliteSnapshot } from '../src/backend/postgres/importSqlite';
import { migratePostgres } from '../src/backend/postgres/schema';
import { openBackendSqlite, SCHEMA_VERSION } from '../src/backend/sqlite';
import { BackendStore } from '../src/backend/store';

// Require an explicit local PostgreSQL instance. Each case owns a scratch database.
const testUrl = process.env.CLOWDY_TEST_POSTGRES_URL;
if (testUrl && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(testUrl).hostname)) {
    throw new Error('PostgreSQL import tests require a disposable local database');
}

const postgres = testUrl ? describe : describe.skip;
postgres('PostgreSQL snapshot import', () => {
    let administrator: SQL;
    let sql: SQL;
    let databaseName: string | undefined;
    let databaseUrl: string;
    let directory: string;
    let snapshot: string;

    beforeAll(() => {
        administrator = new SQL({ url: testUrl!, max: 1 });
    });
    afterAll(async () => {
        await administrator.close();
    });
    beforeEach(async () => {
        directory = mkdtempSync(join(tmpdir(), 'clowdy-postgres-import-'));
        snapshot = join(directory, 'snapshot.sqlite');
        const name = `clowdy_import_${crypto.randomUUID().replaceAll('-', '')}`;
        await administrator.unsafe(`CREATE DATABASE "${name}" TEMPLATE template0`);
        databaseName = name;
        const url = new URL(testUrl!);
        url.pathname = name;
        databaseUrl = url.href;
        sql = new SQL({ url: databaseUrl, bigint: true, max: 1 });
    });
    afterEach(async () => {
        try {
            if (databaseName) {
                await sql?.close();
                await administrator.unsafe(`DROP DATABASE "${databaseName}"`);
                databaseName = undefined;
            }
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    function fixture(prepare?: (db: Database) => void, evolved = false) {
        const source = join(directory, 'source');
        let { db } = openBackendSqlite(source);
        if (evolved) {
            db.exec(`
                DROP TABLE client_trust_requests;
                DROP TABLE client_trust;
                DROP TABLE client_trust_anchors;
                DROP TABLE session_metadata;
                DROP TABLE task_attachments;
                PRAGMA user_version=28;
            `);
            db.close();
            ({ db } = openBackendSqlite(source));
        }
        db.run("INSERT INTO identity (id) VALUES ('backend-preserved')");
        db.exec(`
            INSERT INTO users (id,name) VALUES ('user','Ada');
            INSERT INTO credentials VALUES ('phone-hash','{}');
            INSERT INTO credential_lifecycle VALUES ('phone-hash','phone','user',NULL);
            INSERT INTO push_registrations VALUES ('phone','android','app.clowdy.mobile','fcm-test-token','en','chats',0,1,1,5,1);
            INSERT INTO machines (id,machineKey,name,ownerUserId,platform,arch,createdAt) VALUES ('push-machine','push-key','Computer','user','linux','x64',1);
            INSERT INTO push_deliveries VALUES ('phone','push-machine','cht_shown',5,1,123);
            INSERT INTO push_deliveries VALUES ('phone','push-machine','cht_removed',8,0,124);
            INSERT INTO push_sync_state VALUES ('push-machine',8);
            INSERT INTO web_push_keys VALUES (1,'vapid-public','vapid-private','mailto:push@example.com',123);
            INSERT INTO browser_sessions VALUES ('web-session','web-hash','web-proof','web-csrf','user','https://clowdy.app',9999999999999);
            INSERT INTO web_push_registrations VALUES ('web-session','https://push.example.com/token','p256dh','auth','en','chats',0,1,1,456);
            INSERT INTO teams VALUES ('team','Cloud');
            INSERT INTO organization_icons VALUES ('team','data:image/png;base64,AP+AQQ==',789);
            INSERT INTO memberships VALUES ('team','user','admin','all');
            INSERT INTO spaces (id,teamId,name) VALUES ('space','team','Project');
            INSERT INTO task_statuses VALUES ('status','space','To do','todo',0);
            INSERT INTO tasks (id,spaceId,number,title,description,statusId,parentId,createdBy,createdAt,updatedAt,closedAt,revision) VALUES ('task','space',1,'Preserved','Description','status',NULL,'{}',123,456,NULL,7);
            INSERT INTO task_assignees VALUES ('task',0,'user','user','Ada'), ('task',1,'role','review','Reviewer');
            INSERT INTO task_labels VALUES ('label','space','Blocked','#eb5757');
            INSERT INTO task_references (taskId,position,folderId,path) VALUES ('task',0,'app','dist/');
            INSERT INTO task_references (taskId,position,kind,url,title) VALUES ('task',1,'url','https://example.com/build','Build');
            INSERT INTO task_attachments VALUES ('attachment','task','image.png','image/png',4,123,'{}',NULL);
            INSERT INTO user_profiles VALUES ('user','data:image/png;base64,AP+AQQ==');
            INSERT INTO scoped_settings VALUES ('user','user','{"theme":"dark"}',9007199254740993);
            INSERT INTO audit_events VALUES (9007199254740993,123,'{}','retained',NULL,NULL,'{}');
            INSERT INTO audit_events VALUES (9007199254740999,124,'{}','deleted',NULL,NULL,'{}');
            DELETE FROM audit_events WHERE action='deleted';
        `);
        prepare?.(db);
        db.run('VACUUM INTO ?', [snapshot]);
        db.close();
    }

    async function applicationTables() {
        return await sql`SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename`;
    }

    async function prepareLegacyOutputs() {
        await sql`DELETE FROM task_references WHERE kind='url'`;
        await sql`ALTER TABLE task_references DROP COLUMN kind, DROP COLUMN url, DROP COLUMN title`;
        await sql`ALTER TABLE task_references ALTER COLUMN "folderId" SET NOT NULL, ALTER COLUMN path SET NOT NULL`;
    }

    test.each([false, true])(
        'imports exact values and deleted sequence high-water marks (evolved=%s)',
        async evolved => {
            fixture(db => db.run("INSERT INTO task_attachment_deletions VALUES ('att_pending','team',135,0)"), evolved);
            const before = readFileSync(snapshot);
            await importSqliteSnapshot(sql, snapshot);
            await migratePostgres(sql);
            expect(Array.from(await sql`SELECT * FROM identity`)).toEqual([{ id: 'backend-preserved' }]);
            expect(Array.from(await sql`SELECT * FROM web_push_keys`)).toEqual([
                {
                    id: 1n,
                    publicKey: 'vapid-public',
                    privateKey: 'vapid-private',
                    subject: 'mailto:push@example.com',
                    createdAt: 123n,
                },
            ]);
            expect(Array.from(await sql`SELECT endpoint, "updatedAt" FROM web_push_registrations`)).toEqual([
                { endpoint: 'https://push.example.com/token', updatedAt: 456n },
            ]);
            expect(Array.from(await sql`SELECT token,"drawsStatus" FROM push_registrations`)).toEqual([
                { token: 'fcm-test-token', drawsStatus: 1n },
            ]);
            expect(
                Array.from(await sql`SELECT "chatId",revision,active FROM push_deliveries ORDER BY "chatId"`)
            ).toEqual([
                { chatId: 'cht_removed', revision: 8n, active: 0n },
                { chatId: 'cht_shown', revision: 5n, active: 1n },
            ]);
            expect(Array.from(await sql`SELECT * FROM push_sync_state`)).toEqual([
                { machineId: 'push-machine', revision: 8n },
            ]);
            expect(
                Array.from(await sql`SELECT kind,"folderId",path,url,title FROM task_references ORDER BY position`)
            ).toEqual([
                { kind: 'file', folderId: 'app', path: 'dist/', url: null, title: null },
                { kind: 'url', folderId: null, path: null, url: 'https://example.com/build', title: 'Build' },
            ]);
            expect(Array.from(await sql`SELECT "createdAt", "updatedAt", revision FROM tasks`)).toEqual([
                { createdAt: 123n, updatedAt: 456n, revision: 7n },
            ]);
            expect(Array.from(await sql`SELECT id, "teamId", size, "retryAt" FROM task_attachment_deletions`)).toEqual([
                { id: 'att_pending', teamId: 'team', size: 135n, retryAt: 0n },
            ]);
            expect(Array.from(await sql`SELECT revision FROM scoped_settings`)).toEqual([
                { revision: 9007199254740993n },
            ]);
            expect(Array.from(await sql`SELECT "teamId", icon, "updatedAt" FROM organization_icons`)).toEqual([
                { teamId: 'team', icon: 'data:image/png;base64,AP+AQQ==', updatedAt: 789n },
            ]);
            expect(Array.from(await sql`SELECT avatar FROM user_profiles`)).toEqual([
                { avatar: 'data:image/png;base64,AP+AQQ==' },
            ]);
            expect(Array.from(await sql`SELECT name,"mediaType",size FROM task_attachments`)).toEqual([
                { name: 'image.png', mediaType: 'image/png', size: 4n },
            ]);
            expect(
                Array.from(
                    await sql`INSERT INTO audit_events (at,actor,action,detail) VALUES (125,'{}','new','{}') RETURNING seq`
                )
            ).toEqual([{ seq: 9007199254741000n }]);
            expect(readFileSync(snapshot)).toEqual(before);
        }
    );

    test('upgrades PostgreSQL from v43 with desktop metadata and organization icon ownership', async () => {
        await migratePostgres(sql);
        await sql`DROP TABLE organization_icons`;
        await sql`ALTER TABLE session_metadata DROP COLUMN platform, DROP COLUMN "machineId"`;
        await sql`ALTER TABLE desktop_authorizations DROP COLUMN "deviceName", DROP COLUMN platform`;
        await sql`ALTER TABLE pairings DROP COLUMN "linkCredentialId"`;
        await sql`INSERT INTO session_metadata (id,"userAgent",name,"updatedAt") VALUES ('desktop','Clowdy','Laptop',123)`;
        await sql`UPDATE clowdy_postgres_schema SET version=43`;
        await migratePostgres(sql);
        expect(Array.from(await sql`SELECT version FROM clowdy_postgres_schema`)).toEqual([
            { version: BigInt(SCHEMA_VERSION) },
        ]);
        expect(Array.from(await sql`SELECT * FROM session_metadata`)).toEqual([
            { id: 'desktop', userAgent: 'Clowdy', name: 'Laptop', updatedAt: 123n, platform: null, machineId: null },
        ]);
        await sql`UPDATE session_metadata SET platform='darwin',"machineId"='machine' WHERE id='desktop'`;
        await sql`INSERT INTO desktop_authorizations (id,hash,state,"expiresAt",code,"deviceName",platform)
            VALUES ('authorization','hash','state',123,'code','Laptop','darwin')`;
        await sql`INSERT INTO users (id,name) VALUES ('user','User')`;
        await sql`INSERT INTO pairings (hash,"ownerUserId","expiresAt","linkCredentialId") VALUES ('hash','user',123,'desktop')`;
        expect(Array.from(await sql`SELECT "deviceName",platform FROM desktop_authorizations`)).toEqual([
            { deviceName: 'Laptop', platform: 'darwin' },
        ]);
        expect(Array.from(await sql`SELECT "linkCredentialId" FROM pairings`)).toEqual([
            { linkCredentialId: 'desktop' },
        ]);
        expect(
            Array.from(
                await sql`SELECT indexname FROM pg_indexes WHERE schemaname='public' AND indexname='session_metadata_machine'`
            )
        ).toEqual([{ indexname: 'session_metadata_machine' }]);
        await expect(
            sql`INSERT INTO organization_icons VALUES ('missing', 'data:image/png;base64,AA==', 1)`
        ).rejects.toThrow();
        await sql`INSERT INTO teams VALUES ('team', 'Team')`;
        await sql`INSERT INTO organization_icons VALUES ('team', 'data:image/png;base64,AA==', 1)`;
        await migratePostgres(sql);
        expect(Array.from(await sql`SELECT "teamId", icon, "updatedAt" FROM organization_icons`)).toEqual([
            { teamId: 'team', icon: 'data:image/png;base64,AA==', updatedAt: 1n },
        ]);
    });

    test('upgrades PostgreSQL v50 with singleton Web Push keys and session subscriptions', async () => {
        await migratePostgres(sql);
        await sql.unsafe('DROP TABLE web_push_registrations; DROP TABLE web_push_keys');
        await sql`UPDATE clowdy_postgres_schema SET version=50`;

        await migratePostgres(sql);

        expect(Array.from(await sql`SELECT version FROM clowdy_postgres_schema`)).toEqual([
            { version: BigInt(SCHEMA_VERSION) },
        ]);
        await sql`INSERT INTO users (id,name) VALUES ('ada','Ada')`;
        await sql`INSERT INTO browser_sessions VALUES ('session','hash','proof','csrf','ada','https://clowdy.app',100)`;
        await sql`INSERT INTO web_push_keys VALUES (1,'public','private','mailto:test@example.com',1)`;
        await expect(
            sql`INSERT INTO web_push_keys VALUES (2,'public','private','mailto:test@example.com',1)`
        ).rejects.toThrow();
        await sql`INSERT INTO web_push_registrations VALUES ('session','https://push.example.com/token','p256dh','auth','en','chats',0,1,1,1)`;
        await sql`DELETE FROM browser_sessions WHERE id='session'`;
        expect(Array.from(await sql`SELECT * FROM web_push_registrations`)).toEqual([]);
        expect(Array.from(await sql`SELECT id FROM web_push_keys`)).toEqual([{ id: 1n }]);
        await migratePostgres(sql);
    });

    test('upgrades PostgreSQL v52 with a place for what devices say about automations', async () => {
        await migratePostgres(sql);
        await sql.unsafe('DROP TABLE automation_device_checks');
        await sql`UPDATE clowdy_postgres_schema SET version=52`;

        await migratePostgres(sql);

        expect(Array.from(await sql`SELECT version FROM clowdy_postgres_schema`)).toEqual([
            { version: BigInt(SCHEMA_VERSION) },
        ]);
        await sql`INSERT INTO teams VALUES ('team', 'Team')`;
        await sql`INSERT INTO users (id, name) VALUES ('ada', 'Ada')`;
        await sql`INSERT INTO machines (id,"machineKey",name,"ownerUserId",platform,arch,"createdAt") VALUES ('machine','key','Computer','ada','linux','x64',1)`;
        await sql`INSERT INTO automation_device_checks VALUES ('team','machine','','{}',1)`;
        await expect(sql`INSERT INTO automation_device_checks VALUES ('team','gone','','{}',1)`).rejects.toThrow();
    });

    test('upgrades PostgreSQL v53 with a place for automations and their runs', async () => {
        const tables = [
            'automation_stops',
            'automation_answers',
            'automation_calls',
            'automation_chats',
            'automation_run_links',
            'automation_task_triggers',
            'automation_event_triggers',
            'automation_runs',
            'automation_schedules',
            'automation_versions',
            'automations',
            'automation_spaces',
        ];
        await migratePostgres(sql);
        await sql.unsafe(tables.map(table => `DROP TABLE ${table}`).join(';'));
        await sql`UPDATE clowdy_postgres_schema SET version=53`;

        await migratePostgres(sql);

        expect(Array.from(await sql`SELECT version FROM clowdy_postgres_schema`)).toEqual([
            { version: BigInt(SCHEMA_VERSION) },
        ]);
        for (const table of tables) expect(Array.from(await sql.unsafe(`SELECT * FROM ${table}`))).toEqual([]);
    });

    test('upgrades PostgreSQL v54: the one person of a task becomes its list', async () => {
        await migratePostgres(sql);
        const shape = async () =>
            Array.from(
                await sql`SELECT c.relname AS name, a.attnum AS n, a.attname AS part, format_type(a.atttypid, a.atttypmod) || a.attnotnull AS is
                    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace s ON s.oid=c.relnamespace
                    WHERE s.nspname='public' AND c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped
                    UNION ALL SELECT conrelid::regclass::text, 0, conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace='public'::regnamespace
                    UNION ALL SELECT tablename, 0, indexname, indexdef FROM pg_indexes WHERE schemaname='public'
                    ORDER BY 1, 2, 3, 4`
            );
        const fresh = await shape();
        await sql.unsafe(`
            DROP TABLE task_assignees;
            UPDATE clowdy_postgres_schema SET version=54;
            INSERT INTO users (id, name) VALUES ('ada', 'Ada'), ('left', 'Dana, who left');
            INSERT INTO teams VALUES ('team', 'Team');
            INSERT INTO spaces (id,"teamId",name) VALUES ('space','team','Project');
            INSERT INTO task_statuses VALUES ('status','space','To do','todo',0);
            INSERT INTO tasks (id,"spaceId",number,title,description,"statusId","parentId","assigneeUserId","createdBy","createdAt","updatedAt","closedAt",revision) VALUES
                ('t1','space',1,'Write the importer','Text','status',NULL,'ada','{}',1,2,NULL,7),
                ('t2','space',2,'Check the invoices','','status','t1','left','{}',1,2,NULL,3),
                ('t3','space',3,'Nobody yet','','status',NULL,NULL,'{}',1,2,NULL,1);`);

        await migratePostgres(sql);

        expect(Array.from(await sql`SELECT version FROM clowdy_postgres_schema`)).toEqual([
            { version: BigInt(SCHEMA_VERSION) },
        ]);
        expect(Array.from(await sql`SELECT * FROM task_assignees ORDER BY "taskId"`)).toEqual([
            { taskId: 't1', position: 0n, kind: 'user', assigneeId: 'ada', name: 'Ada' },
            { taskId: 't2', position: 0n, kind: 'user', assigneeId: 'left', name: 'Dana, who left' },
        ]);
        expect(Array.from(await sql`SELECT id, "parentId", revision FROM tasks ORDER BY id`)).toEqual([
            { id: 't1', parentId: null, revision: 7n },
            { id: 't2', parentId: 't1', revision: 3n },
            { id: 't3', parentId: null, revision: 1n },
        ]);
        // The upgrade destroys nothing: a hosted database takes no copy, so the old column keeps what it said.
        expect(Array.from(await sql`SELECT id, "assigneeUserId" AS who FROM tasks ORDER BY id`)).toEqual([
            { id: 't1', who: 'ada' },
            { id: 't2', who: 'left' },
            { id: 't3', who: null },
        ]);
        expect(await shape()).toEqual(fresh);
    });

    test('upgrades PostgreSQL v55: a task can start automations, and the runs there are stay', async () => {
        await migratePostgres(sql);
        const columns = [
            'triggerWhen',
            'taskId',
            'taskKey',
            'taskTitle',
            'depth',
            'causedBy',
            'subjectKey',
            'event',
            'outsider',
        ];
        await sql.unsafe(`
            DROP TABLE automation_chats;
            DROP TABLE automation_task_triggers;
            DROP TABLE automation_run_links;
            DROP TABLE automation_event_triggers;
            DROP TABLE integration_events;
            DROP TABLE integration_connections;
            ALTER TABLE automation_runs ${columns.map(name => `DROP COLUMN "${name}"`).join(', ')};
            UPDATE clowdy_postgres_schema SET version=55;
            INSERT INTO users (id, name) VALUES ('ada', 'Ada');
            INSERT INTO teams VALUES ('team', 'Team');
            INSERT INTO spaces (id,"teamId",name) VALUES ('space','team','Project');
            INSERT INTO machines (id,"machineKey",name,"ownerUserId",platform,arch,"createdAt") VALUES ('machine','key','Computer','ada','linux','x64',1);
            INSERT INTO automations (id,"spaceId",name,"nameKey",enabled,version,"createdAt","updatedAt","updatedBy") VALUES ('automation','space','Nightly','nightly',1,1,1,1,'{}');
            INSERT INTO automation_runs (id,"spaceId","automationId",position,name,version,"machineId",state,"triggerType","plannedAt","stepsTotal","deviceSeq","createdAt",revision)
                VALUES ('run','space','automation',1,'Nightly',1,'machine','succeeded','schedule',1,1,1,1,1);`);

        await migratePostgres(sql);

        expect(Array.from(await sql`SELECT version FROM clowdy_postgres_schema`)).toEqual([
            { version: BigInt(SCHEMA_VERSION) },
        ]);
        expect(Array.from(await sql`SELECT id, depth, "taskId" FROM automation_runs`)).toEqual([
            { id: 'run', depth: 1n, taskId: null },
        ]);
        expect(Array.from(await sql`SELECT * FROM automation_task_triggers`)).toEqual([]);
        expect(Array.from(await sql`SELECT 1 FROM pg_indexes WHERE indexname='automation_runs_task'`)).toHaveLength(1);
    });

    test('upgrades PostgreSQL v56: services can be connected, and a run about a task is still about it', async () => {
        await migratePostgres(sql);
        await sql.unsafe(`
            DROP TABLE integration_events;
            DROP TABLE integration_connections;
            DROP TABLE automation_run_links;
            DROP TABLE automation_event_triggers;
            ALTER TABLE automation_runs DROP COLUMN "subjectKey", DROP COLUMN event, DROP COLUMN outsider;
            UPDATE clowdy_postgres_schema SET version=56;
            INSERT INTO users (id, name) VALUES ('ada', 'Ada');
            INSERT INTO teams VALUES ('team', 'Team');
            INSERT INTO spaces (id,"teamId",name) VALUES ('space','team','Project');
            INSERT INTO machines (id,"machineKey",name,"ownerUserId",platform,arch,"createdAt") VALUES ('machine','key','Computer','ada','linux','x64',1);
            INSERT INTO automations (id,"spaceId",name,"nameKey",enabled,version,"createdAt","updatedAt","updatedBy") VALUES ('automation','space','Fix','fix',1,1,1,1,'{}');
            INSERT INTO automation_runs (id,"spaceId","automationId",position,name,version,"machineId",state,"triggerType","plannedAt","stepsTotal","deviceSeq","createdAt",revision,"taskId","taskKey","taskTitle") VALUES
                ('about','space','automation',1,'Fix',1,'machine','failed','task',1,1,1,1,1,'task','PRO-1','A bug'),
                ('alone','space','automation',2,'Fix',1,'machine','succeeded','schedule',1,1,1,1,2,NULL,NULL,NULL);`);

        await migratePostgres(sql);

        expect(Array.from(await sql`SELECT version FROM clowdy_postgres_schema`)).toEqual([
            { version: BigInt(SCHEMA_VERSION) },
        ]);
        expect(
            Array.from(await sql`SELECT id, "subjectKey", event, outsider FROM automation_runs ORDER BY id`)
        ).toEqual([
            { id: 'about', subjectKey: 'task', event: null, outsider: 0n },
            { id: 'alone', subjectKey: null, event: null, outsider: 0n },
        ]);
        for (const table of ['integration_connections', 'integration_events', 'automation_event_triggers'])
            expect(Array.from(await sql.unsafe(`SELECT * FROM ${table}`))).toEqual([]);
        expect(Array.from(await sql`SELECT 1 FROM pg_indexes WHERE indexname='automation_runs_subject'`)).toHaveLength(
            1
        );
    });

    test('upgrades PostgreSQL v57: accounts can share an address, and the connections there are stay', async () => {
        await migratePostgres(sql);
        await sql.unsafe(`
            ALTER TABLE integration_connections DROP COLUMN "accountKey";
            ALTER TABLE automation_runs DROP COLUMN checkout;
            UPDATE clowdy_postgres_schema SET version=57;
            INSERT INTO teams VALUES ('team', 'Team');
            INSERT INTO integration_connections VALUES ('int_1','team','courier','North','north','North','https://cloud.test/1','sealed',1,2);`);

        await migratePostgres(sql);

        expect(Array.from(await sql`SELECT version FROM clowdy_postgres_schema`)).toEqual([
            { version: BigInt(SCHEMA_VERSION) },
        ]);
        expect(Array.from(await sql`SELECT id, "accountKey" FROM integration_connections`)).toEqual([
            { id: 'int_1', accountKey: null },
        ]);
        expect(Array.from(await sql`SELECT checkout FROM automation_runs`)).toEqual([]);
        await sql`UPDATE integration_connections SET "accountKey"='11'`;
        expect(
            await sql`INSERT INTO integration_connections SELECT 'int_2', "teamId", service, 'South', 'south', account, address, "values", 1, 2, '11' FROM integration_connections`.catch(
                ({ errno }) => errno
            )
        ).toBe('23505');
    });

    test('upgrades PostgreSQL v49 without push delivery tables to the current schema', async () => {
        await migratePostgres(sql);
        await sql.unsafe('DROP TABLE push_deliveries; DROP TABLE push_sync_state');
        await sql`UPDATE clowdy_postgres_schema SET version=49`;
        await sql`INSERT INTO users (id, name) VALUES ('ada', 'Ada')`;
        await sql`INSERT INTO credentials VALUES ('hash', '{}')`;
        await sql`INSERT INTO credential_lifecycle VALUES ('hash', 'credential', 'ada', NULL)`;
        await sql`INSERT INTO push_registrations VALUES ('credential', 'android', 'app', 'token', 'en', 'chats', 0, 1, 1, 5, 1)`;
        await sql`INSERT INTO machines (id,"machineKey",name,"ownerUserId",platform,arch,"createdAt") VALUES ('machine','key','Computer','ada','linux','x64',1)`;

        await migratePostgres(sql);

        expect(Array.from(await sql`SELECT version FROM clowdy_postgres_schema`)).toEqual([
            { version: BigInt(SCHEMA_VERSION) },
        ]);
        expect(Array.from(await sql`SELECT token, "drawsStatus" FROM push_registrations`)).toEqual([
            { token: 'token', drawsStatus: 1n },
        ]);
        await sql`INSERT INTO push_deliveries VALUES ('credential','machine','cht_1',1,1,100)`;
        await sql`INSERT INTO push_sync_state VALUES ('machine',1)`;
        await migratePostgres(sql);
        expect(Array.from(await sql`SELECT "chatId",revision,active FROM push_deliveries`)).toEqual([
            { chatId: 'cht_1', revision: 1n, active: 1n },
        ]);
        expect(Array.from(await sql`SELECT * FROM push_sync_state`)).toEqual([{ machineId: 'machine', revision: 1n }]);
    });

    test('upgrades PostgreSQL v48 and keeps old phones on plain notifications', async () => {
        await migratePostgres(sql);
        await sql.unsafe('DROP TABLE push_deliveries; DROP TABLE push_sync_state');
        await sql.unsafe('ALTER TABLE push_registrations DROP COLUMN "drawsStatus"');
        await sql`UPDATE clowdy_postgres_schema SET version=48`;
        await sql`INSERT INTO users (id, name) VALUES ('ada', 'Ada')`;
        await sql`INSERT INTO credentials VALUES ('hash', '{}')`;
        await sql`INSERT INTO credential_lifecycle VALUES ('hash', 'credential', 'ada', NULL)`;
        await sql`INSERT INTO push_registrations VALUES ('credential', 'android', 'app', 'token', 'en', 'chats', 0, 1, 1, 5)`;

        await migratePostgres(sql);

        expect(Array.from(await sql`SELECT version FROM clowdy_postgres_schema`)).toEqual([
            { version: BigInt(SCHEMA_VERSION) },
        ]);
        expect(Array.from(await sql`SELECT token, "drawsStatus" FROM push_registrations`)).toEqual([
            { token: 'token', drawsStatus: 0n },
        ]);
        await sql`UPDATE push_registrations SET "drawsStatus"=1`;
        await migratePostgres(sql);
        expect(Array.from(await sql`SELECT "drawsStatus" FROM push_registrations`)).toEqual([{ drawsStatus: 1n }]);
    });

    test('upgrades PostgreSQL v47 with room for phones that go with their session', async () => {
        await migratePostgres(sql);
        await sql.unsafe('DROP TABLE push_deliveries; DROP TABLE push_sync_state; DROP TABLE push_registrations');
        await sql`UPDATE clowdy_postgres_schema SET version=47`;

        await migratePostgres(sql);

        expect(Array.from(await sql`SELECT version FROM clowdy_postgres_schema`)).toEqual([
            { version: BigInt(SCHEMA_VERSION) },
        ]);
        await sql`INSERT INTO users (id, name) VALUES ('ada', 'Ada')`;
        await sql`INSERT INTO credentials VALUES ('hash', '{}')`;
        await sql`INSERT INTO credential_lifecycle VALUES ('hash', 'credential', 'ada', NULL)`;
        await sql`INSERT INTO push_registrations VALUES ('credential', 'android', 'app', 'token', 'en', 'chats', 0, 1, 1, 5, 0)`;
        await sql`DELETE FROM credentials WHERE hash='hash'`;
        expect(Array.from(await sql`SELECT * FROM push_registrations`)).toEqual([]);
    });

    test('upgrades PostgreSQL v46 to v47 with room for usage totals', async () => {
        await migratePostgres(sql);
        await sql.unsafe('DROP TABLE usage_periods; DROP TABLE usage_sources');
        await sql`UPDATE clowdy_postgres_schema SET version=46`;

        await migratePostgres(sql);

        expect(Array.from(await sql`SELECT version FROM clowdy_postgres_schema`)).toEqual([
            { version: BigInt(SCHEMA_VERSION) },
        ]);
        expect(Array.from(await sql`SELECT * FROM usage_periods`)).toEqual([]);
        expect(Array.from(await sql`SELECT * FROM usage_sources`)).toEqual([]);
    });

    test('upgrades PostgreSQL v45 to v46 by backfilling Backlog first on existing Spaces without duplicating it', async () => {
        await migratePostgres(sql);
        await sql`INSERT INTO teams (id, name) VALUES ('team', 'Team')`;
        await sql`INSERT INTO spaces (id, "teamId", name) VALUES ('space_legacy', 'team', 'Legacy'), ('space_backlog', 'team', 'Has Backlog'), ('space_empty', 'team', 'Uninitialized')`;
        await sql`INSERT INTO task_spaces ("spaceId", prefix, "nextNumber", revision) VALUES ('space_legacy', 'LEG', 2, 5), ('space_backlog', 'BAC', 1, 3)`;
        await sql`INSERT INTO task_statuses (id, "spaceId", name, category, position) VALUES
            ('sts_leg_todo', 'space_legacy', 'To do', 'todo', 0),
            ('sts_leg_active', 'space_legacy', 'In progress', 'active', 1),
            ('sts_bac_backlog', 'space_backlog', 'Backlog', 'backlog', 0),
            ('sts_bac_todo', 'space_backlog', 'To do', 'todo', 1)`;
        await sql`UPDATE clowdy_postgres_schema SET version=45`;

        await migratePostgres(sql);
        expect(Array.from(await sql`SELECT version FROM clowdy_postgres_schema`)).toEqual([
            { version: BigInt(SCHEMA_VERSION) },
        ]);
        expect(
            Array.from(
                await sql`SELECT name, category, position FROM task_statuses WHERE "spaceId"='space_legacy' ORDER BY position`
            )
        ).toEqual([
            { name: 'Backlog', category: 'backlog', position: 0n },
            { name: 'To do', category: 'todo', position: 1n },
            { name: 'In progress', category: 'active', position: 2n },
        ]);
        expect(
            Array.from(
                await sql`SELECT id, category, position FROM task_statuses WHERE "spaceId"='space_backlog' ORDER BY position`
            )
        ).toEqual([
            { id: 'sts_bac_backlog', category: 'backlog', position: 0n },
            { id: 'sts_bac_todo', category: 'todo', position: 1n },
        ]);
        expect(Array.from(await sql`SELECT "spaceId", revision FROM task_spaces ORDER BY "spaceId"`)).toEqual([
            { spaceId: 'space_backlog', revision: 3n },
            { spaceId: 'space_legacy', revision: 6n },
        ]);

        // Re-running migratePostgres at the current version is a no-op.
        await migratePostgres(sql);
        expect(
            Array.from(
                await sql`SELECT category, position FROM task_statuses WHERE "spaceId"='space_legacy' ORDER BY position`
            )
        ).toEqual([
            { category: 'backlog', position: 0n },
            { category: 'todo', position: 1n },
            { category: 'active', position: 2n },
        ]);
        expect(Array.from(await sql`SELECT revision FROM task_spaces WHERE "spaceId"='space_legacy'`)).toEqual([
            { revision: 6n },
        ]);
    });

    test('organization store returns numeric icon timestamps and enriched rename metadata on PostgreSQL', async () => {
        await migratePostgres(sql);
        const store = await BackendStore.open(new PostgresBackendDatabase(databaseUrl), { directory });
        try {
            const local = (await store.db.write(tx => store.bootstrap(tx)))!;
            const team = await store.db.write(tx => store.createClientOrganization(tx, local.user.id, 'Team'));
            const uploaded = await store.db.write(tx =>
                store.setOrganizationIcon(tx, local.client.principal, team.id, {
                    bytes: new Uint8Array([0, 128, 255]),
                    mediaType: 'image/png',
                })
            );
            expect(await store.db.read(tx => store.teams(tx, local.client.principal))).toContainEqual({
                id: team.id,
                name: 'Team',
                role: 'admin',
                iconUpdatedAt: uploaded.iconUpdatedAt,
            });
            expect(await store.db.read(tx => store.organizationIcon(tx, local.admin.principal, team.id))).toEqual({
                bytes: Buffer.from([0, 128, 255]),
                mediaType: 'image/png',
                updatedAt: uploaded.iconUpdatedAt,
            });
            expect(
                await store.db.write(tx => store.renameOrganization(tx, local.client.principal, team.id, 'Renamed'))
            ).toEqual({
                ...team,
                name: 'Renamed',
                role: 'admin',
                iconUpdatedAt: uploaded.iconUpdatedAt,
            });
            await store.db.write(tx => store.clearOrganizationIcon(tx, local.admin.principal, team.id));
            expect(await store.db.read(tx => store.organizationIcon(tx, local.client.principal, team.id))).toBeNull();
        } finally {
            await store.close();
        }
    });

    test('preserves rowid order independently of keys and continues after imported rows', async () => {
        fixture();
        // Edit the exported snapshot so its explicit rowids are the source of truth.
        const db = new Database(snapshot);
        db.exec(`
            INSERT INTO machines (id,machineKey,name,ownerUserId,platform,arch,createdAt)
                VALUES ('machine','key','Machine','user','linux','x64',1);
            INSERT INTO tasks (id,spaceId,number,title,description,statusId,createdBy,createdAt,updatedAt,revision)
                VALUES ('z','space',2,'Z','','status','{}',123,123,1),
                       ('a','space',3,'A','','status','{}',123,123,1),
                       ('new','space',4,'New','','status','{}',123,123,1);
            INSERT INTO task_deps (rowid,taskId,dependsOnId)
                VALUES (-9,'task','z'),(9007199254740993,'task','a'),(-8,'z','task'),(9007199254740994,'a','task');
            INSERT INTO task_comments (rowid,id,taskId,author,body,createdAt)
                VALUES (-9,'z','task','{}','First',123),(9007199254740993,'a','task','{}','Second',123);
            INSERT INTO task_events (rowid,id,taskId,actor,kind,field,fromValue,toValue,createdAt)
                VALUES (-9,'z','task','{}','created',NULL,NULL,NULL,123),
                       (9007199254740993,'a','task','{}','edited','title','Old','Preserved',123);
            INSERT INTO task_locations (rowid,id,taskId,machineId,chatId,path)
                VALUES (-9,'z','task','machine','z','/z'),(-8,'a','task','machine','a','/a');
            DELETE FROM task_attachments;
            INSERT INTO task_attachments (rowid,id,taskId,name,mediaType,size,createdAt,createdBy,detachedAt)
                VALUES (-9,'z','task','z','text/plain',1,123,'{}',NULL),
                       (9007199254740993,'a','task','a','text/plain',1,123,'{}',NULL);
        `);
        db.close();
        await importSqliteSnapshot(sql, snapshot);
        await sql`INSERT INTO task_deps ("taskId","dependsOnId") VALUES ('task','new'),('new','task')`;
        await sql`INSERT INTO task_comments (id,"taskId",author,body,"createdAt") VALUES ('new','task','{}','Last',123)`;
        await sql`INSERT INTO task_locations (id,"taskId","machineId","chatId",path) VALUES ('new','task','machine','new','/new')`;
        await sql`INSERT INTO task_attachments (id,"taskId",name,"mediaType",size,"createdAt","createdBy") VALUES ('new','task','new','text/plain',1,123,'{}')`;
        expect(
            Array.from(await sql`SELECT "dependsOnId" FROM task_deps WHERE "taskId"='task' ORDER BY "insertionOrder"`)
        ).toEqual([{ dependsOnId: 'z' }, { dependsOnId: 'a' }, { dependsOnId: 'new' }]);
        expect(
            Array.from(await sql`SELECT "taskId" FROM task_deps WHERE "dependsOnId"='task' ORDER BY "insertionOrder"`)
        ).toEqual([{ taskId: 'z' }, { taskId: 'a' }, { taskId: 'new' }]);
        expect(
            Array.from(await sql`SELECT id,"insertionOrder" FROM task_comments ORDER BY "createdAt","insertionOrder"`)
        ).toEqual([
            { id: 'z', insertionOrder: -9n },
            { id: 'a', insertionOrder: 9007199254740993n },
            { id: 'new', insertionOrder: 9007199254740994n },
        ]);
        await sql`INSERT INTO task_events (id,"taskId",actor,kind,"createdAt") VALUES ('new','task','{}','archived',123)`;
        expect(
            Array.from(
                await sql`SELECT id,field,"fromValue","toValue","insertionOrder" FROM task_events ORDER BY "createdAt","insertionOrder"`
            )
        ).toEqual([
            { id: 'z', field: null, fromValue: null, toValue: null, insertionOrder: -9n },
            { id: 'a', field: 'title', fromValue: 'Old', toValue: 'Preserved', insertionOrder: 9007199254740993n },
            { id: 'new', field: null, fromValue: null, toValue: null, insertionOrder: 9007199254740994n },
        ]);
        expect(Array.from(await sql`SELECT id,"insertionOrder" FROM task_locations ORDER BY "insertionOrder"`)).toEqual(
            [
                { id: 'z', insertionOrder: -9n },
                { id: 'a', insertionOrder: -8n },
                { id: 'new', insertionOrder: 1n },
            ]
        );
        expect(
            Array.from(
                await sql`SELECT id,"insertionOrder" FROM task_attachments ORDER BY "createdAt","insertionOrder"`
            )
        ).toEqual([
            { id: 'z', insertionOrder: -9n },
            { id: 'a', insertionOrder: 9007199254740993n },
            { id: 'new', insertionOrder: 9007199254740994n },
        ]);
    });

    test('retains ASCII-only case-insensitive label uniqueness', async () => {
        fixture();
        await importSqliteSnapshot(sql, snapshot);
        await expect(sql`INSERT INTO task_labels VALUES ('duplicate','space','bLOCKED','#fff')`).rejects.toThrow();
        await sql`INSERT INTO task_labels VALUES ('upper','space','Ä','#fff'),('lower','space','ä','#fff')`;
        expect(Array.from(await sql`SELECT count(*) AS count FROM task_labels`)).toEqual([{ count: 3n }]);
    });

    test('retains authorization epoch triggers after import', async () => {
        fixture();
        await importSqliteSnapshot(sql, snapshot);
        await sql`UPDATE users SET "disabledAt"=123 WHERE id='user'`;
        await sql`UPDATE users SET "disabledAt"=456 WHERE id='user'`;
        expect(Array.from(await sql`SELECT * FROM workspace_user_epochs`)).toEqual([{ userId: 'user', epoch: 1n }]);
    });

    test('workspace grant deletion advances its authorization epoch', async () => {
        fixture(db =>
            db.exec(`
            INSERT INTO machines (id,machineKey,name,ownerUserId,platform,arch,createdAt)
                VALUES ('machine','key','Machine','user','linux','x64',1);
            INSERT INTO machine_workspace_grants VALUES ('machine','user','team','user',1,'confirmed');
        `)
        );
        await importSqliteSnapshot(sql, snapshot);
        await sql`DELETE FROM machine_workspace_grants`;
        expect(Array.from(await sql`SELECT * FROM workspace_grant_epochs`)).toEqual([
            { machineId: 'machine', userId: 'user', epoch: 1n },
        ]);
    });

    test.each(['revoke', 'delete'])('controller %s advances its authorization epoch', async operation => {
        fixture(db =>
            db.exec(`
            INSERT INTO machines (id,machineKey,name,ownerUserId,platform,arch,createdAt)
                VALUES ('machine','key','Machine','user','linux','x64',1);
            INSERT INTO credentials VALUES ('hash','{}');
            INSERT INTO credential_lifecycle VALUES ('hash','credential','user',NULL);
            INSERT INTO machine_controllers (id,machineId,credentialId,userId,name,platform,createdAt)
                VALUES ('controller','machine','credential','user','Controller','linux',1);
        `)
        );
        await importSqliteSnapshot(sql, snapshot);
        if (operation === 'revoke') await sql`UPDATE machine_controllers SET "revokedAt"=123`;
        else await sql`DELETE FROM machine_controllers`;
        expect(Array.from(await sql`SELECT * FROM controller_epochs`)).toEqual([
            { machineId: 'machine', credentialId: 'credential', epoch: 1n },
        ]);
    });

    test.each([
        ['unknown version', (db: Database) => db.exec('PRAGMA user_version=30')],
        [
            'literal schema drift',
            (db: Database) =>
                db.exec(`
            DROP INDEX task_claims_live;
            CREATE UNIQUE INDEX task_claims_live ON task_claims(taskId) WHERE state IN ('Pending','accepted');
        `),
        ],
        ['invalid UTF-8', (db: Database) => db.exec("UPDATE users SET name=CAST(x'ff' AS TEXT)")],
        [
            'exhausted sequence',
            (db: Database) => db.exec("UPDATE sqlite_sequence SET seq=9223372036854775807 WHERE name='audit_events'"),
        ],
        ['extra column', (db: Database) => db.exec('ALTER TABLE users ADD COLUMN surprise TEXT')],
        ['missing index', (db: Database) => db.exec('DROP INDEX task_claims_live')],
        ['missing trigger', (db: Database) => db.exec('DROP TRIGGER workspace_user_disabled')],
        [
            'foreign key violation',
            (db: Database) => {
                db.exec(
                    "PRAGMA foreign_keys=OFF; INSERT INTO spaces (id,teamId,name) VALUES ('orphan','absent','Orphan')"
                );
            },
        ],
        ['unsupported numeric value', (db: Database) => db.exec('UPDATE scoped_settings SET revision=1.5')],
        ['unsupported text value', (db: Database) => db.run('UPDATE users SET name=?', ['secret\0suffix'])],
    ] as const)('rejects %s without destination changes or snapshot writes', async (_name, mutate) => {
        fixture(mutate);
        const before = readFileSync(snapshot);
        await expect(importSqliteSnapshot(sql, snapshot)).rejects.toThrow();
        expect(await applicationTables()).toEqual([]);
        expect(readFileSync(snapshot)).toEqual(before);
    });

    test('refuses an existing destination without changing its rows', async () => {
        fixture();
        await sql.unsafe("CREATE TABLE sentinel (value TEXT); INSERT INTO sentinel VALUES ('retained')");
        await expect(importSqliteSnapshot(sql, snapshot)).rejects.toThrow();
        expect(await applicationTables()).toEqual([{ tablename: 'sentinel' }]);
        expect(Array.from(await sql`SELECT * FROM sentinel`)).toEqual([{ value: 'retained' }]);
    });

    test('rolls back rows, sequences, and schema after a destination index failure', async () => {
        fixture(db => {
            // SQLite accepts the name, but it cannot fit in the PostgreSQL label index.
            db.run('INSERT INTO task_labels VALUES (?, ?, ?, ?)', [
                'large-label',
                'space',
                randomBytes(8192).toString('hex'),
                '#fff',
            ]);
        });
        const before = readFileSync(snapshot);
        await expect(importSqliteSnapshot(sql, snapshot)).rejects.toThrow(
            'Import failed while copying table task_labels'
        );
        expect(await applicationTables()).toEqual([]);
        expect((await sql`SELECT 1 FROM pg_sequences WHERE schemaname='public'`).length).toBe(0);
        expect(readFileSync(snapshot)).toEqual(before);
    });

    test('refuses a live destination even when empty', async () => {
        fixture();
        const live = new SQL({ url: databaseUrl, max: 1 });
        try {
            await live`SELECT 1`;
            await expect(importSqliteSnapshot(sql, snapshot)).rejects.toThrow();
            expect(await applicationTables()).toEqual([]);
        } finally {
            await live.close();
        }
    });

    test('rejects a driver configured without lossless bigint results and rolls back its schema', async () => {
        fixture();
        await sql.close();
        sql = new SQL({ url: databaseUrl, bigint: false, max: 1 });
        await expect(importSqliteSnapshot(sql, snapshot)).rejects.toThrow();
        expect(await applicationTables()).toEqual([]);
    });

    test('initializes the baseline transactionally and preserves foreign keys', async () => {
        await migratePostgres(sql);
        await expect(sql`INSERT INTO spaces (id,"teamId",name) VALUES ('orphan','absent','Orphan')`).rejects.toThrow();
        expect(Array.from(await sql`SELECT * FROM spaces`)).toEqual([]);
    });

    test('upgrades a v32 attachment store in place and keeps the existing attachment', async () => {
        fixture();
        await importSqliteSnapshot(sql, snapshot);
        await sql`DROP TABLE client_trust_requests, client_trust, client_trust_anchors, session_metadata`;
        await sql`DROP TABLE task_attachment_deletions`;
        await prepareLegacyOutputs();
        await sql`DROP TABLE organization_icons`;
        await sql`UPDATE clowdy_postgres_schema SET version=32`;
        await migratePostgres(sql);
        expect({
            attachment: Array.from(await sql`SELECT id, size FROM task_attachments`),
            pending: Array.from(await sql`SELECT id FROM task_attachment_deletions`),
            schema: Array.from(await sql`SELECT version FROM clowdy_postgres_schema`),
        }).toEqual({
            attachment: [{ id: 'attachment', size: 4n }],
            pending: [],
            schema: [{ version: BigInt(SCHEMA_VERSION) }],
        });
    });

    test('upgrades a v34 database without changing pending transferable code requests', async () => {
        fixture(db => {
            db.exec(`
                INSERT INTO client_trust (id,"userId",name,"createdAt") VALUES ('desktop:pending','user','Desktop',1);
                INSERT INTO client_trust_requests (id,"clientId","expiresAt","clientEpoch",hash)
                VALUES ('pending','desktop:pending',600001,0,'already-issued-hash');
            `);
        });
        await importSqliteSnapshot(sql, snapshot);
        await sql`ALTER TABLE client_trust_requests
            DROP COLUMN "matchNumber", DROP COLUMN "matchAttempts", DROP COLUMN "codeRevision"`;
        await prepareLegacyOutputs();
        await sql`DROP TABLE organization_icons`;
        await sql`UPDATE clowdy_postgres_schema SET version=34`;
        await migratePostgres(sql);

        const requests =
            await sql`SELECT id,hash,"matchNumber","matchAttempts","codeRevision" FROM client_trust_requests`;
        expect(Array.from(requests)).toEqual([
            { id: 'pending', hash: 'already-issued-hash', matchNumber: null, matchAttempts: 0n, codeRevision: null },
        ]);
    });

    test('upgrades a v37 database with an empty task history tied to its tasks', async () => {
        fixture();
        await importSqliteSnapshot(sql, snapshot);
        await sql`DROP TABLE task_events`;
        await prepareLegacyOutputs();
        await sql`DROP TABLE organization_icons`;
        await sql`UPDATE clowdy_postgres_schema SET version=37`;
        await migratePostgres(sql);
        expect(Array.from(await sql`SELECT version FROM clowdy_postgres_schema`)).toEqual([
            { version: BigInt(SCHEMA_VERSION) },
        ]);
        await sql`INSERT INTO task_events (id,"taskId",actor,kind,"createdAt") VALUES ('one','task','{}','created',1)`;
        await expect(
            sql`INSERT INTO task_events (id,"taskId",actor,kind,"createdAt") VALUES ('two','absent','{}','created',1)`
        ).rejects.toThrow();
    });

    test('upgrades v38 file outputs and accepts URL outputs without folder or path', async () => {
        fixture();
        await importSqliteSnapshot(sql, snapshot);
        await prepareLegacyOutputs();
        await sql`DROP TABLE organization_icons`;
        await sql`UPDATE clowdy_postgres_schema SET version=38`;
        await migratePostgres(sql);
        await sql`INSERT INTO task_references ("taskId",position,kind,url,title) VALUES ('task',1,'url','https://example.com/pr','PR')`;
        expect(
            Array.from(await sql`SELECT kind,"folderId",path,url,title FROM task_references ORDER BY position`)
        ).toEqual([
            { kind: 'file', folderId: 'app', path: 'dist/', url: null, title: null },
            { kind: 'url', folderId: null, path: null, url: 'https://example.com/pr', title: 'PR' },
        ]);
        await expect(
            sql`INSERT INTO task_references ("taskId",position,kind,url) VALUES ('task',2,'file','https://example.com/invalid')`
        ).rejects.toThrow();
    });

    test('refuses an initialized database with a missing application table', async () => {
        await migratePostgres(sql);
        await sql`ALTER TABLE task_attachments RENAME TO missing_attachments`;
        await expect(migratePostgres(sql)).rejects.toThrow('Clowdy PostgreSQL schema is incomplete');
    });

    test('checks foreign keys at the statement inside a transaction', async () => {
        await migratePostgres(sql);
        await expect(
            sql.begin(async tx => {
                await tx`INSERT INTO spaces (id,"teamId",name) VALUES ('orphan','absent','Orphan')`;
                await tx`INSERT INTO teams (id,name) VALUES ('absent','Late parent')`;
            })
        ).rejects.toThrow();
        expect(Array.from(await sql`SELECT * FROM teams`)).toEqual([]);
    });
});
