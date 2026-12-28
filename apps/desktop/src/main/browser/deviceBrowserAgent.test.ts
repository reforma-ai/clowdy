import { EventEmitter } from 'node:events';
import { BROWSER_ERROR } from '@clowdy/protocol';
import { expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
    clipboard: { writeText: vi.fn(async () => undefined), write: vi.fn(async () => undefined) },
    ClipboardItem: class {},
}));

import { clipboard } from 'electron';

import { DeviceBrowserAgent } from './deviceBrowserAgent';
import { DeviceBrowsers } from './deviceBrowsers';
import { TabDebugger } from './tabDebugger';

import type { BrowserActionRequest } from '@clowdy/protocol';
import type { BrowserWindow, Session, WebContents } from 'electron';
import type { BrowserCommand } from '../../shared/browser';
import type { BrowserRouteState } from '../backends/service';
import type { BrowserViews } from './browser';
import type { RoutedBrowserController, RoutedBrowserPanel, RoutedBrowserScope } from './deviceBrowserAgent';

const URL_ON_DEVICE = 'http://localhost:3000/';

function fakePage(url: string) {
    let attached = false;
    let address = url;
    const page = Object.assign(new EventEmitter(), {
        /** Answers a command later, to hold an action open. */
        hold: undefined as Promise<unknown> | undefined,
        debugger: Object.assign(new EventEmitter(), {
            attach: () => {
                attached = true;
            },
            detach: () => {
                attached = false;
            },
            isAttached: () => attached,
            sendCommand: async (method: string) => {
                if (method === 'Input.insertText') await page.hold;
                return {};
            },
        }),
        isDestroyed: () => false,
        loadURL: async (next: string) => {
            address = next;
        },
        getURL: () => address,
        getTitle: () => 'page',
        close: () => undefined,
    });
    return page;
}

/** The tabs of one generation, as far as the executor and the manager use them. */
function fakeViews(daemonId: string) {
    const tabs: { id: string; space: string; page: ReturnType<typeof fakePage>; debugger: TabDebugger }[] = [];
    let space: string | null = null;
    const selected = new Map<string | null, string>();
    const add = (owner: string, url: string) => {
        const page = fakePage(url);
        const tab = {
            id: `${daemonId}-${tabs.length}`,
            space: owner,
            page,
            debugger: new TabDebugger(page as unknown as WebContents),
        };
        tabs.push(tab);
        selected.set(owner, tab.id);
        return tab;
    };
    return {
        daemonId,
        tabs,
        surface: Promise.resolve(true) as Promise<boolean>,
        visible: true,
        execute(command: BrowserCommand) {
            if (command.type === 'space') space = command.space;
            if (command.type === 'new') add(space!, command.url!);
            return this.state();
        },
        state: () => ({ space, tabs: [], selectedId: selected.get(space) ?? null }),
        snapshot: () => ({
            tabs: tabs.map(tab => ({ url: tab.page.getURL(), title: '', space: tab.space })),
            selected: [],
        }),
        restore: () => undefined,
        hide: () => undefined,
        retire: () => undefined,
        agentTab(owner: string, existing?: string, attachSelected = false) {
            const id = attachSelected ? selected.get(owner) : existing;
            const tab = tabs.find(item => item.id === id && item.space === owner);
            if (attachSelected && !tab) throw new Error(BROWSER_ERROR.noSelectedPage);
            const { id: tabId, page } = tab ?? add(owner, 'about:blank');
            return { id: tabId, contents: page };
        },
        tabDebugger(id: string) {
            return tabs.find(item => item.id === id)?.debugger;
        },
        agentVisible() {
            return this.visible;
        },
        waitForAgentSurface() {
            return this.surface;
        },
        agentChanged: () => undefined,
        /** Set by the executor when it takes a tab. */
        onAgentCommand: undefined as ((id: string, command: 'pause') => void) | undefined,
    };
}

