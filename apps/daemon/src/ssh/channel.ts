import {
    SSH_RELAY_MAX_FRAME_BYTES,
    SSH_RELAY_VERSION,
    type SshRelayDesktopMessage,
    type SshRelayDeviceMessage,
    sshRelayDesktopMessageSchema,
} from '@clowdy/protocol';

import { tunnelFrame, tunnelFrames } from '../backend/workspace/socket';
import { failure } from '../http/responses';

import type { ActorContext } from '../actor';

const OUTPUT_HIGH_WATER_BYTES = 1024 * 1024;

/** One desktop that lends its SSH keys, for as long as its channel is open. */
export interface SshDesktop {
    readonly signal: AbortSignal;
    send(message: SshRelayDeviceMessage): void;
    close(): void;
}

export interface SshDesktopHandlers {
    onMessage(message: SshRelayDesktopMessage): void;
    onClose(): void;
}

/** Takes a desktop in, or refuses it when there are too many. */
export type SshDesktopBinder = (desktop: SshDesktop) => SshDesktopHandlers | undefined;

/** The device's end of an `ssh-agent-relay` socket. The channel closes on anything it does not expect. */
export function openSshRelay(
    actor: ActorContext,
    input: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    bind?: SshDesktopBinder
): Response {
    if (!actor.owner)
        return failure('unauthorized', 'Only the machine owner can share SSH keys', undefined, undefined, 403);
    if (!bind) return failure('unavailable', 'This device cannot use shared SSH keys', undefined, undefined, 501);

    const abort = new AbortController();
    let output!: ReadableStreamDefaultController<Uint8Array>;
    let handlers: SshDesktopHandlers | undefined;
    const close = () => {
        if (abort.signal.aborted) return;
        signal.removeEventListener('abort', close);
        abort.abort();
        try {
            output.close();
        } catch {
            // Canceled by the reader already.
        }
        handlers?.onClose();
    };
    const body = new ReadableStream<Uint8Array>(
        {
            start: controller => {
                output = controller;
            },
            cancel: close,
        },
        new ByteLengthQueuingStrategy({ highWaterMark: OUTPUT_HIGH_WATER_BYTES })
    );
    const desktop: SshDesktop = {
        signal: abort.signal,
        send: message => {
            if (abort.signal.aborted) return;
            const frame = tunnelFrame(JSON.stringify(message), SSH_RELAY_MAX_FRAME_BYTES);
            if ((output.desiredSize ?? 0) < frame.length) return close();
            output.enqueue(frame);
        },
        close,
    };

    handlers = signal.aborted ? undefined : bind(desktop);
    if (!handlers)
        return failure('conflict', 'Too many computers share SSH keys with this device', undefined, undefined, 409);
    signal.addEventListener('abort', close, { once: true });

    void (async () => {
        let greeted = false;
        try {
            for await (const raw of tunnelFrames(input, SSH_RELAY_MAX_FRAME_BYTES, abort.signal, {
                preventCancel: true,
            })) {
                if (typeof raw !== 'string') break;
                const message = sshRelayDesktopMessageSchema.parse(JSON.parse(raw));
                if (message.type === 'hello' ? message.version !== SSH_RELAY_VERSION : !greeted) break;
                greeted = true;
                handlers.onMessage(message);
            }
        } catch {
            // Closed below, as after the end of the stream.
        }
        close();
    })();

    return new Response(body);
}
