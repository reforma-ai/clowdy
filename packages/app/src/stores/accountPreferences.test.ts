// @vitest-environment happy-dom
import { autorun, observable, runInAction } from 'mobx';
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
        revision: 1,
        refuses: undefined as ((values: Record<string, unknown>) => boolean) | undefined,
        failure: undefined as number | undefined,
        changes: [] as BackendPreferencesChange[],
        hold: undefined as Promise<void> | undefined,
    };
    const request = vi.fn(async (_id: string, method: string, _path: string, body?: BackendPreferencesChange) => {
        if (server.failure !== undefined) throw new BackendRequestError('refused', server.failure);
        const answer = (): BackendPreferences => structuredClone({ values: server.values, revision: server.revision });
        if (method === 'GET') {
            const read = answer();
            await server.hold;
            return read;
        }
        if (server.refuses?.(body!.values)) throw new BackendRequestError('refused', 400);
        server.changes.push(body!);
        server.revision++;
        server.values = body!.onlyIfUnset
            ? { ...body!.values, ...server.values }
            : { ...server.values, ...body!.values };
        return answer();
    });
    return { server, request };
}

type Connection = { id: string; backendId: string; status: string; user: { id: string; name: string } };
const connection = (backendId = 'backend', userId = 'max', status = 'connected'): Connection => ({
    id: backendId,
    backendId,
    status,
    user: { id: userId, name: 'Max' },
});
function backendsOf(request: unknown, connections: Connection[]): Backends {
    return observable({
        loaded: true,
        connections,
        get activeRemote() {
            return this.connections.find(({ status }) => status === 'connected');
        },
        request,
    }) as unknown as Backends;
}

const stops: (() => void)[] = [];
function start(request: unknown, userId?: string, backends = backendsOf(request, [connection('backend', userId)])) {
    const preferences = new AccountPreferences();
    stops.push(preferences.start(backends));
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
    server.refuses = () => true;
    setLocaleChoice('ru');
    await vi.advanceTimersByTimeAsync(400);
    server.refuses = undefined;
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

test('an account that is away is waited for, and another signed in to does not take its place', async () => {
    const mine = account({ 'close-panel-with-last-tab': true });
    const cloud = account({ 'close-panel-with-last-tab': true, locale: 'ru' });
    const request = (id: string, ...rest: [string, string, BackendPreferencesChange?]) =>
        (id === 'mine' ? mine : cloud).request(id, ...rest);
    const backends = backendsOf(request, [connection('mine'), connection('cloud')]);
    const preferences = start(request, undefined, backends);
    await preferences.sync();
    expect(preferences.syncedAccount).toBe('mine:max');
    const set = (index: number, status: string) =>
        runInAction(() => {
            (backends.connections[index] as { status: string }).status = status;
        });

    set(0, 'unreachable');
    expect(preferences.isSynced).toBe(false);
    closeWithLastTab.setEnabled(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(cloud.request).not.toHaveBeenCalled();
    for (const status of ['starting', 'unauthorized']) {
        set(0, status);
        await preferences.sync();
        expect(cloud.request).not.toHaveBeenCalled();
    }
    expect(preferences.isHeld('close-panel-with-last-tab')).toBe(true);

    set(0, 'connected');
    await vi.advanceTimersByTimeAsync(0);
    expect(preferences.isSynced).toBe(true);
    expect(mine.server.values['close-panel-with-last-tab']).toBe(false);
    expect(preferences.isHeld('close-panel-with-last-tab')).toBe(false);

    // Signed out of it, the person means the other one.
    set(0, 'signedOut');
    await vi.advanceTimersByTimeAsync(0);
    expect(preferences.syncedAccount).toBe('cloud:max');
    expect(getLocaleChoice()).toBe('ru');
});

test('a choice the account refuses stays here, and the ones sent with it arrive', async () => {
    const { server, request } = account({ 'close-panel-with-last-tab': true, 'new-chat-engine': 'claude' });
    const preferences = start(request);
    await preferences.sync();
    server.refuses = values => 'close-panel-with-last-tab' in values;
    closeWithLastTab.setEnabled(false);
    newChatDefaults.setEngine('codex');
    await vi.advanceTimersByTimeAsync(400);
    expect(server.values).toMatchObject({ 'close-panel-with-last-tab': true, 'new-chat-engine': 'codex' });
    await preferences.sync();
    expect(closeWithLastTab.enabled).toBe(false);

    server.refuses = undefined;
    closeWithLastTab.setEnabled(true);
    closeWithLastTab.setEnabled(false);
    await vi.advanceTimersByTimeAsync(400);
    expect(server.values['close-panel-with-last-tab']).toBe(false);
});

test('a refused first choice does not keep the device out of sync', async () => {
    const { server, request } = account();
    server.refuses = values => 'close-panel-with-last-tab' in values;
    closeWithLastTab.setEnabled(false);
    newChatDefaults.setEngine('codex');
    const preferences = start(request);
    await preferences.sync();
    expect(preferences.isSynced).toBe(true);
    expect(server.values).toMatchObject({ 'new-chat-engine': 'codex' });
});

test('after an older backend learns to keep preferences, a device still only fills the gaps', async () => {
    const { server, request } = account({ 'close-panel-with-last-tab': true });
    server.failure = 404;
    const preferences = start(request);
    await preferences.sync();
    closeWithLastTab.setEnabled(false);
    await vi.advanceTimersByTimeAsync(400);
    server.failure = undefined;
    await preferences.sync();
    expect(server.values['close-panel-with-last-tab']).toBe(true);
    expect(closeWithLastTab.enabled).toBe(true);
});

test('an answer older than what another window took is not used', async () => {
    const { server, request } = account({ 'close-panel-with-last-tab': true });
    const preferences = start(request);
    await preferences.sync();
    let release = () => {};
    server.hold = new Promise(resolve => {
        release = resolve;
    });
    const reading = preferences.sync();
    // The other window changes it meanwhile.
    server.values = { 'close-panel-with-last-tab': false };
    server.revision = 5;
    localStorage.setItem('clowdy:close-panel-with-last-tab', 'false');
    localStorage.setItem(
        'clowdy:account-preferences',
        JSON.stringify({ account: 'backend:max', waiting: [], refused: [], revision: 5 })
    );
    closeWithLastTab.reload();
    const seen: boolean[] = [];
    const stopSeeing = autorun(() => seen.push(closeWithLastTab.enabled));
    release();
    server.hold = undefined;
    await reading;
    stopSeeing();
    expect(seen).toEqual([false]);
});

test('a choice made during the first sync is sent right after it', async () => {
    const { server, request } = account({ 'close-panel-with-last-tab': true });
    let release = () => {};
    server.hold = new Promise(resolve => {
        release = resolve;
    });
    const reading = start(request).sync();
    closeWithLastTab.setEnabled(false);
    release();
    server.hold = undefined;
    await reading;
    expect(server.values['close-panel-with-last-tab']).toBe(false);
    expect(closeWithLastTab.enabled).toBe(false);
});
