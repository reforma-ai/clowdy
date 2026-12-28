import { EventEmitter } from 'node:events';
import { BROWSER_ACTION_TYPES, BROWSER_CONTRACT_VERSION, BROWSER_ERROR } from '@clowdy/protocol';
import { afterEach, expect, it, vi } from 'vitest';

import { BrowserControl } from './browserControl';

vi.mock('./browserAddressPolicy', () => ({ browserUrl: (url: string) => (url.startsWith('https://') ? url : null) }));
vi.mock('electron', () => ({
    nativeImage: { createFromBuffer: () => ({ isEmpty: () => false }) },
    screen: { getAllDisplays: () => [{ scaleFactor: 2 }] },
}));

import { BrowserAgent } from './browserAgent';
import { TabDebugger } from './tabDebugger';

import type { WebContents } from 'electron';
import type { BrowserViews } from './browser';

class Socket {
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static latest: Socket;
    readyState = Socket.OPEN;
    sent: string[] = [];
    listeners = new Map<string, (event: { data: string }) => void>();
    constructor() {
        Socket.latest = this;
    }
    addEventListener(type: string, callback: (event: { data: string }) => void) {
        this.listeners.set(type, callback);
    }
    send(value: string) {
        this.sent.push(value);
    }
    close() {
        this.readyState = Socket.CLOSING;
    }
    receive(value: unknown) {
        this.listeners.get('message')?.({ data: JSON.stringify(value) });
    }

    event(type: string) {
        this.listeners.get(type)?.({ data: '' });
    }
}

afterEach(() => vi.unstubAllGlobals());

const address = { url: 'http://127.0.0.1:1234', token: 'test' };
const request = (action: object = { type: 'open', url: 'https://example.test' }) => ({
    type: 'action',
    actionId: 'a',
    leaseId: 'l',
    runId: 'r',
    chatId: 'c',
    spaceId: 'p',
    action,
});
const sent = (socket: Socket) => socket.sent.map(value => JSON.parse(value));

it('says hello with the contract version and the actions it answers when the socket opens', () => {
    vi.stubGlobal('WebSocket', Socket);
    const control = new BrowserControl();
    control.setDaemon(address, false);
    Socket.latest.event('open');
    expect(sent(Socket.latest)).toEqual([
        { type: 'hello', version: BROWSER_CONTRACT_VERSION, actions: [...BROWSER_ACTION_TYPES] },
    ]);
    control.close();
});

it('says hello again on a new connection after the socket dropped', () => {
    vi.stubGlobal('WebSocket', Socket);
    const control = new BrowserControl();
    control.setDaemon(address, false);
    const first = Socket.latest;
    first.event('close');
    control.setDaemon(address, false);
    Socket.latest.event('open');
    expect({ reconnected: Socket.latest !== first, hellos: sent(Socket.latest).map(message => message.type) }).toEqual({
        reconnected: true,
        hellos: ['hello'],
    });
    control.close();
});

it('answers an action with unsupported until the control is built', () => {
    vi.stubGlobal('WebSocket', Socket);
    const control = new BrowserControl();
    control.setDaemon(address, false);
    Socket.latest.receive(request({ type: 'observe' }));
    expect(sent(Socket.latest)).toEqual([
        { type: 'result', actionId: 'a', leaseId: 'l', error: BROWSER_ERROR.unsupported },
    ]);
    control.close();
});

it('refuses remote browser actions without opening a page', () => {
    vi.stubGlobal('WebSocket', Socket);
    const control = new BrowserControl();
    control.setDaemon(address, true);
    Socket.latest.receive(request());
    expect(sent(Socket.latest)).toEqual([
        { type: 'result', actionId: 'a', leaseId: 'l', error: BROWSER_ERROR.remoteUnavailable },
    ]);
    control.close();
});

it('refuses native computer actions from a remote daemon', () => {
    vi.stubGlobal('WebSocket', Socket);
    const native = { execute: vi.fn(), cancel: vi.fn(), close: vi.fn() };
    const control = new BrowserControl(undefined, undefined, undefined, undefined, native);
    control.setDaemon(address, true);
    Socket.latest.receive({
        type: 'native-computer',
        actionId: 'a',
        runId: 'r',
        chatId: 'c',
        name: 'list_apps',
        arguments: '{}',
    });
    expect(sent(Socket.latest)).toEqual([
        { type: 'native-computer-result', actionId: 'a', error: BROWSER_ERROR.remoteUnavailable },
    ]);
    expect(native.execute).not.toHaveBeenCalled();
    control.close();
});

