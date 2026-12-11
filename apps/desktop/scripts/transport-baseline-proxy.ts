/** The TCP latency proxy of the transport baseline (`check-transport-baseline.ts`), loopback only. */
import { createServer, connect as tcpConnect } from 'node:net';

import { createRandom } from './transport-baseline-lib';

import type { Socket } from 'node:net';

export interface LinkShape {
    rttMs: number;
    /** Uniform extra one-way delay in [0, jitterMs]; the order of each connection's bytes is kept. */
    jitterMs?: number;
    /** Shared per direction by all connections, as one access link is. */
    bandwidthBitsPerSecond?: number;
}

export interface LatencyProxy {
    port: number;
    shape: LinkShape;
    counters(): { connections: number; peakOpen: number; bytesUp: number; bytesDown: number };
    reset(): void;
    /** Closes every open connection at once: a dropped tunnel. */
    dropAll(): void;
    close(): Promise<void>;
}

/**
 * Forwards loopback TCP to `targetPort` with the link shape applied to each chunk on its way, and one extra round trip
 * before a new connection's first bytes. TCP loss and retransmission are not modelled: a userspace proxy only adds delay.
 */
export async function startLatencyProxy(targetPort: number, shape: LinkShape, seed = 1): Promise<LatencyProxy> {
    const random = createRandom(seed);
    const sockets = new Set<Socket>();
    const linkFree = { up: 0, down: 0 };
    let counters = { connections: 0, peakOpen: 0, bytesUp: 0, bytesDown: 0 };

    const pipe = (from: Socket, to: Socket, direction: 'up' | 'down', lifetime: Socket, notBefore = 0) => {
        let lastDelivery = notBefore;
        let ended = false;
        // One ordered queue per direction, drained by one timer: separate timers per chunk round their delays to whole
        // milliseconds independently and can deliver a later chunk first, which corrupts the stream.
        const queue: { at: number; chunk: Buffer }[] = [];
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = () => {
            if (ended && queue.length === 0) to.end();
        };
        const drain = () => {
            timer = undefined;
            while (queue.length && (queue[0] as { at: number }).at <= performance.now()) {
                const { chunk } = queue.shift() as { chunk: Buffer };
                if (!to.destroyed) to.write(chunk);
            }
            if (queue.length) arm();
            else finish();
        };
        const arm = () => {
            if (timer === undefined && queue.length)
                timer = setTimeout(drain, Math.max(0, (queue[0] as { at: number }).at - performance.now()));
        };

        lifetime.once('close', () => {
            if (timer !== undefined) clearTimeout(timer);
            queue.length = 0;
        });
        from.on('data', chunk => {
            const now = performance.now();
            const bps = proxy.shape.bandwidthBitsPerSecond;
            let sent = now;

            if (bps) {
                linkFree[direction] = Math.max(linkFree[direction], now) + (chunk.length * 8 * 1000) / bps;
                sent = linkFree[direction];
            }

            const delay = proxy.shape.rttMs / 2 + (proxy.shape.jitterMs ? random() * proxy.shape.jitterMs : 0);
            const at = Math.max(lastDelivery, sent + delay);
            lastDelivery = at;

            if (direction === 'up') counters.bytesUp += chunk.length;
            else counters.bytesDown += chunk.length;

            queue.push({ at, chunk });
            arm();
        });
        from.on('end', () => {
            ended = true;
            finish();
        });
    };

    const server = createServer(client => {
        const upstream = tcpConnect(targetPort, '127.0.0.1');
        sockets.add(client);
        counters.connections++;
        counters.peakOpen = Math.max(counters.peakOpen, sockets.size);
        const close = () => {
            sockets.delete(client);
            client.destroy();
            upstream.destroy();
        };
        client.setNoDelay(true);
        upstream.setNoDelay(true);
        client.on('error', close);
        upstream.on('error', close);
        client.on('close', close);
        // A server that answers and closes (`Connection: close`) still has its delayed bytes on the way: the pipe ends the
        // client after them. Only an abrupt close tears the client down at once.
        upstream.on('close', hadError => {
            if (hadError) close();
        });
        // The client's handshake with this loopback listener is instant; the link's own handshake (a TCP SYN to a remote
        // host, or an SSH channel open) is one round trip, so the first bytes reach the far side no earlier than 1.5 RTT.
        pipe(client, upstream, 'up', client, performance.now() + proxy.shape.rttMs * 1.5);
        pipe(upstream, client, 'down', client);
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();

    if (address === null || typeof address === 'string') throw new Error('The proxy did not get a port');

    const proxy: LatencyProxy = {
        port: address.port,
        shape,
        counters: () => ({ ...counters }),
        reset: () => {
            counters = { connections: 0, peakOpen: sockets.size, bytesUp: 0, bytesDown: 0 };
        },
        dropAll: () => {
            for (const socket of sockets) socket.destroy();
        },
        close: async () => {
            proxy.dropAll();
            await new Promise<void>(resolve => server.close(() => resolve()));
        },
    };

    return proxy;
}
