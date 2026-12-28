import { createHash, createPublicKey, type KeyObject, verify } from 'node:crypto';
import { SSH_AGENT, SSH_SESSION_BIND, SshReader, sameSshKey } from '@clowdy/protocol';

const USERAUTH_REQUEST = 50;
const HOST_BOUND = 'publickey-hostbound-v00@openssh.com';
const SSHSIG = 'SSHSIG';
/** Longest account or namespace that is shown and remembered. */
const MAX_NAME = 255;

export function sshFingerprint(blob: Uint8Array): string {
    return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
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

const base64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const unpadded = (bytes: Uint8Array) => bytes.subarray(bytes.findIndex(byte => byte !== 0));

/** A plain public key as Node takes it. Certificates and hardware host keys are not read, and their servers stay unverified. */
function publicKeyOf(blob: Uint8Array): { key: KeyObject; type: string } | undefined {
    const reader = new SshReader(blob);
    const type = reader.text();
    if (type === 'ssh-ed25519') {
        const key = createPublicKey({
            key: { kty: 'OKP', crv: 'Ed25519', x: base64url(reader.string()) },
            format: 'jwk',
        });
        return { key, type };
    }
    if (type === 'ssh-rsa') {
        const e = base64url(unpadded(reader.string()));
        const n = base64url(unpadded(reader.string()));
        return { key: createPublicKey({ key: { kty: 'RSA', e, n }, format: 'jwk' }), type };
    }
    const curve = /^ecdsa-sha2-nistp(256|384|521)$/.exec(type)?.[1];
    if (!curve) return undefined;
    reader.string();
    const point = reader.string();
    const size = (point.length - 1) / 2;
    if (point[0] !== 4) return undefined;
    return {
        key: createPublicKey({
            key: {
                kty: 'EC',
                crv: `P-${curve}`,
                x: base64url(point.subarray(1, 1 + size)),
                y: base64url(point.subarray(1 + size)),
            },
            format: 'jwk',
        }),
        type,
    };
}

/** Whether `signature` over `data` was made by the holder of `blob`. False for what cannot be read or is signed with SHA-1. */
export function verifySshSignature(blob: Uint8Array, data: Uint8Array, signature: Uint8Array): boolean {
    try {
        const found = publicKeyOf(blob);
        if (!found) return false;
        const reader = new SshReader(signature);
        const algorithm = reader.text();
        const value = reader.string();
        if (found.type === 'ssh-ed25519') return algorithm === found.type && verify(null, data, found.key, value);
        if (found.type === 'ssh-rsa') {
            const hash = { 'rsa-sha2-256': 'sha256', 'rsa-sha2-512': 'sha512' }[algorithm];
            return hash !== undefined && verify(hash, data, found.key, value);
        }
        if (algorithm !== found.type) return false;
        const bits = Number(algorithm.slice(-3));
        const size = Math.ceil(bits / 8);
        const parts = new SshReader(value);
        const [r, s] = [unpadded(parts.string()), unpadded(parts.string())];
        if (r.length > size || s.length > size) return false;
        const joined = Buffer.alloc(size * 2);
        joined.set(r, size - r.length);
        joined.set(s, size * 2 - s.length);
        const hash = bits === 256 ? 'sha256' : bits === 384 ? 'sha384' : 'sha512';
        return verify(hash, data, { key: found.key, dsaEncoding: 'ieee-p1363' }, joined);
    } catch {
        return false;
    }
}

/**
 * The servers a client of the agent says it talks to, each with the server's signature. A binding alone proves little: a device can have a real one of a server and send it for a
 * login on another. It counts together with the server's name inside the signed data (`readSshSignRequest`). One for each connection to the agent.
 */
export class SshBindings {
    readonly #hosts = new Map<string, Uint8Array>();
    readonly #messages: Uint8Array[] = [];
    #forwarded = false;

    /** A client handed the agent on to another server: what comes after may be that server's, so nothing on this connection is signed. */
    get forwarded(): boolean {
        return this.#forwarded;
    }

    /** The bindings as they came, for the agent that signs. */
    get messages(): readonly Uint8Array[] {
        return this.#messages;
    }

    /** Takes an extension request in. True when it is a binding whose signature is the server's. */
    add(message: Uint8Array): boolean {
        try {
            const reader = new SshReader(message);
            if (reader.byte() !== SSH_AGENT.extension || reader.text() !== SSH_SESSION_BIND) return false;
            const [host, session, signature] = [reader.string(), reader.string(), reader.string()];
            if (reader.byte() !== 0) this.#forwarded = true;
            if (!verifySshSignature(host, session, signature)) return false;
            const id = Buffer.from(session).toString('hex');
            const known = this.#hosts.get(id);
            if (known) return sameSshKey(known, host);
            if (this.#hosts.size >= 16) return false;
            this.#hosts.set(id, Uint8Array.from(host));
            this.#messages.push(message);
            return true;
        } catch {
            return false;
        }
    }

    hostOf(session: Uint8Array): Uint8Array | undefined {
        return this.#hosts.get(Buffer.from(session).toString('hex'));
    }
}

export type SshSignRequest = {
    key: Uint8Array;
} & (
    | {
          kind: 'login';
          user: string;
          /**
           * The server's key, as the signed data names it: older servers (OpenSSH before 8.9, GitLab.com, Bitbucket) have none there. `verified` when that server also signed this
           * very session, so the answer opens nothing on another one. Else which server it is, is the device's word.
           */
          host?: Uint8Array;
          verified: boolean;
      }
    | { kind: 'signature'; namespace: string }
);

/** What a sign request is for. Nothing when it is neither a login nor an SSH signature: it is then refused, as nobody could say what it does. */
export function readSshSignRequest(message: Uint8Array, bindings: SshBindings): SshSignRequest | undefined {
    try {
        const request = new SshReader(message);
        if (request.byte() !== SSH_AGENT.signRequest) return undefined;
        const key = Uint8Array.from(request.string());
        const data = request.string();
        if (Buffer.from(data.subarray(0, SSHSIG.length)).toString('latin1') === SSHSIG) {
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
        const boundHost = bindings.hostOf(session);
        // Named one server and bound to another: no client of its own accord does that.
        if (signedHost && boundHost && !sameSshKey(signedHost, boundHost)) return undefined;
        const verified = signedHost !== undefined && boundHost !== undefined;
        return { key, kind: 'login', user, ...(signedHost && { host: signedHost }), verified };
    } catch {
        return undefined;
    }
}