function setup() {
    const window = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false }) as unknown as BrowserWindow;
    const routes: { daemonId: string; carrier: AbortController }[] = [];
    const views: ReturnType<typeof fakeViews>[] = [];
    const ready: { wait: Promise<unknown> } = { wait: Promise.resolve() };
    const device: { state: BrowserRouteState; key?: string } = { state: 'available' };
    const browsers = new DeviceBrowsers<BrowserViews>({
        routes: {
            state: () => device.state,
            deviceKey: daemonId => device.key ?? daemonId,
            open: async (daemonId, lifetime) => {
                const carrier = new AbortController();
                routes.push({ daemonId, carrier });
                await ready.wait;
                const signal = AbortSignal.any([lifetime, carrier.signal]);
                return {
                    deviceKey: daemonId,
                    proxy: { port: 1, signal, authenticate: () => undefined, close: async () => undefined },
                };
            },
        },
        openProfile: async () => ({
            session: {} as Session,
            clear: async () => undefined,
            retire: async () => undefined,
        }),
        createViews: (_window, _session, daemonId) => {
            const created = fakeViews(daemonId);
            views.push(created);
            return created as unknown as BrowserViews;
        },
        publish: () => undefined,
        routeChanged: () => undefined,
    });
    const shown: { panel?: RoutedBrowserPanel } = {};
    const agent = new DeviceBrowserAgent({ browsers, usable: () => true, panel: () => shown.panel });
    const connect = () => {
        const connection = new AbortController();
        const states: string[] = [];
        const controller: RoutedBrowserController = {
            signal: connection.signal,
            state: (leaseId, state) => void states.push(`${leaseId} ${state}`),
        };
        return { controller, states, close: () => connection.abort() };
    };
    const place = (name: string, change: Partial<RoutedBrowserScope> = {}): RoutedBrowserScope => ({
        window,
        daemonId: `enrolled:c:${name}`,
        projectId: 'project',
        place: 'main',
        ...change,
    });
    /** Shows the pages of a device in the panel, on one tab the person opened. */
    const show = async (scope: RoutedBrowserScope, chatId = 'chat') => {
        const target = { daemonId: scope.daemonId, space: scope.projectId };
        await browsers.open(window, target);
        await browsers.command(window, target, { type: 'new', url: 'http://localhost:4000/' });
        shown.panel = { ...target, projectId: scope.projectId, place: scope.place, chatId };
    };
    return { agent, browsers, window, routes, views, ready, device, shown, connect, place, show };
}

const ask = (leaseId: string, action: BrowserActionRequest['action'], chatId = 'chat'): BrowserActionRequest => ({
    type: 'action',
    actionId: 'a',
    leaseId,
    runId: 'run',
    chatId,
    spaceId: 'project',
    action,
});
const open = { type: 'open', url: URL_ON_DEVICE, newTab: true } as const;
const attach = { type: 'open', url: 'https://example.com/', attachSelected: true } as const;
const type = { type: 'type', ref: null, text: 'x' } as const;

it('opens a localhost address in the pages of the device it was asked for, with the same lease ID on two devices', async () => {
    const { agent, connect, place, views } = setup();
    const a = connect();
    const b = connect();
    await expect(agent.execute(a.controller, place('a'), ask('l', open))).resolves.toMatchObject({
        url: URL_ON_DEVICE,
        tabId: 'enrolled:c:a-0',
    });
    await expect(agent.execute(b.controller, place('b'), ask('l', open))).resolves.toMatchObject({
        url: URL_ON_DEVICE,
        tabId: 'enrolled:c:b-0',
    });
    agent.end(a.controller, 'l');
    await expect(agent.execute(b.controller, place('b'), ask('l', type))).resolves.toMatchObject({
        tabId: 'enrolled:c:b-0',
    });
    expect(views.map(item => item.tabs.length)).toEqual([1, 1]);
});

it('attaches to the page the person selected and leaves it where it is', async () => {
    const { agent, connect, place, show, views } = setup();
    const scope = place('a');
    await show(scope);
    await expect(agent.execute(connect().controller, scope, ask('l', attach))).resolves.toMatchObject({
        url: 'http://localhost:4000/',
        tabId: 'enrolled:c:a-0',
    });
    expect(views[0]!.tabs).toHaveLength(1);
});

it.each<[string, Partial<RoutedBrowserPanel>]>([
    ['another device', { daemonId: 'enrolled:c:b' }],
    ['another project', { projectId: 'other' }],
    ['another worktree of the project', { place: 'feature' }],
    ['another chat', { chatId: 'other' }],
])('refuses the selected page while the panel shows %s', async (_label, change) => {
    const { agent, connect, place, show, shown, views } = setup();
    const scope = place('a');
    await show(scope);
    shown.panel = { ...shown.panel!, ...change };
    await expect(agent.execute(connect().controller, scope, ask('l', attach))).rejects.toThrow(
        BROWSER_ERROR.noSelectedPage
    );
    expect(views[0]!.tabs[0]!.page.debugger.isAttached()).toBe(false);
});

