import { z } from 'zod';

import { MAX_SSH_AGENT_MESSAGE_BYTES } from './sshAgent';

/**
 * The channel on which a device asks a desktop to sign with its SSH keys. The device opens a `connection` for each client of its stand-in agent
 * and sends that client's agent messages; the desktop answers each by its `seq`. No private key and no password has a message here.
 */
export const SSH_RELAY_VERSION = 1;
export const SSH_RELAY_SUBPROTOCOL = 'clowdy.ssh-agent.v1';
export const SSH_RELAY_OPERATION = 'ssh-agent-relay';
export const SSH_RELAY_PATH = '/v1/ssh-agent/relay';
export const SSH_RELAY_REST = 'ssh-agent/relay';

/** Largest JSON text frame in either direction: one agent message in base64 and what is around it. */
export const SSH_RELAY_MAX_FRAME_BYTES = Math.ceil(MAX_SSH_AGENT_MESSAGE_BYTES / 3) * 4 + 8 * 1024;
/** Desktops one device keeps a channel with. */
export const MAX_SSH_RELAY_DESKTOPS = 16;
/** Agent clients of one device that are served at a time. */
export const MAX_SSH_RELAY_CONNECTIONS = 64;
/** How long a desktop waits for the user. A server drops a login after two minutes by default. */
export const SSH_APPROVAL_TIMEOUT_MS = 60_000;

const relayId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const seq = z.number().int().nonnegative();
const data = z.base64().max(Math.ceil(MAX_SSH_AGENT_MESSAGE_BYTES / 3) * 4);

/** Where on the device a request comes from. It is the device's word, not a proof. */
export const sshRelayOriginSchema = z.strictObject({
    kind: z.enum(['chat', 'terminal', 'git']),
    /** The chat or terminal. */
    id: relayId.optional(),
    title: z.string().max(300).optional(),
});
export type SshRelayOrigin = z.infer<typeof sshRelayOriginSchema>;

export const sshRelayDeviceMessageSchema = z.discriminatedUnion('type', [
    z.strictObject({
        type: z.literal('open'),
        connection: relayId,
        origin: sshRelayOriginSchema,
        /** The `ssh` command that asks, when the device could tell it, and the server named in it. The device's word as well. */
        command: z.string().max(500).optional(),
        host: z.string().max(255).optional(),
    }),
    z.strictObject({ type: z.literal('message'), connection: relayId, seq, data }),
    z.strictObject({ type: z.literal('close'), connection: relayId }),
]);
export type SshRelayDeviceMessage = z.infer<typeof sshRelayDeviceMessageSchema>;

/** A public key a client lends. `blob` is the SSH key blob in base64. */
export const sshRelayAdvertisedKeySchema = z.strictObject({ blob: data, comment: z.string().max(200) });
export type SshRelayAdvertisedKey = z.infer<typeof sshRelayAdvertisedKeySchema>;
/** Keys one client can advertise. */
export const MAX_SSH_RELAY_ADVERTISED_KEYS = 32;

export const sshRelayDesktopMessageSchema = z.discriminatedUnion('type', [
    z.strictObject({
        type: z.literal('hello'),
        version: z.number().int().positive(),
        /** The same at each connection of this client. Only for a device of `SSH_RELAY_ADVERTISE_REVISION` or later, as is `advertise`. */
        clientId: relayId.optional(),
    }),
    /** The user is at this desktop now: of several, the last one is asked. */
    z.strictObject({ type: z.literal('active') }),
    z.strictObject({ type: z.literal('reply'), connection: relayId, seq, data }),
    /** All keys this client lends now, in place of those it named before. With none, the device forgets the client. */
    z.strictObject({
        type: z.literal('advertise'),
        clientId: relayId,
        keys: z.array(sshRelayAdvertisedKeySchema).max(MAX_SSH_RELAY_ADVERTISED_KEYS),
        /** A push can bring this client back, so its keys are offered while it is away too. */
        wakeable: z.boolean().optional(),
    }),
]);
export type SshRelayDesktopMessage = z.infer<typeof sshRelayDesktopMessageSchema>;
