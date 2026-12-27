/**
 * TCP flows of a browser over one link, the same code on Desktop and on the worker. Imports `node:stream`, so it is
 * a separate entry of the package that the renderer does not load.
 */
import { Duplex } from 'node:stream';

import {
    BROWSER_TUNNEL_FLOW_WINDOW,
    BROWSER_TUNNEL_MAX_DATA_BYTES,
    BROWSER_TUNNEL_MAX_FLOWS,
    BrowserTunnelErrorCode,
    decodeBrowserTunnelFrame,
    encodeBrowserTunnelFrame,
} from './browserTunnel';

import type { BrowserTunnelErrorCodeValue, BrowserTunnelFrame } from './browserTunnel';

const STREAM_BUFFER = 64 * 1024;
const FIRST_PACE = 256 * 1024;
const MIN_PACE = 64 * 1024;
/** Past the fastest round trip by this much, data waits in a queue that delays every other flow too. */
const QUEUE_MS = 60;

/** Why a flow ended before its time. Destroying a flow with it tells the peer the code. */
export class BrowserTunnelError extends Error {
    constructor(readonly code: BrowserTunnelErrorCodeValue) {
        const name = Object.entries(BrowserTunnelErrorCode).find(([, value]) => value === code)?.[0];
        super(`Browser flow failed: ${name}`);
        this.name = 'BrowserTunnelError';
    }
}

export interface BrowserTunnelLink {
    send(frame: Uint8Array<ArrayBuffer>): void;
    /** Whether the link wants more data now. Call `drain` when that becomes true again. */
    ready(): boolean;
}

export interface BrowserTunnelMuxOptions {
    /** Takes a flow the peer opened. Without it, the peer may not open any. */
    accept?: (flow: Duplex, host: string, port: number) => void;
    /** The peer broke the protocol: the link has to close. */
    violation: (reason: string) => void;
    /** Bytes of all flows together on the way to the peer. */
    sendLimit?: number;
    maxFlows?: number;
}

class Flow extends Duplex {
    /** Bytes the peer lets this side send. */
    credit = BROWSER_TUNNEL_FLOW_WINDOW;
    /** Bytes the peer may still send. */
    allowed = BROWSER_TUNNEL_FLOW_WINDOW;
    /** Bytes the reader took that the peer does not know about. */
    owed = 0;
    /** The write in progress, or the end of the stream when it has only a callback. */
    data?: Uint8Array;
    sent?: () => void;
    queued = false;
    /** One sent packet whose round trip is measured: the credit that answers it, and whether it used the pace up. */
    probe?: { at: number; missing: number; full: boolean };
    sentEof = false;
    receivedEof = false;
    peerReset = false;

    constructor(
        readonly id: number,
        private readonly owner: {
            schedule(flow: Flow): void;
            grant(flow: Flow): void;
            drop(flow: Flow, error: Error | null): void;
        }
    ) {
        super({ allowHalfOpen: true, readableHighWaterMark: STREAM_BUFFER, writableHighWaterMark: STREAM_BUFFER });
        // A flow can fail between two owners, and an unhandled error would take the process with it.
        this.on('error', () => {});
    }
    override _read(): void {
        this.owner.grant(this);
    }
    override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void): void {
        this.data = chunk;
        this.sent = done;
        this.owner.schedule(this);
    }
    override _final(done: () => void): void {
        this.sent = done;
        this.owner.schedule(this);
    }
    override _destroy(error: Error | null, done: (error: Error | null) => void): void {
        this.owner.drop(this, error);
        done(error);
    }
}

/**
 * Carries flows as standard streams. Each has its own window, so one that nobody reads does not hold the others, and
 * flows with data take turns. A flow can be written to as soon as it is opened.
 */
