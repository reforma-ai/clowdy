import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({
    partition: undefined as unknown,
    pages: [] as unknown[],
    request: (() => undefined) as () => unknown,
}));

vi.mock('electron', () => ({
    app: { getName: () => 'Clowdy', on: vi.fn() },
    net: { request: () => electron.request() },
    session: { fromPartition: () => electron.partition },
    webContents: { getAllWebContents: () => electron.pages },
}));

import { openDeviceBrowserProfile } from './deviceBrowserProfile';

const COOKIES = { cookies: true, cache: false };

/** A request the proxy answers as it does once it took the credentials, or leaves open. */
function answer(reply = true) {
    const request = Object.assign(new EventEmitter(), { abort: vi.fn(), end: (): void => undefined });
    if (reply)
        request.end = () =>
            void queueMicrotask(() => {
                request.emit('login', {}, () =>
                    request.emit('response', Object.assign(new EventEmitter(), { statusCode: 400 }))
                );
            });
    return request;
}

async function setup() {
    const route = new AbortController();
    const running: Record<string, unknown> = {};
    const partition = {
        setPermissionCheckHandler: vi.fn(),
        setPermissionRequestHandler: vi.fn(),
        setDevicePermissionHandler: vi.fn(),
        setDisplayMediaRequestHandler: vi.fn(),
        on: vi.fn(),
        getUserAgent: () => 'Mozilla/5.0',
        setUserAgent: vi.fn(),
        setProxy: vi.fn(async () => undefined),
        forceReloadProxyConfig: vi.fn(async () => undefined),
        resolveProxy: vi.fn(async () => 'PROXY 127.0.0.1:4000'),
        webRequest: { onBeforeRequest: vi.fn() },
        clearData: vi.fn(async (): Promise<void> => undefined),
        clearStorageData: vi.fn(async () => undefined),
        closeAllConnections: vi.fn(async () => undefined),
        clearAuthCache: vi.fn(async () => undefined),
        serviceWorkers: { getAllRunning: () => running },
    };
    electron.partition = partition;
    electron.request = () => answer();
    const proxy = {
        port: 4000,
        signal: route.signal,
        authenticate: () => ({ username: 'u', password: 'p' }),
        close: vi.fn(async () => undefined),
    };
    const profile = await openDeviceBrowserProfile(proxy);
    partition.closeAllConnections.mockClear();
    return { route, running, partition, proxy, profile };
}

beforeEach(() => {
    electron.pages = [];
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('clearing the browsing data of a routed profile', () => {
    it('gives the profile its credentials again while the route lives, and reports when it cannot', async () => {
        const { profile } = await setup();
        const request = vi.fn(() => answer());
        electron.request = request;
        await profile.clear(COOKIES);
        expect(request).toHaveBeenCalledOnce();
        electron.request = () => {
            const failing = answer(false);
            failing.end = () => void queueMicrotask(() => failing.emit('error', new Error('refused')));
            return failing;
        };
        await expect(profile.clear(COOKIES)).rejects.toThrow('refused');
    });

    it('succeeds when the route ends while the data is cleared', async () => {
        const { profile, partition, route } = await setup();
        const request = vi.fn(() => answer());
        electron.request = request;
        partition.clearData.mockImplementationOnce(async () => {
            route.abort();
        });
        await profile.clear(COOKIES);
        expect(request).not.toHaveBeenCalled();
    });

    it('succeeds at once when the route ends while the proxy is asked', async () => {
        const { profile, route } = await setup();
        const silent = answer(false);
        electron.request = () => silent;
        silent.end = () => void route.abort();
        await profile.clear(COOKIES);
        expect(silent.abort).toHaveBeenCalledOnce();
    });

    it('reports storage that was not cleared, even when the route ended as well', async () => {
        const { profile, partition, route } = await setup();
        partition.clearData.mockImplementationOnce(async () => {
            route.abort();
            throw new Error('disk');
        });
        await expect(profile.clear(COOKIES)).rejects.toThrow('disk');
    });
});

describe('retiring a routed profile', () => {
    it('gives the port back once pages, storage and workers are gone', async () => {
        const { profile, partition, proxy } = await setup();
        const page = { session: partition, isDestroyed: () => false, close: vi.fn(() => void (electron.pages = [])) };
        electron.pages = [page];
        await profile.retire();
        expect(page.close).toHaveBeenCalledOnce();
        expect(partition.clearStorageData).toHaveBeenCalledOnce();
        expect(proxy.close).toHaveBeenCalledOnce();
    });

    it('stops when a page does not close, and keeps the port', async () => {
        const { profile, partition, proxy } = await setup();
        vi.useFakeTimers();
        electron.pages = [{ session: partition, isDestroyed: () => false, close: vi.fn() }];
        const retired = profile.retire();
        await vi.advanceTimersByTimeAsync(11_000);
        await retired;
        // A page that closes later starts nothing either.
        electron.pages = [];
        await vi.advanceTimersByTimeAsync(11_000);
        expect(partition.clearStorageData).not.toHaveBeenCalled();
        expect(partition.closeAllConnections).not.toHaveBeenCalled();
        expect(proxy.close).not.toHaveBeenCalled();
    });

    it.each([
        ['storage fails to clear', 'rejects'],
        ['storage never clears', 'hangs'],
        ['a worker keeps running', 'worker'],
    ])('keeps the port when %s', async (_label, kind) => {
        const { profile, partition, proxy, running } = await setup();
        vi.useFakeTimers();
        if (kind === 'worker') running['1'] = {};
        else
            partition.clearStorageData.mockImplementationOnce(() =>
                kind === 'hangs' ? new Promise(() => undefined) : Promise.reject(new Error('disk'))
            );
        const retired = profile.retire();
        await vi.advanceTimersByTimeAsync(11_000);
        await retired;
        expect(partition.closeAllConnections).toHaveBeenCalledTimes(kind === 'worker' ? 1 : 0);
        expect(proxy.close).not.toHaveBeenCalled();
    });
});
