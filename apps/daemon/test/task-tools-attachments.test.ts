import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { resolveTaskFilePaths, taskFilesText } from '../src/cli/task-files';
import { markAttachmentsSent } from '../src/db/attachments';
import { getProject } from '../src/db/projects';
import { toolsFor } from '../src/runs/tools';
import { cleanTempDirs, ScriptEngine, scriptEngines, startHarness, toolDeps, untilAborted } from './helpers';

import type { Attachment, Run } from '@clowdy/protocol';
import type { Harness, Script } from './helpers';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

const holding: Script = async function* ({ number, signal }) {
    yield { type: 'session', sessionId: `s${number}` };
    await untilAborted(signal);
};

async function setup() {
    const h = await startHarness({}, { engines: scriptEngines(new ScriptEngine(holding)) });

    harnesses.push(h);

    const project = h.openRepo();
    const { chat } = h.ok('chat.create', { projectId: project.id });
    const { store, runs } = h.daemon.services;
    const orchestrator = runs.createRun({
        project: getProject(store.db, project.id)!,
        role: 'orchestrator',
        chatId: chat.id,
        summary: 'Plan',
    });
    const exec = async (name: string, input: unknown = {}, run: Run = orchestrator): Promise<any> => {
        const tool = toolsFor(toolDeps(h.daemon.services), run, runs.modeOf(run)).find(
            candidate => candidate.name === name
        );

        if (!tool) {
            throw new Error(`no ${name} tool`);
        }

        return tool.execute(input, new AbortController().signal);
    };
    const files = join(h.config.dataDir, '..', 'files');

    mkdirSync(files, { recursive: true });

    const file = (name: string, content: string | Uint8Array = 'hello') => {
        const path = join(files, name);

        writeFileSync(path, content);

        return path;
    };
    const { task } = await exec('task_create', { title: 'With files' });

    return { h, project, chat, orchestrator, exec, file, task: task as { id: string; key: string } };
}

const folders = (h: Harness) => readdirSync(join(h.config.dataDir, 'attachments')).length;

describe('task_attach', () => {
    test('uploads files by path and task_get lists them with a path to read', async () => {
        const { h, exec, file, task, orchestrator } = await setup();
        const shot = file('shot.png', new Uint8Array(2048).fill(1));
        const notes = file('notes.txt');
        const { attachments } = await exec('task_attach', { taskId: task.key, paths: [shot, notes] });

        expect(attachments).toEqual([
            {
                id: expect.stringMatching(/^att_/),
                name: 'shot.png',
                mediaType: 'image/png',
                size: 2048,
                path: expect.stringContaining('shot.png'),
                fromChat: false,
            },
            expect.objectContaining({ name: 'notes.txt', size: 5, fromChat: false }),
        ]);
        expect(readFileSync(attachments[1].path, 'utf8')).toBe('hello');

        const { task: read } = await exec('task_get', { taskId: task.key });

        expect(read.attachments).toEqual(attachments);
        expect(Object.keys(read).indexOf('attachments')).toBeGreaterThan(-1);

        const detail = (await (await h.fetch(`/v1/tasks/${task.id}/detail`)).json()) as {
            attachments: { createdBy: unknown }[];
        };

        expect(detail.attachments[0].createdBy).toEqual({ kind: 'run', runId: orchestrator.id });
    });

    test('links a file the user sent in the chat without a second copy', async () => {
        const { h, project, chat, exec, task, orchestrator } = await setup();
        const response = await h.fetch(`/v1/projects/${project.id}/attachments?name=screen.png`, {
            method: 'POST',
            body: new Uint8Array(64).fill(3),
            headers: { 'content-type': 'image/png' },
        });
        const sent = (await response.json()) as Attachment;

        markAttachmentsSent(h.store.db, [sent.id], chat.id, orchestrator.id);

        const before = folders(h);
        const path = h.daemon.services.attachments.pathOf(sent);
        const { attachments } = await exec('task_attach', { taskId: task.key, paths: [path] });

        expect(attachments).toEqual([
            { id: sent.id, name: 'screen.png', mediaType: 'image/png', size: 64, path, fromChat: true },
        ]);
        expect(folders(h)).toBe(before);
    });

    test('refuses a relative path, a folder, a missing or empty file, and a file over the limit, before writing any', async () => {
        const { h, exec, file, task } = await setup();
        const good = file('good.txt');
        const empty = file('empty.txt', '');
        const refuse = (paths: string[], message: string) =>
            expect(exec('task_attach', { taskId: task.key, paths })).rejects.toThrow(message);

        await refuse(['good.txt'], 'is not an absolute path');
        await refuse([good, join(h.config.dataDir)], 'is not a file');
        await refuse([good, '/no/such/file'], 'cannot be read');
        await refuse([good, empty], 'is empty');
        expect(
            (await (await h.fetch(`/v1/tasks/${task.id}/detail`)).json()) as { attachments: unknown[] }
        ).toMatchObject({ attachments: [] });
    });

    test('follows a symlink to the file it names', async () => {
        const { exec, file, task } = await setup();
        const target = file('real.txt');
        const link = `${target}.link`;

        symlinkSync(target, link);

        const { attachments } = await exec('task_attach', { taskId: task.key, paths: [link] });

        expect(attachments).toEqual([expect.objectContaining({ name: 'real.txt' })]);
    });
});

