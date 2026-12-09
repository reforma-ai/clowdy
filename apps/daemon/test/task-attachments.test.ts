import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_TASK_ATTACHMENTS } from '@clowdy/protocol';

import { STALE_AFTER_MS } from '../src/attachments/service';
import { BackendTaskClient, workerStoreFor } from '../src/backend/client';
import { projectSnapshot } from '../src/domain/snapshots';
import { SPACE_ATTACHMENTS_REFUSAL } from '../src/domain/taskAttachments';
import { backendTaskTools } from '../src/runs/backend-task-tools';
import { cleanTempDirs, ScriptEngine, scriptEngines, startHarness, waitFor } from './helpers';

import type { Attachment, Run, TaskAttachment, TaskDetail } from '@clowdy/protocol';
import type { Harness, Script } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

const finishing: Script = async function* ({ number }) {
    yield { type: 'session', sessionId: `s${number}` };
    yield { type: 'done', result: `turn ${number}` };
};

async function setup() {
    const h = await startHarness({}, { engines: scriptEngines(new ScriptEngine(finishing)) });

    harnesses.push(h);

    const project = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId: project.id });
    const { task } = h.ok('task.create', { projectId: project.id, title: 'With files' });

    return { h, project, chat: chat as { id: string }, task: task as { id: string; key: string } };
}

const bytes = (length: number, fill = 7) => new Uint8Array(length).fill(fill);

function uploadToTask(h: Harness, taskId: string, name: string, body: BodyInit | null = bytes(10), type?: string) {
    return h.fetch(`/v1/tasks/${taskId}/attachments?name=${encodeURIComponent(name)}`, {
        method: 'POST',
        body,
        headers: type ? { 'content-type': type } : {},
    });
}

async function taskFile(h: Harness, taskId: string, name: string, type?: string): Promise<TaskAttachment> {
    const response = await uploadToTask(h, taskId, name, bytes(10), type);

    expect(response.status).toBe(200);

    return response.json() as Promise<TaskAttachment>;
}

async function chatUpload(h: Harness, projectId: string, name: string): Promise<Attachment> {
    const response = await h.fetch(`/v1/projects/${projectId}/attachments?name=${encodeURIComponent(name)}`, {
        method: 'POST',
        body: bytes(12),
    });

    expect(response.status).toBe(200);

    return response.json() as Promise<Attachment>;
}

/** A file the person sent in the chat, once its turn is over. */
async function sentFile(h: Harness, projectId: string, chatId: string, name: string): Promise<Attachment> {
    const file = await chatUpload(h, projectId, name);
    const { runId } = h.ok('chat.send', { chatId, text: 'Look', attachmentIds: [file.id] });

    await waitFor(() => h.run(runId).status === 'succeeded', 'the turn to finish');

    return file;
}

const folderOf = (h: Harness, id: string) => join(h.config.dataDir, 'attachments', id);
const folders = (h: Harness) => readdirSync(join(h.config.dataDir, 'attachments')).length;
const rowOf = (h: Harness, id: string) =>
    h.store.db.query('SELECT * FROM attachments WHERE id = ?').get(id) as {
        chat_id: string | null;
        task_id: string | null;
        created_at: number;
    } | null;
const detail = async (h: Harness, taskId: string) =>
    (await (await h.fetch(`/v1/tasks/${taskId}/detail`)).json()) as TaskDetail;

