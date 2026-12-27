import { hostedBrowserRequestSchema } from '@clowdy/protocol';
import {
    decodeHostedBrowserStreamClientMessage,
    encodeHostedBrowserStreamFrame,
    encodeHostedBrowserStreamMessage,
    HOSTED_BROWSER_STREAM_MAX_CONTROLS,
    HOSTED_BROWSER_STREAM_MAX_MESSAGE_BYTES,
    HOSTED_BROWSER_STREAM_MAX_PACKET_BYTES,
    HOSTED_BROWSER_STREAM_VERSION,
} from '@clowdy/protocol/hostedBrowserStream';

import { assertMachineOwner, assertProjectAccess } from '../../actor';
import { readBrowserEnabled } from '../../db/appSettings';
import { requireProject } from '../../domain/projects';
import { CommandError, invalid, unavailable } from '../../errors';
import { tunnelFrame, tunnelFrames } from '../workspace/socket';
import { FRAME_WINDOW_BYTES, FrameWindow } from './frameWindow';

import type { HostedBrowserStreamClientMessage } from '@clowdy/protocol/hostedBrowserStream';
import type { ActorContext } from '../../actor';
import type { HostedBrowserStream } from '../../browser/hosted-stream';
import type { Services } from '../../commands/context';

const ACK_TIMEOUT_MS = 15_000;
/** A page can paint 60 times a second, which costs the device and the link more than a viewer notices. */
const FRAME_INTERVAL_MS = 1000 / 30;
/** What the user asks of the page itself. It does not count on the input before it, so a refusal of that leaves it be. */
const PAGE_COMMANDS: ReadonlySet<string> = new Set(['open', 'back', 'forward', 'reload', 'viewport']);
const OUTPUT_LIMIT =
    FRAME_WINDOW_BYTES +
    HOSTED_BROWSER_STREAM_MAX_PACKET_BYTES +
    HOSTED_BROWSER_STREAM_MAX_CONTROLS * (HOSTED_BROWSER_STREAM_MAX_MESSAGE_BYTES + 5);

type Control = Extract<HostedBrowserStreamClientMessage, { type: 'control' }>;
type EndReason = 'invalid' | 'timeout' | 'unavailable';
type Stream = Pick<HostedBrowserStream, 'next' | 'control' | 'close' | 'ended'>;

/**
 * Entry point for the distinct, negotiated hosted-browser-stream operation. The relay owns generation, enrollment
 * and grant revocation and aborts `signal` on any loss. This adapter never creates another authority or browser.
 * `sessionId` names a tab already opened through the compatible owner-only HTTP endpoint.
 */
export async function openHostedBrowserStream(
    services: Pick<Services, 'store' | 'hostedBrowser'>,
    actor: ActorContext,
    projectId: string,
    sessionId: string,
    input: ReadableStream<Uint8Array>,
    signal: AbortSignal
): Promise<Response> {
    assertMachineOwner(actor, 'Only the machine owner can access this endpoint');
    assertProjectAccess(actor, projectId);
    requireProject(services.store, projectId);
    if (!readBrowserEnabled(services.store.db)) throw unavailable('The built-in browser is turned off in Settings');
    if (!services.hostedBrowser) throw unavailable('Browser preview is unavailable on this device');
    if (!hostedBrowserRequestSchema.safeParse({ action: 'frame', sessionId }).success)
        throw invalid('Invalid browser session');
    signal.throwIfAborted();
    const stream = await services.hostedBrowser.subscribe(actor, projectId, sessionId, signal);
    return hostedBrowserStreamResponse(stream, sessionId, input, signal);
}

/** Tunnel framing and WebSocket byte credit remain with the existing relay; this adds the viewer's own pace. */
export function hostedBrowserStreamResponse(
    stream: Stream,
    sessionId: string,
    input: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    options: { acknowledgementTimeoutMs?: number } = {}
): Response {
    const viewer = new HostedBrowserViewer(stream, sessionId, signal, options.acknowledgementTimeoutMs);
    void viewer.receive(input);
    void viewer.push();
    return new Response(viewer.output, { headers: { 'cache-control': 'no-store' } });
}

/** The device's end of one viewer connection: frames go out as fast as they are painted, and input comes in order. */
class HostedBrowserViewer {
    readonly output: ReadableStream<Uint8Array>;
    readonly #closing = new AbortController();
    readonly #window = new FrameWindow();
    #controller!: ReadableStreamDefaultController<Uint8Array>;
    #sequence = 0;
    #favicon?: string;
    #acknowledged?: () => void;
    #deadline?: ReturnType<typeof setTimeout>;
    #controlId = 0;
    #controls = 0;
    #inputEpoch = 0;
    /** Everything but a cancel runs after the earlier input. */
    #line: Promise<void> = Promise.resolve();

