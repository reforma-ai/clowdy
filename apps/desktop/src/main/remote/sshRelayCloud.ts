import {
    SSH_RELAY_MAX_FRAME_BYTES,
    SSH_RELAY_REST,
    SSH_RELAY_SUBPROTOCOL,
    SSH_RELAY_VERSION,
    type SshRelayDesktopMessage,
    type SshRelayDeviceMessage,
    sshRelayDeviceMessageSchema,
} from '@clowdy/protocol';
import { WebSocket } from 'ws';

import {
    type CloudSocketOptions,
    DEFAULT_HEARTBEAT_INTERVAL_MS,
    DEFAULT_HEARTBEAT_TIMEOUT_MS,
    openCloudSocket,
    startCloudHeartbeat,
} from './cloudSocket';

const MAX_BUFFERED_BYTES = SSH_RELAY_MAX_FRAME_BYTES * 4;

export interface CloudSshRelayHandlers {
    onMessage(message: SshRelayDeviceMessage): void;
    /** Called once, however the channel ends. */
    onClose(): void;
}

export interface CloudSshRelay {
    send(message: SshRelayDesktopMessage): void;
    close(): void;
}

/** This desktop's end of an `ssh-agent-relay` socket. It closes on anything it does not expect, and does not reconnect by itself. */
export function openCloudSshRelay(
    {
        handlers,
        ...options
    }: Pick<CloudSocketOptions, 'url' | 'token' | 'machineId' | 'ca'> & {
        handlers: CloudSshRelayHandlers;
    },
    lifetime: AbortSignal
): Promise<CloudSshRelay> {
    return openCloudSocket(
        {
            ...options,
            rest: SSH_RELAY_REST,
            subprotocol: SSH_RELAY_SUBPROTOCOL,
            maxPayload: SSH_RELAY_MAX_FRAME_BYTES,
        },
        lifetime,
        ws => {
            const heartbeat = startCloudHeartbeat(ws, DEFAULT_HEARTBEAT_INTERVAL_MS, DEFAULT_HEARTBEAT_TIMEOUT_MS);
            let closed = false;
            const close = () => {
                if (closed) return;
                closed = true;
                heartbeat.stop();
                lifetime.removeEventListener('abort', close);
                if (ws.readyState === WebSocket.OPEN) ws.close(1000);
                handlers.onClose();
            };
            const send = (message: SshRelayDesktopMessage) => {
                if (closed || ws.readyState !== WebSocket.OPEN) return;
                if (ws.bufferedAmount > MAX_BUFFERED_BYTES) return close();
                ws.send(JSON.stringify(message));
            };
            ws.on('message', (data, isBinary) => {
                heartbeat.activity();
                if (closed) return;
                let message: SshRelayDeviceMessage;
                try {
                    if (isBinary) return close();
                    message = sshRelayDeviceMessageSchema.parse(JSON.parse(String(data)));
                } catch {
                    return close();
                }
                handlers.onMessage(message);
            });
            ws.on('close', close);
            ws.on('error', close);
            lifetime.addEventListener('abort', close, { once: true });
            send({ type: 'hello', version: SSH_RELAY_VERSION });
            return { send, close };
        }
    );
}
