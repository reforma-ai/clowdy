import { BROWSER_TUNNEL_MAX_FRAME_BYTES, BrowserTunnelErrorCode } from '@clowdy/protocol';
import { BrowserTunnelError, BrowserTunnelMux } from '@clowdy/protocol/browserTunnelMux';

import { tunnelFrame, tunnelFrames } from '../workspace/socket';
import { BrowserEgress, type BrowserEgressOptions } from './browserEgress';

import type { Duplex } from 'node:stream';
import type { WorkerStore } from './store';

/** What waits for the relay here waits in turn. After it leaves, it waits in line, so little may leave early. */
const OUTPUT_BUFFER = 64 * 1024;
/** Short frames the link did not ask for. Only a peer that sends and never reads can get there. */
const MAX_UNREAD_OUTPUT = 1024 * 1024;
/** For a destination that got the whole request and does not read it. */
const LINGER_MS = 15_000;

export type BrowserTunnelPolicyOptions = BrowserEgressOptions & { maxFlows?: number; lingerMs?: number };

/** Serves the flows of one browser on another computer over an authorized WebSocket. */
export function openBrowserTunnel(
    workerStore: WorkerStore,
    input: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    options: BrowserTunnelPolicyOptions = {}
): Response {
    const egress = new BrowserEgress(workerStore, options);
    let output!: ReadableStreamDefaultController<Uint8Array>;
    let closed = false;
    const close = () => {
        if (closed) return;
        closed = true;
        mux.close();
        output.close();
    };

    async function serve(flow: Duplex, host: string, port: number): Promise<void> {
        const ended = new AbortController();
        flow.once('close', () => ended.abort());
        try {
            const socket = await egress.dial(host, port, ended.signal);
            if (flow.destroyed) return void socket.destroy();
            socket.setNoDelay(true);
            socket.once('error', () => flow.destroy(new BrowserTunnelError(BrowserTunnelErrorCode.PeerReset)));
            let linger: ReturnType<typeof setTimeout> | undefined;
            socket.once('close', () => {
                clearTimeout(linger);
                if (!flow.writableEnded) flow.destroy(new BrowserTunnelError(BrowserTunnelErrorCode.PeerReset));
            });
            flow.once('close', () => {
                if (flow.errored || !flow.readableEnded) socket.destroy();
                else if (!socket.destroyed) linger = setTimeout(() => socket.destroy(), options.lingerMs ?? LINGER_MS);
            });
            socket.pipe(flow);
            flow.pipe(socket);
        } catch (error) {
            flow.destroy(
                error instanceof BrowserTunnelError ? error : new BrowserTunnelError(BrowserTunnelErrorCode.Unreachable)
            );
        }
    }

    const mux = new BrowserTunnelMux(
        {
            send: frame => {
                output.enqueue(tunnelFrame(frame));
                if ((output.desiredSize ?? 0) < -MAX_UNREAD_OUTPUT) close();
            },
            ready: () => (output.desiredSize ?? 0) > 0,
        },
        { accept: (flow, host, port) => void serve(flow, host, port), violation: close, maxFlows: options.maxFlows }
    );
    const stream = new ReadableStream<Uint8Array>(
        {
            start: controller => {
                output = controller;
            },
            pull: () => mux.drain(),
            cancel: () => {
                closed = true;
                mux.close();
            },
        },
        { highWaterMark: OUTPUT_BUFFER, size: chunk => chunk?.length ?? 0 }
    );
    signal.addEventListener('abort', close, { once: true });

    void (async () => {
        try {
            for await (const raw of tunnelFrames(input, BROWSER_TUNNEL_MAX_FRAME_BYTES, signal)) {
                // A closed tunnel still reads: the relay stops the upload when it sees the response end.
                if (closed) continue;
                if (typeof raw === 'string') close();
                else mux.receive(raw);
            }
        } catch {
            // The upload ended or was not framed.
        } finally {
            signal.removeEventListener('abort', close);
            close();
        }
    })();
    return new Response(stream);
}
