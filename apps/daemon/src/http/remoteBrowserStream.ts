import { randomBytes } from 'node:crypto';
import { connect, isIP, type Socket } from 'node:net';

import { tokenMatches } from './guard';
import { failure, forbidden, unauthorized } from './responses';

import type { Server, ServerWebSocket, WebSocketHandler } from 'bun';
import type { TerminalSocketData } from './terminals';

const WINDOW = 65536;
const CHUNK = 16384;
const MAX_STREAMS = 32;
const MAX_SESSIONS = 32;
// The shared Bun WebSocket parser must accommodate browser captures up to 4 MiB.
// Cap owner and stream sockets together until these routes get a separate parser.
const MAX_REMOTE_SOCKETS = 32;

interface StreamSession {
    readonly scope: Readonly<{ environmentId: string; generation: number }>;
    readonly streams: Set<Stream>;
    revoked: boolean;
}

export interface BrowserStreamSocketData extends TerminalSocketData {
    session: StreamSession;
    reservation: { expired: boolean; release: () => void; claim: () => void };
}

export interface BrowserOwnerSocketData {
    environmentId: string;
    reservation: { expired: boolean; release: () => void; claim: () => void };
}

function validHost(host: unknown): host is string {
    if (typeof host !== 'string' || host.length === 0 || host.length > 253) return false;
    if (isIP(host)) return true;
    return host.split('.').every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label));
}

