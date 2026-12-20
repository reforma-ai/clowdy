import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { BackendTaskRetention } from '../src/backend/taskRetention';
import { BackendTaskFileEffects, BackendTasks } from '../src/backend/tasks';

import type { BackendTaskInput } from '@clowdy/protocol';
import type { BackendTransaction } from '../src/backend/database';

const DAY = 86_400_000;
const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture() {
    const directory = mkdtempSync(join(tmpdir(), 'clowdy-task-retention-'));
    cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(directory);
    cleanup.push(() => store.close());
    const bootstrap = (await store.db.write(tx => store.bootstrap(tx)))!;
    const { principal } = bootstrap.client;
    const space = await store.db.write(tx => store.createSpace(tx, principal, bootstrap.team.id, 'Tasks'));
    const tasks = new BackendTasks(store);
    const time = { now: Date.now() };
    const retention = new BackendTaskRetention(store, tasks, () => time.now);
    const create = (title: string, fields?: BackendTaskInput) =>
        store.db.write(tx => tasks.create(tx, principal, space.id, { ...fields, title }));
    const fileWrite = async <T>(work: (tx: BackendTransaction, files: BackendTaskFileEffects) => Promise<T>) => {
        const files = new BackendTaskFileEffects();
        const result = await store.db.write(async tx => {
            try {
                return await work(tx, files);
            } catch (error) {
                files.rollback();
                throw error;
            }
        });
        const { queuedIds } = files.commit();
        if (queuedIds.length) await store.db.write(tx => store.attachmentQuota.cleanupRemoved(tx, queuedIds));
        return result;
    };

    return {
        store,
        directory,
        bootstrap,
        space,
        tasks,
        time,
        retention,
        create,
        fileWrite,
        archive: (id: string) => store.db.write(tx => tasks.archive(tx, principal, space.id, id)),
        archived: async () =>
            (await store.db.read(tx => tasks.archived(tx, principal, space.id, {}))).tasks.map(task => task.id),
        sweep: () => retention.sweep(fileWrite),
        markExistingSpace: () =>
            store.db.write(tx =>
                tx.execute('DELETE FROM scoped_settings WHERE scope=$1 AND "subjectId"=$2', [
                    'space-task-retention',
                    space.id,
                ])
            ),
    };
}