export class BrowserTunnelMux {
    readonly #link: BrowserTunnelLink;
    readonly #options: BrowserTunnelMuxOptions;
    readonly #flows = new Map<number, Flow>();
    #waiting: Flow[] = [];
    #lastId = 0;
    /** Bytes sent that the peer has not taken. */
    #inFlight = 0;
    /** What one flow may have on the way now, learned from how fast credit comes back. */
    #pace = FIRST_PACE;
    #pacedAt = 0;
    /** Fast until the first queue shows about where the link ends. */
    #growth = 2;
    #fastest = Number.POSITIVE_INFINITY;
    #flushing = false;
    #closed = false;
    readonly #owner = {
        schedule: (flow: Flow) => this.#schedule(flow),
        grant: (flow: Flow) => this.#grant(flow),
        drop: (flow: Flow, error: Error | null) => this.#drop(flow, error),
    };

    constructor(link: BrowserTunnelLink, options: BrowserTunnelMuxOptions) {
        this.#link = link;
        this.#options = options;
    }

    get size(): number {
        return this.#flows.size;
    }

    get #maxFlows(): number {
        return this.#options.maxFlows ?? BROWSER_TUNNEL_MAX_FLOWS;
    }

    open(host: string, port: number): Duplex {
        if (this.#closed) throw new BrowserTunnelError(BrowserTunnelErrorCode.Cancelled);
        if (this.#flows.size >= this.#maxFlows) throw new BrowserTunnelError(BrowserTunnelErrorCode.LimitExceeded);
        const flow = new Flow(this.#lastId + 1, this.#owner);
        this.#send({ type: 'open', flowId: flow.id, host, port });
        this.#lastId = flow.id;
        this.#flows.set(flow.id, flow);
        return flow;
    }

    receive(raw: Uint8Array): void {
        if (this.#closed) return;
        const frame = decodeBrowserTunnelFrame(raw);
        if (!frame) return this.#options.violation('Malformed browser tunnel frame');
        if (frame.type === 'open') {
            if (!this.#options.accept || this.#flows.has(frame.flowId))
                return this.#options.violation('Unexpected browser flow');
            if (this.#flows.size >= this.#maxFlows)
                return this.#send({ type: 'rst', flowId: frame.flowId, code: BrowserTunnelErrorCode.LimitExceeded });
            const flow = new Flow(frame.flowId, this.#owner);
            this.#flows.set(flow.id, flow);
            this.#options.accept(flow, frame.host, frame.port);
            return;
        }
        // Frames of a flow this side just ended are still on the way.
        const flow = this.#flows.get(frame.flowId);
        if (!flow) return;
        switch (frame.type) {
            case 'data':
                if (flow.receivedEof || frame.data.byteLength > flow.allowed)
                    return this.#options.violation('Browser flow window exceeded');
                flow.allowed -= frame.data.byteLength;
                flow.owed += frame.data.byteLength;
                flow.push(frame.data);
                return;
            case 'credit':
                if (flow.credit + frame.bytes > BROWSER_TUNNEL_FLOW_WINDOW)
                    return this.#options.violation('Browser flow credit exceeded');
                flow.credit += frame.bytes;
                this.#inFlight -= frame.bytes;
                this.#measure(flow, frame.bytes);
                if (flow.data) this.#queue(flow);
                this.drain();
                return;
            case 'eof':
                flow.receivedEof = true;
                flow.push(null);
                return;
            case 'rst':
                flow.peerReset = true;
                flow.destroy(new BrowserTunnelError(frame.code));
        }
    }

    /** Sends what waits for the link or for the windows. */
    drain(): void {
        if (this.#flushing) return;
        this.#flushing = true;
        try {
            while (!this.#closed && this.#waiting.length && this.#link.ready()) {
                const flow = this.#waiting[0]!;
                const room = this.#pace - (BROWSER_TUNNEL_FLOW_WINDOW - flow.credit);
                if (flow.data && !flow.destroyed && room > 0) {
                    const size = Math.min(flow.data.byteLength, BROWSER_TUNNEL_MAX_DATA_BYTES, room);
                    if (this.#inFlight + size > (this.#options.sendLimit ?? Number.POSITIVE_INFINITY)) return;
                    this.#next(flow);
                    flow.credit -= size;
                    this.#inFlight += size;
                    const onWay = BROWSER_TUNNEL_FLOW_WINDOW - flow.credit;
                    // The first packets of a flow find an empty link, which tells nothing about a full one.
                    flow.probe ??= { at: performance.now(), missing: onWay, full: onWay + size > this.#pace };
                    this.#send({ type: 'data', flowId: flow.id, data: flow.data.subarray(0, size) });
                    if (size < flow.data.byteLength) {
                        flow.data = flow.data.subarray(size);
                        this.#queue(flow);
                    } else this.#finish(flow);
                    continue;
                }
                this.#next(flow);
                if (flow.data || !flow.sent || flow.destroyed) continue;
                flow.sentEof = true;
                this.#send({ type: 'eof', flowId: flow.id });
                this.#finish(flow);
            }
        } finally {
            this.#flushing = false;
        }
    }

    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        const flows = [...this.#flows.values()];
        this.#flows.clear();
        this.#waiting = [];
        for (const flow of flows) flow.destroy(new BrowserTunnelError(BrowserTunnelErrorCode.Cancelled));
    }

    #send(frame: BrowserTunnelFrame): void {
        if (!this.#closed) this.#link.send(encodeBrowserTunnelFrame(frame));
    }

    #queue(flow: Flow): void {
        if (flow.queued) return;
        flow.queued = true;
        this.#waiting.push(flow);
    }

    #next(flow: Flow): void {
        this.#waiting.shift();
        flow.queued = false;
    }

    #finish(flow: Flow): void {
        const done = flow.sent;
        flow.data = undefined;
        flow.sent = undefined;
        done?.();
    }

    #schedule(flow: Flow): void {
        this.#queue(flow);
        this.drain();
    }

    /** Raises the pace while flows wait for it and the link does not queue, and lowers it when it does. */
    #measure(flow: Flow, credited: number): void {
        const { probe } = flow;
        if (!probe) return;
        probe.missing -= credited;
        if (probe.missing > 0) return;
        flow.probe = undefined;
        const now = performance.now();
        const took = now - probe.at;
        this.#fastest = Math.min(this.#fastest, took);
        // A packet from before the last change says nothing about it.
        if (probe.at < this.#pacedAt) return;
        const queues = took > this.#fastest * 1.25 + QUEUE_MS;
        if (!queues && !probe.full) return;
        if (queues) this.#growth = 1.25;
        this.#pace = queues
            ? Math.max(MIN_PACE, Math.round(this.#pace * 0.8))
            : Math.min(BROWSER_TUNNEL_FLOW_WINDOW, Math.round(this.#pace * this.#growth));
        this.#pacedAt = now;
    }

    #grant(flow: Flow): void {
        if (!flow.owed || flow.receivedEof || flow.destroyed) return;
        const bytes = flow.owed;
        flow.owed = 0;
        flow.allowed += bytes;
        this.#send({ type: 'credit', flowId: flow.id, bytes });
    }

    #drop(flow: Flow, error: Error | null): void {
        if (this.#flows.get(flow.id) !== flow) return;
        this.#flows.delete(flow.id);
        this.#inFlight -= BROWSER_TUNNEL_FLOW_WINDOW - flow.credit;
        if (!flow.peerReset && !(flow.sentEof && flow.receivedEof))
            this.#send({
                type: 'rst',
                flowId: flow.id,
                code: error instanceof BrowserTunnelError ? error.code : BrowserTunnelErrorCode.Cancelled,
            });
        this.drain();
    }
}
