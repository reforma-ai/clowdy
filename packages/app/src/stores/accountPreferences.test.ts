// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { BackendRequestError } from '../features/backends/backendsStore';
import { newChatDefaults } from '../features/chats/newChatDefaults';
import { closeWithLastTab } from '../features/sidePanel/closeWithLastTab';
import { panelOrder } from '../features/sidePanel/panelOrder';
import { getLocaleChoice, setLocaleChoice } from '../locale';
import { AccountPreferences } from './accountPreferences';
import { followedPreferences } from './followedPreferences';

import type { BackendPreferences, BackendPreferencesChange } from '@clowdy/protocol';
import type { Backends } from '../features/backends/backendsStore';

/** One account on a backend, as the devices of the person reach it. */
function account(values: Record<string, unknown> = {}) {
    const server = {
        values,
        failure: undefined as number | undefined,
        changes: [] as BackendPreferencesChange[],
        hold: undefined as Promise<void> | undefined,
    };
    const request = vi.fn(async (_id: string, method: string, _path: string, body?: BackendPreferencesChange) => {
        if (server.failure !== undefined) throw new BackendRequestError('refused', server.failure);
        const answer = (): BackendPreferences => structuredClone({ values: server.values, revision: 1 });
        if (method === 'GET') {
            const read = answer();
            await server.hold;
            return read;
        }
        server.changes.push(body!);
        server.values = body!.onlyIfUnset
            ? { ...body!.values, ...server.values }
            : { ...server.values, ...body!.values };
        return answer();
    });
    return { server, request };
}

function backendsOf(request: unknown, userId = 'max'): Backends {
    return {
        loaded: true,
        activeRemote: { id: 'cloud', backendId: 'backend', status: 'connected', user: { id: userId, name: 'Max' } },
        request,
    } as unknown as Backends;
}

const stops: (() => void)[] = [];
function start(request: unknown, userId?: string) {
    const preferences = new AccountPreferences();
    stops.push(preferences.start(backendsOf(request, userId)));
    return preferences;
}
const stop = () => {
    for (const each of stops.splice(0)) each();
};
/** Another device of the person: nothing of this one's storage. */
const anotherDevice = () => {
    stop();
    localStorage.clear();
    panelOrder.reload();
    closeWithLastTab.reload();
    newChatDefaults.reload();
};

beforeEach(() => {
    vi.useFakeTimers();
    anotherDevice();
});
afterEach(() => {
    stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

test('the first device gives the account its choices, and the next one takes them', async () => {
    const { server, request } = account();
    closeWithLastTab.setEnabled(false);
    panelOrder.setOrder(['info', 'tasks', 'files']);
    await start(request).sync();
    expect(server.values).toMatchObject({ 'close-panel-with-last-tab': false });
    const order = [...panelOrder.order];

    anotherDevice();
    expect(closeWithLastTab.enabled).toBe(true);
    // It has a choice of its own, which the account's replaces.
    panelOrder.setOrder(['files', 'info']);
    await start(request).sync();
    expect(closeWithLastTab.enabled).toBe(false);
    expect(panelOrder.order).toEqual(order);
});

test('sends only what the person changed, and takes what another device changed', async () => {
    const { server, request } = account({ 'close-panel-with-last-tab': true, locale: 'en' });
    const preferences = start(request);
    await preferences.sync();
    expect(getLocaleChoice()).toBe('en');
    server.changes = [];

    closeWithLastTab.setEnabled(false);
    await vi.advanceTimersByTimeAsync(400);
    expect(server.changes).toEqual([{ values: { 'close-panel-with-last-tab': false } }]);

    server.values = { ...server.values, locale: 'ru', 'new-chat-engine': 'codex' };
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
    expect(getLocaleChoice()).toBe('ru');
    expect(document.documentElement.lang).toBe('ru');
    expect(newChatDefaults.engine).toBe('codex');
    // What came from the account is not sent back to it.
    await vi.advanceTimersByTimeAsync(1000);
    expect(server.changes).toHaveLength(1);
});

test('a choice made while the account is away waits, also over a restart, and wins over the older one', async () => {
    const { server, request } = account({ 'close-panel-with-last-tab': true });
    await start(request).sync();

    server.failure = 0;
    closeWithLastTab.setEnabled(false);
    await vi.advanceTimersByTimeAsync(400);
    expect(server.values['close-panel-with-last-tab']).toBe(true);

    stop();
    server.failure = undefined;
    await start(request).sync();
    expect(server.values['close-panel-with-last-tab']).toBe(false);
    expect(closeWithLastTab.enabled).toBe(false);
});

test('an answer that was on its way does not undo a choice made meanwhile', async () => {
    const { server, request } = account({ 'close-panel-with-last-tab': true });
    const preferences = start(request);
    await preferences.sync();

    let release = () => {};
    server.hold = new Promise(resolve => {
        release = resolve;
    });
    const reading = preferences.sync();
    closeWithLastTab.setEnabled(false);
    release();
    await reading;
    expect(closeWithLastTab.enabled).toBe(false);
    server.hold = undefined;
    await vi.advanceTimersByTimeAsync(400);
    expect(server.values['close-panel-with-last-tab']).toBe(false);
});

test('an older backend and a refused choice leave each device its own', async () => {
    const { server, request } = account();
    server.failure = 404;
    closeWithLastTab.setEnabled(false);
    const preferences = start(request);
    await preferences.sync();
    expect(closeWithLastTab.enabled).toBe(false);
    expect(preferences.syncedAccount).toBeUndefined();

    server.failure = undefined;
    await preferences.sync();
    expect(preferences.syncedAccount).toBe('backend:max');
    server.failure = 400;
    setLocaleChoice('ru');
    await vi.advanceTimersByTimeAsync(400);
    server.failure = undefined;
    server.changes = [];
    // The refused one no longer holds the rest back.
    closeWithLastTab.setEnabled(true);
    await vi.advanceTimersByTimeAsync(400);
    expect(server.changes[0]).toEqual({ values: { 'close-panel-with-last-tab': true } });
});

test('what waits for one account is not sent to another, whose values are taken', async () => {
    const mine = account({ 'close-panel-with-last-tab': true });
    await start(mine.request).sync();
    mine.server.failure = 0;
    closeWithLastTab.setEnabled(false);
    await vi.advanceTimersByTimeAsync(400);
    stop();

    const other = account({ 'close-panel-with-last-tab': true });
    await start(other.request, 'anna').sync();
    expect(other.server.values['close-panel-with-last-tab']).toBe(true);
    expect(closeWithLastTab.enabled).toBe(true);
});

test('another window of the app shows the change at once', () => {
    const { request } = account();
    start(request);
    localStorage.setItem('clowdy:close-panel-with-last-tab', 'false');
    window.dispatchEvent(new StorageEvent('storage', { key: 'clowdy:close-panel-with-last-tab' }));
    expect(closeWithLastTab.enabled).toBe(false);
});

test('the look of the window stays on its device: colors, the Space switcher and the side rails', () => {
    const names = followedPreferences().map(({ name }) => name);
    for (const own of ['theme', 'space-switcher-mode', 'side-panel-labels']) expect(names).not.toContain(own);
});
