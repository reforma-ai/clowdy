// @vitest-environment happy-dom

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { BackendCache, OUTBOX_PART } from './backendCache';

import type { BackendsBridge } from '../../bridge/backends';

const MAX = { backendId: 'b1', userId: 'max' };
const ANA = { backendId: 'b1', userId: 'ana' };

beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
});

afterEach(() => vi.useRealTimers());

it('keeps the parts of each account apart in the browser, and over a reload', async () => {
    const cache = new BackendCache(undefined);

    cache.save(MAX, 'directory', { machines: [1] });
    cache.save(ANA, 'directory', { machines: [2] });
    expect(await cache.read(MAX, 'directory')).toEqual({ machines: [1] });

    await vi.advanceTimersByTimeAsync(1000);

    const reloaded = new BackendCache(undefined);
    expect(await reloaded.read(MAX, 'directory')).toEqual({ machines: [1] });
    expect(await reloaded.read(ANA, 'directory')).toEqual({ machines: [2] });
});

it('uses the files of the desktop bridge, one save for a burst', async () => {
    const writeCache = vi.fn(async () => undefined);
    const cache = new BackendCache({ readCache: async () => null, writeCache } as unknown as BackendsBridge);

    for (let revision = 0; revision < 5; revision++) cache.save(MAX, 'board', { revision });
    await vi.advanceTimersByTimeAsync(1000);

    expect(writeCache.mock.calls.filter(([key]: unknown[]) => key === 'b1:max:board')).toEqual([
        ['b1:max:board', JSON.stringify({ v: 1, value: { revision: 4 } })],
    ]);
    expect(localStorage.length).toBe(0);
});

it('forgets what an account read, also after a reload, and keeps the changes it has not sent', async () => {
    const cache = new BackendCache(undefined);

    cache.save(MAX, 'board', 1);
    await cache.write(MAX, OUTBOX_PART, ['change']);
    await vi.advanceTimersByTimeAsync(1000);

    const reloaded = new BackendCache(undefined);
    reloaded.save(MAX, 'late', 2);
    await reloaded.clear(MAX);
    await vi.advanceTimersByTimeAsync(1000);

    expect(await reloaded.read(MAX, 'board')).toBeUndefined();
    expect(await reloaded.read(MAX, 'late')).toBeUndefined();
    expect(await reloaded.read(MAX, OUTBOX_PART)).toEqual(['change']);
});

it('reads nothing from a broken entry or a store that fails', async () => {
    localStorage.setItem('clowdy.backendCache:b1:max:board', '{');
    expect(await new BackendCache(undefined).read(MAX, 'board')).toBeUndefined();

    const failing = {
        readCache: () => Promise.reject(new Error('disk')),
        writeCache: () => Promise.reject(new Error('disk')),
    } as unknown as BackendsBridge;
    const cache = new BackendCache(failing);
    expect(await cache.read(MAX, 'board')).toBeUndefined();
    cache.save(MAX, 'board', 1);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(cache.write(MAX, 'board', 1)).rejects.toThrow('disk');
});
