import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: vi.fn() } }));

import { BrowserRouteError } from '../backends/service';
import { checkDeviceBrowserCommand, parseDeviceBrowserTarget } from './deviceBrowserIpc';
import { DeviceBrowsers } from './deviceBrowsers';

import type { BrowserWindow, Session } from 'electron';
import type { BrowserCommand, BrowserState } from '../../shared/browser';
import type { BrowserRouteState, DeviceBrowserRoute } from '../backends/service';

const A = { daemonId: 'enrolled:c:a', space: 'one' };
const B = { daemonId: 'enrolled:c:b', space: 'one' };
const bounds = { x: 0, y: 0, width: 400, height: 300 };

/** Views that keep tabs as `BrowserViews` does, enough to follow what the manager asks of them. */
function fakeViews(notify: (state: BrowserState) => void) {
    let tabs: { url: string; title: string; space: string | null }[] = [];
    let selected: { space: string | null; index: number }[] = [];
    let space: string | null = null;
    const state = (): BrowserState => {
        const chosen = selected.find(item => item.space === space);
        return {
            space,
            tabs: tabs.flatMap((tab, index) =>
                tab.space === space
                    ? [
                          {
                              id: String(index),
                              title: tab.title,
                              url: tab.url,
                              loading: false,
                              canGoBack: false,
                              canGoForward: false,
                              error: null,
                          },
                      ]
                    : []
            ),
            selectedId: chosen ? String(chosen.index) : null,
        };
    };
    return {
        annotation: async () => ({ active: false }),
        execute: vi.fn((command: BrowserCommand) => {
            if (command.type === 'space') space = command.space;
            if (command.type === 'new') {
                tabs.push({ url: command.url ?? 'about:blank', title: '', space });
                selected = [...selected.filter(item => item.space !== space), { space, index: tabs.length - 1 }];
            }
            if (command.type === 'select') {
                const index = tabs.findIndex((tab, index) => tab.space === space && String(index) === command.id);
                if (index >= 0) selected = [...selected.filter(item => item.space !== space), { space, index }];
            }
            if (command.type === 'close') {
                const index = tabs.findIndex((tab, index) => tab.space === space && String(index) === command.id);
                if (index >= 0) {
                    queueMicrotask(() => {
                        tabs.splice(index, 1);
                        selected = selected
                            .filter(item => item.index !== index)
                            .map(item => (item.index > index ? { ...item, index: item.index - 1 } : item));
                        notify(state());
                    });
                }
            }
            notify(state());
            return state();
        }),
        state,
        snapshot: () => ({ tabs, selected }),
        restore: vi.fn(saved => {
            tabs = saved.tabs;
            selected = Object.entries(saved.selected).map(([key, index]) => ({ space: key, index: index as number }));
        }),
        hide: vi.fn(),
        retire: vi.fn(() => notify({ tabs: [], selectedId: null })),
        freeze: vi.fn(async () => 'data:'),
        hasPages: () => tabs.length > 0,
        closeAll: async () => true,
        resumeAfterClose: vi.fn(),
        forgetClosedTabs: vi.fn(),
    };
}

function setup() {
    const states: Record<string, BrowserRouteState> = { [A.daemonId]: 'available', [B.daemonId]: 'available' };
    const keys: Record<string, string> = { [A.daemonId]: 'key-a', [B.daemonId]: 'key-b' };
    const order: string[] = [];
    const routes: { daemonId: string; signal: AbortSignal; carrier: AbortController }[] = [];
    const profiles: { session: Session; clear: () => Promise<void>; retire: ReturnType<typeof vi.fn> }[] = [];
    const views: (ReturnType<typeof fakeViews> & { session: Session; daemonId: string })[] = [];
    const window = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false }) as unknown as BrowserWindow;
    const open = vi.fn(async (daemonId: string, signal: AbortSignal): Promise<DeviceBrowserRoute> => {
        const carrier = new AbortController();
        routes.push({ daemonId, signal, carrier });
        const proxySignal = AbortSignal.any([signal, carrier.signal]);
        proxySignal.addEventListener('abort', () => order.push('traffic stopped'));
        return {
            deviceKey: keys[daemonId]!,
            proxy: { port: 1, signal: proxySignal, authenticate: () => undefined, close: async () => undefined },
        };
    });
    const profileReady: { wait: Promise<unknown> } = { wait: Promise.resolve() };
    const publish = vi.fn();
    const routeChanged = vi.fn();
    const browsers = new DeviceBrowsers({
        routes: { state: daemonId => states[daemonId] ?? 'unsupported', deviceKey: daemonId => keys[daemonId], open },
        openProfile: async () => {
            await profileReady.wait;
            const session = { id: profiles.length } as unknown as Session;
            const profile = {
                session,
                clear: async () => undefined,
                retire: vi.fn(async () => void order.push('profile retired')),
            };
            profiles.push(profile);
            return profile;
        },
        createViews: (_window, session, daemonId, notify) => {
            const created = Object.assign(fakeViews(notify), { session, daemonId });
            created.retire.mockImplementation(() => {
                order.push('pages closed');
                notify({ tabs: [], selectedId: null });
            });
            views.push(created);
            return created;
        },
        publish,
        routeChanged,
    });
    return {
        browsers,
        window,
        states,
        keys,
        order,
        routes,
        profiles,
        profileReady,
        views,
        open,
        publish,
        routeChanged,
    };
}