/** One WebSocket and one remote TCP socket; there is no shared browser or agent authority. */
export function remoteBrowserStreams() {
    const streams = new Map<ServerWebSocket<BrowserStreamSocketData>, Stream>();
    const sessions = new Map<string, StreamSession>();
    let reserved = 0;
    let ownerReservations = 0;
    let generation = 0;
    const owners = new Map<string, { socket: ServerWebSocket<BrowserOwnerSocketData>; revoke: () => void }>();
    const ownerSockets = new Map<ServerWebSocket<BrowserOwnerSocketData>, { revoke: () => void }>();

    /** The authenticated session owner must revoke on disconnect, generation change or environment switch. */
    function createSession(scope: { environmentId: string; generation: number }) {
        if (
            !scope.environmentId ||
            scope.environmentId.length > 256 ||
            !Number.isSafeInteger(scope.generation) ||
            scope.generation < 0
        ) {
            throw new Error('Invalid browser stream scope');
        }
        if (sessions.size >= MAX_SESSIONS) throw new Error('Too many browser stream sessions');
        const capability = randomBytes(32).toString('base64url');
        const session: StreamSession = { scope: { ...scope }, streams: new Set(), revoked: false };
        sessions.set(capability, session);
        return {
            capability,
            revoke() {
                if (session.revoked) return;
                session.revoked = true;
                sessions.delete(capability);
                for (const stream of session.streams) stream.fail();
            },
        };
    }

    function open(request: Request, server: Server<BrowserStreamSocketData>, token: string, direct: boolean) {
        if (direct !== false || request.headers.has('origin'))
            return forbidden('Browser streams require a local authenticated connection');
        if (!tokenMatches(request.headers.get('authorization'), token)) return unauthorized();
        const session = sessions.get(request.headers.get('x-clowdy-browser-capability') ?? '');
        if (!session || session.revoked) return unauthorized();
        if (request.method !== 'GET' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
            return failure('invalid', 'This route is a WebSocket');
        }
        if (reserved >= MAX_STREAMS || reserved + ownerReservations >= MAX_REMOTE_SOCKETS)
            return failure('unavailable', 'Too many browser streams');
        reserved++;
        let released = false;
        const reservation = {
            expired: false,
            release() {
                if (released) return;
                released = true;
                clearTimeout(timer);
                reserved--;
            },
            claim() {
                clearTimeout(timer);
            },
        };
        const timer = setTimeout(() => {
            reservation.expired = true;
            reservation.release();
        }, 5000);
        try {
            if (server.upgrade(request, { data: { terminalId: '', session, reservation } })) return undefined;
        } catch (error) {
            reservation.release();
            throw error;
        }
        reservation.release();
        return failure('internal', 'The connection could not be upgraded');
    }

    /** The caller must route this only over a confidential, authenticated SSH channel. */
    function openOwner(request: Request, server: Server<BrowserOwnerSocketData>, token: string, direct: boolean) {
        if (direct !== false || request.headers.has('origin')) return forbidden('Browser streams require SSH');
        if (!tokenMatches(request.headers.get('authorization'), token)) return unauthorized();
        const environmentId = request.headers.get('x-clowdy-browser-environment');
        if (!environmentId || !/^env_[a-z0-9]{8,64}$/.test(environmentId))
            return failure('invalid', 'Invalid environment');
        if (request.method !== 'GET' || request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
            return failure('invalid', 'This route is a WebSocket');
        }
        if (ownerReservations >= MAX_SESSIONS || reserved + ownerReservations >= MAX_REMOTE_SOCKETS)
            return failure('unavailable', 'Too many browser owners');
        ownerReservations++;
        let released = false;
        const reservation = {
            expired: false,
            release() {
                if (released) return;
                released = true;
                clearTimeout(timer);
                ownerReservations--;
            },
            claim() {
                clearTimeout(timer);
            },
        };
        const timer = setTimeout(() => {
            reservation.expired = true;
            reservation.release();
        }, 5000);
        try {
            if (server.upgrade(request, { data: { environmentId, reservation } })) return undefined;
        } catch (error) {
            reservation.release();
            throw error;
        }
        reservation.release();
        return failure('internal', 'The connection could not be upgraded');
    }

    const ownerHandler: WebSocketHandler<BrowserOwnerSocketData> = {
        maxPayloadLength: 1024,
        backpressureLimit: 4096,
        closeOnBackpressureLimit: true,
        idleTimeout: 120,
        sendPings: true,
        open(ws) {
            if (ws.data.reservation.expired) return ws.close(1008, 'Owner expired');
            ws.data.reservation.claim();
            const old = owners.get(ws.data.environmentId);
            if (old) {
                old.revoke();
                old.socket.close(1008, 'Owner replaced');
            }
            if (generation >= Number.MAX_SAFE_INTEGER) return ws.close(1008, 'Generation exhausted');
            let session: ReturnType<typeof createSession>;
            try {
                session = createSession({ environmentId: ws.data.environmentId, generation: ++generation });
            } catch {
                return ws.close(1008, 'Owner unavailable');
            }
            const owner = { socket: ws, revoke: session.revoke };
            owners.set(ws.data.environmentId, owner);
            ownerSockets.set(ws, owner);
            if (ws.send(JSON.stringify({ type: 'owner', generation, capability: session.capability })) <= 0) {
                session.revoke();
                ws.close(1008, 'Owner unavailable');
            }
        },
        message(ws) {
            ownerSockets.get(ws)?.revoke();
            ws.close(1008, 'Unexpected message');
        },
        close(ws) {
            const owner = ownerSockets.get(ws);
            if (owner) {
                owner.revoke();
                if (owners.get(ws.data.environmentId) === owner) owners.delete(ws.data.environmentId);
                ownerSockets.delete(ws);
            }
            ws.data.reservation.release();
        },
    };

    const handler: WebSocketHandler<BrowserStreamSocketData> = {
        maxPayloadLength: CHUNK,
        backpressureLimit: WINDOW,
        closeOnBackpressureLimit: true,
        idleTimeout: 120,
        open(ws) {
            if (ws.data.reservation.expired) {
                ws.close(1008, 'Stream expired');
                return;
            }
            ws.data.reservation.claim();
            const stream = new Stream(ws);
            streams.set(ws, stream);
            ws.data.session.streams.add(stream);
            if (ws.data.session.revoked) stream.fail();
        },
        message(ws, message) {
            streams.get(ws)?.message(message);
        },
        drain(ws) {
            streams.get(ws)?.pump();
        },
        close(ws) {
            streams.get(ws)?.close();
            const stream = streams.get(ws);
            if (stream) ws.data.session.streams.delete(stream);
            streams.delete(ws);
            ws.data.reservation.release();
        },
    };
    return { open, handler, openOwner, ownerHandler, createSession };
}