describe('uploads to a task', () => {
    test('stores the file as the task’s, announces it and lists it in the detail', async () => {
        const { h, project, task } = await setup();
        const cursor = h.store.headCursor();
        const file = await taskFile(h, task.id, 'shot.png', 'image/png');

        expect(file).toEqual({
            id: expect.stringMatching(/^att_/),
            taskId: task.id,
            name: 'shot.png',
            mediaType: 'image/png',
            size: 10,
            createdAt: expect.any(Number),
            createdBy: { kind: 'user' },
            fromChat: false,
        });
        expect(h.events(cursor).map(event => event.data)).toContainEqual({
            type: 'task.attachment.upserted',
            attachment: file,
        });
        expect((await detail(h, task.id)).attachments).toEqual([file]);
        // The project snapshot does not carry task files.
        expect(JSON.stringify(projectSnapshot(h.store, project.id))).not.toContain(file.id);
    });

    test('serves the bytes with the chat download headers, and only through the task that holds them', async () => {
        const { h, project, task } = await setup();
        const { task: other } = h.ok('task.create', { projectId: project.id, title: 'Other' });
        const file = await taskFile(h, task.id, 'page.html', 'text/html');
        const response = await h.fetch(`/v1/tasks/${task.id}/attachments/${file.id}`);

        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).not.toContain('text/html');
        expect(response.headers.get('x-content-type-options')).toBe('nosniff');
        expect(response.headers.get('content-security-policy')).toBe('sandbox');
        expect(response.headers.get('content-disposition')).toContain('page.html');
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes(10));
        expect((await h.fetch(`/v1/tasks/${other.id}/attachments/${file.id}`)).status).toBe(404);
        expect((await h.fetch(`/v1/tasks/tsk_nope/attachments/${file.id}`)).status).toBe(404);
    });

    test('refuses no name, an empty body, an unknown task and a full task', async () => {
        const { h, task } = await setup();

        expect((await uploadToTask(h, task.id, '')).status).toBe(400);
        expect((await uploadToTask(h, task.id, 'empty.txt', new Uint8Array(0))).status).toBe(400);
        expect((await uploadToTask(h, 'tsk_nope', 'a.txt')).status).toBe(404);

        for (let index = 0; index < MAX_TASK_ATTACHMENTS; index++) await taskFile(h, task.id, `f${index}.txt`);

        const full = await uploadToTask(h, task.id, 'one-more.txt');

        expect(full.status).toBe(400);
        expect(((await full.json()) as { error: { message: string } }).error.message).toBe(
            `A task may hold at most ${MAX_TASK_ATTACHMENTS} files`
        );
        expect((await detail(h, task.id)).attachments).toHaveLength(MAX_TASK_ATTACHMENTS);
    });

    test('a task file cannot be sent in a chat or removed through the project route', async () => {
        const { h, project, chat, task } = await setup();
        const file = await taskFile(h, task.id, 'a.txt');

        expect(h.send('chat.send', { chatId: chat.id, text: 'x', attachmentIds: [file.id] })).toMatchObject({
            ok: false,
            error: { code: 'conflict' },
        });
        expect((await h.fetch(`/v1/projects/${project.id}/attachments/${file.id}`, { method: 'DELETE' })).status).toBe(
            409
        );
    });
});

describe('linking files', () => {
    test('an unsent upload becomes the task’s; adding it again changes nothing', async () => {
        const { h, project, task } = await setup();
        const upload = await chatUpload(h, project.id, 'notes.txt');
        const { attachment } = h.ok('task.attachment.add', { taskId: task.id, attachmentId: upload.id });

        expect(attachment).toMatchObject({ id: upload.id, taskId: task.id, fromChat: false });

        const cursor = h.store.headCursor();

        expect(h.ok('task.attachment.add', { taskId: task.id, attachmentId: upload.id }).attachment).toEqual(
            attachment
        );
        expect(h.events(cursor)).toEqual([]);
    });

    test('a chat’s file is linked without a copy, and a second task gets its own copy', async () => {
        const { h, project, chat, task } = await setup();
        const file = await sentFile(h, project.id, chat.id, 'shot.png');
        const before = folders(h);
        const { attachment } = h.ok('task.attachment.add', { taskId: task.id, attachmentId: file.id });

        expect(attachment).toMatchObject({ id: file.id, taskId: task.id, fromChat: true });
        expect(folders(h)).toBe(before);
        expect(rowOf(h, file.id)).toMatchObject({ chat_id: chat.id, task_id: task.id });

        const { task: second } = h.ok('task.create', { projectId: project.id, title: 'Second' });
        const { attachment: copy } = h.ok('task.attachment.add', { taskId: second.id, attachmentId: file.id });

        expect(copy.id).not.toBe(file.id);
        expect(copy).toMatchObject({ taskId: second.id, name: 'shot.png', fromChat: false });
        expect(folders(h)).toBe(before + 1);
        expect(rowOf(h, file.id)).toMatchObject({ task_id: task.id });
    });

    test('refuses an unknown file, another project’s file and a task of another project', async () => {
        const { h, task } = await setup();
        const elsewhere = h.openRepo('elsewhere');
        const foreign = await chatUpload(h, elsewhere.id, 'foreign.txt');

        expect(h.send('task.attachment.add', { taskId: task.id, attachmentId: 'att_nope' })).toMatchObject({
            ok: false,
            error: { code: 'not_found' },
        });
        expect(h.send('task.attachment.add', { taskId: task.id, attachmentId: foreign.id })).toMatchObject({
            ok: false,
            error: { code: 'not_found' },
        });
    });
});