describe('device browsers', () => {
    it('opens one route for a panel, however many calls and commands follow', async () => {
        const { browsers, window, open } = setup();
        expect(await Promise.all([browsers.open(window, A), browsers.open(window, A)])).toEqual(['native', 'native']);
        await browsers.command(window, A, { type: 'new', url: 'http://localhost:3000/' });
        await browsers.command(window, A, { type: 'reload' });
        await browsers.open(window, { ...A, space: 'two' });
        expect(open).toHaveBeenCalledOnce();
    });

    it('opens no route for a device without one, nor for a command before the panel is shown', async () => {
        const { browsers, window, states, open } = setup();
        states[A.daemonId] = 'unsupported';
        states[B.daemonId] = 'unavailable';
        expect(await browsers.open(window, A)).toBe('unsupported');
        expect(await browsers.open(window, B)).toBe('unavailable');
        const fresh = setup();
        await expect(fresh.browsers.command(window, A, { type: 'new', url: 'http://localhost/' })).rejects.toThrow();
        expect([open, fresh.open].map(call => call.mock.calls.length)).toEqual([0, 0]);
    });

    it('tells a refused device from one that may recover', async () => {
        const { browsers, window, open } = setup();
        open.mockRejectedValueOnce(new BrowserRouteError('unsupported', 'x'));
        expect(await browsers.open(window, A)).toBe('unsupported');
        open.mockRejectedValueOnce(new BrowserRouteError('unavailable', 'x'));
        expect(await browsers.open(window, A)).toBe('unavailable');
        open.mockRejectedValueOnce(new Error('x'));
        expect(await browsers.open(window, A)).toBe('unavailable');
    });

    it('keeps each device in its own profile and keeps its pages while another is shown', async () => {
        const { browsers, window, views, open } = setup();
        await browsers.open(window, A);
        await browsers.command(window, A, { type: 'new', url: 'http://localhost:3000/' });
        await browsers.command(window, A, { type: 'bounds', bounds });
        await browsers.open(window, B);
        expect(views[0]!.hide).toHaveBeenCalled();
        expect(views[0]!.retire).not.toHaveBeenCalled();
        expect(views[0]!.session).not.toBe(views[1]!.session);
        expect((await browsers.command(window, B, { type: 'state' })).tabs).toEqual([]);
        // A late command of the panel that left must not draw its page over this one.
        await expect(browsers.command(window, A, { type: 'bounds', bounds })).rejects.toThrow();

        await browsers.open(window, A);
        expect((await browsers.command(window, A, { type: 'state' })).tabs).toMatchObject([
            { url: 'http://localhost:3000/', error: null },
        ]);
        expect(open).toHaveBeenCalledTimes(2);
    });

    it('refuses a late command of a space that is not on show', async () => {
        const { browsers, window, views } = setup();
        await browsers.open(window, A);
        await browsers.open(window, { ...A, space: 'two' });
        views[0]!.execute.mockClear();
        await expect(browsers.command(window, A, { type: 'navigate', url: 'http://localhost/' })).rejects.toThrow();
        await expect(browsers.command(window, A, { type: 'bounds', bounds })).rejects.toThrow();
        expect(await browsers.freeze(window, A)).toBeNull();
        expect(views[0]!.execute).not.toHaveBeenCalled();
    });

    it('does not show a page whose panel was hidden while its route opened', async () => {
        const { browsers, window, views } = setup();
        const opening = browsers.open(window, A);
        await browsers.command(window, A, { type: 'bounds', bounds });
        await browsers.command(window, A, { type: 'bounds', bounds: null });
        await opening;
        expect(views[0]!.execute).toHaveBeenLastCalledWith({ type: 'bounds', bounds: null });
    });

    it('stops traffic, then closes the pages, then retires the profile when the route is lost', async () => {
        const { browsers, window, routes, order, publish, open } = setup();
        await browsers.open(window, A);
        await browsers.command(window, A, { type: 'new', url: 'http://localhost:3000/' });
        routes[0]!.carrier.abort();
        expect(order).toEqual(['traffic stopped', 'pages closed', 'profile retired']);
        expect(publish).toHaveBeenLastCalledWith(window, A, {
            space: A.space,
            tabs: [
                expect.objectContaining({ url: 'http://localhost:3000/', loading: false, error: expect.any(String) }),
            ],
            selectedId: expect.any(String),
        });
        expect(open).toHaveBeenCalledOnce();
    });

    it('keeps the error of a lost page through later availability changes, until the user reloads it', async () => {
        const { browsers, window, routes, states, profiles, views, open, routeChanged } = setup();
        await browsers.open(window, A);
        await browsers.command(window, A, { type: 'new', url: 'http://localhost:3000/' });
        routes[0]!.carrier.abort();
        for (const state of ['unavailable', 'available', 'unsupported', 'available'] as const) {
            states[A.daemonId] = state;
            browsers.routesChanged();
        }
        browsers.hide(window);
        expect(await browsers.open(window, { ...A, space: 'two' })).toBe('native');
        expect(await browsers.open(window, A)).toBe('native');
        expect(routeChanged).not.toHaveBeenCalled();
        expect(open).toHaveBeenCalledOnce();
        expect((await browsers.command(window, A, { type: 'state' })).tabs[0]?.error).toBeTruthy();

        const reloaded = await browsers.command(window, A, { type: 'reload' });
        expect(reloaded.tabs).toMatchObject([{ url: 'http://localhost:3000/', error: null }]);
        expect(open).toHaveBeenCalledTimes(2);
        expect(views[1]!.session).not.toBe(views[0]!.session);
        expect(profiles[0]!.retire).toHaveBeenCalledOnce();
        expect(profiles[1]!.retire).not.toHaveBeenCalled();
    });

    it('leaves a live page alone when availability changes', async () => {
        const { browsers, window, states, views, routeChanged, open } = setup();
        await browsers.open(window, A);
        await browsers.command(window, A, { type: 'new', url: 'http://localhost:3000/' });
        for (const state of ['unavailable', 'available', 'unsupported'] as const) {
            states[A.daemonId] = state;
            browsers.routesChanged();
        }
        expect(views[0]!.retire).not.toHaveBeenCalled();
        expect(routeChanged).not.toHaveBeenCalled();
        expect(open).toHaveBeenCalledOnce();
    });

    it('keeps the error when a reload finds the route still gone', async () => {
        const { browsers, window, routes, states } = setup();
        await browsers.open(window, A);
        await browsers.command(window, A, { type: 'new', url: 'http://localhost:3000/' });
        routes[0]!.carrier.abort();
        states[A.daemonId] = 'unsupported';
        const state = await browsers.command(window, A, { type: 'reload' });
        expect(state.tabs).toMatchObject([{ url: 'http://localhost:3000/', error: expect.any(String) }]);
        states[A.daemonId] = 'unavailable';
        expect(await browsers.open(window, A)).toBe('native');
    });

    describe('closing the last lost tab while its reload waits', () => {
        async function lost() {
            const test = setup();
            await test.browsers.open(test.window, A);
            await test.browsers.command(test.window, A, { type: 'new', url: 'http://localhost:3000/' });
            return test;
        }
        const lostTab = async ({ browsers, window }: ReturnType<typeof setup>) =>
            (await browsers.command(window, A, { type: 'state' })).tabs[0]!.id;

        it('gives the route up before it opens, and a later address opens a new one', async () => {
            const test = await lost();
            const { browsers, window, routes, open, profiles, views, keys } = test;
            routes[0]!.carrier.abort();
            const id = await lostTab(test);
            const late = Promise.withResolvers<DeviceBrowserRoute>();
            let signal: AbortSignal | undefined;
            open.mockImplementationOnce((_id, given) => {
                signal = given;
                return late.promise;
            });
            const reloading = browsers.command(window, A, { type: 'reload' });
            expect((await browsers.command(window, A, { type: 'close', id })).tabs).toEqual([]);
            expect(signal?.aborted).toBe(true);

            // The abandoned attempt does not hold the next address back, and what it brings later is retired unused.
            const next = await browsers.command(window, A, { type: 'new', url: 'http://localhost:4000/' });
            expect(next.tabs).toMatchObject([{ url: 'http://localhost:4000/', error: null }]);
            late.resolve({
                deviceKey: keys[A.daemonId]!,
                proxy: { port: 2, signal: signal!, authenticate: () => undefined, close: async () => undefined },
            });
            await reloading;
            expect(views).toHaveLength(2);
            expect(profiles.map(({ retire }) => retire.mock.calls.length)).toEqual([1, 0, 1]);
            expect((await browsers.command(window, A, { type: 'state' })).tabs).toHaveLength(1);
        });

        it('retires a profile that was being made, and makes no views for it', async () => {
            const test = await lost();
            const { browsers, window, routes, profiles, profileReady, views } = test;
            routes[0]!.carrier.abort();
            const id = await lostTab(test);
            const ready = Promise.withResolvers<void>();
            profileReady.wait = ready.promise;
            const reloading = browsers.command(window, A, { type: 'reload' });
            await vi.waitFor(() => expect(routes).toHaveLength(2));
            await browsers.command(window, A, { type: 'close', id });
            ready.resolve();
            expect((await reloading).tabs).toEqual([]);
            expect(views).toHaveLength(1);
            expect(profiles[1]!.retire).toHaveBeenCalledOnce();
        });

        it('cancels an unneeded opening route while preserving another space held tab on its error until explicit reload', async () => {
            const test = await lost();
            const { browsers, window, routes, profileReady, profiles } = test;
            const two = { ...A, space: 'two' };
            await browsers.open(window, two);
            await browsers.command(window, two, { type: 'new', url: 'http://localhost:5000/' });
            await browsers.open(window, A);
            routes[0]!.carrier.abort();
            const id = await lostTab(test);
            const ready = Promise.withResolvers<void>();
            profileReady.wait = ready.promise;
            const reloading = browsers.command(window, A, { type: 'reload' });
            await browsers.command(window, A, { type: 'close', id });
            ready.resolve();
            expect((await reloading).tabs).toEqual([]);
            expect(profiles[1]!.retire).toHaveBeenCalledOnce();
            expect(await browsers.open(window, two)).toBe('native');
            expect((await browsers.command(window, two, { type: 'state' })).tabs).toMatchObject([
                { url: 'http://localhost:5000/', error: expect.any(String) },
            ]);
            expect(routes).toHaveLength(2);
            expect((await browsers.command(window, two, { type: 'reload' })).tabs).toMatchObject([
                { url: 'http://localhost:5000/', error: null },
            ]);
            expect(routes).toHaveLength(3);
        });

        it('leaves a route that the panel itself waits for', async () => {
            const { browsers, window, profileReady, views } = setup();
            const ready = Promise.withResolvers<void>();
            profileReady.wait = ready.promise;
            const opening = browsers.open(window, A);
            const adding = browsers.command(window, A, { type: 'new', url: 'http://localhost:3000/' });
            const { tabs } = await browsers.command(window, A, { type: 'state' });
            await browsers.command(window, A, { type: 'close', id: tabs[0]!.id });
            ready.resolve();
            expect(await opening).toBe('native');
            expect((await adding).tabs).toEqual([]);
            expect(views).toHaveLength(1);
        });
    });

    it('clears every device before it reports that one failed', async () => {
        const { browsers, window, profiles } = setup();
        await browsers.open(window, A);
        await browsers.open(window, B);
        const cleared = vi.fn(async () => undefined);
        profiles[0]!.clear = async () => {
            throw new Error('disk');
        };
        profiles[1]!.clear = cleared;
        await expect(browsers.clear({ cookies: true, cache: false })).rejects.toMatchObject({
            errors: [new Error('disk')],
        });
        expect(cleared).toHaveBeenCalledOnce();
    });

    it('does not carry pages over to another account or machine behind the same ID', async () => {
        const { browsers, window, routes, keys } = setup();
        await browsers.open(window, A);
        await browsers.command(window, A, { type: 'new', url: 'http://localhost:3000/' });
        routes[0]!.carrier.abort();
        keys[A.daemonId] = 'key-other';
        await browsers.open(window, A);
        expect((await browsers.command(window, A, { type: 'state' })).tabs).toEqual([]);
    });

    it('lets an empty space wait for the device when another space has failed tabs', async () => {
        const { browsers, window, routes, states, routeChanged, open } = setup();
        await browsers.open(window, A);
        await browsers.command(window, A, { type: 'new', url: 'http://localhost:3000/' });
        routes[0]!.carrier.abort();
        states[A.daemonId] = 'unavailable';
        expect(await browsers.open(window, A)).toBe('native');
        const otherSpace = { ...A, space: 'two' };
        expect(await browsers.open(window, otherSpace)).toBe('unavailable');
        browsers.routesChanged();
        expect(routeChanged).not.toHaveBeenCalled();
        states[A.daemonId] = 'available';
        browsers.routesChanged();
        browsers.routesChanged();
        expect(routeChanged).toHaveBeenCalledExactlyOnceWith(window, otherSpace);
        expect(await browsers.open(window, otherSpace)).toBe('native');
        expect(open).toHaveBeenCalledOnce();
    });

    it('retires a profile that is ready only after its window closed', async () => {
        const { browsers, window, profiles, views, routes } = setup();
        const opening = browsers.open(window, A);
        browsers.windowClosed(window);
        await opening;
        expect(routes[0]!.signal.aborted).toBe(true);
        expect(profiles[0]!.retire).toHaveBeenCalledOnce();
        expect(views).toEqual([]);
    });

    it('gives the route of the device shown longest ago back beyond its limit', async () => {
        const { browsers, window, states, routes, keys } = setup();
        for (let index = 0; index < 5; index++) {
            const daemonId = `enrolled:c:m${index}`;
            states[daemonId] = 'available';
            keys[daemonId] = daemonId;
            await browsers.open(window, { daemonId, space: 'one' });
        }
        expect(routes.map(route => route.signal.aborted)).toEqual([true, false, false, false, false]);
    });

    it('preserves same-device held tabs and error across an unsupported capability downgrade and worktree switch, while clearing on identity loss', async () => {
        const { browsers, window, routes, states, keys } = setup();
        const spaceB = { ...A, space: 'two' };
        await browsers.open(window, A);
        await browsers.command(window, A, { type: 'new', url: 'http://localhost:3000/app' });
        routes[0]!.carrier.abort();

        // Worker/relay downgrades to unsupported while the same account and device remain active.
        states[A.daemonId] = 'unsupported';
        expect(await browsers.open(window, A)).toBe('native');
        expect((await browsers.command(window, A, { type: 'state' })).tabs).toMatchObject([
            { url: 'http://localhost:3000/app', error: expect.any(String) },
        ]);

        // Switching to an empty worktree returns unsupported for that worktree without deleting space A's held tabs.
        expect(await browsers.open(window, spaceB)).toBe('unsupported');
        expect(await browsers.open(window, A)).toBe('native');
        expect((await browsers.command(window, A, { type: 'state' })).tabs).toMatchObject([
            { url: 'http://localhost:3000/app', error: expect.any(String) },
        ]);

        // Identity loss (sign-out / different account or device) clears held tabs and returns unsupported.
        delete keys[A.daemonId];
        expect(await browsers.open(window, A)).toBe('unsupported');
    });

    it('does not load space A failed tabs when space B opens a new route via explicit navigation or reload, requiring explicit action in A', async () => {
        const { browsers, window, routes, views } = setup();
        const spaceB = { ...A, space: 'two' };
        await browsers.open(window, A);
        await browsers.command(window, A, { type: 'new', url: 'http://localhost:3000/space-a' });
        await browsers.open(window, spaceB);
        await browsers.command(window, spaceB, { type: 'new', url: 'http://localhost:4000/space-b' });

        // Route drops: both spaces now hold failed tabs.
        routes[0]!.carrier.abort();

        // Explicit Reload in space B opens route #2 and restores ONLY space B's tab.
        const reloadedB = await browsers.command(window, spaceB, { type: 'reload' });
        expect(routes).toHaveLength(2);
        expect(reloadedB.tabs).toMatchObject([{ url: 'http://localhost:4000/space-b', error: null }]);
        expect(views[1]!.restore).toHaveBeenCalledWith({
            tabs: [{ url: 'http://localhost:4000/space-b', title: '', space: 'two' }],
            selected: { two: 0 },
        });

        // Returning to space A keeps space A's failed tab held on its error with zero loads into views[1].
        expect(await browsers.open(window, A)).toBe('native');
        expect((await browsers.command(window, A, { type: 'state' })).tabs).toMatchObject([
            { url: 'http://localhost:3000/space-a', loading: false, error: expect.any(String) },
        ]);
        expect(views[1]!.hide).toHaveBeenCalled();
        expect(views[1]!.execute).not.toHaveBeenCalledWith(
            expect.objectContaining({ url: 'http://localhost:3000/space-a' })
        );

        // Space B remains live when switched back.
        expect(await browsers.open(window, spaceB)).toBe('native');
        expect((await browsers.command(window, spaceB, { type: 'state' })).tabs).toMatchObject([
            { url: 'http://localhost:4000/space-b', error: null },
        ]);

        // Returning to space A and explicitly clicking Reload promotes space A's tab on the existing route #2.
        expect(await browsers.open(window, A)).toBe('native');
        const reloadedA = await browsers.command(window, A, { type: 'reload' });
        expect(routes).toHaveLength(2);
        expect(reloadedA.tabs).toMatchObject([{ url: 'http://localhost:3000/space-a', error: null }]);
    });

    it('keeps a live tab visible in the tab strip while a held tab in its worktree is selected', async () => {
        const { browsers, window, routes, views } = setup();
        const other = { ...A, space: 'two' };
        await browsers.open(window, A);
        await browsers.command(window, A, { type: 'new', url: 'http://localhost:3000/held' });
        routes[0]!.carrier.abort();

        const opened = await browsers.command(window, A, { type: 'new', url: 'http://localhost:3000/live' });
        const [held, live] = opened.tabs;
        expect(opened.tabs).toMatchObject([
            { url: 'http://localhost:3000/held', error: expect.any(String) },
            { url: 'http://localhost:3000/live', error: null },
        ]);
        const capture = Promise.withResolvers<string>();
        views[1]!.freeze.mockReturnValueOnce(capture.promise);
        const freezing = browsers.freeze(window, A);
        await browsers.command(window, A, { type: 'select', id: held!.id });
        capture.resolve('data:old-live-page');
        expect(await freezing).toBeNull();
        await browsers.open(window, other);
        await browsers.open(window, A);

        const returned = await browsers.command(window, A, { type: 'state' });
        expect(returned.space).toBe(A.space);
        expect(returned.selectedId).toBe(held!.id);
        expect(returned.tabs).toEqual(opened.tabs);
        expect(await browsers.freeze(window, A)).toBeNull();
        expect(views[1]!.restore).toHaveBeenCalledWith({
            tabs: [{ url: 'http://localhost:3000/live', title: '', space: A.space }],
            selected: { one: 0 },
        });
        expect((await browsers.command(window, A, { type: 'select', id: live!.id })).selectedId).toBe(live!.id);
        expect(routes).toHaveLength(2);
    });

    it('reloads the held address after the last live page closes asynchronously', async () => {
        const { browsers, window, routes, publish, views } = setup();
        await browsers.open(window, A);
        await browsers.command(window, A, { type: 'new', url: 'http://localhost:3000/held' });
        routes[0]!.carrier.abort();
        const mixed = await browsers.command(window, A, { type: 'new', url: 'http://localhost:3000/live' });
        const [held, live] = mixed.tabs;

        const closing = await browsers.command(window, A, { type: 'close', id: live!.id });
        expect(closing.tabs).toEqual(mixed.tabs);
        expect(publish).toHaveBeenLastCalledWith(window, A, {
            space: A.space,
            tabs: [held],
            selectedId: held!.id,
        });
        expect(views[1]!.hide).toHaveBeenCalledOnce();

        const reloaded = await browsers.command(window, A, { type: 'reload' });
        expect(reloaded.tabs).toMatchObject([{ url: 'http://localhost:3000/held', error: null }]);
        expect(routes).toHaveLength(2);
    });
});

