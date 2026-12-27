import { mkdtemp, rm } from 'node:fs/promises';
import { connect, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';

import { freeLoopbackPort, getLoopback, holdLoopbackPort, type PortHolder } from './probe';

test.skipIf(process.platform === 'win32')(
    'waits for a private daemon socket that SSH has not created yet',
    async () => {
        const directory = await mkdtemp(join(tmpdir(), 'clowdy-probe-'));
        try {
            const socketPath = join(directory, 'daemon');
            await expect(getLoopback(1, '/v1/health', { socketPath, timeoutMs: 1000 })).resolves.toEqual({
                kind: 'refused',
            });
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    }
);

const holders: PortHolder[] = [];
const servers: Server[] = [];

afterEach(async () => {
    for (const holder of holders.splice(0)) await holder.release();

    for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve));
});

const listen = (port: number): Promise<Server> =>
    new Promise((resolve, reject) => {
        const server = createServer();

        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
            servers.push(server);
            resolve(server);
        });
    });

describe('holding a loopback port', () => {
    test('keeps the port from every other process, and gives it back when released', async () => {
        const port = await freeLoopbackPort();
        const holder = await holdLoopbackPort(port);

        expect(holder).toBeDefined();

        await expect(listen(port)).rejects.toMatchObject({ code: 'EADDRINUSE' });

        await holder?.release();

        await expect(listen(port)).resolves.toBeDefined();
    });

    test('accepts every connection and ends it at once: no byte is read and none is written', async () => {
        const port = await freeLoopbackPort();
        const holder = await holdLoopbackPort(port);

        if (holder) holders.push(holder);

        for (const sent of ['', 'GET /v1/health HTTP/1.1\r\nAuthorization: Bearer secret\r\n\r\n']) {
            const received: Buffer[] = [];
            const ended = await new Promise<'connected' | 'refused'>(resolve => {
                const socket = connect(port, '127.0.0.1');

                socket.on('connect', () => {
                    if (sent) socket.write(sent);
                });
                socket.on('data', chunk => received.push(chunk));
                socket.on('error', () => undefined);
                socket.on('close', () => resolve('connected'));
                socket.setTimeout(3000, () => {
                    socket.destroy();
                    resolve('refused');
                });
            });

            // Closed by the other side, with nothing said: not a timeout, not a refusal.
            expect(ended).toBe('connected');
            expect(Buffer.concat(received)).toHaveLength(0);
        }
    });

    test('says undefined when the port is not free, and takes nothing', async () => {
        const server = await listen(0);
        const taken = (server.address() as { port: number }).port;

        expect(await holdLoopbackPort(taken)).toBeUndefined();
    });
});
