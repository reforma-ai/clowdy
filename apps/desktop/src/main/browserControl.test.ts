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

it('refuses remote browser actions without opening a page', () => {
    vi.stubGlobal('WebSocket', Socket);
    const execute = vi.fn();
    const control = new BrowserControl(execute, vi.fn(), vi.fn());
    control.setDaemon({ url: 'http://127.0.0.1:1234', token: 'test' }, true);
    Socket.latest.receive({
        type: 'action',
        actionId: 'a',
        leaseId: 'l',
        runId: 'r',
        chatId: 'c',
        action: { type: 'open', url: 'https://example.test' },
    });
    expect({ executed: execute.mock.calls.length, result: JSON.parse(Socket.latest.sent[0]) }).toEqual({
        executed: 0,
        result: {
            type: 'result',
            actionId: 'a',
            leaseId: 'l',
            error: 'Browser control is unavailable for remote environments',
        },
    });
    control.close();
});

it('waits for both release acknowledgement and the native action before returning control', async () => {
    vi.stubGlobal('WebSocket', Socket);
    let finish: (() => void) | undefined;
    const nativeAction = new Promise<void>(resolve => {
        finish = resolve;
    });
    const revoke = vi.fn();
    const released = vi.fn();
    const control = new BrowserControl(() => nativeAction, revoke, released);
    control.setDaemon({ url: 'http://127.0.0.1:1234', token: 'test' }, false);
    const socket = Socket.latest;
    socket.receive({
        type: 'action',
        actionId: 'a',
        leaseId: 'l',
        runId: 'r',
        chatId: 'c',
        action: { type: 'open', url: 'https://example.test' },
    });
    control.takeover('l');
    socket.receive({ type: 'released', leaseId: 'l' });
    expect({ revoked: revoke.mock.calls, released: released.mock.calls }).toEqual({ revoked: [['l']], released: [] });
    finish?.();
    await vi.waitFor(() => expect(released).toHaveBeenCalledWith('l'));
    expect(socket.sent.map(value => JSON.parse(value))).toEqual([{ type: 'takeover', leaseId: 'l' }]);
    control.close();
});

it('keeps a tab guarded on disconnect and asks the same daemon to finish takeover after reconnecting', async () => {
    vi.stubGlobal('WebSocket', Socket);
    const revoked = vi.fn();
    const released = vi.fn();
    const control = new BrowserControl(async () => ({}), revoked, released);
    const address = { url: 'http://127.0.0.1:1234', token: 'test' };
    control.setDaemon(address, false);
    Socket.latest.receive({
        type: 'action',
        actionId: 'a',
        leaseId: 'l',
        runId: 'r',
        chatId: 'c',
        action: { type: 'open', url: 'https://example.test' },
    });
    control.takeover('l');
    Socket.latest.event('close');
    expect(revoked).toHaveBeenCalledWith('l', true);
    expect(released).not.toHaveBeenCalled();
    control.setDaemon(address, false);
    const reconnected = Socket.latest;
    reconnected.event('open');
    expect(reconnected.sent.map(value => JSON.parse(value))).toEqual([{ type: 'takeover', leaseId: 'l' }]);
    reconnected.receive({ type: 'released', leaseId: 'l' });
    await vi.waitFor(() => expect(released).toHaveBeenCalledWith('l'));
    control.close();
});