describe('the live pages of a device for an agent', () => {
    const signal = () => new AbortController().signal;

    it('opens the pages of another device while the panel keeps the one it shows', async () => {
        const { browsers, window, routes, views } = setup();
        await browsers.open(window, A);
        await browsers.command(window, A, { type: 'bounds', bounds });
        const handle = await browsers.acquire(window, B, signal());
        expect({
            routes: routes.map(route => route.daemonId),
            pages: handle.views === views[1],
            current: handle.current(),
            showing: handle.showing('one'),
            panelHidden: views[0]!.hide.mock.calls.length,
        }).toEqual({
            routes: [A.daemonId, B.daemonId],
            pages: true,
            current: true,
            showing: false,
            panelHidden: 0,
        });
        await expect(browsers.command(window, A, { type: 'state' })).resolves.toMatchObject({ tabs: [] });
        await expect(browsers.command(window, B, { type: 'state' })).rejects.toThrow();
    });

    it('ends with its route before the pages close, and does not move to the next one', async () => {
        const { browsers, window, routes, order } = setup();
        await browsers.open(window, A);
        await browsers.command(window, A, { type: 'new', url: 'http://localhost:3000/' });
        const first = browsers.held(window, A.daemonId)!;
        first.signal.addEventListener('abort', () => order.push('agent ended'));
        routes[0]!.carrier.abort();
        expect(order).toEqual(['traffic stopped', 'agent ended', 'pages closed', 'profile retired']);
        expect(browsers.held(window, A.daemonId)).toBeUndefined();
        await browsers.command(window, A, { type: 'reload' });
        const second = browsers.held(window, A.daemonId)!;
        expect([first.current(), first.showing('one'), second.current(), second.showing('one')]).toEqual([
            false,
            false,
            true,
            true,
        ]);
        expect(second.views).not.toBe(first.views);
    });

    it('is not on show while the panel is on a tab of a lost route', async () => {
        const { browsers, window, routes } = setup();
        await browsers.open(window, A);
        await browsers.command(window, A, { type: 'new', url: 'http://localhost:3000/' });
        routes[0]!.carrier.abort();
        const handle = await browsers.acquire(window, A, signal());
        expect(handle.showing('one')).toBe(false);
        expect((await browsers.command(window, A, { type: 'state' })).tabs).toMatchObject([
            { error: expect.any(String) },
        ]);
    });

    it('stops being current once the account or machine behind the device changed', async () => {
        const { browsers, window, keys, open } = setup();
        const handle = await browsers.acquire(window, A, signal());
        keys[A.daemonId] = 'other';
        expect(handle.current()).toBe(false);
        await expect(browsers.acquire(window, A, signal())).rejects.toBeInstanceOf(BrowserRouteError);
        expect(open).toHaveBeenCalledOnce();
    });

    it('gives up a route that only a cancelled agent waited for', async () => {
        const { browsers, window, routes, profileReady } = setup();
        profileReady.wait = new Promise(() => undefined);
        const agent = new AbortController();
        const acquired = browsers.acquire(window, A, agent.signal);
        await vi.waitFor(() => expect(routes).toHaveLength(1));
        agent.abort(new Error('revoked'));
        await expect(acquired).rejects.toThrow('revoked');
        expect(routes[0]!.signal.aborted).toBe(true);
    });

    it('leaves a route to the panel that waits for it too when the agent is cancelled', async () => {
        const { browsers, window, routes, profileReady } = setup();
        const ready = Promise.withResolvers<void>();
        profileReady.wait = ready.promise;
        const agent = new AbortController();
        const acquired = browsers.acquire(window, A, agent.signal);
        const shown = browsers.open(window, A);
        agent.abort(new Error('revoked'));
        await expect(acquired).rejects.toThrow('revoked');
        ready.resolve();
        expect(await shown).toBe('native');
        expect(routes).toHaveLength(1);
    });

    it('keeps the route it waits for when the person closes the only tab that asked for it', async () => {
        const { browsers, window, routes, profileReady } = setup();
        await browsers.open(window, A);
        await browsers.command(window, A, { type: 'new', url: 'http://localhost:3000/' });
        routes[0]!.carrier.abort();
        const ready = Promise.withResolvers<void>();
        profileReady.wait = ready.promise;
        const { tabs } = await browsers.command(window, A, { type: 'state' });
        const reloaded = browsers.command(window, A, { type: 'reload' });
        const acquired = browsers.acquire(window, A, signal());
        await browsers.command(window, A, { type: 'close', id: tabs[0]!.id });
        ready.resolve();
        expect((await acquired).current()).toBe(true);
        expect((await reloaded).tabs).toEqual([]);
        expect(routes).toHaveLength(2);
    });

    it('tells a panel that waits for the device once an agent opened its route', async () => {
        const { browsers, window, states, routeChanged } = setup();
        states[A.daemonId] = 'unavailable';
        expect(await browsers.open(window, A)).toBe('unavailable');
        states[A.daemonId] = 'available';
        await browsers.acquire(window, A, signal());
        expect(routeChanged.mock.calls).toEqual([[window, A]]);
    });

    it('keeps the pages an agent works on beyond the limit of devices, until they are released', async () => {
        const { browsers, window, states, keys } = setup();
        const show = async (name: string) => {
            const daemonId = `enrolled:c:${name}`;
            states[daemonId] = 'available';
            keys[daemonId] = name;
            await browsers.open(window, { daemonId, space: 'one' });
        };
        const handle = await browsers.acquire(window, A, signal());
        for (const name of ['1', '2', '3', '4']) await show(name);
        expect([handle.current(), browsers.held(window, 'enrolled:c:1')]).toEqual([true, undefined]);
        handle.release();
        await show('5');
        expect(handle.current()).toBe(false);
    });

    it('leaves the device on show alone when an agent opens one beyond the limit', async () => {
        const { browsers, window, states, keys } = setup();
        const target = (name: string) => {
            const daemonId = `enrolled:c:${name}`;
            states[daemonId] = 'available';
            keys[daemonId] = name;
            return { daemonId, space: 'one' };
        };
        for (const name of ['1', '2', '3']) await browsers.acquire(window, target(name), signal());
        await browsers.open(window, A);
        const shown = browsers.held(window, A.daemonId)!;
        shown.release();
        await browsers.acquire(window, target('5'), signal());
        expect([shown.current(), shown.showing('one')]).toEqual([true, true]);
    });

    it('gives the panel no pages that only an agent opened', async () => {
        const { browsers, window } = setup();
        const handle = await browsers.acquire(window, A, signal());
        expect(handle.showing('one')).toBe(false);
        await expect(browsers.command(window, A, { type: 'state' })).rejects.toThrow();
    });
});

