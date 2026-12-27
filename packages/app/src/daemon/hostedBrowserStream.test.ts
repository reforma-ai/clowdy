import {
    encodeHostedBrowserStreamFrame,
    HOSTED_BROWSER_STREAM_SUBPROTOCOL,
} from '@clowdy/protocol/hostedBrowserStream';
import { afterEach, expect, test, vi } from 'vitest';

import { HostedBrowserSocket } from './hostedBrowserStream';
import { HttpTransport } from './httpTransport';

class Socket {
    static all: Socket[] = [];
    protocol = HOSTED_BROWSER_STREAM_SUBPROTOCOL;
    bufferedAmount = 0;
    binaryType = '';
    sent: string[] = [];
    onopen?: () => void;
    onclose?: () => void;
    onmessage?: (event: { data: unknown }) => void;
    onerror?: () => void;
    constructor(
        readonly url: string,
        readonly protocols: string[]
    ) {
        Socket.all.push(this);
    }
    send(value: string) {
        this.sent.push(value);
    }
    close() {
        this.onclose?.();
    }
}
const image = {
    sequence: 1,
    revision: 0,
    format: 'jpeg' as const,
    data: new Uint8Array([255, 216]),
    url: 'http://fixture/',
    controls: { canGoBack: false, canGoForward: false, viewport: null },
    crop: { x: 0, y: 0, width: 800, height: 600 },
};
const action = { action: 'click' as const, sessionId: '11111111-1111-4111-8111-111111111111', x: 0.5, y: 0.5 };
afterEach(() => {
    Socket.all = [];
    vi.unstubAllGlobals();
});
function setup(options = {}) {
    const onFrame = vi.fn();
    const onError = vi.fn();
    const stream = new HostedBrowserSocket({
        address: () => ({ url: 'ws://fixture/stream', token: 'fixture-token' }),
        handlers: { onFrame, onError },
        WebSocket: Socket as unknown as typeof WebSocket,
        ...options,
    });
    const socket = Socket.all.at(-1)!;
    return { stream, socket, onFrame, onError };
}
test('frame delivery waits for explicit render acknowledgement while controls remain independent', () => {
    const f = setup();
    f.socket.onopen?.();
    f.socket.onmessage?.({ data: encodeHostedBrowserStreamFrame(image).buffer });
    expect(f.onFrame.mock.calls[0]).toEqual([image]);
    expect(f.socket.sent).toEqual([]);
    expect(f.stream.control(action, 0)).toBe(true);
    expect(f.stream.acknowledge(2)).toBe(false);
    expect(f.stream.acknowledge(1)).toBe(true);
    expect(f.socket.sent.map(value => JSON.parse(value).type)).toEqual(['control', 'ack']);
    f.stream.close();
});
test('extra unacknowledged frame fails closed without a reconnect', () => {
    const f = setup();
    f.socket.onopen?.();
    f.socket.onmessage?.({ data: encodeHostedBrowserStreamFrame(image).buffer });
    f.socket.onmessage?.({ data: encodeHostedBrowserStreamFrame({ ...image, sequence: 2 }).buffer });
    expect(f.onError).toHaveBeenCalledTimes(1);
    expect(Socket.all).toHaveLength(1);
    expect(f.stream.control(action, 0)).toBe(false);
});
test('negotiated timeout is a failure and never triggers authentication refresh', () => {
    const refreshToken = vi.fn();
    const f = setup({ refreshToken });
    f.socket.onopen?.();
    f.socket.onmessage?.({ data: JSON.stringify({ type: 'end', version: 1, reason: 'timeout' }) });
    expect(f.onError).toHaveBeenCalledTimes(1);
    expect(refreshToken).not.toHaveBeenCalled();
});
test('initial diagnosed 401 permits one bearer refresh, but an accepted drop never replays', async () => {
    const refreshToken = vi.fn(async () => true);
    const f = setup({ refreshToken, diagnose: async () => 401 });
    f.socket.onclose?.();
    await vi.waitFor(() => expect(Socket.all).toHaveLength(2));
    const socket = Socket.all[1]!;
    socket.onopen?.();
    f.stream.control(action, 0);
    socket.onclose?.();
    expect(refreshToken).toHaveBeenCalledTimes(1);
    expect(f.onError).toHaveBeenCalledTimes(1);
    expect(Socket.all).toHaveLength(2);
});
test('capability missing preserves polling and target/auth changes invalidate accepted streams', () => {
    vi.stubGlobal('WebSocket', Socket);
    const old = new HttpTransport({ url: 'http://fixture', token: 'one', isLocal: false });
    expect(() =>
        old.openHostedBrowserStream('project' as never, action.sessionId, { onFrame() {}, onError() {} })
    ).toThrow();
    old.close();
    const t = new HttpTransport({
        url: 'http://fixture/base',
        token: 'one',
        isLocal: false,
        workspaceOperations: ['hosted-browser-stream'],
    });
    const onError = vi.fn();
    t.openHostedBrowserStream('project' as never, action.sessionId, { onFrame() {}, onError });
    const socket = Socket.all.at(-1)!;
    socket.onopen?.();
    expect(socket.url).toContain('/base/v1/projects/project/browser-preview/stream?sessionId=');
    expect(socket.protocols[0]).toBe(HOSTED_BROWSER_STREAM_SUBPROTOCOL);
    const generation = t.hostedBrowserGeneration;
    t.setToken('two');
    expect(t.hostedBrowserGeneration).toBeGreaterThan(generation);
    expect(onError).toHaveBeenCalledTimes(1);
    t.close();
});