it('gives the selected page back when the panel moves to another worktree before the attachment is ready', async () => {
    const { agent, connect, place, show, shown, views } = setup();
    const scope = place('a');
    await show(scope);
    const surface = Promise.withResolvers<boolean>();
    views[0]!.visible = false;
    views[0]!.surface = surface.promise;
    const attached = agent.execute(connect().controller, scope, ask('l', attach));
    await vi.waitFor(() => expect(views[0]!.tabs[0]!.page.debugger.isAttached()).toBe(true));
    shown.panel = { ...shown.panel!, place: 'feature' };
    views[0]!.visible = true;
    surface.resolve(true);
    await expect(attached).rejects.toThrow(BROWSER_ERROR.tabHidden);
    const [{ id: tabId, page }] = views[0]!.tabs as [(typeof views)[0]['tabs'][0]];
    expect(page.debugger.isAttached()).toBe(false);

    // The refusal leaves the chat no claim on the page of the person.
    const { controller } = connect();
    await expect(
        agent.execute(controller, scope, ask('l2', { type: 'open', url: URL_ON_DEVICE, resume: true }))
    ).rejects.toThrow(BROWSER_ERROR.previousPageUnavailable);
    await expect(
        agent.execute(controller, scope, ask('l3', { type: 'open', url: URL_ON_DEVICE, tabId }))
    ).rejects.toThrow(BROWSER_ERROR.tabUnavailable);
    await agent.execute(controller, scope, ask('l4', { type: 'open', url: URL_ON_DEVICE }));
    expect(page.getURL()).toBe('http://localhost:4000/');
});

it('tells the controller that a lease the person paused before it was ready has ended', async () => {
    const { agent, connect, place, views } = setup();
    const { controller, states } = connect();
    await agent.execute(controller, place('a'), ask('first', open));
    const surface = Promise.withResolvers<boolean>();
    views[0]!.visible = false;
    views[0]!.surface = surface.promise;
    const opening = agent.execute(controller, place('a'), ask('l', open));
    await vi.waitFor(() => expect(views[0]!.tabs[1]?.page.debugger.isAttached()).toBe(true));
    views[0]!.onAgentCommand!(views[0]!.tabs[1]!.id, 'pause');
    surface.resolve(false);
    await expect(opening).rejects.toThrow(BROWSER_ERROR.paused);
    expect(states).toEqual(['l paused', 'l ended']);
});

it.each([
    ['unsupported', BROWSER_ERROR.unsupported],
    ['unavailable', BROWSER_ERROR.tabUnavailable],
] as const)('answers with an error of the contract when the route is %s', async (state, message) => {
    const { agent, connect, place, device } = setup();
    device.state = state;
    await expect(agent.execute(connect().controller, place('a'), ask('l', open))).rejects.toThrow(message);
});

it('ends a lease once the account or machine behind its device changed, though the route did not report it', async () => {
    const { agent, connect, place, device, views } = setup();
    const { controller, states } = connect();
    await agent.execute(controller, place('a'), ask('l', open));
    const { page } = views[0]!.tabs[0]!;
    const held = Promise.withResolvers<void>();
    page.hold = held.promise;
    const typing = agent.execute(controller, place('a'), ask('l', type));
    device.key = 'other';
    held.resolve();
    await expect(typing).rejects.toThrow(BROWSER_ERROR.tabUnavailable);
    expect(states).toEqual(['l ended']);
});

it('sends nothing to the pages once the account or machine behind their device changed', async () => {
    const { agent, connect, place, device, views } = setup();
    const { controller } = connect();
    await agent.execute(controller, place('a'), ask('l', open));
    const sent = vi.spyOn(views[0]!.tabs[0]!.page.debugger, 'sendCommand');
    device.key = 'other';
    await expect(agent.execute(controller, place('a'), ask('l', type))).rejects.toThrow(BROWSER_ERROR.tabUnavailable);
    expect(sent.mock.calls.filter(([method]) => method.startsWith('Input.'))).toEqual([]);
});

it('gives a second connection no lease of the first by its ID', async () => {
    const { agent, connect, place, views } = setup();
    const first = connect();
    await agent.execute(first.controller, place('a'), ask('l', open));
    await expect(agent.execute(connect().controller, place('a'), ask('l', open))).rejects.toThrow(
        'Browser lease is unavailable'
    );
    await expect(agent.execute(first.controller, place('a'), ask('l', type))).resolves.toMatchObject({
        url: URL_ON_DEVICE,
    });
    expect(views[0]!.tabs).toHaveLength(1);
});

