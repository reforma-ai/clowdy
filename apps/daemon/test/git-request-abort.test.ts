import { afterAll, expect, test } from 'bun:test';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { cachedGitRead, gitRead, withGitReadSignal } from '../src/domain/git';
import { TtlCache } from '../src/lib/cache';
import { cleanTempDirs, latch, tempDir, waitFor } from './helpers';

afterAll(cleanTempDirs);

test('request cancellation kills a nested git child after an await', async () => {
    const dir = tempDir('git-request-abort');
    const pidPath = join(dir, 'pid');
    const executable = join(dir, 'git');
    writeFileSync(executable, `#!/bin/sh\necho $$ > '${pidPath}'\nwhile :; do :; done\n`);
    chmodSync(executable, 0o755);
    const controller = new AbortController();
    const pending = withGitReadSignal(controller.signal, async () => {
        await Promise.resolve();
        return gitRead(dir, ['status'], { env: { PATH: dir }, timeoutMs: 15000 });
    });
    await waitFor(() => existsSync(pidPath), 'git child starts');
    const pid = Number(readFileSync(pidPath, 'utf8'));
    controller.abort();
    expect(await pending).toEqual({ ok: false, reason: 'unavailable' });
    await waitFor(() => {
        try {
            process.kill(pid, 0);
            return false;
        } catch {
            return true;
        }
    }, 'git child exits');
});

test('concurrent request cache callers share a load and one cancellation leaves the other alive', async () => {
    const cache = new TtlCache<number>();
    const gate = latch();
    const controller = new AbortController();
    let loads = 0;
    const load = async () => {
        loads++;
        await gate.wait();
        return { value: 1, keepMs: 10000 };
    };
    const first = withGitReadSignal(controller.signal, () => cachedGitRead(cache, 'same', load));
    const second = withGitReadSignal(new AbortController().signal, () => cachedGitRead(cache, 'same', load));
    await Promise.resolve();
    controller.abort();
    await expect(first).rejects.toThrow();
    gate.release();
    expect(await second).toBe(1);
    expect(loads).toBe(1);
    expect(cache.peek('same')).toBe(1);
});

test('the shared load aborts when all callers leave and cannot cache its late answer', async () => {
    const cache = new TtlCache<number>();
    const gate = latch();
    const firstController = new AbortController();
    const secondController = new AbortController();
    let sharedSignal: AbortSignal | undefined;
    let loads = 0;
    const load = async (signal: AbortSignal) => {
        sharedSignal = signal;
        loads++;
        await gate.wait();
        return { value: 1, keepMs: 10000 };
    };
    const first = cache.getIsolated('same', load, firstController.signal);
    const second = cache.getIsolated('same', load, secondController.signal);
    await Promise.resolve();
    firstController.abort();
    await expect(first).rejects.toThrow();
    expect(sharedSignal?.aborted).toBe(false);
    secondController.abort();
    await expect(second).rejects.toThrow();
    expect(sharedSignal?.aborted).toBe(true);
    gate.release();
    await Bun.sleep(0);
    expect(loads).toBe(1);
    expect(cache.peek('same')).toBeUndefined();
});

for (const invalidation of ['clear', 'delete'] as const) {
    test(`request cache does not resurrect a load after ${invalidation}`, async () => {
        const cache = new TtlCache<number>();
        const gate = latch();
        const pending = withGitReadSignal(new AbortController().signal, () =>
            cachedGitRead(cache, 'same', async () => {
                await gate.wait();
                return { value: 1, keepMs: 10000 };
            })
        );
        if (invalidation === 'clear') cache.clear();
        else cache.delete('same');
        cache.set('same', 2, 10000);
        gate.release();
        expect(await pending).toBe(1);
        expect(cache.peek('same')).toBe(2);
    });
}
