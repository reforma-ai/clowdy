import { BROWSER_ACTION_TYPES, BROWSER_CONTRACT_VERSION, BROWSER_ERROR } from '@clowdy/protocol';
import { afterEach, expect, it, vi } from 'vitest';

import { BrowserControl } from './browserControl';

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
