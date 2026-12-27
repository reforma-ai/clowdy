/** A TCP link with a fixed one-way delay and an optional shared rate per direction. Models latency, not loss. */
import { connect, createServer, type Socket } from 'node:net';

export async function delayLink(targetPort: number, delayMs: number, bytesPerSecond = 0) {
    const free = { up: 0, down: 0 };
    const bytes = { up: 0, down: 0 };
    const pipe = (from: Socket, to: Socket, direction: 'up' | 'down') => {
        // One queue and one timer: timers with close deadlines may fire out of order and scramble the stream.
        const queue: { due: number; run: () => void }[] = [];
        const next = () => {
            for (; queue.length && queue[0]!.due <= performance.now(); queue.shift()) queue[0]!.run();
            if (queue.length) setTimeout(next, Math.max(0, queue[0]!.due - performance.now()));
        };
        const later = (due: number, run: () => void) => {
            queue.push({ due, run });
            if (queue.length === 1) setTimeout(next, Math.max(0, due - performance.now()));
        };
        const last = () => queue.at(-1)?.due ?? 0;
        from.on('data', chunk => {
            bytes[direction] += chunk.length;
            const now = performance.now();
            // Rate-limited chunks leave one after another, which is what fills a real bottleneck queue.
            if (bytesPerSecond) free[direction] = Math.max(now, free[direction]) + (chunk.length / bytesPerSecond) * 1000;
            later((bytesPerSecond ? free[direction] : now) + delayMs, () => !to.destroyed && to.write(chunk));
        });
        from.on('end', () => later(Math.max(last(), performance.now() + delayMs), () => to.end()));
        from.on('error', () => to.destroy());
        from.on('close', () => later(Math.max(last(), performance.now() + delayMs), () => to.destroy()));
    };
    const server = createServer({ noDelay: true }, socket => {
        const target = connect({ port: targetPort, host: '127.0.0.1', noDelay: true });
        pipe(socket, target, 'up');
        pipe(target, socket, 'down');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return { port: (server.address() as { port: number }).port, bytes, close: () => server.close() };
}
