/**
 * TCP flows of a browser over one link, the same code on Desktop and on the worker. Imports `node:stream`, so it is
 * a separate entry of the package that the renderer does not load.
 */
import { Duplex } from 'node:stream';

import {
    BROWSER_TUNNEL_FLOW_WINDOW,
    BROWSER_TUNNEL_FRAME_COST,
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
/** How long a fastest round trip counts, since a laptop that changes networks gets a slower path. */
const FASTEST_MS = 5_000;
/** What a flow may have on the way even when the others used the shared limit up: enough for a request. */
const RESERVE = 4 * 1024;

const cost = (data: Uint8Array) => data.byteLength + BROWSER_TUNNEL_FRAME_COST;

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
    /** What all flows together may have on the way to the peer, besides a small reserve of each. */
    sendLimit?: number;
    /** What the peer may have sent that nobody read yet, over all flows. */
    receiveLimit?: number;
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
    /** One sent packet whose round trip is measured: the credit that answers it, and how much of the pace was in use. */
    probe?: { at: number; missing: number; full: boolean; busy: boolean };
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
        // Nothing reads after the end, and the last bytes still count.
        this.on('end', () => this.owner.grant(this));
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
    /** Flows with data that have as much on the way as they may. */
    #held: Flow[] = [];
    #lastId = 0;
    /** What was sent that the peer has not taken. */
    #inFlight = 0;
    /** What was received that nobody here has read. */
    #unread = 0;
    /** What one flow may have on the way now, learned from how fast credit comes back. */
    #pace = FIRST_PACE;
    #pacedAt = 0;
    /** Fast until the first queue shows about where the link ends. */
    #growth = 2;
    /** The fastest round trip of this window and of the one before. */
    #fastest = Number.POSITIVE_INFINITY;
    #fastestBefore = Number.POSITIVE_INFINITY;
    #fastestSince = 0;
    /** The pace decided how fast data went during this window. */
    #busy = false;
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
                if (flow.receivedEof || cost(frame.data) > flow.allowed)
                    return this.#options.violation('Browser flow window exceeded');
                flow.allowed -= cost(frame.data);
                flow.owed += cost(frame.data);
                this.#unread += cost(frame.data);
                if (this.#unread > (this.#options.receiveLimit ?? Number.POSITIVE_INFINITY))
                    return this.#options.violation('Browser upload limit exceeded');
                flow.push(frame.data);
                return;
            case 'credit':
                if (flow.credit + frame.bytes > BROWSER_TUNNEL_FLOW_WINDOW)
                    return this.#options.violation('Browser flow credit exceeded');
                flow.credit += frame.bytes;
                this.#inFlight -= frame.bytes;
                this.#measure(flow, frame.bytes);
                if (flow.data) this.#queue(flow);
                this.#release();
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
                const flow = this.#waiting.shift()!;
                flow.queued = false;
                if (flow.destroyed) continue;
                if (flow.data) this.#sendData(flow, flow.data);
                else if (flow.sent) {
                    flow.sentEof = true;
                    this.#send({ type: 'eof', flowId: flow.id });
                    this.#finish(flow);
                }
            }
        } finally {
            this.#flushing = false;
        }
    }

    #sendData(flow: Flow, data: Uint8Array): void {
        const onWay = BROWSER_TUNNEL_FLOW_WINDOW - flow.credit;
        // A flow may use as much as it leaves to the others, so one the site does not read cannot take it all.
        const left = (this.#options.sendLimit ?? Number.POSITIVE_INFINITY) - this.#inFlight;
        const most = Math.min(this.#pace, Math.max(RESERVE, Math.floor((left + onWay) / 2)));
        const room = most - onWay - BROWSER_TUNNEL_FRAME_COST;
        // Credit comes back in the pieces that were sent, so a small one would come back and be sent again for good.
        const least = Math.min(BROWSER_TUNNEL_MAX_DATA_BYTES, Math.max(RESERVE - BROWSER_TUNNEL_FRAME_COST, most >> 3));
        if (onWay && room < Math.min(data.byteLength, least)) return void this.#held.push(flow);
        const part = data.subarray(0, Math.min(room, BROWSER_TUNNEL_MAX_DATA_BYTES));
        flow.credit -= cost(part);
        this.#inFlight += cost(part);
        const missing = onWay + cost(part);
        // The first packets of a flow find an empty link, which tells nothing about a full one.
        flow.probe ??= {
            at: performance.now(),
            missing,
            full: missing + BROWSER_TUNNEL_FRAME_COST + least > this.#pace,
            busy: this.#inFlight * 2 > this.#pace,
        };
        this.#send({ type: 'data', flowId: flow.id, data: part });
        if (part.byteLength === data.byteLength) return this.#finish(flow);
        flow.data = data.subarray(part.byteLength);
        this.#queue(flow);
    }

    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        const flows = [...this.#flows.values()];
        this.#flows.clear();
        this.#waiting = [];
        this.#held = [];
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

    /** Room came back, and with a shared limit that can be room for any flow. */
    #release(): void {
        for (const flow of this.#held.splice(0)) if (flow.data) this.#queue(flow);
        this.drain();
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
        if (now - this.#fastestSince > FASTEST_MS) {
            this.#fastestBefore = this.#fastest;
            this.#fastest = Number.POSITIVE_INFINITY;
            this.#fastestSince = now;
            // A lasting queue would pass for the path itself, so let it run dry once per window.
            if (this.#busy && this.#growth < 2 && this.#pace > MIN_PACE) {
                this.#pace = Math.max(MIN_PACE, this.#pace >> 1);
                this.#pacedAt = now;
            }
            this.#busy = false;
        }
        this.#fastest = Math.min(this.#fastest, took);
        // A packet from before the last change says nothing about it.
        if (probe.at < this.#pacedAt) return;
        const queues = took > Math.min(this.#fastest, this.#fastestBefore) * 1.25 + QUEUE_MS;
        // A pace that nobody uses is not to blame for a slow answer, and proves nothing with a fast one.
        if (queues ? !probe.busy : !probe.full) return;
        this.#busy = true;
        if (queues) this.#growth = 1.25;
        this.#pace = queues
            ? Math.max(MIN_PACE, Math.round(this.#pace * 0.8))
            : Math.min(BROWSER_TUNNEL_FLOW_WINDOW, Math.round(this.#pace * this.#growth));
        this.#pacedAt = now;
    }

    #grant(flow: Flow): void {
        if (!flow.owed || flow.destroyed) return;
        const bytes = flow.owed;
        this.#unread -= bytes;
        flow.owed = 0;
        flow.allowed += bytes;
        this.#send({ type: 'credit', flowId: flow.id, bytes });
    }

    #drop(flow: Flow, error: Error | null): void {
        if (this.#flows.get(flow.id) !== flow) return;
        this.#flows.delete(flow.id);
        this.#inFlight -= BROWSER_TUNNEL_FLOW_WINDOW - flow.credit;
        this.#unread -= flow.owed;
        if (!flow.peerReset && !(flow.sentEof && flow.receivedEof))
            this.#send({
                type: 'rst',
                flowId: flow.id,
                code: error instanceof BrowserTunnelError ? error.code : BrowserTunnelErrorCode.Cancelled,
            });
        this.#release();
    }
}
