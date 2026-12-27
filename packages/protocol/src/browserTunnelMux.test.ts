import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { describe, expect, test, vi } from 'vitest';

import {
    BROWSER_TUNNEL_FLOW_WINDOW,
    BROWSER_TUNNEL_MAX_DATA_BYTES,
    BrowserTunnelErrorCode,
    decodeBrowserTunnelFrame,
    encodeBrowserTunnelFrame,
} from './browserTunnel';
import { BrowserTunnelError, BrowserTunnelMux } from './browserTunnelMux';

import type { Duplex } from 'node:stream';
import type { BrowserTunnelFrame } from './browserTunnel';
import type { BrowserTunnelMuxOptions } from './browserTunnelMux';

/** One end with a hand-driven peer. */
function end(options: Partial<BrowserTunnelMuxOptions> = {}) {
    const sent: BrowserTunnelFrame[] = [];
    const link = { open: true };
    const violation = vi.fn();
    const mux = new BrowserTunnelMux(
        { send: frame => sent.push(decodeBrowserTunnelFrame(frame)!), ready: () => link.open },
        { violation, ...options }
    );
    return {
        mux,
        sent,
        link,
        violation,
        receive: (frame: BrowserTunnelFrame) => mux.receive(encodeBrowserTunnelFrame(frame)),
        bytes: (flowId: number) =>
            sent.reduce((sum, f) => sum + (f.type === 'data' && f.flowId === flowId ? f.data.byteLength : 0), 0),
        take: () => sent.splice(0),
    };
}

/** Two ends over a link that delivers in order, a turn later. */
function pair(accept: (flow: Duplex, host: string, port: number) => void, sendLimit?: number) {
    const violation = vi.fn((reason: string) => {
        throw new Error(reason);
    });
    const deliver = (to: () => BrowserTunnelMux) => (frame: Uint8Array) => setImmediate(() => to().receive(frame));
    const client: BrowserTunnelMux = new BrowserTunnelMux(
        { send: deliver(() => server), ready: () => true },
        { violation, sendLimit }
    );
    const server = new BrowserTunnelMux({ send: deliver(() => client), ready: () => true }, { violation, accept });
    return { client, server };
}

/** Reads to the end without closing the other half, which an async iterator would do. */
async function read(flow: Duplex) {
    const chunks: Buffer[] = [];
    flow.on('data', chunk => chunks.push(chunk));
    await once(flow, 'end');
    return Buffer.concat(chunks);
}

const patterned = (size: number) => Buffer.from(Uint8Array.from({ length: size }, (_, i) => (i * 29 + (i >> 8)) & 255));

