import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { BackendSpace, BackendTask } from '@clowdy/protocol';
import type { BackendBootstrap } from '../src/backend/store';

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fixture() {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-backend-activity-'));
    cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
    const database = () => new Database(join(directory, 'backend.sqlite'), { readonly: true });

    return {
        async start(local: boolean) {
            const child = Bun.spawn([process.execPath, resolve(import.meta.dir, '../src/backend/main.ts')], {
                env: { CLOWDY_BACKEND_DATA_DIR: directory, ...(local && { CLOWDY_BACKEND_LOCAL: '1' }) },
                stdout: 'pipe',
                stderr: 'pipe',
            });
            const stop = async () => {
                if (child.exitCode === null) child.kill();
                await child.exited;
            };
            cleanups.push(stop);
            const reader = child.stdout.getReader();
            const { value } = await reader.read();
            reader.releaseLock();
            if (!value) throw new Error(await new Response(child.stderr).text());
            const { url } = JSON.parse(new TextDecoder().decode(value)) as { url: string };
            const { client, team } = JSON.parse(
                readFileSync(join(directory, 'local-credentials.json'), 'utf8')
            ) as BackendBootstrap;
            const call = async <T>(method: string, path: string, body: unknown): Promise<T> => {
                const response = await fetch(`${url}/v1/${path}`, {
                    method,
                    headers: {
                        authorization: `Bearer ${client.token}`,
                        'x-clowdy-backend-protocol': '1',
                        'content-type': 'application/json',
                    },
                    body: JSON.stringify(body),
                });
                if (!response.ok) throw new Error(`${method} ${path} returned ${response.status}`);
                return response.json() as Promise<T>;
            };
            return {
                call,
                createSpace: () => call<BackendSpace>('POST', 'spaces', { teamId: team.id, name: 'Engineering' }),
                stop,
            };
        },
        hasJournal() {
            using db = database();
            return !!db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='activity_events'").get();
        },
        events() {
            using db = database();
            return db
                .query<{ at: number; kind: string; projectId: string; taskId: string; data: string }, []>(
                    'SELECT at, kind, project_id AS projectId, task_id AS taskId, data FROM activity_events ORDER BY id'
                )
                .all()
                .map(event => ({ ...event, data: JSON.parse(event.data) }));
        },
    };
}

// Break: record a create as its initial default category or include task text in the journal.
test('local backend creation records the selected category and stable identifiers', async () => {
    const backend = fixture();
    const { call, createSpace } = await backend.start(true);
    const space = await createSpace();
    const task = await call<BackendTask>('POST', `spaces/${space.id}/tasks`, {
        title: 'Release draft',
        description: 'Unpublished release notes',
        status: 'In progress',
    });

    expect(backend.events()).toEqual([
        {
            at: task.createdAt,
            kind: 'task.created',
            projectId: space.id,
            taskId: task.id,
            data: { status: 'active' },
        },
    ]);
});

// Break: backfill an imported task, omit its later transition, or log edits within the same category.
test('local backend records status category changes made after import', async () => {
    const backend = fixture();
    const { call, createSpace } = await backend.start(true);
    const space = await createSpace();
    await call('POST', `spaces/${space.id}/import`, {
        prefix: 'ENG',
        nextNumber: 2,
        statuses: [
            { id: 'planned', name: 'Planned', category: 'todo', position: 0 },
            { id: 'writing', name: 'Writing', category: 'active', position: 1 },
            { id: 'testing', name: 'Testing', category: 'active', position: 2 },
        ],
        tasks: [
            {
                id: 'tsk_imported',
                number: 1,
                title: 'Release draft',
                description: '',
                statusId: 'planned',
                createdAt: 123,
                updatedAt: 123,
                labelIds: [],
            },
        ],
    });
    const path = `spaces/${space.id}/tasks/tsk_imported`;
    const task = await call<BackendTask>('PATCH', path, { status: 'writing' });
    await call('PATCH', path, { status: 'testing', title: 'Testing release draft' });
    await call('PATCH', path, { status: 'testing' });

    expect(backend.events()).toEqual([
        {
            at: task.updatedAt,
            kind: 'task.transition',
            projectId: space.id,
            taskId: 'tsk_imported',
            data: { from: 'todo', to: 'active' },
        },
    ]);
});

// Break: record only the root, record closed children as canceled, or record another transition when archive is retried.
test('local backend archives a batch and records one cancellation per open task', async () => {
    const backend = fixture();
    const { call, createSpace } = await backend.start(true);
    const space = await createSpace();
    const path = `spaces/${space.id}/tasks`;
    const root = await call<BackendTask>('POST', path, { title: 'Release', status: 'active' });
    const child = await call<BackendTask>('POST', path, { title: 'Release draft', parent: root.id });
    await call('POST', path, { title: 'Release checklist', parent: root.id, status: 'done' });

    const archived = await call<{ task: BackendTask }>('POST', `${path}/${root.id}/archive`, { cancel: true });
    await call('POST', `${path}/${root.id}/archive`, { cancel: true });

    expect(backend.events().filter(event => event.kind === 'task.transition')).toEqual([
        {
            at: archived.task.updatedAt,
            kind: 'task.transition',
            projectId: space.id,
            taskId: root.id,
            data: { from: 'active', to: 'canceled' },
        },
        {
            at: archived.task.updatedAt,
            kind: 'task.transition',
            projectId: space.id,
            taskId: child.id,
            data: { from: 'todo', to: 'canceled' },
        },
    ]);
});

// Break: install the journal at shared startup, backfill existing tasks, or continue collecting after leaving local mode.
test('only local backend startup enables collection even when the database survives a mode change', async () => {
    const backend = fixture();
    const shared = await backend.start(false);
    const space = await shared.createSpace();
    const path = `spaces/${space.id}/tasks`;
    const existing = await shared.call<BackendTask>('POST', path, { title: 'Existing task' });
    expect(backend.hasJournal()).toBe(false);
    await shared.stop();

    const local = await backend.start(true);
    const task = await local.call<BackendTask>('POST', path, { title: 'New local task' });
    await local.stop();

    const reopened = await backend.start(false);
    await reopened.call('PATCH', `${path}/${existing.id}`, { status: 'done' });
    await reopened.call('POST', `${path}/${task.id}/archive`, { cancel: true });
    await reopened.call('POST', path, { title: 'New shared task' });

    expect(backend.events()).toEqual([
        {
            at: task.createdAt,
            kind: 'task.created',
            projectId: space.id,
            taskId: task.id,
            data: { status: 'todo' },
        },
    ]);
});