describe('removing files', () => {
    test('a removed file stays a day as an unsent upload, and an undo brings it back', async () => {
        const { h, task } = await setup();
        const file = await taskFile(h, task.id, 'a.txt');
        const cursor = h.store.headCursor();

        expect(h.ok('task.attachment.remove', { taskId: task.id, attachmentId: file.id })).toEqual({
            taskId: task.id,
            attachmentId: file.id,
        });
        expect(h.events(cursor).map(event => event.data)).toContainEqual({
            type: 'task.attachment.deleted',
            taskId: task.id,
            attachmentId: file.id,
        });
        expect((await detail(h, task.id)).attachments).toEqual([]);
        expect(rowOf(h, file.id)).toMatchObject({ task_id: null, chat_id: null });

        const removedAt = rowOf(h, file.id)!.created_at;

        h.daemon.services.attachments.sweep(removedAt + STALE_AFTER_MS - 1000);
        expect(existsSync(folderOf(h, file.id))).toBe(true);

        expect(h.ok('task.attachment.add', { taskId: task.id, attachmentId: file.id }).attachment).toMatchObject({
            id: file.id,
            taskId: task.id,
        });

        h.ok('task.attachment.remove', { taskId: task.id, attachmentId: file.id });
        h.daemon.services.attachments.sweep(Date.now() + STALE_AFTER_MS + 1000);
        expect(rowOf(h, file.id)).toBeNull();
        expect(existsSync(folderOf(h, file.id))).toBe(false);
        expect(h.send('task.attachment.add', { taskId: task.id, attachmentId: file.id })).toMatchObject({
            ok: false,
            error: { code: 'not_found' },
        });
    });

    test('removing a chat’s file from the task leaves it with the chat', async () => {
        const { h, project, chat, task } = await setup();
        const file = await sentFile(h, project.id, chat.id, 'shot.png');

        h.ok('task.attachment.add', { taskId: task.id, attachmentId: file.id });
        h.ok('task.attachment.remove', { taskId: task.id, attachmentId: file.id });
        expect(rowOf(h, file.id)).toMatchObject({ chat_id: chat.id, task_id: null });
        expect(h.send('task.attachment.remove', { taskId: task.id, attachmentId: file.id })).toMatchObject({
            ok: false,
            error: { code: 'not_found' },
        });
    });
});