it('routes a blank-tab marker with its chat and space identity', async () => {
    vi.stubGlobal('WebSocket', Socket);
    const tabs = vi.fn(async () => '');
    const control = new BrowserControl(undefined, undefined, undefined, undefined, undefined, tabs);
    control.setDaemon(address, false);
    const socket = Socket.latest;
    socket.receive({
        type: 'native-computer',
        actionId: 'a',
        runId: 'r',
        chatId: 'c',
        name: 'browser_tabs',
        arguments: JSON.stringify({ spaceId: 'p', tabId: 't', marker: 'handoff' }),
    });
    expect(tabs).toHaveBeenCalledWith({ chatId: 'c', spaceId: 'p', mark: { tabId: 't', marker: 'handoff' } });
    await Promise.resolve();
    expect(sent(socket)).toContainEqual({ type: 'native-computer-result', actionId: 'a', result: '' });
    control.close();
});

it('forwards tab close with chat identity and aborts it on cancellation', async () => {
    vi.stubGlobal('WebSocket', Socket);
    const closeTab = vi.fn(
        (_request: { chatId: string; spaceId: string; tabId: string }, signal: AbortSignal) =>
            new Promise<void>((_resolve, reject) =>
                signal.addEventListener('abort', () => reject(new Error('Close cancelled')))
            )
    );
    const control = new BrowserControl(undefined, undefined, undefined, undefined, undefined, undefined, closeTab);
    control.setDaemon(address, false);
    const socket = Socket.latest;
    socket.receive({
        type: 'native-computer',
        actionId: 'a',
        runId: 'r',
        chatId: 'c',
        name: 'browser_close_tab',
        arguments: JSON.stringify({ spaceId: 'p', tabId: 't' }),
    });
    expect(closeTab).toHaveBeenCalledOnce();
    expect(closeTab.mock.calls[0][0]).toEqual({ chatId: 'c', spaceId: 'p', tabId: 't' });
    socket.receive({ type: 'native-computer-cancel', actionId: 'a' });
    expect(closeTab.mock.calls[0][1].aborted).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(sent(socket)).toContainEqual({ type: 'native-computer-result', actionId: 'a', error: 'Close cancelled' });
    control.close();
});

it('refuses remote tab close without invoking the callback', () => {
    vi.stubGlobal('WebSocket', Socket);
    const closeTab = vi.fn(async () => {});
    const control = new BrowserControl(undefined, undefined, undefined, undefined, undefined, undefined, closeTab);
    control.setDaemon(address, true);
    Socket.latest.receive({
        type: 'native-computer',
        actionId: 'a',
        runId: 'r',
        chatId: 'c',
        name: 'browser_close_tab',
        arguments: JSON.stringify({ spaceId: 'p', tabId: 't' }),
    });
    expect(closeTab).not.toHaveBeenCalled();
    expect(sent(Socket.latest)).toContainEqual({
        type: 'native-computer-result',
        actionId: 'a',
        error: BROWSER_ERROR.remoteUnavailable,
    });
    control.close();
});

it('forwards local native actions and their cancellation to the desktop helper', async () => {
    vi.stubGlobal('WebSocket', Socket);
    const native = { execute: vi.fn(async () => '{"content":[]}'), cancel: vi.fn(), close: vi.fn() };
    const control = new BrowserControl(undefined, undefined, undefined, undefined, native);
    control.setDaemon(address, false);
    Socket.latest.receive({
        type: 'native-computer',
        actionId: 'a',
        runId: 'r',
        chatId: 'c',
        name: 'list_apps',
        arguments: '{}',
    });
    await Promise.resolve();
    expect(sent(Socket.latest)).toEqual([{ type: 'native-computer-result', actionId: 'a', result: '{"content":[]}' }]);
    Socket.latest.receive({ type: 'native-computer-cancel', actionId: 'a' });
    expect(native.cancel).toHaveBeenCalledWith('a');
    control.close();
});

it('delivers a lease end without answering as an action', () => {
    vi.stubGlobal('WebSocket', Socket);
    const ended: string[] = [];
    const control = new BrowserControl(leaseId => ended.push(leaseId));
    control.setDaemon(address, false);
    Socket.latest.receive({ type: 'end', leaseId: 'l' });
    expect({ ended, sent: sent(Socket.latest), open: Socket.latest.readyState }).toEqual({
        ended: ['l'],
        sent: [],
        open: Socket.OPEN,
    });
    control.close();
});