test('an initial socket that never settles fails within the attach deadline', async () => {
    const f = setup({ connectionTimeoutMs: 10 });
    await vi.waitFor(() => expect(f.onError).toHaveBeenCalledTimes(1));
    expect(f.stream.control(action, 0)).toBe(false);
    expect(Socket.all).toHaveLength(1);
});

test.each([true, false])('HTTP browser actions use the advertised stream scope: %s', async streaming => {
    const fetch = vi.fn(async (_url: RequestInfo | URL) => Response.json({}));
    const transport = new HttpTransport({
        url: 'http://fixture',
        token: 'one',
        isLocal: false,
        workspaceOperations: streaming ? ['hosted-browser-stream'] : undefined,
        fetch,
    });
    try {
        const { sessionId } = action;
        await transport.hostedBrowser('project' as never, { action: 'open', sessionId, url: 'http://localhost/' });
        await transport.hostedBrowser('project' as never, { action: 'close', sessionId });
        const urls = fetch.mock.calls.map(([url]) => url);
        const expected = `http://fixture/v1/projects/project/browser-preview${streaming ? '?stream=1' : ''}`;
        expect(urls).toEqual([expected, expected]);
    } finally {
        transport.close();
    }
});

test('target resolution requires capability without legacy browser fallback', async () => {
    const fetch = vi.fn(async () => Response.json({}));
    const transport = new HttpTransport({ url: 'http://fixture', token: 'one', fetch });
    try {
        await expect(
            transport.resolveHostedRunTarget('project', { runId: 'run', tabId: 'tab', place: { folderId: 'folder' } })
        ).rejects.toThrow('not advertised');
        expect(fetch).not.toHaveBeenCalled();
    } finally {
        transport.close();
    }
});

test.each([
    { operations: undefined, enabled: false },
    { operations: ['hosted-browser-stream'], enabled: false },
    { operations: ['hosted-browser-target'], enabled: false },
    { operations: ['hosted-browser-stream', 'hosted-browser-target'], enabled: true },
])('negotiates exact targets only with both advertised operations: $operations', ({ operations, enabled }) => {
    const transport = new HttpTransport({
        url: 'http://fixture',
        token: 'one',
        isLocal: false,
        workspaceOperations: operations,
    });
    try {
        expect(transport.capabilities.hostedBrowserTargets === true).toBe(enabled);
        transport.setAddress({
            url: 'http://replacement',
            token: 'two',
            workspaceOperations: ['hosted-browser-stream', 'hosted-browser-target'],
        });
        expect(transport.capabilities.hostedBrowserTargets).toBe(true);
        const generation = transport.hostedBrowserGeneration;
        transport.setAddress({ url: 'http://old-peer', token: 'three', workspaceOperations: operations });
        expect(transport.capabilities.hostedBrowserTargets === true).toBe(enabled);
        expect(transport.hostedBrowserGeneration).toBeGreaterThan(generation);
    } finally {
        transport.close();
    }
});