test('a Space member can read lifetimes, while an administrator can preview and change them', async () => {
    const { store, bootstrap, space } = await fixture();
    const member = await store.db.write(tx => store.createUser(tx, bootstrap.admin.principal, 'Member'));
    await store.db.write(tx =>
        store.setMembership(tx, bootstrap.admin.principal, bootstrap.team.id, member.user.id, 'member')
    );
    const server = startBackend(store);
    cleanup.push(async () => {
        await server.stop(true);
    });
    const call = (token: string, method: string, suffix = '', body?: unknown) =>
        fetch(`http://127.0.0.1:${server.port}/v1/spaces/${space.id}/task-retention${suffix}`, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
    const policy = { archiveAfterDays: 'never', deleteAfterDays: 14, revision: 0 };
    const read = await call(member.credential.token, 'GET');
    const blockedPreview = await call(member.credential.token, 'POST', '/preview', { deleteAfterDays: 14 });
    const blockedWrite = await call(member.credential.token, 'PUT', '', policy);
    const preview = await call(bootstrap.client.token, 'POST', '/preview', { deleteAfterDays: 14 });
    const changed = await call(bootstrap.client.token, 'PUT', '', policy);
    const stale = await call(bootstrap.client.token, 'PUT', '', policy);

    expect({
        original: await read.json(),
        blockedPreview: blockedPreview.status,
        blockedWrite: blockedWrite.status,
        preview: await preview.json(),
        changed: await changed.json(),
        stale: stale.status,
    }).toEqual({
        original: { archiveAfterDays: 14, deleteAfterDays: 30, revision: 0, canEdit: false },
        blockedPreview: 403,
        blockedWrite: 403,
        preview: { count: 0, firstDeletionAt: null },
        changed: { archiveAfterDays: 'never', deleteAfterDays: 14, revision: 1, canEdit: true },
        stale: 409,
    });
});

test('only old closed trees enter the archive and a restored task gets a fresh window', async () => {
    const { store, bootstrap, space, tasks, time, create, archived, sweep } = await fixture();
    const expired = await create('Expired', { status: 'done' });
    const restored = await create('Previously archived', { status: 'canceled' });
    const withOpen = await create('Has an open child', { status: 'done' });
    const withRecent = await create('Has a recently closed child', { status: 'canceled' });
    const oldTree = await create('Closed tree', { status: 'done' });
    const oldChild = await create('Old child', { status: 'canceled', parent: oldTree.id });
    await create('Open child', { parent: withOpen.id });
    await create('Recently closed child', { status: 'done', parent: withRecent.id });
    await store.db.write(tx =>
        tx.execute('UPDATE tasks SET "closedAt"=$1 WHERE id IN ($2,$3,$4,$5,$6,$7)', [
            time.now - 14 * DAY,
            expired.id,
            restored.id,
            withOpen.id,
            withRecent.id,
            oldTree.id,
            oldChild.id,
        ])
    );
    const principal = bootstrap.client.principal;
    await store.db.write(tx => tasks.archive(tx, principal, space.id, restored.id));
    await store.db.write(tx => tasks.unarchive(tx, principal, space.id, restored.id));
    time.now += DAY;
    await sweep();
    const firstSweep = (await archived()).sort();
    time.now += 14 * DAY;
    await sweep();
    expect({ firstSweep, restoredAfterItsNewWindow: (await archived()).includes(restored.id) }).toEqual({
        firstSweep: [expired.id, oldTree.id, oldChild.id].sort(),
        restoredAfterItsNewWindow: true,
    });
});

test('existing archives preview and observe the grace period before losing tasks and detached files', async () => {
    const {
        store,
        directory,
        bootstrap,
        space,
        tasks,
        time,
        retention,
        create,
        fileWrite,
        archive,
        archived,
        sweep,
        markExistingSpace,
    } = await fixture();
    await markExistingSpace();
    const principal = bootstrap.client.principal;
    const task = await create('Old archive with a detached file', { status: 'done' });
    const attachment = await fileWrite((tx, files) =>
        tasks.uploadAttachment(tx, files, principal, space.id, task.id, {
            name: 'payload.txt',
            bytes: new Uint8Array([1, 2, 3]),
        })
    );
    const payload = join(directory, 'task-attachments', attachment.id, attachment.name);
    await store.db.write(tx => tasks.detachAttachment(tx, principal, space.id, task.id, attachment.id));
    await archive(task.id);
    time.now += 40 * DAY;
    await sweep();
    const beforeOptIn = { archived: await archived(), payloadExists: existsSync(payload) };
    const preview = await store.db.read(tx => retention.preview(tx, principal, space.id, { deleteAfterDays: 30 }));
    const expectedFirstDeletionAt = time.now + 7 * DAY;
    await store.db.write(tx =>
        retention.put(tx, principal, space.id, { archiveAfterDays: 14, deleteAfterDays: 30, revision: 0 })
    );
    time.now += 7 * DAY - 1;
    await sweep();
    const beforeCutoff = { archived: await archived(), payloadExists: existsSync(payload) };
    time.now += 1;
    await sweep();

    expect({
        beforeOptIn,
        preview,
        beforeCutoff,
        afterCutoff: { archived: await archived(), payloadExists: existsSync(payload) },
    }).toEqual({
        beforeOptIn: { archived: [task.id], payloadExists: true },
        preview: { count: 1, firstDeletionAt: expectedFirstDeletionAt },
        beforeCutoff: { archived: [task.id], payloadExists: true },
        afterCutoff: { archived: [], payloadExists: false },
    });
});

test('a parent stays in the archive until its younger archived child can also be removed', async () => {
    const { store, bootstrap, space, time, retention, create, archive, archived, sweep } = await fixture();
    const parent = await create('Parent', { status: 'done' });
    const child = await create('Child', { status: 'canceled', parent: parent.id });
    await archive(parent.id);
    const childArchiveTime = time.now;
    await store.db.write(async tx => {
        await tx.execute('UPDATE task_archive SET "archivedAt"=$1 WHERE "taskId"=$2', [
            childArchiveTime - 40 * DAY,
            parent.id,
        ]);
        await tx.execute('UPDATE task_archive SET "archivedAt"=$1 WHERE "taskId"=$2', [childArchiveTime, child.id]);
    });
    const preview = await store.db.read(tx =>
        retention.preview(tx, bootstrap.client.principal, space.id, { deleteAfterDays: 30 })
    );
    await sweep();
    const beforeCutoff = (await archived()).sort();
    time.now += 30 * DAY;
    await sweep();
    expect({ preview, beforeCutoff, afterCutoff: await archived() }).toEqual({
        preview: { count: 0, firstDeletionAt: childArchiveTime + 30 * DAY },
        beforeCutoff: [parent.id, child.id].sort(),
        afterCutoff: [],
    });
});
