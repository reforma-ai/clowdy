import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wholeRoles } from '@clowdy/protocol';

import { BackendTaskClient, closeWorkerStore, workerStoreFor } from '../src/backend/client';
import { SqliteBackendDatabase } from '../src/backend/database';
import { BackendMachines } from '../src/backend/machines';
import { rolesOfOrganization, saveOrganizationRoles } from '../src/backend/organizationRoles';
import { startBackend } from '../src/backend/server';
import { openBackendSqlite, SCHEMA_VERSION } from '../src/backend/sqlite';
import { BackendStore } from '../src/backend/store';
import { backendTaskTools } from '../src/runs/backend-task-tools';

import type { BackendTask, BackendTaskBoard, BackendTaskDetail, DelegationSettings, Run } from '@clowdy/protocol';

let schemaStatements: string[] | undefined;

/** Derive the current canonical schema once rather than maintain a test-only task model or schema. */
function canonicalSchema(): string[] {
    if (schemaStatements) return schemaStatements;
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-backend-schema-'));
    const { db } = openBackendSqlite(directory);
    try {
        const entries = db
            .query<{ sql: string; name: string; type: string }, []>(`
            SELECT sql, name, type FROM sqlite_master
            WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
            ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, rowid
        `)
            .all();
        // Fresh canonical databases have no seeded rows; fail visibly if initialization later starts adding any.
        for (const entry of entries) {
            if (entry.type !== 'table') continue;
            const quoted = `"${entry.name.replaceAll('"', '""')}"`;
            if (db.query(`SELECT 1 FROM ${quoted} LIMIT 1`).get())
                throw new Error(`Backend test schema requires seeded data from ${entry.name}`);
        }
        schemaStatements = [...entries.map(entry => entry.sql), `PRAGMA user_version=${SCHEMA_VERSION}`];
        return schemaStatements;
    } finally {
        db.close();
        rmSync(directory, { recursive: true, force: true });
    }
}

/** An in-memory canonical backend; only attachments and the daemon's WorkerStore need disposable disk storage. */
export async function taskBackend(dataDir?: string, spaceName = 'Tasks') {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-task-backend-'));
    const database = new SqliteBackendDatabase(':memory:');
    await database.write(async tx => {
        for (const statement of canonicalSchema()) await tx.execute(statement);
    });
    const store = await BackendStore.open(database, { directory });
    const bootstrap = (await store.db.write(tx => store.bootstrap(tx)))!;
    const space = await store.db.write(tx =>
        store.createSpace(tx, bootstrap.client.principal, bootstrap.team.id, spaceName)
    );
    const machines = new BackendMachines(store);
    const pairing = await store.db.write(tx =>
        machines.createPairing(tx, bootstrap.admin.principal, bootstrap.user.id)
    );
    const paired = await store.db.write(tx =>
        machines.pair(tx, {
            code: pairing.code,
            machineKey: crypto.randomUUID(),
            name: 'Test machine',
            platform: 'linux',
            arch: 'x64',
        })
    );
    const server = startBackend(store);
    const url = `http://127.0.0.1:${server.port}`;
    const workerDir = dataDir ?? join(directory, 'worker');
    const worker = workerStoreFor(workerDir);
    worker.saveMembership({
        backendId: store.backendId,
        url,
        token: paired.credential.token,
        machineId: paired.machine.id,
        ca: null,
    });
    const projectId = 'test-project';
    const run = { id: 'test-run', chatId: 'test-chat', projectId, status: 'running' } as Run;
    const client = new BackendTaskClient(
        {
            projectId,
            url,
            token: paired.credential.token,
            spaceId: space.id,
            store: worker,
            backendId: store.backendId,
        },
        { chatId: run.chatId, runId: run.id, ownerUserId: bootstrap.user.id }
    );
    await client.request('PUT', `/machine-chats/${run.chatId}`, { projectId, runStatus: 'running' });
    const linked = new Set<string>();
    const tools = backendTaskTools(client, run, {
        record: taskId => linked.add(taskId),
        taskIds: () => [...linked],
    });
    const execute = async (name: string, input: unknown = {}): Promise<any> => {
        const tool = tools.find(candidate => candidate.name === name);
        if (!tool) throw new Error(`No backend task tool ${name}`);
        return tool.execute(input, new AbortController().signal);
    };
    return {
        store,
        worker,
        workerDir,
        directory,
        space,
        user: bootstrap.user,
        machine: paired.machine,
        url,
        client,
        tools,
        execute,
        link: (id: string) => worker.link(id, store.backendId, space.id),
        /** An administrator saves the roles of the Organization, written as a device keeps them. */
        saveRoles: (settings: DelegationSettings) =>
            store.db.write(async tx => {
                const { revision } = await rolesOfOrganization(tx, space.teamId);
                const input = { roles: wholeRoles(settings), revision };
                return saveOrganizationRoles(tx, store, bootstrap.client.principal, space.teamId, input);
            }),
        request: <T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown) =>
            client.request<T>(method, path, body),
        create: (title: string, extra: Record<string, unknown> = {}) =>
            client.request<BackendTask>('POST', '/tasks', { title, ...extra }),
        board: () => client.request<BackendTaskBoard>('GET', '/tasks'),
        detail: (id: string) => client.request<BackendTaskDetail>('GET', `/tasks/${encodeURIComponent(id)}`),
        async close() {
            server.stop(true);
            await store.close();
            if (!dataDir) closeWorkerStore(workerDir);
            rmSync(directory, { recursive: true, force: true });
        },
    };
}

export type TaskBackend = Awaited<ReturnType<typeof taskBackend>>;
