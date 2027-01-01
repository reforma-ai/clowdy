import { createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
    derEcdsaToRawRS,
    encodeEcdsaP256PublicKeyBlob,
    encodeEcdsaP256Signature,
    encodeOpenSshPublicKey,
    encodeSshSignResponse,
    parseSshSessionBind,
    parseSshSignRequest,
    SSH_AGENT,
    SSH_SESSION_BIND,
    SshReader,
    sshBytes,
    sshKeyType,
    sshMpint,
    sshString,
    sshUint32,
} from './sshAgent';
import { sshRelayDesktopMessageSchema } from './sshRelay';

const bytes = (...values: number[]) => Uint8Array.from(values);
const filled = (length: number, value: number) => new Uint8Array(length).fill(value);

describe('ECDSA P-256 in the forms of SSH', () => {
    it('writes numbers without leading zeros and never negative', () => {
        expect(sshMpint(bytes(0, 0, 1, 2))).toEqual(bytes(1, 2));
        expect(sshMpint(bytes(0, 0x80))).toEqual(bytes(0, 0x80));
        expect(sshMpint(bytes(0xff, 0))).toEqual(bytes(0, 0xff, 0));
        expect(sshMpint(bytes(0, 0))).toEqual(bytes());
    });

    it('writes a public key as a blob and as a line', () => {
        const point = sshBytes(4, filled(64, 7));
        const blob = encodeEcdsaP256PublicKeyBlob(point);
        const reader = new SshReader(blob);
        expect([reader.text(), reader.text(), reader.string(), reader.left]).toEqual([
            'ecdsa-sha2-nistp256',
            'nistp256',
            point,
            0,
        ]);
        const line = `ecdsa-sha2-nistp256 ${Buffer.from(blob).toString('base64')}`;
        expect(encodeOpenSshPublicKey(blob)).toBe(line);
        expect(encodeOpenSshPublicKey(blob, ' \n ')).toBe(line);
        expect(encodeOpenSshPublicKey(blob, " Max's\r\nssh-rsa  phone\0 ")).toBe(`${line} Max's ssh-rsa phone`);
        expect(() => encodeEcdsaP256PublicKeyBlob(point.subarray(1))).toThrow();
        expect(() => encodeEcdsaP256PublicKeyBlob(sshBytes(2, filled(64, 7)))).toThrow();
    });

    it('turns signatures of a key store into ones that verify', () => {
        const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
        const data = Buffer.from('data');
        // Enough of them to meet numbers with a leading zero, which are shorter.
        for (let i = 0; i < 300; i++) {
            const { r, s } = derEcdsaToRawRS(sign('sha256', data, privateKey));
            const reader = new SshReader(encodeEcdsaP256Signature(r, s));
            expect(reader.text()).toBe('ecdsa-sha2-nistp256');
            const numbers = new SshReader(reader.string());
            const raw = Buffer.alloc(64);
            for (const end of [32, 64]) {
                const number = numbers.string();
                expect(number[0]! & 0x80).toBe(0);
                const value = number[0] === 0 ? number.subarray(1) : number;
                raw.set(value, end - value.length);
            }
            expect([reader.left, numbers.left]).toEqual([0, 0]);
            const key = createPublicKey(publicKey.export({ format: 'pem', type: 'spki' }));
            expect(verify('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, raw)).toBe(true);
        }
    });

    it('takes no sign byte along and refuses DER that is not exact', () => {
        expect(derEcdsaToRawRS(bytes(0x30, 7, 2, 2, 0, 0x80, 2, 1, 5))).toEqual({ r: bytes(0x80), s: bytes(5) });
        for (const der of [
            bytes(),
            bytes(0x31, 6, 2, 1, 1, 2, 1, 1),
            bytes(0x30, 6, 2, 1, 1, 2, 1),
            bytes(0x30, 6, 2, 1, 1, 2, 1, 1, 0),
            bytes(0x30, 7, 2, 1, 1, 2, 1, 1, 0),
            bytes(0x30, 5, 2, 1, 1, 2, 1, 1),
            bytes(0x30, 3, 2, 1, 1),
            bytes(0x30, 6, 2, 9, 1, 2, 1, 1),
            bytes(0x30, 5, 2, 0, 2, 1, 1),
            // Zero, a negative number, a needless zero in front and a needless long length.
            bytes(0x30, 6, 2, 1, 0, 2, 1, 1),
            bytes(0x30, 6, 2, 1, 0x80, 2, 1, 1),
            bytes(0x30, 7, 2, 2, 0, 1, 2, 1, 1),
            bytes(0x30, 0x81, 6, 2, 1, 1, 2, 1, 1),
        ])
            expect(() => derEcdsaToRawRS(der)).toThrow('Invalid ECDSA signature');
    });

    it('refuses numbers that are no P-256 signature', () => {
        expect(() => encodeEcdsaP256Signature(bytes(0), bytes(1))).toThrow();
        expect(() => encodeEcdsaP256Signature(bytes(1), filled(33, 1))).toThrow();
        expect(() => encodeEcdsaP256Signature(filled(32, 0xff), filled(32, 1))).not.toThrow();
    });

    it('wraps a signature in the answer of an agent', () => {
        expect(encodeSshSignResponse(bytes(1, 2))).toEqual(bytes(SSH_AGENT.signResponse, 0, 0, 0, 2, 1, 2));
    });
});

it('names key types', () => {
    const names = [
        'ssh-ed25519',
        'sk-ssh-ed25519@openssh.com',
        'ecdsa-sha2-nistp256',
        'sk-ecdsa-sha2-nistp256@openssh.com',
        'ssh-rsa',
        'ssh-new',
    ];
    expect(names.map(name => sshKeyType(sshString(name)))).toEqual([
        'ED25519',
        'ED25519-SK',
        'ECDSA',
        'ECDSA-SK',
        'RSA',
        'ssh-new',
    ]);
    expect(sshKeyType(bytes(1, 2))).toBe('SSH');
});

describe('requests to an agent', () => {
    const key = sshBytes(sshString('ssh-ed25519'), sshString(filled(32, 1)));
    const host = sshBytes(sshString('ssh-ed25519'), sshString(filled(32, 2)));
    const session = filled(32, 3);
    const nobody = () => undefined;

    const bind = (forwarded: number) =>
        sshBytes(
            SSH_AGENT.extension,
            sshString(SSH_SESSION_BIND),
            sshString(host),
            sshString(session),
            sshString('signature'),
            forwarded
        );
    const request = (data: Uint8Array) =>
        sshBytes(SSH_AGENT.signRequest, sshString(key), sshString(data), sshUint32(0));
    const login = ({
        user = 'deploy',
        server,
        signer = key,
    }: {
        user?: string;
        server?: Uint8Array;
        signer?: Uint8Array;
    } = {}) =>
        sshBytes(
            sshString(session),
            50,
            sshString(user),
            sshString('ssh-connection'),
            sshString(server ? 'publickey-hostbound-v00@openssh.com' : 'publickey'),
            1,
            sshString('ssh-ed25519'),
            sshString(signer),
            server ? sshString(server) : bytes()
        );
    const signature = (namespace: string) =>
        sshBytes(
            new TextEncoder().encode('SSHSIG'),
            sshString(namespace),
            sshString(''),
            sshString('sha512'),
            sshString(filled(64, 4))
        );

    it('reads a binding', () => {
        const signed = new TextEncoder().encode('signature');
        expect(parseSshSessionBind(bind(0))).toEqual({ host, session, signature: signed, forwarded: false });
        expect(parseSshSessionBind(bind(1))?.forwarded).toBe(true);
        expect(parseSshSessionBind(bind(0).subarray(0, -1))).toBeUndefined();
        expect(parseSshSessionBind(sshBytes(SSH_AGENT.extension, sshString('query')))).toBeUndefined();
        expect(parseSshSessionBind(bytes())).toBeUndefined();
    });

    it('reads a login, verified only when the signed server is the bound one', () => {
        const named = request(login({ server: host }));
        const asked: Uint8Array[] = [];
        const bound = (id: Uint8Array) => {
            asked.push(id);
            return host;
        };
        expect(parseSshSignRequest(named, bound)).toEqual({ key, kind: 'login', user: 'deploy', host, verified: true });
        expect(asked).toEqual([session]);
        expect(parseSshSignRequest(named, nobody)).toMatchObject({ host, verified: false });
        expect(parseSshSignRequest(named, () => key)).toBeUndefined();
        const unnamed = parseSshSignRequest(request(login()), bound);
        expect(unnamed).toEqual({ key, kind: 'login', user: 'deploy', verified: false });
    });

    it('reads an SSH signature', () => {
        expect(parseSshSignRequest(request(signature('git')), nobody)).toEqual({
            key,
            kind: 'signature',
            namespace: 'git',
        });
    });

    it('refuses what is neither, or is not all of it', () => {
        for (const message of [
            bytes(),
            bytes(SSH_AGENT.requestIdentities),
            request(new TextEncoder().encode('a challenge')),
            request(login()).subarray(0, 60),
            request(login({ user: '' })),
            request(login({ user: 'a'.repeat(256) })),
            request(login({ signer: host })),
            request(sshBytes(login(), 0)),
            request(signature('')),
            request(sshBytes(signature('git'), 0)),
        ])
            expect(parseSshSignRequest(message, nobody)).toBeUndefined();
    });
});

describe('messages of a client that lends its keys', () => {
    const takes = (message: unknown) => sshRelayDesktopMessageSchema.safeParse(message).success;

    it('may say who it is and which keys it has', () => {
        expect(takes({ type: 'hello', version: 1 })).toBe(true);
        expect(takes({ type: 'hello', version: 1, clientId: 'phone_1' })).toBe(true);
        expect(takes({ type: 'hello', version: 1, clientId: 'a phone' })).toBe(false);
        const keys = Array.from({ length: 33 }, () => ({ blob: 'AAAA', comment: 'phone' }));
        expect(takes({ type: 'advertise', clientId: 'phone_1', keys: [] })).toBe(true);
        expect(takes({ type: 'advertise', clientId: 'phone_1', keys: keys.slice(1), wakeable: true })).toBe(true);
        expect(takes({ type: 'advertise', clientId: 'phone_1', keys })).toBe(false);
        expect(takes({ type: 'advertise', keys: [] })).toBe(false);
    });
});
