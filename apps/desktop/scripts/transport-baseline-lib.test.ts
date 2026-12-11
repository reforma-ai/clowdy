import { createServer, connect as tcpConnect } from 'node:net';
import { describe, expect, it } from 'vitest';

import { CHAT_SIZES, createRandom, percentile, summarize, syntheticDataset } from './transport-baseline-lib';
import { startLatencyProxy } from './transport-baseline-proxy';

describe('transport baseline helpers', () => {
    it('gives the same random sequence for the same seed', () => {
        const a = createRandom(7);
        const b = createRandom(7);
        const first = Array.from({ length: 5 }, a);
        expect(Array.from({ length: 5 }, b)).toEqual(first);
        expect(first.every(value => value >= 0 && value < 1)).toBe(true);
    });

    it('takes nearest-rank percentiles', () => {
        const values = Array.from({ length: 20 }, (_, index) => index + 1);
        expect(percentile(values, 50)).toBe(10);
        expect(percentile(values, 95)).toBe(19);
        expect(percentile([], 50)).toBeNull();
        expect(summarize([3, 1, 2])).toEqual({ n: 3, p50: 2, p95: 3, max: 3 });
    });

    it('builds the same populated dataset from a seed', () => {
        const dataset = syntheticDataset(745, 2, 2);
        expect(dataset.places).toHaveLength(6);
        expect(dataset.chats.map(chat => chat.items.length)).toEqual([
            CHAT_SIZES.short,
            CHAT_SIZES.medium,
            CHAT_SIZES.large,
            CHAT_SIZES.short,
            CHAT_SIZES.medium,
            CHAT_SIZES.large,
        ]);
        expect(JSON.stringify(syntheticDataset(745, 2, 2))).toBe(JSON.stringify(dataset));
    });

    it("delays a new connection's first round trip by about two RTTs", async () => {
        const echo = createServer(socket => socket.pipe(socket));
        await new Promise<void>(resolve => echo.listen(0, '127.0.0.1', resolve));
        const port = (echo.address() as { port: number }).port;
        const proxy = await startLatencyProxy(port, { rttMs: 60 });
        try {
            const elapsed = await new Promise<number>((resolve, reject) => {
                const start = performance.now();
                const socket = tcpConnect(proxy.port, '127.0.0.1', () => {
                    socket.once('data', () => {
                        resolve(performance.now() - start);
                        socket.destroy();
                    });
                    socket.write('ping');
                });
                socket.on('error', reject);
            });
            expect(elapsed).toBeGreaterThanOrEqual(118);
            expect(elapsed).toBeLessThan(260);
            expect(proxy.counters()).toMatchObject({ connections: 1, bytesUp: 4, bytesDown: 4 });
        } finally {
            await proxy.close();
            echo.close();
        }
    });

    it('keeps the bytes of a connection in order under jitter', async () => {
        const echo = createServer(socket => socket.pipe(socket));
        await new Promise<void>(resolve => echo.listen(0, '127.0.0.1', resolve));
        const port = (echo.address() as { port: number }).port;
        const proxy = await startLatencyProxy(port, { rttMs: 2, jitterMs: 15 }, 3);
        const sent = Array.from({ length: 200 }, (_, index) => `${index},`).join('');
        try {
            const received = await new Promise<string>((resolve, reject) => {
                let text = '';
                const socket = tcpConnect(proxy.port, '127.0.0.1', async () => {
                    for (let index = 0; index < 200; index++) {
                        socket.write(`${index},`);
                        await new Promise(next => setTimeout(next, index % 3));
                    }
                });
                socket.on('data', chunk => {
                    text += chunk.toString();
                    if (text.length >= sent.length) {
                        socket.destroy();
                        resolve(text);
                    }
                });
                socket.on('error', reject);
            });
            expect(received).toBe(sent);
        } finally {
            await proxy.close();
            echo.close();
        }
    });
});
