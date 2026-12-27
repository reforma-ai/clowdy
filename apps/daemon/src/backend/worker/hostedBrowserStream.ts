import { hostedBrowserRequestSchema } from '@clowdy/protocol';
import {
    decodeHostedBrowserStreamClientMessage,
    encodeHostedBrowserStreamFrame,
    encodeHostedBrowserStreamMessage,
    HOSTED_BROWSER_STREAM_MAX_MESSAGE_BYTES,
    HOSTED_BROWSER_STREAM_MAX_PACKET_BYTES,
    HOSTED_BROWSER_STREAM_VERSION,
} from '@clowdy/protocol/hostedBrowserStream';

import { assertMachineOwner, assertProjectAccess } from '../../actor';
import { readBrowserEnabled } from '../../db/appSettings';
import { requireProject } from '../../domain/projects';
import { CommandError, invalid, unavailable } from '../../errors';
import { tunnelFrame, tunnelFrames } from '../workspace/socket';

import type { ActorContext } from '../../actor';
import type { HostedBrowserStream } from '../../browser/hosted-stream';
import type { Services } from '../../commands/context';

const ACK_TIMEOUT_MS = 15_000;
const MAX_CONTROLS = 16;
const OUTPUT_LIMIT =
    HOSTED_BROWSER_STREAM_MAX_PACKET_BYTES + MAX_CONTROLS * (HOSTED_BROWSER_STREAM_MAX_MESSAGE_BYTES + 5);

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

