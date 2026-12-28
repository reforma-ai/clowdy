import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { resolveTaskFilePaths, taskFilesText } from '../src/cli/task-files';
import { taskBackend } from './task-backend';

import type { TaskBackend } from './task-backend';

let backend: TaskBackend;
beforeEach(async () => {
    backend = await taskBackend();
});
afterEach(async () => {
    await backend.close();
});

test('daemon task attachment tools upload paths and handle duplicate names explicitly', async () => {
    const task = await backend.create('Files');
    const path = join(backend.directory, 'trace.txt');
    writeFileSync(path, 'trace');
    const { attachments } = await backend.execute('task_attach', { taskId: task.key, paths: [path, path] });
    expect(attachments).toHaveLength(2);
    expect(attachments[0]).toMatchObject({ name: 'trace.txt', size: 5 });
    await expect(backend.execute('task_detach', { taskId: task.key, attachment: 'trace.txt' })).rejects.toThrow(
        'name one by its id'
    );
    await backend.execute('task_detach', { taskId: task.key, attachment: attachments[0].id });
    await backend.execute('task_detach', { taskId: task.key, attachment: 'trace.txt' });
    expect((await backend.execute('task_get', { taskId: task.id })).task.attachments).toEqual([]);
});

test('task attachment tools reject relative paths and directories before upload', async () => {
    const task = await backend.create('Files');
    await expect(backend.execute('task_attach', { taskId: task.key, paths: ['trace.txt'] })).rejects.toThrow(
        'must be absolute'
    );
    await expect(backend.execute('task_attach', { taskId: task.key, paths: [backend.directory] })).rejects.toThrow(
        'Not a file'
    );
    expect((await backend.detail(task.id)).attachments).toEqual([]);
});

test('task creation reports a failed attachment after preserving the created task', async () => {
    await expect(
        backend.execute('task_create', { title: 'Keep task', attach: ['/missing/task-file.txt'] })
    ).rejects.toThrow('was created');
    expect((await backend.board()).tasks.map(task => task.title)).toEqual(['Keep task']);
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

    test('resolves the path of a chat output, and leaves a link and an ID as they are', () => {
        const resolved = (output: string) => {
            const input: Record<string, unknown> = { output };

            resolveTaskFilePaths('chat_output_add', input, '/work/apps');

            return input.output;
        };

        expect(resolved('docs/plan.md')).toBe('/work/apps/docs/plan.md');
        expect(resolved('../designs/')).toBe('/work/designs/');
        expect(resolved('/abs/spec.pdf')).toBe('/abs/spec.pdf');

        for (const other of ['https://example.com/a', '[Report](https://example.com/a)', 'cho_1'])
            expect(resolved(other)).toBe(other);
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
