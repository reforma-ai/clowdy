import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { describe, expect, test, vi } from 'vitest';

import {
    BROWSER_TUNNEL_FLOW_WINDOW,
    BROWSER_TUNNEL_FRAME_COST,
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
        // Pieces as small as this credit would stay small for the rest of a transfer.
        f.receive({ type: 'credit', flowId: 1, bytes: 1000 });
        expect(f.bytes(1)).toBe(first);
        f.receive({ type: 'credit', flowId: 1, bytes: BROWSER_TUNNEL_MAX_DATA_BYTES });
        expect(f.bytes(1)).toBeGreaterThan(first + BROWSER_TUNNEL_MAX_DATA_BYTES / 2);
    });

    test('keep their speed while the tunnel is quiet', () => {
        let now = 0;
        vi.spyOn(performance, 'now').mockImplementation(() => now);
        try {
            const f = end();
            const flow = f.mux.open('site', 80);
            /** Sends, and takes all of it after so long. Tells how much went out at once. */
            const send = (size: number, took: number) => {
                f.take();
                flow.write(Buffer.alloc(size));
                const first = f.bytes(1);
                now += took;
                for (let frames = f.take(); frames.length; frames = f.take()) {
                    for (const frame of frames) {
                        if (frame.type !== 'data') continue;
                        const bytes = frame.data.byteLength + BROWSER_TUNNEL_FRAME_COST;
                        f.receive({ type: 'credit', flowId: 1, bytes });
                    }
                }
                return first;
            };
            for (let round = 0; round < 6; round++) send(1024 * 1024, 20);
            // One queue, after which the pace is lowered now and then to notice a lasting one.
            send(1024 * 1024, 200);
            const before = send(1024 * 1024, 20);
            for (let ping = 0; ping < 10; ping++) {
                now += 5100;
                // A slow answer to a small message says nothing about the pace either.
                send(4, ping % 2 ? 20 : 200);
            }
            expect(send(1024 * 1024, 20)).toBeGreaterThan(before / 3);
        } finally {
            vi.restoreAllMocks();
        }
    });

    /** Downloads over a link with a round trip and a rate, and tells how much was on the way at most in its last half. */
    function download(path: number | ((now: number) => number), bytesPerMs: number, seconds = 5) {
        const roundTrip = typeof path === 'number' ? () => path : path;
        let now = 0;
        vi.spyOn(performance, 'now').mockImplementation(() => now);
        const onWay: { at: number; bytes: number }[] = [];
        let free = 0;
        let taken = 0;
        let late = 0;
        const mux = new BrowserTunnelMux(
            {
                send: raw => {
                    const frame = decodeBrowserTunnelFrame(raw)!;
                    if (frame.type !== 'data') return;
                    free = Math.max(now, free) + frame.data.byteLength / bytesPerMs;
                    onWay.push({ at: free + roundTrip(now), bytes: frame.data.byteLength });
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
                for (; onWay.length && onWay[0]!.at <= now; onWay.shift()) {
                    const { bytes } = onWay[0]!;
                    taken += bytes;
                    if (now > seconds * 750) late += bytes;
                    mux.receive(
                        encodeBrowserTunnelFrame({
                            type: 'credit',
                            flowId: 1,
                            bytes: bytes + BROWSER_TUNNEL_FRAME_COST,
                        })
                    );
                }
                await new Promise(resolve => process.nextTick(() => process.nextTick(resolve)));
            }
            mux.close();
            vi.restoreAllMocks();
            return {
                used: taken / (bytesPerMs * (now - roundTrip(now))),
                usedLate: late / (bytesPerMs * seconds * 250),
                queued,
            };
        })();
    }

    test.each([
        ['near and fast', 20, 20_000, 0.8, 140],
        ['far and fast', 300, 10_000, 0.55, 250],
        ['slow', 100, 2000, 0.85, 200],
        ['very slow', 100, 500, 0.85, 250],
    ])('fill a link that is %s without a long queue', async (_name, roundTrip, rate, used, queued) => {
        const result = await download(roundTrip, rate);
        expect(result.used).toBeGreaterThan(used);
        expect(result.queued).toBeLessThan(queued);
    });

    test('keep the queue short over a long download', async () => {
        const result = await download(100, 2000, 40);
        expect(result.usedLate).toBeGreaterThan(0.85);
        expect(result.queued).toBeLessThan(200);
    });

    test('get their speed back when the path becomes longer', async () => {
        const result = await download(now => (now < 3000 ? 20 : 150), 10_000, 24);
        expect(result.usedLate).toBeGreaterThan(0.7);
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

    test('leave room in the shared limit for each other, and give theirs back at the end', () => {
        const f = end({ sendLimit: 100_000 });
        const stalled = f.mux.open('a', 80);
        stalled.write(Buffer.alloc(200_000));
        const taken = f.bytes(1);
        expect(taken).toBeGreaterThan(40_000);
        expect(taken).toBeLessThan(60_000);
        f.mux.open('b', 80).write(Buffer.alloc(200_000));
        const second = f.bytes(2);
        stalled.destroy();
        expect(f.bytes(2)).toBeGreaterThan(second);
        // However many are stalled, a request and the end of a flow still go out.
        for (let id = 3; id <= 20; id++) f.mux.open('b', 80).write(Buffer.alloc(200_000));
        f.mux.open('c', 80).end(Buffer.alloc(3000));
        expect(f.bytes(21)).toBe(3000);
        expect(f.sent.at(-1)).toEqual({ type: 'eof', flowId: 21 });
    });

    test('break the link when the peer sends more than its share without being read', () => {
        const f = end({ accept: () => {}, receiveLimit: 100_000 });
        const data = new Uint8Array(BROWSER_TUNNEL_MAX_DATA_BYTES);
        for (const flowId of [1, 2]) f.receive({ type: 'open', flowId, host: 'localhost', port: 80 });
        for (const flowId of [1, 1, 2]) f.receive({ type: 'data', flowId, data });
        expect(f.violation).not.toHaveBeenCalled();
        f.receive({ type: 'data', flowId: 2, data });
        expect(f.violation).toHaveBeenCalled();
    });

    test('credit the last bytes after the end too', async () => {
        const accepted: Duplex[] = [];
        const f = end({ accept: flow => accepted.push(flow) });
        f.receive({ type: 'open', flowId: 1, host: 'localhost', port: 80 });
        f.receive({ type: 'data', flowId: 1, data: new Uint8Array(1000) });
        f.receive({ type: 'eof', flowId: 1 });
        accepted[0]!.resume();
        await wait(0);
        const credited = f.sent.reduce((sum, frame) => sum + (frame.type === 'credit' ? frame.bytes : 0), 0);
        expect(credited).toBe(1000 + BROWSER_TUNNEL_FRAME_COST);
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
        expect(credited()).toBe(8 * (chunk.byteLength + BROWSER_TUNNEL_FRAME_COST));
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