/** Tunnel framing and WebSocket byte credit remain with the existing relay; this adds viewer/render credit. */
export function hostedBrowserStreamResponse(
    stream: Pick<HostedBrowserStream, 'next' | 'control' | 'close'>,
    sessionId: string,
    input: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    options: { acknowledgementTimeoutMs?: number } = {}
): Response {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let closed = false;
    let pending: { sequence: number; revision: number } | undefined;
    let displayedRevision: number | undefined;
    let lastSequence = 0;
    let lastControlId = 0;
    let controls = 0;
    let pointerAdmission = 0;
    let inputEpoch = 0;
    let controlLine = Promise.resolve();
    let acknowledge: (() => void) | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const stopInput = new AbortController();

    const close = (reason?: 'invalid' | 'timeout' | 'unavailable') => {
        if (closed) return;
        closed = true;
        clearTimeout(deadline);
        signal.removeEventListener('abort', onAbort);
        stopInput.abort();
        stream.close();
        acknowledge?.();
        pending = undefined;
        if (reason) {
            // Fixed codes only: never reflect page URLs, actions, protocol errors or raw browser output.
            try {
                controller.enqueue(
                    tunnelFrame(
                        encodeHostedBrowserStreamMessage({
                            type: 'end',
                            version: HOSTED_BROWSER_STREAM_VERSION,
                            reason,
                        })
                    )
                );
                controller.close();
            } catch {
                // The downstream consumer has already gone away.
            }
        } else {
            // Discard queued page bytes immediately on cancellation or loss of relay authority.
            controller.error(new Error('Hosted browser viewer disconnected'));
        }
    };
    const onAbort = () => close();
    const send = (message: string | Uint8Array) => {
        if (closed || signal.aborted) return false;
        const packet = tunnelFrame(message, HOSTED_BROWSER_STREAM_MAX_PACKET_BYTES);
        if ((controller.desiredSize ?? 0) < packet.length) {
            close('invalid');
            return false;
        }
        controller.enqueue(packet);
        return true;
    };
    const output = new ReadableStream<Uint8Array>(
        {
            start: c => {
                controller = c;
            },
            cancel: () => close(),
        },
        { highWaterMark: OUTPUT_LIMIT, size: chunk => chunk?.byteLength ?? 0 }
    );
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) close();

    // Do not await controls here: acknowledgements must still be read during navigation or slow input.
    void (async () => {
        try {
            // The worker closes upload after sending the response. Cancelling here would abort the relay before its end message.
            for await (const raw of tunnelFrames(input, HOSTED_BROWSER_STREAM_MAX_MESSAGE_BYTES, stopInput.signal, {
                preventCancel: true,
            })) {
                if (closed || signal.aborted) break;
                const message = decodeHostedBrowserStreamClientMessage(raw);
                if (!message) throw invalid('Invalid browser message');
                if (message.type === 'ack') {
                    if (!pending || message.sequence !== pending.sequence)
                        throw invalid('Invalid frame acknowledgement');
                    displayedRevision = pending.revision;
                    pending = undefined;
                    clearTimeout(deadline);
                    acknowledge?.();
                    continue;
                }
                if (message.action.sessionId !== sessionId || message.id <= lastControlId || controls >= MAX_CONTROLS)
                    throw invalid('Invalid browser control');
                const pointerCancel = message.action.action === 'pointer' && message.action.phase === 'cancel';
                const fenced = message.inputEpoch !== undefined;
                const staleCancel = pointerCancel && fenced && message.inputEpoch !== inputEpoch;
                if (pointerCancel && !staleCancel) {
                    pointerAdmission++;
                    if (fenced) inputEpoch++;
                }
                const admittedPointer = pointerAdmission;
                lastControlId = message.id;
                controls++;
                const runControl = async () => {
                    if (closed || signal.aborted) return;
                    let status: 'ok' | 'conflict' | 'invalid' | 'unavailable' = 'ok';
                    const staleEpoch = fenced && (staleCancel || (!pointerCancel && message.inputEpoch !== inputEpoch));
                    try {
                        if (staleEpoch) {
                            status = 'conflict';
                        } else if (
                            (message.action.action === 'pointer' || message.action.action === 'wheel') &&
                            !pointerCancel &&
                            admittedPointer !== pointerAdmission
                        ) {
                            status = 'conflict';
                        } else if (
                            ['click', 'scroll', 'type', 'key', 'wheel', 'pointer'].includes(message.action.action) &&
                            !(message.action.action === 'pointer' && message.action.phase === 'cancel') &&
                            message.revision !== displayedRevision
                        ) {
                            status = 'conflict';
                        } else {
                            // Capture owns CSS crop mapping and rejects a revision changed since display.
                            await stream.control(message.action, message.revision);
                        }
                    } catch (error) {
                        if (!(error instanceof CommandError)) {
                            close('unavailable');
                            return;
                        }
                        if (error.code !== 'conflict' && error.code !== 'invalid') {
                            close('unavailable');
                            return;
                        }
                        status = error.code;
                    } finally {
                        controls--;
                    }
                    // Refusal retires every already-sent successor from this window. Stale tails do not
                    // advance the fence again, so a fresh explicit action can use the returned epoch.
                    if (fenced && message.inputEpoch === inputEpoch && !pointerCancel && status !== 'ok') inputEpoch++;
                    send(
                        encodeHostedBrowserStreamMessage({
                            type: 'control-result',
                            version: HOSTED_BROWSER_STREAM_VERSION,
                            id: message.id,
                            status,
                            ...(fenced ? { inputEpoch } : {}),
                        })
                    );
                };
                if (message.action.action === 'pointer' && message.action.phase === 'cancel')
                    void runControl().catch(() => close('unavailable'));
                else controlLine = controlLine.then(runControl).catch(() => close('unavailable'));
            }
            if (!closed) close();
        } catch {
            close('invalid');
        }
    })();

    void (async () => {
        try {
            while (!closed && !signal.aborted) {
                const frame = await stream.next();
                if (closed || signal.aborted) break;
                if (frame.done) {
                    close('unavailable');
                    break;
                }
                if (frame.value.sequence <= lastSequence) {
                    close('invalid');
                    break;
                }
                lastSequence = frame.value.sequence;
                pending = { sequence: frame.value.sequence, revision: frame.value.revision };
                const acknowledged = new Promise<void>(resolve => {
                    acknowledge = resolve;
                });
                deadline = setTimeout(() => close('timeout'), options.acknowledgementTimeoutMs ?? ACK_TIMEOUT_MS);
                if (!send(encodeHostedBrowserStreamFrame(frame.value))) break;
                await acknowledged;
                acknowledge = undefined;
            }
        } catch {
            close('unavailable');
        }
    })();
    return new Response(output, { headers: { 'cache-control': 'no-store' } });
}