it('delivers a title clear without reading the page and ignores it after lease end', () => {
    vi.stubGlobal('WebSocket', Socket);
    const activity = vi.fn();
    const execute = vi.fn();
    const control = new BrowserControl(undefined, execute, undefined, activity);
    control.setDaemon(address, false);
    Socket.latest.receive({ type: 'activity', leaseId: 'l' });
    Socket.latest.receive({ type: 'end', leaseId: 'l' });
    Socket.latest.receive({ type: 'activity', leaseId: 'l' });
    expect(activity).toHaveBeenCalledExactlyOnceWith('l', undefined);
    expect(execute).not.toHaveBeenCalled();
    expect(sent(Socket.latest)).toEqual([]);
    control.close();
});

it('updates and clears the live lease title through the browser transport', async () => {
    vi.stubGlobal('WebSocket', Socket);
    let attached = false;
    const debug = Object.assign(new EventEmitter(), {
        attach: () => {
            attached = true;
        },
        detach: () => {
            attached = false;
        },
        isAttached: () => attached,
        sendCommand: async () => ({}),
    });
    const contents = Object.assign(new EventEmitter(), {
        debugger: debug,
        isDestroyed: () => false,
        loadURL: async () => {},
        getURL: () => 'https://example.test',
        getTitle: () => 'Example',
    });
    const session = new TabDebugger(contents as unknown as WebContents);
    const view = {
        agentTab: () => ({ id: 'tab', contents }),
        tabDebugger: () => session,
        agentVisible: () => true,
        agentChanged: () => {},
    } as unknown as BrowserViews;
    const agent = new BrowserAgent(() => {});
    const control = new BrowserControl(
        id => agent.end(id),
        action => agent.execute(action, view),
        undefined,
        (id, title) => agent.setCallTitle(id, title)
    );
    control.setDaemon(address, false);
    Socket.latest.receive({ ...request(), callTitle: 'Inspect the form' });
    await vi.waitFor(() => expect(sent(Socket.latest)).toHaveLength(1));
    expect(view.agentState?.('tab')).toEqual({ phase: 'active', callTitle: 'Inspect the form' });
    Socket.latest.receive({ type: 'activity', leaseId: 'l' });
    expect(view.agentState?.('tab')).toEqual({ phase: 'active' });
    Socket.latest.receive({ type: 'end', leaseId: 'l' });
    expect(view.agentState?.('tab')).toBeUndefined();
    control.close();
});

it('keeps a long action failure within the broker contract', async () => {
    vi.stubGlobal('WebSocket', Socket);
    const control = new BrowserControl(undefined, async () => {
        throw new Error('x'.repeat(3000));
    });
    control.setDaemon(address, false);
    Socket.latest.receive(request());
    await vi.waitFor(() => expect(sent(Socket.latest)).toHaveLength(1));
    expect(sent(Socket.latest)).toEqual([{ type: 'result', actionId: 'a', leaseId: 'l', error: 'x'.repeat(2048) }]);
    control.close();
});

it('returns a metadata-only context over the browser transport', async () => {
    vi.stubGlobal('WebSocket', Socket);
    const generation = '123e4567-e89b-42d3-a456-426614174000';
    const context = {
        generation,
        top: { kind: 'site' as const, origin: 'https://example.test', generation },
        frames: [],
        complete: false,
    };
    const control = new BrowserControl(undefined, async () => context);
    control.setDaemon(address, false);
    Socket.latest.receive(request({ type: 'context' }));
    await vi.waitFor(() => expect(sent(Socket.latest)).toHaveLength(1));
    expect(sent(Socket.latest)).toEqual([{ type: 'result', actionId: 'a', leaseId: 'l', result: context }]);
    control.close();
});

it('answers an action it cannot read with an error and keeps the connection', () => {
    vi.stubGlobal('WebSocket', Socket);
    const control = new BrowserControl();
    control.setDaemon(address, false);
    Socket.latest.receive(request({ type: 'eval', code: 'alert(1)' }));
    expect({ sent: sent(Socket.latest), open: Socket.latest.readyState === Socket.OPEN }).toEqual({
        sent: [{ type: 'result', actionId: 'a', leaseId: 'l', error: BROWSER_ERROR.invalidAction }],
        open: true,
    });
    control.close();
});

it('closes the connection on a message that is not an action, such as the old revoke', () => {
    vi.stubGlobal('WebSocket', Socket);
    const control = new BrowserControl();
    control.setDaemon(address, false);
    Socket.latest.receive({ type: 'revoke', leaseId: 'l' });
    expect(Socket.latest.readyState).toBe(Socket.CLOSING);
    control.close();
});