    constructor(
        private readonly stream: Stream,
        private readonly sessionId: string,
        private readonly signal: AbortSignal,
        private readonly acknowledgementTimeoutMs = ACK_TIMEOUT_MS
    ) {
        this.output = new ReadableStream<Uint8Array>(
            {
                start: controller => {
                    this.#controller = controller;
                },
                cancel: () => this.#close(),
            },
            { highWaterMark: OUTPUT_LIMIT, size: chunk => chunk?.byteLength ?? 0 }
        );
        signal.addEventListener('abort', this.#abort, { once: true });
        if (signal.aborted) this.#close();
        // A full window waits for the viewer, which may never answer.
        const ended = () => this.#close(signal.aborted ? undefined : 'unavailable');
        stream.ended.addEventListener('abort', ended, { once: true, signal: this.#closing.signal });
        if (stream.ended.aborted) ended();
    }

    get #closed(): boolean {
        return this.#closing.signal.aborted;
    }

    #abort = () => this.#close();

    #close(reason?: EndReason): void {
        if (this.#closed) return;
        clearTimeout(this.#deadline);
        this.signal.removeEventListener('abort', this.#abort);
        this.#closing.abort();
        this.stream.close();
        this.#acknowledged?.();
        if (!reason) {
            // Discard queued page bytes immediately on cancellation or loss of relay authority.
            this.#controller.error(new Error('Hosted browser viewer disconnected'));
            return;
        }
        // Fixed codes only: never reflect page URLs, actions, protocol errors or raw browser output.
        try {
            this.#controller.enqueue(
                tunnelFrame(
                    encodeHostedBrowserStreamMessage({ type: 'end', version: HOSTED_BROWSER_STREAM_VERSION, reason })
                )
            );
            this.#controller.close();
        } catch {
            // The downstream consumer has already gone away.
        }
    }

    #send(message: string | Uint8Array): void {
        if (this.#closed) return;
        const packet = tunnelFrame(message, HOSTED_BROWSER_STREAM_MAX_PACKET_BYTES);
        if ((this.#controller.desiredSize ?? 0) < packet.length) this.#close('invalid');
        else this.#controller.enqueue(packet);
    }

    async push(): Promise<void> {
        let sentAt = Number.NEGATIVE_INFINITY;
        try {
            while (!this.#closed) {
                if (!this.#window.open) {
                    await new Promise<void>(resolve => {
                        this.#acknowledged = resolve;
                    });
                    continue;
                }
                // A frame is taken when it can go out, so it is the newest one by then.
                const early = sentAt + FRAME_INTERVAL_MS - performance.now();
                if (early > 1) await Bun.sleep(early);
                const { done, value: frame } = await this.stream.next();
                if (this.#closed) return;
                if (done) return this.#close('unavailable');
                if (frame.sequence <= this.#sequence) return this.#close('invalid');
                this.#sequence = frame.sequence;
                const { favicon, ...page } = frame;
                const packet = encodeHostedBrowserStreamFrame(
                    favicon === this.#favicon ? page : { ...page, favicon: favicon ?? null }
                );
                this.#favicon = favicon;
                sentAt = performance.now();
                this.#window.sent(frame.sequence, packet.length);
                if (this.#window.size === 1) this.#awaitAcknowledgement();
                this.#send(packet);
            }
        } catch {
            this.#close('unavailable');
        }
    }

    #awaitAcknowledgement(): void {
        clearTimeout(this.#deadline);
        if (this.#window.size) this.#deadline = setTimeout(() => this.#close('timeout'), this.acknowledgementTimeoutMs);
    }

    async receive(input: ReadableStream<Uint8Array>): Promise<void> {
        try {
            // The worker closes upload after sending the response. Cancelling here would abort the relay before its end message.
            for await (const raw of tunnelFrames(input, HOSTED_BROWSER_STREAM_MAX_MESSAGE_BYTES, this.#closing.signal, {
                preventCancel: true,
            })) {
                if (this.#closed) return;
                const message = decodeHostedBrowserStreamClientMessage(raw);
                if (!message) throw invalid('Invalid browser message');
                // Controls are not awaited here: acknowledgements must still be read during navigation or slow input.
                if (message.type === 'control') this.#admit(message);
                else {
                    if (!this.#window.acknowledge(message.sequence)) throw invalid('Invalid frame acknowledgement');
                    this.#awaitAcknowledgement();
                    this.#acknowledged?.();
                }
            }
            this.#close();
        } catch {
            this.#close('invalid');
        }
    }

    #admit(control: Control): void {
        if (
            control.action.sessionId !== this.sessionId ||
            control.id <= this.#controlId ||
            this.#controls >= HOSTED_BROWSER_STREAM_MAX_CONTROLS
        )
            throw invalid('Invalid browser control');
        this.#controlId = control.id;
        this.#controls++;
        if (control.action.action === 'pointer' && control.action.phase === 'cancel') {
            // A cancel overtakes the input before it, which its new epoch refuses.
            const current = control.inputEpoch === this.#inputEpoch;
            if (current) this.#inputEpoch++;
            void this.#run(control, () => current);
            return;
        }
        const command = PAGE_COMMANDS.has(control.action.action);
        this.#line = this.#line.then(() =>
            this.#run(control, () => command || control.inputEpoch === this.#inputEpoch)
        );
    }

    /** Only the tab knows its page, so it is what refuses input for an earlier one. */
    async #run(control: Control, isCurrent: () => boolean): Promise<void> {
        if (this.#closed) return;
        let status: 'ok' | 'conflict' | 'invalid' = 'conflict';
        if (isCurrent()) {
            try {
                await this.stream.control(control.action, control.revision);
                status = 'ok';
            } catch (error) {
                if (!(error instanceof CommandError) || (error.code !== 'conflict' && error.code !== 'invalid'))
                    return this.#close('unavailable');
                status = error.code;
                // What was sent after a refused input counted on it.
                if (isCurrent()) this.#inputEpoch++;
            }
        }
        this.#controls--;
        this.#send(
            encodeHostedBrowserStreamMessage({
                type: 'control-result',
                version: HOSTED_BROWSER_STREAM_VERSION,
                id: control.id,
                status,
                inputEpoch: this.#inputEpoch,
            })
        );
    }
}
