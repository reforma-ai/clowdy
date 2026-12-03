import { afterAll, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { runTerminalOperation } from '../src/terminals/operation';
import { TerminalService } from '../src/terminals/service';
import { cleanTempDirs, tempDir, waitFor } from './helpers';

import type { Project, TerminalInfo } from '@clowdy/protocol';

afterAll(cleanTempDirs);

test.skipIf(process.platform === 'win32')('operation waits for terminal input and reports the exit', async () => {
    const root = tempDir('terminal-operation');
    const project = { id: 'prj_1', folders: [{ id: 'fld_1', path: root }] } as unknown as Project;
    const terminals = new TerminalService();
    let info: TerminalInfo | undefined;
    try {
        const result = runTerminalOperation(
            terminals,
            project,
            {
                program: '/bin/sh',
                args: ['-c', 'read answer; test "$answer" = Y'],
                cwd: root,
                env: { PATH: '/bin:/usr/bin' },
            },
            new AbortController().signal,
            terminal => {
                info = terminal;
            }
        );
        await waitFor(() => info, 'terminal');
        terminals.require(info!.id).write('Y\r');
        expect(await result).toBe(0);
    } finally {
        terminals.stop();
    }
});

test.skipIf(process.platform === 'win32')('operation ends descendants before reporting success', async () => {
    const root = tempDir('terminal-operation-descendant');
    const project = { id: 'prj_1', folders: [{ id: 'fld_1', path: root }] } as unknown as Project;
    const terminals = new TerminalService();
    try {
        const marker = join(root, 'late-write');
        const result = await runTerminalOperation(
            terminals,
            project,
            {
                program: '/bin/sh',
                args: ['-c', `(sleep 0.3; echo late > "${marker}") & exit 0`],
                cwd: root,
                env: { PATH: '/bin:/usr/bin' },
            },
            new AbortController().signal,
            () => {}
        );
        expect(result).toBe(0);
        await new Promise(resolve => setTimeout(resolve, 600));
        expect(existsSync(marker)).toBe(false);
    } finally {
        terminals.stop();
    }
});

test('closing a running operation rejects even if its process reports success', async () => {
    const root = tempDir('terminal-operation-close');
    const project = { id: 'prj_1', folders: [{ id: 'fld_1', path: root }] } as unknown as Project;
    let exited: ((code: number) => void) | undefined;
    const terminals = new TerminalService({
        spawn: spec => {
            exited = spec.onExit;
            return { pid: 2147483647, write: () => {}, resize: () => {}, kill: () => {} };
        },
    });
    let info: TerminalInfo | undefined;
    try {
        const result = runTerminalOperation(
            terminals,
            project,
            { program: '/fake', args: [], cwd: root, env: {} },
            new AbortController().signal,
            terminal => {
                info = terminal;
            }
        );
        terminals.remove(info!.id);
        exited!(0);
        await expect(result).rejects.toThrow('interrupted');
    } finally {
        terminals.stop();
    }
});

test.skipIf(process.platform === 'win32')('aborting an operation kills it and rejects the result', async () => {
    const root = tempDir('terminal-operation-abort');
    const project = { id: 'prj_1', folders: [{ id: 'fld_1', path: root }] } as unknown as Project;
    const terminals = new TerminalService();
    const controller = new AbortController();
    let info: TerminalInfo | undefined;
    try {
        const result = runTerminalOperation(
            terminals,
            project,
            { program: '/bin/sh', args: ['-c', 'sleep 10'], cwd: root, env: { PATH: '/bin:/usr/bin' } },
            controller.signal,
            terminal => {
                info = terminal;
            }
        );
        await waitFor(() => info, 'terminal');
        controller.abort();
        await expect(result).rejects.toThrow('interrupted');
        expect(terminals.require(info!.id).exitCode).not.toBe(0);
    } finally {
        terminals.stop();
    }
});