describe('lifetime', () => {
    test('the sweep of unsent uploads leaves task files alone', async () => {
        const { h, task } = await setup();
        const file = await taskFile(h, task.id, 'a.txt');

        h.daemon.services.attachments.sweep(Date.now() + 10 * STALE_AFTER_MS);
        expect(rowOf(h, file.id)).not.toBeNull();
        expect(existsSync(folderOf(h, file.id))).toBe(true);
    });

    test('deleting a chat keeps the files a task took from it', async () => {
        const { h, project, chat, task } = await setup();
        const linked = await sentFile(h, project.id, chat.id, 'linked.png');
        const other = await sentFile(h, project.id, chat.id, 'other.png');

        h.ok('task.attachment.add', { taskId: task.id, attachmentId: linked.id });
        await waitFor(
            () => projectSnapshot(h.store, project.id).runs.every(run => run.status === 'succeeded'),
            'the chat to finish'
        );
        h.ok('chat.delete', { chatId: chat.id });

        expect(rowOf(h, linked.id)).toMatchObject({ chat_id: null, task_id: task.id });
        expect(existsSync(folderOf(h, linked.id))).toBe(true);
        expect(rowOf(h, other.id)).toBeNull();
        expect((await detail(h, task.id)).attachments).toEqual([
            expect.objectContaining({ id: linked.id, fromChat: false }),
        ]);
    });

    test('archive keeps the files; deleting the task frees its own and leaves a chat’s with the chat', async () => {
        const { h, project, chat, task } = await setup();
        const own = await taskFile(h, task.id, 'own.txt');
        const linked = await sentFile(h, project.id, chat.id, 'linked.png');

        h.ok('task.attachment.add', { taskId: task.id, attachmentId: linked.id });
        h.ok('task.update', {
            taskId: task.id,
            statusId: h.statuses(project.id).find(status => status.category === 'done')!.id,
        });
        h.ok('task.archive', { taskId: task.id });
        expect((await detail(h, task.id)).attachments.map(file => file.id)).toEqual([own.id, linked.id]);
        h.ok('task.unarchive', { taskId: task.id });

        h.ok('task.delete', { taskId: task.id });

        expect(rowOf(h, own.id)).toBeNull();
        expect(existsSync(folderOf(h, own.id))).toBe(false);
        expect(rowOf(h, linked.id)).toMatchObject({ chat_id: chat.id, task_id: null });
        expect(existsSync(folderOf(h, linked.id))).toBe(true);
    });
});

describe('a space linked to a collaboration backend', () => {
    test('refuses every attachment command, route and agent tool with one message', async () => {
        const { h, project, task } = await setup();
        const file = await taskFile(h, task.id, 'before.txt');
        const upload = await chatUpload(h, project.id, 'later.txt');
        const worker = workerStoreFor(h.config.dataDir);

        worker.saveMembership({ backendId: 'b', url: 'http://127.0.0.1:9', machineId: 'm', token: 't', ca: null });
        worker.link(project.id, 'b', 's');

        const refused = { ok: false, error: { code: 'invalid', message: SPACE_ATTACHMENTS_REFUSAL } };

        expect(h.send('task.attachment.add', { taskId: task.id, attachmentId: upload.id })).toMatchObject(refused);
        expect(h.send('task.attachment.remove', { taskId: task.id, attachmentId: file.id })).toMatchObject(refused);

        for (const response of [
            await uploadToTask(h, task.id, 'new.txt'),
            await h.fetch(`/v1/tasks/${task.id}/attachments/${file.id}`),
        ]) {
            expect(response.status).toBe(400);
            expect(((await response.json()) as { error: { message: string } }).error.message).toBe(
                SPACE_ATTACHMENTS_REFUSAL
            );
        }

        const tools = backendTaskTools(
            new BackendTaskClient({ projectId: project.id, url: 'http://127.0.0.1:9', token: 't', spaceId: 's' }),
            { id: 'run_1', chatId: 'cht_1', projectId: project.id } as Run
        );
        const call = (name: string, input: unknown) =>
            tools.find(candidate => candidate.name === name)!.execute(input, new AbortController().signal);

        await expect(call('task_attach', { taskId: 'SP-1', paths: ['/tmp/a.png'] })).rejects.toThrow(
            SPACE_ATTACHMENTS_REFUSAL
        );
        await expect(call('task_detach', { taskId: 'SP-1', attachment: 'a.png' })).rejects.toThrow(
            SPACE_ATTACHMENTS_REFUSAL
        );
        await expect(call('task_create', { title: 'New', attach: ['/tmp/a.png'] })).rejects.toThrow(
            SPACE_ATTACHMENTS_REFUSAL
        );
        await expect(call('task_update', { taskId: 'SP-1', attach: ['/tmp/a.png'] })).rejects.toThrow(
            SPACE_ATTACHMENTS_REFUSAL
        );

        // Nothing changed on the local side, and an unlinked project takes files again.
        worker.unlink(project.id);
        expect((await detail(h, task.id)).attachments.map(entry => entry.id)).toEqual([file.id]);
        expect(h.ok('task.attachment.add', { taskId: task.id, attachmentId: upload.id }).attachment.id).toBe(upload.id);
    });
});