describe('device browser commands from the page', () => {
    it('takes enrolled devices only', () => {
        expect(parseDeviceBrowserTarget(A)).toEqual(A);
        for (const value of [
            null,
            {},
            { ...A, daemonId: 'local' },
            { ...A, daemonId: 'enrolled:c' },
            { ...A, space: '' },
        ])
            expect(() => parseDeviceBrowserTarget(value)).toThrow();
    });

    it('refuses files, previews, the system browser and another space', () => {
        const refused: BrowserCommand[] = [
            { type: 'new', url: 'file:///etc/hosts' },
            { type: 'navigate', url: 'file:///etc/hosts' },
            { type: 'openExternal', id: '1' },
            { type: 'previewBounds', bounds: null },
            { type: 'bounds', bounds, preview: true },
            { type: 'space', space: 'one' },
            { type: 'reopen', space: 'two' },
        ];
        for (const command of refused) expect(() => checkDeviceBrowserCommand(command, 'one')).toThrow();
        const allowed: BrowserCommand = { type: 'new', url: 'http://localhost:3000/' };
        expect(checkDeviceBrowserCommand(allowed, 'one')).toBe(allowed);
    });

    it.each<BrowserCommand>([
        { type: 'agentPause' },
        { type: 'agentResume' },
        { type: 'agentDone' },
        { type: 'agentRetry', id: '1' },
        { type: 'agentClose', id: '1' },
    ])('lets the person take a tab over from its agent: $type', command => {
        expect(checkDeviceBrowserCommand(command, 'one')).toBe(command);
    });
});
