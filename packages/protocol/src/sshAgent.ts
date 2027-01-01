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

const P256_KEY_TYPE = 'ecdsa-sha2-nistp256';
const P256_BYTES = 32;

/** An SSH number that is never negative: no leading zeros, except one that keeps the top bit clear. It has no length in front. */
export function sshMpint(bytes: Uint8Array): Uint8Array {
    const start = bytes.findIndex(byte => byte !== 0);
    if (start < 0) return new Uint8Array(0);
    const value = bytes.slice(start);
    return value[0]! & 0x80 ? sshBytes(0, value) : value;
}

/** The SSH key blob of an uncompressed P-256 point (`0x04`, x, y). */
export function encodeEcdsaP256PublicKeyBlob(point65: Uint8Array): Uint8Array {
    if (point65.length !== 1 + 2 * P256_BYTES || point65[0] !== 4) throw new Error('Invalid P-256 public key');
    return sshBytes(sshString(P256_KEY_TYPE), sshString('nistp256'), sshString(point65));
}

function base64(bytes: Uint8Array): string {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
}

/** The line for `authorized_keys`. The comment stays on that line whatever it holds. */
export function encodeOpenSshPublicKey(blob: Uint8Array, comment = ''): string {
    const type = new SshReader(blob).text();
    if (!/^[\w@.-]+$/.test(type)) throw new Error('Invalid SSH public key');
    const label = comment
        .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return `${type} ${base64(blob)}${label && ` ${label}`}`;
}

/** The two numbers of an ECDSA signature in DER, as `SEQUENCE { INTEGER r, INTEGER s }`, without leading zeros. Throws on any other encoding. */
export function derEcdsaToRawRS(der: Uint8Array): { r: Uint8Array; s: Uint8Array } {
    const invalid = () => new Error('Invalid ECDSA signature');
    let at = 0;
    const length = (tag: number): number => {
        if (der[at++] !== tag) throw invalid();
        let value = der[at++];
        // One byte of length covers P-256 and P-384. P-521 needs the long form for its sequence.
        if (value === 0x81) {
            value = der[at++];
            if (value !== undefined && value < 0x80) throw invalid();
        } else if (value !== undefined && value >= 0x80) throw invalid();
        if (value === undefined || value > der.length - at) throw invalid();
        return value;
    };
    const integer = (): Uint8Array => {
        const size = length(0x02);
        const value = der.slice(at, at + size);
        at += size;
        const [first, second] = value;
        if (first === undefined || first & 0x80) throw invalid();
        if (first !== 0) return value;
        // Zero itself is no part of a signature, and a zero in front is only there for the sign.
        if (second === undefined || !(second & 0x80)) throw invalid();
        return value.slice(1);
    };
    if (length(0x30) !== der.length - at) throw invalid();
    const r = integer();
    const s = integer();
    if (at !== der.length) throw invalid();
    return { r, s };
}

/** The SSH signature blob of an ECDSA P-256 signature. */
export function encodeEcdsaP256Signature(r: Uint8Array, s: Uint8Array): Uint8Array {
    const [first, second] = [sshMpint(r), sshMpint(s)];
    for (const value of [first, second])
        if (value.length === 0 || value.length > P256_BYTES + 1 || (value.length > P256_BYTES && value[0] !== 0))
            throw new Error('Invalid P-256 signature');
    return sshBytes(sshString(P256_KEY_TYPE), sshString(sshBytes(sshString(first), sshString(second))));
}

/** The agent's answer that carries a signature. */
export function encodeSshSignResponse(signatureBlob: Uint8Array): Uint8Array {
    return sshBytes(SSH_AGENT.signResponse, sshString(signatureBlob));
}

