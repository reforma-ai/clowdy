import { request } from 'node:http';
import { createServer } from 'node:net';

const MAX_BODY_BYTES = 64 * 1024;

/** What came back from a loopback port: an HTTP answer, or the way it did not. */
export type ProbeAnswer =
    | { kind: 'answer'; status: number; body: string }
    /** Nothing listens on the port. Through a tunnel: `ssh` has not bound it yet. */
    | { kind: 'refused' }
    /** Something accepted the connection and dropped it. Through a tunnel: the host's side is not listening. */
    | { kind: 'closed' }
    | { kind: 'timeout' };

/** One GET to `127.0.0.1:<port>`: plain `node:http` to the loopback address, so no proxy of the system or the environment is involved. */
export function getLoopback(
    port: number,
    route: string,
    { headers, timeoutMs }: { headers?: Record<string, string>; timeoutMs: number }
): Promise<ProbeAnswer> {
    return new Promise(resolve => {
        let settled = false;
        const finish = (answer: ProbeAnswer) => {
            if (settled) return;

            settled = true;
            resolve(answer);
        };
        const req = request(
            { host: '127.0.0.1', port, path: route, agent: false, headers, signal: AbortSignal.timeout(timeoutMs) },
            response => {
                let body = '';

                response.setEncoding('utf8');
                response.on('data', (chunk: string) => {
                    body += chunk;

                    if (body.length > MAX_BODY_BYTES) req.destroy();
                });
                response.on('end', () => finish({ kind: 'answer', status: response.statusCode ?? 0, body }));
                response.on('error', () => finish({ kind: 'closed' }));
                response.on('close', () => finish({ kind: 'closed' }));
            }
        );

        req.on('error', (error: NodeJS.ErrnoException) => {
            if (error.name === 'AbortError' || error.name === 'TimeoutError') finish({ kind: 'timeout' });
            else finish({ kind: error.code === 'ECONNREFUSED' ? 'refused' : 'closed' });
        });
        req.end();
    });
}

/**
 * A free loopback port for the tunnel: `preferred` when it is free (so a restarted tunnel keeps its address and the
 * window's own retries find it again), else one the system picks. Another process may take it before `ssh` binds it; `ssh`
 * then fails (`ExitOnForwardFailure`), and the caller tries once more with another.
 */
export function freeLoopbackPort(preferred?: number): Promise<number> {
    const bind = (port: number) =>
        new Promise<number>((resolve, reject) => {
            const server = createServer();

            server.once('error', reject);
            server.listen(port, '127.0.0.1', () => {
                const address = server.address();

                server.close(() =>
                    address && typeof address === 'object' ? resolve(address.port) : reject(new Error('No port'))
                );
            });
        });

    return preferred === undefined ? bind(0) : bind(preferred).catch(() => bind(0));
}

/** A loopback port kept by this process until it is released. */
export interface PortHolder {
    /** Gives the port up. Resolves when it can be bound again. */
    release: () => Promise<void>;
}

/**
 * Holds `port` on 127.0.0.1 while no tunnel does, so another process cannot take the address the window keeps retrying (its
 * retries carry the daemon's token). It reads nothing and writes nothing: every connection is accepted and destroyed at once.
 * Resolves `undefined` when the port cannot be taken (something else has it already).
 */
export function holdLoopbackPort(port: number): Promise<PortHolder | undefined> {
    return new Promise(resolve => {
        const server = createServer({ pauseOnConnect: true }, socket => {
            socket.on('error', () => undefined);
            socket.destroy();
        });

        server.once('error', () => resolve(undefined));
        server.listen(port, '127.0.0.1', () => {
            server.unref();
            resolve({ release: () => new Promise(done => server.close(() => done())) });
        });
    });
}
