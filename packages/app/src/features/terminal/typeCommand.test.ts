import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { commandInput, typeCommand } from './typeCommand';

import type { TerminalStreamHandlers } from '../../daemon/terminalStream';

const PASTE_ON = '\x1b[?2004h';

/** A terminal whose stream the test plays by hand. */
function terminal() {
    const write = vi.fn(() => true);
    const close = vi.fn();
    let handlers!: TerminalStreamHandlers;

    return {
        write,
        close,
        transport: {
            openTerminal: (_id: string, given: TerminalStreamHandlers) => {
                handlers = given;

                return { write, close, resize: vi.fn() };
            },
        },
        screen: (screen: string, state: 'running' | 'exited' = 'running', busy = false) =>
            handlers.onScreen({ screen, cols: 80, rows: 24, state, busy }),
        output: (text: string) => handlers.onOutput(new TextEncoder().encode(text)),
        gone: () => handlers.onGone(),
    };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('what is sent for a command', () => {
    it('sends several lines as one paste where the shell takes one, else line by line', () => {
        expect(commandInput('cd app\nbun install', { paste: true, clear: false })).toBe(
            '\x1b[200~cd app\nbun install\x1b[201~\r'
        );
        expect(commandInput('cd app\r\nbun install\n', { paste: false, clear: false })).toBe('cd app\rbun install\r');
    });

    it('drops control characters, so the text cannot end the paste or act on the shell', () => {
        expect(commandInput('echo a\x1b[201~\nid\x03', { paste: true, clear: false })).toBe(
            '\x1b[200~echo a[201~\nid\x1b[201~\r'
        );
    });

    it('clears what was left at the prompt of a shell in use', () => {
        expect(commandInput('ls', { paste: true, clear: true })).toBe('\x05\x15ls\r');
    });
});

describe('typing a command into a shell', () => {
    it('waits for the prompt of a new shell, and leaves the shell open', async () => {
        const shell = terminal();
        const sent = typeCommand(shell.transport, 'trm', 'one\ntwo', true);

        shell.screen('');
        await vi.advanceTimersByTimeAsync(1000);
        expect(shell.write).not.toHaveBeenCalled();
        shell.output('Welcome\r\n');
        await vi.advanceTimersByTimeAsync(100);
        shell.output(`${PASTE_ON}$ `);
        await vi.advanceTimersByTimeAsync(100);
        expect(shell.write).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(100);

        expect(await sent).toBe('sent');
        expect(shell.write).toHaveBeenCalledExactlyOnceWith('\x1b[200~one\ntwo\x1b[201~\r');
        expect(shell.close).toHaveBeenCalledOnce();
    });

    it('holds several lines until a new shell takes a paste, however long its startup files pause', async () => {
        const shell = terminal();
        const sent = typeCommand(shell.transport, 'trm', 'one\ntwo', true);

        shell.screen('Loading...');
        await vi.advanceTimersByTimeAsync(1000);
        expect(shell.write).not.toHaveBeenCalled();
        shell.output(`${PASTE_ON}$ `);
        await vi.advanceTimersByTimeAsync(150);
        expect(await sent).toBe('sent');
    });

    it('sends nothing to a shell in use that turns out to run a program', async () => {
        const shell = terminal();
        const sent = typeCommand(shell.transport, 'trm', 'ls', false);

        shell.screen('Password: ', 'running', true);
        expect(await sent).toBe('busy');
        expect(shell.write).not.toHaveBeenCalled();
        expect(shell.close).toHaveBeenCalledOnce();
    });

    it('types at the most three seconds after a shell that prints nothing opened', async () => {
        const shell = terminal();
        const sent = typeCommand(shell.transport, 'trm', 'ls', true);

        shell.screen('');
        await vi.advanceTimersByTimeAsync(3000);
        expect(await sent).toBe('sent');
        expect(shell.write).toHaveBeenCalledExactlyOnceWith('ls\r');
    });

    it('sends nothing to a shell that ended, is gone, or cannot be reached', async () => {
        const ended = terminal();
        const first = typeCommand(ended.transport, 'trm', 'ls', false);
        ended.screen('$ ', 'exited');
        expect(await first).toBe('failed');

        const gone = terminal();
        const second = typeCommand(gone.transport, 'trm', 'ls', false);
        gone.gone();
        expect(await second).toBe('failed');

        const silent = terminal();
        const third = typeCommand(silent.transport, 'trm', 'ls', false);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await third).toBe('failed');

        for (const shell of [ended, gone, silent]) expect(shell.write).not.toHaveBeenCalled();
    });
});
