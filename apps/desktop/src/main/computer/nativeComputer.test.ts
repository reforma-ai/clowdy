import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => '/unused' } }));

import { NativeComputer } from './nativeComputer';

it('reports an unavailable helper without an unhandled stdin error', async () => {
    if (process.platform !== 'darwin') return;
    const computer = new NativeComputer('/nonexistent-clowdy-test-helper');
    try {
        await expect(
            computer.execute({ chatId: 'test-chat', actionId: 'test-action', name: 'list_apps', arguments: '{}' })
        ).rejects.toThrow('Computer helper');
    } finally {
        computer.close();
    }
});

const app = { id: 'app.test.fixture', name: 'Fixture' };
const request = (actionId: string, name = 'list_app_windows') => ({
    chatId: 'test-chat',
    actionId,
    name,
    arguments: '{}',
});

function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'clowdy-computer-approval-test-'));
    const path = join(dir, 'mock-helper');
    writeFileSync(
        path,
        `#!${process.execPath}
const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', line => {
    const { id, params } = JSON.parse(line);
    const { apps, foreground } = params.clowdyAccess;
    const app = ${JSON.stringify(app)};
    const kind = !apps.includes(app.id) ? 'app'
        : params.name === 'activate_app' && foreground !== app.id ? 'foreground' : undefined;
    const result = kind ? { isError: true, approval: { ...app, kind } } : { isError: false, content: [] };
    console.log(JSON.stringify({ id, result }));
});
`
    );
    chmodSync(path, 0o700);
    return { dir, path, file: join(dir, 'settings.json') };
}

it.skipIf(process.platform !== 'darwin')(
    'remembers app access, asks before each activation, and revokes access',
    async () => {
        const { dir, path, file } = fixture();
        const approve = vi
            .fn()
            .mockResolvedValueOnce('always')
            .mockResolvedValueOnce('session')
            .mockResolvedValueOnce('session')
            .mockResolvedValueOnce('deny');
        const computer = new NativeComputer(path, { file, approve, changed: vi.fn() });
        try {
            const ok = JSON.stringify({ isError: false, content: [] });
            await expect(computer.execute(request('read'))).resolves.toBe(ok);
            await expect(computer.execute(request('foreground1', 'activate_app'))).resolves.toBe(ok);
            await expect(computer.execute(request('foreground2', 'activate_app'))).resolves.toBe(ok);
            expect(computer.settings.alwaysAllowed).toEqual([app]);
            expect(new NativeComputer(path, { file, approve, changed: vi.fn() }).settings.alwaysAllowed).toEqual([app]);
            computer.update({ revoke: app.id });
            await expect(computer.execute(request('after-revoke'))).rejects.toThrow('was declined');
            await expect(computer.execute(request('after-decline'))).rejects.toThrow('declined for this session');
            expect(approve.mock.calls.map(call => call[1].kind)).toEqual(['app', 'foreground', 'foreground', 'app']);
        } finally {
            computer.close();
            rmSync(dir, { recursive: true, force: true });
        }
    }
);

it.skipIf(process.platform !== 'darwin')(
    'turning Computer Use off aborts an outstanding approval and persists',
    async () => {
        const { dir, path, file } = fixture();
        const ready = Promise.withResolvers<AbortSignal>();
        const answer = Promise.withResolvers<'always'>();
        const approve = vi.fn((_chat, _app, signal: AbortSignal) => {
            ready.resolve(signal);
            return answer.promise;
        });
        const computer = new NativeComputer(path, { file, approve, changed: vi.fn() });
        try {
            const result = expect(computer.execute(request('waiting'))).rejects.toThrow('cancelled');
            const signal = await ready.promise;
            computer.update({ enabled: false });
            expect(signal.aborted).toBe(true);
            answer.resolve('always');
            await result;
            expect(computer.settings.alwaysAllowed).toEqual([]);
            const restarted = new NativeComputer(path, { file, approve, changed: vi.fn() });
            await expect(restarted.execute(request('off'))).rejects.toThrow('disabled in Clowdy Settings');
            expect(approve).toHaveBeenCalledOnce();
        } finally {
            computer.close();
            rmSync(dir, { recursive: true, force: true });
        }
    }
);