/** The name people know a key type by, from the name in the key. */
export function sshKeyType(blob: Uint8Array): string {
    let name = '';
    try {
        name = new SshReader(blob).text();
    } catch {
        // Named below.
    }
    if (name.includes('ed25519')) return name.startsWith('sk-') ? 'ED25519-SK' : 'ED25519';
    if (name.includes('ecdsa')) return name.startsWith('sk-') ? 'ECDSA-SK' : 'ECDSA';
    return name.includes('rsa') ? 'RSA' : name || 'SSH';
}

export interface SshSessionBind {
    /** The server's key. */
    host: Uint8Array;
    session: Uint8Array;
    /** The server's, over the session. Nobody has checked it yet. */
    signature: Uint8Array;
    /** The client handed the agent on to that server: what comes after may be the server's. */
    forwarded: boolean;
}

/** What a client says about the server it reached; nothing for any other message. */
export function parseSshSessionBind(message: Uint8Array): SshSessionBind | undefined {
    try {
        const reader = new SshReader(message);
        if (reader.byte() !== SSH_AGENT.extension || reader.text() !== SSH_SESSION_BIND) return undefined;
        const [host, session, signature] = [reader.string(), reader.string(), reader.string()].map(part =>
            Uint8Array.from(part)
        ) as [Uint8Array, Uint8Array, Uint8Array];
        return { host, session, signature, forwarded: reader.byte() !== 0 };
    } catch {
        return undefined;
    }
}

const USERAUTH_REQUEST = 50;
const HOST_BOUND = 'publickey-hostbound-v00@openssh.com';
const SSHSIG = new TextEncoder().encode('SSHSIG');
/** Longest account or namespace that is shown and remembered. */
const MAX_NAME = 255;

export type ParsedSshSignRequest = {
    key: Uint8Array;
} & (
    | {
          kind: 'login';
          user: string;
          /** The server's key, as the signed data names it. Older servers have none there. */
          host?: Uint8Array;
          /** The signed data names the server that `boundHostOf` knows for this very session. */
          verified: boolean;
      }
    | { kind: 'signature'; namespace: string }
);

/**
 * What a sign request is for. Nothing when it is neither a login nor an SSH signature: it is then refused, as nobody could say what it does.
 * `boundHostOf` gives the server of a session, only from a binding whose signature was checked.
 */
export function parseSshSignRequest(
    message: Uint8Array,
    boundHostOf: (session: Uint8Array) => Uint8Array | undefined
): ParsedSshSignRequest | undefined {
    try {
        const request = new SshReader(message);
        if (request.byte() !== SSH_AGENT.signRequest) return undefined;
        const key = Uint8Array.from(request.string());
        const data = request.string();
        if (sameSshKey(data.subarray(0, SSHSIG.length), SSHSIG)) {
            const reader = new SshReader(data.subarray(SSHSIG.length));
            const namespace = reader.text();
            reader.string();
            reader.string();
            reader.string();
            return namespace && namespace.length <= MAX_NAME && reader.left === 0
                ? { key, kind: 'signature', namespace }
                : undefined;
        }
        const reader = new SshReader(data);
        const session = reader.string();
        if (reader.byte() !== USERAUTH_REQUEST) return undefined;
        const user = reader.text();
        if (!user || user.length > MAX_NAME) return undefined;
        if (reader.text() !== 'ssh-connection') return undefined;
        const method = reader.text();
        if (method !== 'publickey' && method !== HOST_BOUND) return undefined;
        if (reader.byte() !== 1) return undefined;
        reader.string();
        if (!sameSshKey(reader.string(), key)) return undefined;
        const signedHost = method === HOST_BOUND ? Uint8Array.from(reader.string()) : undefined;
        if (reader.left !== 0) return undefined;
        const boundHost = boundHostOf(session);
        // Named one server and bound to another: no client of its own accord does that.
        if (signedHost && boundHost && !sameSshKey(signedHost, boundHost)) return undefined;
        const verified = signedHost !== undefined && boundHost !== undefined;
        return { key, kind: 'login', user, ...(signedHost && { host: signedHost }), verified };
    } catch {
        return undefined;
    }
}
