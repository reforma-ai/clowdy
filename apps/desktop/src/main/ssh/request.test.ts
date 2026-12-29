import { createHmac } from 'node:crypto';
import { sshBytes, sshString, sshUint32 } from '@clowdy/protocol';
import { describe, expect, it } from 'vitest';

import { serverNameIn } from './knownServers';
import { readSshSignRequest, SshBindings, sshKeyType, verifySshSignature } from './request';
import { bindMessage, loginMessage, signatureMessage, testKey, testSession } from './testing';

const key = testKey();
const server = testKey();

function bound(...messages: Uint8Array[]) {
    const bindings = new SshBindings();
    for (const message of messages) bindings.add(message);
    return bindings;
}

describe('server signatures', () => {
    it.each(['ed25519', 'rsa', 256, 384, 521] as const)('checks one of a %s key', type => {
        const host = testKey(type);
        const data = testSession();
        // Enough of them to meet numbers with a leading zero, which are shorter.
        for (let i = 0; i < (type === 'rsa' ? 2 : 40); i++)
            expect(verifySshSignature(host.blob, data, host.sign(data))).toBe(true);
        expect(verifySshSignature(host.blob, testSession(), host.sign(data))).toBe(false);
        expect(verifySshSignature(testKey(type).blob, data, host.sign(data))).toBe(false);
        expect(verifySshSignature(host.blob, data, new Uint8Array(4))).toBe(false);
    });

    it('names key types', () => {
        expect([testKey(), testKey('rsa'), testKey(256)].map(({ blob }) => sshKeyType(blob))).toEqual([
            'ED25519',
            'RSA',
            'ECDSA',
        ]);
        expect(sshKeyType(new Uint8Array(2))).toBe('SSH');
    });
});

describe('sign requests', () => {
    it('reads a login on a server that proved its key', () => {
        const session = testSession();
        const bindings = bound(bindMessage(server, session));
        expect(readSshSignRequest(loginMessage({ key: key.blob, session, server: server.blob }), bindings)).toEqual({
            key: key.blob,
            kind: 'login',
            user: 'deploy',
            host: server.blob,
            verified: true,
        });
    });

    it('does not believe a binding when the signed data names no server', () => {
        // The device can have a real binding of one server and use the answer on another.
        const session = testSession();
        const bindings = bound(bindMessage(server, session));
        const login = readSshSignRequest(loginMessage({ key: key.blob, session }), bindings);
        expect(login).toMatchObject({ kind: 'login', verified: false });
        expect(login).not.toHaveProperty('host');
    });

    it('keeps each binding once', () => {
        const message = bindMessage(server, testSession());
        expect(bound(message, message).messages).toEqual([message]);
    });

    it('takes a server nobody proved for the word of the device', () => {
        const session = testSession();
        const message = loginMessage({ key: key.blob, session, server: server.blob });
        expect(readSshSignRequest(message, bound())).toMatchObject({ host: server.blob, verified: false });
        // Bound with a signature of another key, and to another session.
        const forged = { blob: server.blob, sign: testKey().sign };
        expect(readSshSignRequest(message, bound(bindMessage(forged, session)))).toMatchObject({ verified: false });
        expect(readSshSignRequest(message, bound(bindMessage(server, testSession())))).toMatchObject({
            verified: false,
        });
        expect(readSshSignRequest(loginMessage({ key: key.blob, session }), bound())).not.toHaveProperty('host');
    });

    it('refuses a login that names one server on a session of another', () => {
        const session = testSession();
        const message = loginMessage({ key: key.blob, session, server: testKey().blob });
        expect(readSshSignRequest(message, bound(bindMessage(server, session)))).toBeUndefined();
    });

    it('does not let a session change its server', () => {
        const session = testSession();
        const bindings = bound(bindMessage(server, session));
        expect(bindings.add(bindMessage(testKey(), session))).toBe(false);
        expect(bindings.hostOf(session)).toEqual(server.blob);
    });

    it('notices a forwarded agent, also when the binding is not a good one', () => {
        expect(bound(bindMessage(server, testSession())).forwarded).toBe(false);
        expect(bound(bindMessage(server, testSession(), true)).forwarded).toBe(true);
        const forged = { blob: server.blob, sign: testKey().sign };
        expect(bound(bindMessage(forged, testSession(), true)).forwarded).toBe(true);
    });

    it('reads what an SSH signature is for', () => {
        expect(readSshSignRequest(signatureMessage(key.blob, 'git'), bound())).toEqual({
            key: key.blob,
            kind: 'signature',
            namespace: 'git',
        });
    });

    it('refuses what is neither, or is not all of it', () => {
        const login = loginMessage({ key: key.blob, session: testSession() });
        const other = sshBytes(Uint8Array.of(13), sshString(key.blob), sshString('a challenge'), sshUint32(0));
        for (const message of [
            other,
            login.subarray(0, 60),
            loginMessage({ key: key.blob, session: testSession(), user: '' }),
            signatureMessage(key.blob, ''),
            new Uint8Array(),
        ])
            expect(readSshSignRequest(message, bound())).toBeUndefined();
    });
});

describe('known servers', () => {
    const line = (names: string, blob = server.blob) => `${names} ssh-ed25519 ${Buffer.from(blob).toString('base64')}`;
    const hashed = (name: string) => {
        const salt = Buffer.from('0123456789abcdefghij');
        return `|1|${salt.toString('base64')}|${createHmac('sha1', salt).update(name).digest('base64')}`;
    };

    it('prefers what the device calls it, then a name to an address', () => {
        const file = ['# servers', line('10.0.0.4,prod.example.com'), line('[backup.example.com]:2222')].join('\n');
        expect(serverNameIn(file, server.blob)).toBe('prod.example.com');
        expect(serverNameIn(file, server.blob, 'Backup.example.com:2222')).toBe('backup.example.com:2222');
        expect(serverNameIn(line('10.0.0.4'), server.blob)).toBe('10.0.0.4');
    });

    it('does not believe the device about a key it does not have', () => {
        expect(serverNameIn(line('prod.example.com'), server.blob, 'github.com')).toBe('prod.example.com');
        expect(serverNameIn(line('prod.example.com', key.blob), server.blob, 'prod.example.com')).toBeUndefined();
        expect(serverNameIn(line(hashed('prod.example.com')), server.blob, 'github.com')).toBeUndefined();
    });

    it('opens a hashed name with the one the device says', () => {
        expect(serverNameIn(line(hashed('prod.example.com')), server.blob, 'prod.example.com')).toBe(
            'prod.example.com'
        );
    });

    it('skips markers and patterns', () => {
        const file = [`@revoked ${line('bad.example.com')}`, line('*.example.com')].join('\n');
        expect(serverNameIn(file, server.blob)).toBeUndefined();
    });
});