class Stream {
    #tcp?: Socket;
    #closed = false;
    #connected = false;
    #inputEnded = false;
    #remoteEnded = false;
    #sendCredit = 0;
    #receiveCredit = WINDOW;
    #timer: ReturnType<typeof setTimeout>;

    constructor(readonly ws: ServerWebSocket<BrowserStreamSocketData>) {
        this.#timer = setTimeout(() => this.fail(), 5000);
    }

    message(message: string | Buffer) {
        if (this.#closed) return;
        if (typeof message !== 'string') {
            if (
                !this.#connected ||
                this.#inputEnded ||
                message.byteLength === 0 ||
                message.byteLength > CHUNK ||
                message.byteLength > this.#receiveCredit
            )
                return this.fail();
            this.#receiveCredit -= message.byteLength;
            this.#tcp!.write(message, error => {
                if (this.#closed) return;
                if (error) return this.fail();
                this.#receiveCredit += message.byteLength;
                this.sendControl({ type: 'credit', bytes: message.byteLength });
            });
            return;
        }
        if (message.length > 1024) return this.fail();
        let value: unknown;
        try {
            value = JSON.parse(message);
        } catch {
            return this.fail();
        }
        if (typeof value !== 'object' || value === null || Array.isArray(value)) return this.fail();
        const data = value as Record<string, unknown>;
        if (
            data.type === 'open' &&
            !this.#tcp &&
            Object.keys(data).length === 3 &&
            validHost(data.host) &&
            Number.isInteger(data.port) &&
            (data.port as number) > 0 &&
            (data.port as number) <= 65535
        ) {
            const tcp = connect({ host: data.host, port: data.port as number, allowHalfOpen: true });
            this.#tcp = tcp;
            tcp.setTimeout(120000, () => this.fail());
            clearTimeout(this.#timer);
            this.#timer = setTimeout(() => this.fail(), 10000);
            tcp.on('connect', () => {
                if (this.#closed) return;
                clearTimeout(this.#timer);
                this.#connected = true;
                this.sendControl({ type: 'opened', credit: WINDOW });
            });
            tcp.on('readable', () => this.pump());
            tcp.on('end', () => {
                this.#remoteEnded = true;
                if (!this.#closed) this.sendControl({ type: 'end' });
            });
            tcp.on('error', () => this.fail());
            tcp.on('close', () => {
                if (!this.#closed) {
                    if (!this.#remoteEnded || !this.#inputEnded) this.fail();
                    else {
                        this.close();
                        this.ws.close(1000, 'Stream ended');
                    }
                }
            });
            return;
        }
        if (
            data.type === 'credit' &&
            this.#connected &&
            Object.keys(data).length === 2 &&
            Number.isInteger(data.bytes) &&
            (data.bytes as number) > 0 &&
            (data.bytes as number) <= WINDOW - this.#sendCredit
        ) {
            this.#sendCredit += data.bytes as number;
            this.pump();
            return;
        }
        if (data.type === 'end' && this.#connected && !this.#inputEnded && Object.keys(data).length === 1) {
            this.#inputEnded = true;
            this.#tcp!.end();
            return;
        }
        this.fail();
    }

    pump() {
        const tcp = this.#tcp;
        if (!tcp || !this.#connected || this.#closed) return;
        while (this.#sendCredit > 0 && this.ws.getBufferedAmount() < WINDOW) {
            const data: Buffer | null = tcp.read(Math.min(this.#sendCredit, CHUNK, tcp.readableLength));
            if (!data) break;
            this.#sendCredit -= data.length;
            if (this.ws.send(data) === 0) return this.fail();
        }
    }

    private sendControl(data: object) {
        if (this.#closed) return;
        if (this.ws.getBufferedAmount() >= WINDOW || this.ws.send(JSON.stringify(data)) === 0) this.fail();
    }

    fail() {
        if (this.#closed) return;
        this.close();
        this.ws.close(1008, 'Stream closed');
    }

    close() {
        if (this.#closed) return;
        this.#closed = true;
        clearTimeout(this.#timer);
        this.#tcp?.destroy();
    }
}
