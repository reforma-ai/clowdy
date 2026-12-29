/**
 * The ssh-agent wire format (draft-ietf-sshm-ssh-agent), as far as both ends of the SSH key relay need it: framing, strings and the list of keys.
 * A message here is one frame's contents, its type byte first, without the length in front.
 */
export const SSH_AGENT = {
    failure: 5,
    success: 6,
    requestIdentities: 11,
    identitiesAnswer: 12,
    signRequest: 13,
    signResponse: 14,
    extension: 27,
} as const;

/** OpenSSH refuses larger agent messages. */
export const MAX_SSH_AGENT_MESSAGE_BYTES = 256 * 1024;
export const SSH_SESSION_BIND = 'session-bind@openssh.com';

export const SSH_AGENT_FAILURE = Uint8Array.of(SSH_AGENT.failure);
export const SSH_AGENT_SUCCESS = Uint8Array.of(SSH_AGENT.success);

export interface SshAgentKey {
    blob: Uint8Array;
    comment: string;
}

const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** Reads SSH's length-prefixed values in order. Throws on a value that is cut short. */
export class SshReader {
    #at = 0;

    constructor(readonly bytes: Uint8Array) {}

    get left(): number {
        return this.bytes.length - this.#at;
    }

    byte(): number {
        if (this.left < 1) throw new Error('Truncated SSH data');
        return this.bytes[this.#at++]!;
    }

    uint32(): number {
        if (this.left < 4) throw new Error('Truncated SSH data');
        const value = viewOf(this.bytes).getUint32(this.#at);
        this.#at += 4;
        return value;
    }

    string(): Uint8Array {
        const length = this.uint32();
        if (this.left < length) throw new Error('Truncated SSH data');
        const value = this.bytes.subarray(this.#at, this.#at + length);
        this.#at += length;
        return value;
    }

    text(): string {
        // Everything that was signed is read as it is, a byte order mark too.
        return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(this.string());
    }
}

/** Joins bytes, numbers (one byte) and strings with a length in front (`sshString`). */
export function sshBytes(...parts: (Uint8Array | number)[]): Uint8Array {
    const chunks = parts.map(part => (typeof part === 'number' ? Uint8Array.of(part) : part));
    const joined = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
    let at = 0;
    for (const chunk of chunks) {
        joined.set(chunk, at);
        at += chunk.length;
    }
    return joined;
}

export function sshUint32(value: number): Uint8Array {
    const bytes = new Uint8Array(4);
    viewOf(bytes).setUint32(0, value);
    return bytes;
}

export function sshString(value: Uint8Array | string): Uint8Array {
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
    return sshBytes(sshUint32(bytes.length), bytes);
}

/** A message as it goes over an agent's socket. */
export const sshAgentFrame = (message: Uint8Array): Uint8Array => sshString(message);

/** Cuts the bytes of an agent's socket into messages. Throws when a message is empty or too large: nothing after it can be trusted. */
export class SshAgentFrames {
    #buffered: Uint8Array = new Uint8Array(0);

    push(chunk: Uint8Array): Uint8Array[] {
        this.#buffered = this.#buffered.length ? sshBytes(this.#buffered, chunk) : Uint8Array.from(chunk);
        const messages: Uint8Array[] = [];
        while (this.#buffered.length >= 4) {
            const length = viewOf(this.#buffered).getUint32(0);
            if (length === 0 || length > MAX_SSH_AGENT_MESSAGE_BYTES) throw new Error('Invalid SSH agent message');
            if (this.#buffered.length < length + 4) break;
            messages.push(this.#buffered.slice(4, length + 4));
            this.#buffered = this.#buffered.slice(length + 4);
        }
        return messages;
    }
}

export function encodeSshAgentKeys(keys: readonly SshAgentKey[]): Uint8Array {
    return sshBytes(
        SSH_AGENT.identitiesAnswer,
        sshUint32(keys.length),
        ...keys.flatMap(key => [sshString(key.blob), sshString(key.comment)])
    );
}

/** The keys of an identities answer; none for any other answer or one that does not parse. */
export function decodeSshAgentKeys(message: Uint8Array): SshAgentKey[] {
    try {
        const reader = new SshReader(message);
        if (reader.byte() !== SSH_AGENT.identitiesAnswer) return [];
        const count = reader.uint32();
        const keys: SshAgentKey[] = [];
        for (let i = 0; i < count; i++) {
            const blob = Uint8Array.from(reader.string());
            keys.push({ blob, comment: new TextDecoder().decode(reader.string()) });
        }
        return keys;
    } catch {
        return [];
    }
}

export function sameSshKey(a: Uint8Array, b: Uint8Array): boolean {
    return a.length === b.length && a.every((byte, index) => byte === b[index]);
}