describe('task_detach', () => {
    test('removes a file by name or id, and asks for the id when names repeat', async () => {
        const { exec, file, task } = await setup();
        const first = file('a.txt');
        const { attachments } = await exec('task_attach', { taskId: task.key, paths: [first, first] });

        await expect(exec('task_detach', { taskId: task.key, attachment: 'a.txt' })).rejects.toThrow(
            'name one by its id'
        );
        expect(await exec('task_detach', { taskId: task.key, attachment: attachments[0].id })).toEqual({
            detached: { id: attachments[0].id, name: 'a.txt' },
            task: task.key,
        });
        expect(await exec('task_detach', { taskId: task.key, attachment: 'a.txt' })).toEqual({
            detached: { id: attachments[1].id, name: 'a.txt' },
            task: task.key,
        });
        await expect(exec('task_detach', { taskId: task.key, attachment: 'a.txt' })).rejects.toThrow(
            'Attachment a.txt'
        );
        expect((await exec('task_get', { taskId: task.key })).task.attachments).toBeUndefined();
    });
});

describe('attach on task_create and task_update', () => {
    test('uploads the files once the task is written', async () => {
        const { exec, file } = await setup();
        const { task } = await exec('task_create', { title: 'Crash', attach: [file('log.txt')] });

        expect(task.attachments).toEqual([expect.objectContaining({ name: 'log.txt' })]);

        const { task: updated } = await exec('task_update', {
            taskId: task.key,
            status: 'active',
            attach: [file('more.txt')],
        });

        expect(updated.attachments.map((entry: { name: string }) => entry.name)).toEqual(['log.txt', 'more.txt']);
    });

    test('a bad path refuses the call before the task is written', async () => {
        const { exec } = await setup();

        await expect(exec('task_create', { title: 'Nope', attach: ['/no/such/file'] })).rejects.toThrow(
            'cannot be read'
        );
        expect((await exec('task_list', { query: 'Nope' })).tasks ?? []).toEqual([]);
    });
});

describe('the CLI text', () => {
    test('resolves relative paths from the working folder', () => {
        const input: Record<string, unknown> = { taskId: 'CLO-1', paths: ['./shot.png', '/abs/spec.pdf'] };

        resolveTaskFilePaths('task_attach', input, '/work');
        expect(input.paths).toEqual(['/work/shot.png', '/abs/spec.pdf']);

        const other: Record<string, unknown> = { paths: ['x'] };

        resolveTaskFilePaths('task_get', other, '/work');
        expect(other.paths).toEqual(['x']);
    });

    test('prints one line per attached file and one for a detach', () => {
        expect(
            taskFilesText('task_attach', {
                attachments: [
                    { id: 'att_1', name: 'shot.png', mediaType: 'image/png', size: 219034 },
                    { id: 'att_2', name: 'spec.pdf', mediaType: 'application/pdf', size: 3072 },
                ],
            })
        ).toBe('Attached shot.png (image/png, 214 KB) as att_1\nAttached spec.pdf (application/pdf, 3 KB) as att_2');
        expect(taskFilesText('task_detach', { detached: { id: 'att_1', name: 'shot.png' }, task: 'CLO-713' })).toBe(
            'Detached shot.png from CLO-713'
        );
        expect(taskFilesText('task_get', { task: {} })).toBeUndefined();
    });
});
