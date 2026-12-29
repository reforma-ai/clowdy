import { generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';
import { SSH_AGENT, SSH_SESSION_BIND, sshBytes, sshString, sshUint32 } from '@clowdy/protocol';

export interface TestKey {
    blob: Uint8Array;
    sign: (data: Uint8Array) => Uint8Array;
}

const bytes = (value: string | undefined) => Buffer.from(value ?? '', 'base64url');
/** An SSH number: a leading zero keeps it positive. */
const mpint = (value: Uint8Array) => sshString(value[0]! & 0x80 ? sshBytes(Uint8Array.of(0), value) : value);

/** A throwaway key, in the forms SSH has for it. */
export function testKey(type: 'ed25519' | 'rsa' | 256 | 384 | 521 = 'ed25519'): TestKey {
    if (type === 'ed25519') {
        const { publicKey, privateKey } = generateKeyPairSync('ed25519');
        const name = 'ssh-ed25519';
        return {
            blob: sshBytes(sshString(name), sshString(bytes(publicKey.export({ format: 'jwk' }).x))),
            sign: data => sshBytes(sshString(name), sshString(sign(null, data, privateKey))),
        };
    }
    if (type === 'rsa') {
        const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
        const { e, n } = publicKey.export({ format: 'jwk' });
        return {
            blob: sshBytes(sshString('ssh-rsa'), mpint(bytes(e)), mpint(bytes(n))),
            sign: data => sshBytes(sshString('rsa-sha2-512'), sshString(sign('sha512', data, privateKey))),
        };
    }
    const { publicKey, privateKey }: { publicKey: KeyObject; privateKey: KeyObject } = generateKeyPairSync('ec', {
        namedCurve: `P-${type}`,
    });
    const { x, y } = publicKey.export({ format: 'jwk' });
    const name = `ecdsa-sha2-nistp${type}`;
    return {
        blob: sshBytes(
            sshString(name),
            sshString(`nistp${type}`),
            sshString(sshBytes(Uint8Array.of(4), bytes(x), bytes(y)))
        ),
        sign: data => {
            const hash = type === 256 ? 'sha256' : type === 384 ? 'sha384' : 'sha512';
            const joined = sign(hash, data, { key: privateKey, dsaEncoding: 'ieee-p1363' });
            const half = joined.length / 2;
            const trim = (part: Uint8Array) => mpint(part.subarray(part.findIndex(byte => byte !== 0)));
            return sshBytes(
                sshString(name),
                sshString(sshBytes(trim(joined.subarray(0, half)), trim(joined.subarray(half))))
            );
        },
    };
}

export const testSession = () => Uint8Array.from(randomBytes(32));

/** What `ssh` tells an agent about the server it reached. */
export function bindMessage(server: TestKey, session: Uint8Array, forwarded = false): Uint8Array {
    return sshBytes(
        Uint8Array.of(SSH_AGENT.extension),
        sshString(SSH_SESSION_BIND),
        sshString(server.blob),
        sshString(session),
        sshString(server.sign(session)),
        Uint8Array.of(forwarded ? 1 : 0)
    );
}

export function loginMessage({
    key,
    session,
    user = 'deploy',
    server,
}: {
    key: Uint8Array;
    session: Uint8Array;
    user?: string;
    /** Named inside the signed data, as newer servers ask for. */
    server?: Uint8Array;
}): Uint8Array {
    const data = sshBytes(
        sshString(session),
        Uint8Array.of(50),
        sshString(user),
        sshString('ssh-connection'),
        sshString(server ? 'publickey-hostbound-v00@openssh.com' : 'publickey'),
        Uint8Array.of(1),
        sshString('ssh-ed25519'),
        sshString(key),
        server ? sshString(server) : new Uint8Array()
    );
    return sshBytes(Uint8Array.of(SSH_AGENT.signRequest), sshString(key), sshString(data), sshUint32(0));
}

export function signatureMessage(key: Uint8Array, namespace = 'git'): Uint8Array {
    const data = sshBytes(
        Buffer.from('SSHSIG'),
        sshString(namespace),
        sshString(''),
        sshString('sha512'),
        sshString(randomBytes(64))
    );
    return sshBytes(Uint8Array.of(SSH_AGENT.signRequest), sshString(key), sshString(data), sshUint32(0));
}