describe('browser tunnel flows', () => {
    test('carry more than their windows both ways, half-closed, and leave nothing behind', async () => {
        const { client, server } = pair((flow, host, port) => {
            expect([host, port]).toEqual(['localhost', 3000]);
            void read(flow).then(body => flow.end(body));
        }, 100_000);
        const body = patterned(3 * BROWSER_TUNNEL_FLOW_WINDOW + 17);
        const replies = await Promise.all(
            [body, body.subarray(5), Buffer.from('small')].map(async upload => {
                const flow = client.open('localhost', 3000);
                flow.end(upload);
                return (await read(flow)).equals(upload);
            })
        );
        expect(replies).toEqual([true, true, true]);
        await wait(20);
        expect([client.size, server.size]).toEqual([0, 0]);
    });

    test('take data before the destination answers, and tell why it cannot be reached', async () => {
        const f = end();
        const flow = f.mux.open('localhost', 80);
        const failed = vi.fn();
        flow.on('error', failed);
        flow.write('GET /');
        expect(f.sent.map(frame => frame.type)).toEqual(['open', 'data']);
        f.receive({ type: 'rst', flowId: 1, code: BrowserTunnelErrorCode.Denied });
        await wait(0);
        expect(failed).toHaveBeenCalledWith(expect.objectContaining({ code: BrowserTunnelErrorCode.Denied }));
        // The peer that reset a flow does not hear about it again, and late frames of the flow are ignored.
        expect(f.sent).toHaveLength(2);
        f.receive({ type: 'data', flowId: 1, data: new Uint8Array(1) });
        f.receive({ type: 'eof', flowId: 1 });
        expect(f.violation).not.toHaveBeenCalled();
    });

    test('one that nobody reads stops at its window and does not hold the others', async () => {
        const f = end();
        const slow = f.mux.open('slow', 80);
        const fast = f.mux.open('fast', 80);
        slow.write(Buffer.alloc(2 * BROWSER_TUNNEL_FLOW_WINDOW));
        const first = f.bytes(1);
        expect(first).toBeLessThan(BROWSER_TUNNEL_FLOW_WINDOW);
        fast.write('hello');
        expect(f.bytes(2)).toBe(5);
        f.receive({ type: 'credit', flowId: 1, bytes: 1000 });
        expect(f.bytes(1)).toBe(first + 1000);
    });

    /** Downloads over a link with a round trip and a rate, and tells how much was on the way at most in its last half. */
    function download(roundTripMs: number, bytesPerMs: number, seconds = 5) {
        let now = 0;
        vi.spyOn(performance, 'now').mockImplementation(() => now);
        const onWay: { at: number; bytes: number }[] = [];
        let free = 0;
        let sent = 0;
        let taken = 0;
        const mux = new BrowserTunnelMux(
            {
                send: raw => {
                    const frame = decodeBrowserTunnelFrame(raw)!;
                    if (frame.type !== 'data') return;
                    sent += frame.data.byteLength;
                    free = Math.max(now, free) + frame.data.byteLength / bytesPerMs;
                    onWay.push({ at: free + roundTripMs, bytes: frame.data.byteLength });
                },
                ready: () => true,
            },
            { violation: vi.fn() }
        );
        const flow = mux.open('site', 80);
        const chunk = Buffer.alloc(64 * 1024);
        const more = () => flow.write(chunk, () => process.nextTick(more));
        more();
        let queued = 0;
        return (async () => {
            for (; now < seconds * 1000; now++) {
                if (now > seconds * 500) queued = Math.max(queued, (free - now) | 0);
                for (; onWay.length && onWay[0]!.at <= now; taken += onWay.shift()!.bytes)
                    mux.receive(encodeBrowserTunnelFrame({ type: 'credit', flowId: 1, bytes: onWay[0]!.bytes }));
                await new Promise(resolve => process.nextTick(() => process.nextTick(resolve)));
            }
            mux.close();
            vi.restoreAllMocks();
            return { used: taken / (bytesPerMs * (now - roundTripMs)), queued, sent };
        })();
    }

    test.each([
        ['near and fast', 20, 20_000, 0.8, 140],
        ['far and fast', 300, 10_000, 0.6, 250],
        ['slow', 100, 2000, 0.85, 200],
        ['very slow', 100, 500, 0.85, 250],
    ])('fill a link that is %s without a long queue', async (_name, roundTrip, rate, used, queued) => {
        const result = await download(roundTrip, rate);
        expect(result.used).toBeGreaterThan(used);
        expect(result.queued).toBeLessThan(queued);
    });

    test('take turns when the link is full', () => {
        const f = end();
        f.link.open = false;
        const first = f.mux.open('a', 80);
        const second = f.mux.open('b', 80);
        first.write(Buffer.alloc(3 * BROWSER_TUNNEL_MAX_DATA_BYTES));
        second.write(Buffer.alloc(BROWSER_TUNNEL_MAX_DATA_BYTES));
        second.end();
        expect(f.take().map(frame => frame.type)).toEqual(['open', 'open']);
        f.link.open = true;
        f.mux.drain();
        expect(f.take().map(frame => [frame.flowId, frame.type])).toEqual([
            [1, 'data'],
            [2, 'data'],
            [1, 'data'],
            [2, 'eof'],
            [1, 'data'],
        ]);
    });

    test('share one upload limit, which a flow that ended gives back', () => {
        const f = end({ sendLimit: 40_000 });
        const first = f.mux.open('a', 80);
        const second = f.mux.open('b', 80);
        first.write(Buffer.alloc(30_000));
        second.write(Buffer.alloc(30_000));
        expect([f.bytes(1), f.bytes(2)]).toEqual([30_000, 0]);
        first.destroy();
        expect(f.bytes(2)).toBe(30_000);
    });

    test('give credit only for what was read', async () => {
        const accepted: Duplex[] = [];
        const f = end({ accept: flow => accepted.push(flow) });
        f.receive({ type: 'open', flowId: 7, host: 'localhost', port: 80 });
        const chunk = new Uint8Array(BROWSER_TUNNEL_MAX_DATA_BYTES);
        for (let i = 0; i < 8; i++) f.receive({ type: 'data', flowId: 7, data: chunk });
        await wait(0);
        const credited = () => f.sent.reduce((sum, frame) => sum + (frame.type === 'credit' ? frame.bytes : 0), 0);
        const early = credited();
        expect(early).toBeLessThan(4 * chunk.byteLength);
        accepted[0]!.resume();
        await wait(0);
        expect(credited()).toBe(8 * chunk.byteLength);
    });

    test('are refused past the limit and reset with the reason they were destroyed for', async () => {
        const accepted: Duplex[] = [];
        const f = end({ accept: flow => accepted.push(flow), maxFlows: 1 });
        f.receive({ type: 'open', flowId: 1, host: 'localhost', port: 80 });
        f.receive({ type: 'open', flowId: 2, host: 'localhost', port: 80 });
        expect(f.take()).toEqual([{ type: 'rst', flowId: 2, code: BrowserTunnelErrorCode.LimitExceeded }]);
        accepted[0]!.destroy(new BrowserTunnelError(BrowserTunnelErrorCode.Timeout));
        expect(f.take()).toEqual([{ type: 'rst', flowId: 1, code: BrowserTunnelErrorCode.Timeout }]);
        f.receive({ type: 'open', flowId: 3, host: 'localhost', port: 80 });
        expect(accepted).toHaveLength(2);
    });

    test('end with the link, and none opens after it', async () => {
        const f = end();
        const flow = f.mux.open('localhost', 80);
        const failed = vi.fn();
        flow.on('error', failed);
        f.take();
        f.mux.close();
        await wait(0);
        expect(failed).toHaveBeenCalledOnce();
        expect(f.sent).toEqual([]);
        expect(() => f.mux.open('localhost', 80)).toThrow(BrowserTunnelError);
    });

    test.each<[string, BrowserTunnelFrame[]]>([
        ['more data than the window', Array(129).fill({ type: 'data', flowId: 1, data: new Uint8Array(32 * 1024) })],
        ['credit nobody owes', [{ type: 'credit', flowId: 1, bytes: 1 }]],
        [
            'data after the end',
            [
                { type: 'eof', flowId: 1 },
                { type: 'data', flowId: 1, data: new Uint8Array(1) },
            ],
        ],
        ['a flow opened towards Desktop', [{ type: 'open', flowId: 9, host: 'localhost', port: 80 }]],
    ])('break the link on %s', (_name, frames) => {
        const f = end();
        f.mux.open('localhost', 80);
        for (const frame of frames) f.receive(frame);
        expect(f.violation).toHaveBeenCalled();
    });
});