it.each([
    ['the selected page', attach],
    ['a named page', { type: 'open', url: URL_ON_DEVICE, tabId: 'enrolled:c:a-0' } as const],
    ['the previous page', { type: 'open', url: URL_ON_DEVICE, resume: true } as const],
])('opens no route to look for %s', async (_label, action) => {
    const { agent, connect, place, routes } = setup();
    await expect(agent.execute(connect().controller, place('a'), ask('l', action))).rejects.toThrow();
    expect(routes).toEqual([]);
});

it('refuses a tab of the person that was named instead of selected', async () => {
    const { agent, connect, place, show, views } = setup();
    const scope = place('a');
    await show(scope);
    const named = { type: 'open', url: URL_ON_DEVICE, tabId: 'enrolled:c:a-0' } as const;
    await expect(agent.execute(connect().controller, scope, ask('l', named))).rejects.toThrow(
        BROWSER_ERROR.tabUnavailable
    );
    expect(views[0]!.tabs[0]!.page.getURL()).toBe('http://localhost:4000/');
});

it('ends a lease whose route is lost during an action, drops the late answer, and opens anew only for a new lease', async () => {
    const { agent, connect, place, routes, views } = setup();
    const { controller, states } = connect();
    const scope = place('a');
    await agent.execute(controller, scope, ask('l', open));
    const held = Promise.withResolvers<void>();
    views[0]!.tabs[0]!.page.hold = held.promise;
    const typing = agent.execute(controller, scope, ask('l', type));
    routes[0]!.carrier.abort();
    // The page never answers: the action ends with the route, not with it.
    await expect(typing).rejects.toThrow(BROWSER_ERROR.tabUnavailable);
    held.resolve();
    await new Promise(resolve => setImmediate(resolve));
    expect(states).toEqual(['l ended']);
    for (const action of [type, open])
        await expect(agent.execute(controller, scope, ask('l', action))).rejects.toThrow(BROWSER_ERROR.revoked);
    expect(routes).toHaveLength(1);

    await expect(agent.execute(controller, scope, ask('l2', open))).resolves.toMatchObject({ url: URL_ON_DEVICE });
    expect(views.map(item => item.tabs.length)).toEqual([1, 1]);
});

it('ends the leases of a closed connection, and a later connection has none of them', async () => {
    const { agent, connect, place, views } = setup();
    const first = connect();
    const scope = place('a');
    await agent.execute(first.controller, scope, ask('l', open));
    const { page } = views[0]!.tabs[0]!;
    page.hold = new Promise(() => undefined);
    const typing = agent.execute(first.controller, scope, ask('l', type));
    first.close();
    await expect(typing).rejects.toThrow(BROWSER_ERROR.revoked);
    await expect(agent.execute(connect().controller, scope, ask('l', type))).rejects.toThrow();
    await expect(agent.execute(first.controller, scope, ask('l2', open))).rejects.toThrow(BROWSER_ERROR.revoked);
    expect({ told: first.states, tabs: views[0]!.tabs.length }).toEqual({ told: [], tabs: 1 });
});

it('makes no page for a lease that ended while its route opened', async () => {
    const { agent, connect, place, routes, ready, views } = setup();
    const { controller } = connect();
    const opened = Promise.withResolvers<void>();
    ready.wait = opened.promise;
    const opening = agent.execute(controller, place('a'), ask('l', open));
    await vi.waitFor(() => expect(routes).toHaveLength(1));
    agent.end(controller, 'l');
    await expect(opening).rejects.toThrow(BROWSER_ERROR.revoked);
    opened.resolve();
    await new Promise(resolve => setImmediate(resolve));
    expect(views.flatMap(item => item.tabs)).toEqual([]);
});

it('keeps a lease to the place it began in', async () => {
    const { agent, connect, place } = setup();
    const { controller } = connect();
    await agent.execute(controller, place('a'), ask('l', open));
    for (const other of [place('b'), place('a', { place: 'feature' })])
        await expect(agent.execute(controller, other, ask('l', type))).rejects.toThrow('Browser lease is unavailable');
    await expect(agent.execute(controller, place('a'), ask('l', type))).resolves.toMatchObject({ url: URL_ON_DEVICE });
});

it('does not put text of a device on the clipboard of this computer', async () => {
    const { agent, connect, place } = setup();
    const { controller } = connect();
    await agent.execute(controller, place('a'), ask('l', open));
    const paste = { type: 'paste', ref: null, text: 'x', format: 'text' } as const;
    await expect(agent.execute(controller, place('a'), ask('l', paste))).rejects.toThrow(BROWSER_ERROR.unsupported);
    expect(clipboard.writeText).not.toHaveBeenCalled();
});
