import { afterEach, expect, spyOn, test } from 'bun:test';
import {
    createDecipheriv,
    createECDH,
    createHmac,
    createPublicKey,
    generateKeyPairSync,
    randomBytes,
    verify,
} from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createPushProviders, readBackendPush } from '../src/backend/push/config';
import {
    encryptWebPush,
    ensureWebPushProvider,
    validateWebSubscription,
    vapidConfig,
    WebPushProvider,
    webPushEndpoint,
} from '../src/backend/push/web';
import { BackendStore } from '../src/backend/store';

import type { PushMessage } from '../src/backend/push/provider';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
function keys() {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = publicKey.export({ format: 'jwk' });
    return {
        privateKey,
        publicKey: Buffer.concat([
            Buffer.from([4]),
            Buffer.from(jwk.x!, 'base64url'),
            Buffer.from(jwk.y!, 'base64url'),
        ]).toString('base64url'),
    };
}
function subscription() {
    const receiver = createECDH('prime256v1');
    return {
        receiver,
        target: {
            endpoint: 'https://push.example/send/secret',
            p256dh: receiver.generateKeys().toString('base64url'),
            auth: randomBytes(16).toString('base64url'),
        },
    };
}
const message: PushMessage = {
    title: 'Private chat',
    body: 'Finished',
    kind: 'completion',
    sound: true,
    data: { projectId: 'prj_1', chatId: 'cht_1', machineId: 'machine_1' },
    spaceName: 'My space',
    eventId: 'cmp_1',
    revision: 123,
};
const hmac = (key: Uint8Array, value: Uint8Array) => createHmac('sha256', key).update(value).digest();
/** Receiver-side HMAC steps independently check the sender's hkdfSync derivation. */
function decrypt(body: Buffer, receiver: ReturnType<typeof createECDH>, auth: string): Buffer {
    expect(body.readUInt32BE(16)).toBe(4096);
    expect(body[20]).toBe(65);
    const sender = body.subarray(21, 86);
    const prkKey = hmac(Buffer.from(auth, 'base64url'), receiver.computeSecret(sender));
    const ikm = hmac(
        prkKey,
        Buffer.concat([Buffer.from('WebPush: info\0'), receiver.getPublicKey(), sender, Buffer.from([1])])
    );
    const prk = hmac(body.subarray(0, 16), ikm);
    const key = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
    const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
    const cipher = createDecipheriv('aes-128-gcm', key, nonce);
    cipher.setAuthTag(body.subarray(-16));
    const plain = Buffer.concat([cipher.update(body.subarray(86, -16)), cipher.final()]);
    expect(plain.at(-1)).toBe(2);
    return plain.subarray(0, -1);
}
function fixture(statuses = [201]) {
    const sent: Request[] = [];
    const config = { ...keys(), subject: 'mailto:push@clowdy.app' };
    const provider = new WebPushProvider(config, {
        retryDelayMs: 1,
        resolve: async () => ['93.184.216.34'],
        fetch: async (url, init) => {
            sent.push(new Request(url, init));
            return new Response(null, { status: statuses.shift() ?? 201, headers: { 'retry-after': '0' } });
        },
    });
    return { provider, sent, config, ...subscription() };
}
test('encrypts browser payload and signs an ES256 JWT for the endpoint origin', async () => {
    const { provider, sent, config, receiver, target } = fixture();
    expect(await provider.send(target, message)).toBe('sent');
    const request = sent[0]!;
    expect(request.method).toBe('POST');
    expect(request.redirect).toBe('error');
    expect(request.headers.get('ttl')).toBe('3600');
    expect(request.headers.get('content-encoding')).toBe('aes128gcm');
    expect(request.headers.get('content-type')).toBe('application/octet-stream');
    expect(request.headers.get('urgency')).toBe('normal');
    const encrypted = Buffer.from(await request.arrayBuffer());
    expect(encrypted.includes(Buffer.from(message.title))).toBe(false);
    const { revision: _, ...payload } = message;
    expect(JSON.parse(decrypt(encrypted, receiver, target.auth).toString())).toEqual(payload);
    const [, token, publicKey] = /^vapid t=([^,]+), k=(.+)$/.exec(request.headers.get('authorization')!)!;
    expect(publicKey).toBe(config.publicKey);
    const [header, claims, signature] = token!.split('.');
    expect(JSON.parse(Buffer.from(header!, 'base64url').toString())).toEqual({ typ: 'JWT', alg: 'ES256' });
    const parsed = JSON.parse(Buffer.from(claims!, 'base64url').toString());
    expect(parsed).toMatchObject({ aud: 'https://push.example', sub: config.subject });
    expect(parsed.exp - Date.now() / 1000).toBeGreaterThan(11 * 3600);
    expect(parsed.exp - Date.now() / 1000).toBeLessThanOrEqual(12 * 3600);
    expect(
        verify(
            'sha256',
            Buffer.from(`${header}.${claims}`),
            { key: createPublicKey(config.privateKey), dsaEncoding: 'ieee-p1363' },
            Buffer.from(signature!, 'base64url')
        )
    ).toBe(true);
    expect(encrypted.subarray(21, 86).toString('base64url')).not.toBe(publicKey!);
});
test('uses fresh encryption keys and salt, with high urgency for attention', async () => {
    const { provider, sent, target } = fixture();
    await provider.send(target, message);
    await provider.send(target, { ...message, kind: 'attention' });
    const first = Buffer.from(await sent[0]!.arrayBuffer());
    const second = Buffer.from(await sent[1]!.arrayBuffer());
    expect(first.subarray(0, 16).equals(second.subarray(0, 16))).toBe(false);
    expect(first.subarray(21, 86).equals(second.subarray(21, 86))).toBe(false);
    expect(sent[1]!.headers.get('urgency')).toBe('high');
});
test.each([200, 201, 202, 404, 410])('maps HTTP %s', async status => {
    const { provider, target } = fixture([status]);
    expect(await provider.send(target, message)).toBe(status < 300 ? 'sent' : 'gone');
});
test.each([429, 500, 503])('retries HTTP %s once', async status => {
    const { provider, sent, target } = fixture([status, 201]);
    expect(await provider.send(target, message)).toBe('sent');
    expect(sent).toHaveLength(2);
});
test('retries network failure and reports only a safe status on repeated failure', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
        let attempts = 0;
        const provider = new WebPushProvider(
            { ...keys(), subject: 'https://clowdy.app' },
            {
                retryDelayMs: 1,
                resolve: async () => ['93.184.216.34'],
                fetch: async () => {
                    attempts++;
                    throw new Error('https://push.example/secret Private chat');
                },
            }
        );
        expect(await provider.send(subscription().target, message)).toBe('failed');
        expect(attempts).toBe(2);
        expect(warn.mock.calls).toEqual([['A push through Web Push failed: 503 Error']]);
    } finally {
        warn.mockRestore();
    }
});
test('bounds the encrypted single record to 4096 bytes', () => {
    const { target } = subscription();
    expect(encryptWebPush(target, Buffer.alloc(3993))).toHaveLength(4096);
    expect(() => encryptWebPush(target, Buffer.alloc(3994))).toThrow('too large');
});
test.each([
    'http://push.example/token',
    'https://localhost/token',
    'https://sub.localhost/token',
    'https://127.0.0.1/token',
    'https://2130706433/token',
    'https://0x7f000001/token',
    'https://10.1.2.3/token',
    'https://172.16.0.1/token',
    'https://192.168.1.1/token',
    'https://169.254.169.254/token',
    'https://100.100.100.200/token',
    'https://metadata.google.internal/token',
    'https://[::1]/token',
    'https://[::ffff:127.0.0.1]/token',
    'https://[fe80::1]/token',
    'https://[fc00::1]/token',
    'https://worker.internal/token',
    'https://printer.local/token',
    'https://push.example:443@127.0.0.1/token',
    'https://push.example/token#fragment',
    `https://push.example/${'x'.repeat(2048)}`,
])('rejects endpoint %s', endpoint => {
    expect(validateWebSubscription({ ...subscription().target, endpoint })).toBe(false);
});
test('accepts public endpoints, with private endpoints gated by explicit test option', async () => {
    const { target } = subscription();
    expect(validateWebSubscription(target)).toBe(true);
    expect(() => webPushEndpoint('https://localhost/token', true)).not.toThrow();
    const sent: unknown[] = [];
    const provider = new WebPushProvider(
        { ...keys(), subject: 'https://clowdy.app' },
        {
            allowPrivateEndpoints: true,
            fetch: async (...args) => {
                sent.push(args);
                return new Response(null, { status: 201 });
            },
        }
    );
    expect(await provider.send({ ...target, endpoint: 'https://localhost/token' }, message)).toBe('sent');
    expect(sent).toHaveLength(1);
    expect(() => webPushEndpoint('http://localhost/token', true)).toThrow();
});
test('rejects malformed, noncanonical and off-curve subscription keys', () => {
    const { target } = subscription();
    for (const p256dh of ['', `${target.p256dh}=`, 'A'.repeat(87), Buffer.alloc(65, 4).toString('base64url')])
        expect(validateWebSubscription({ ...target, p256dh })).toBe(false);
    for (const auth of ['', `${target.auth}=`, randomBytes(15).toString('base64url')])
        expect(validateWebSubscription({ ...target, auth })).toBe(false);
});
test('does not fetch invalid endpoints or keys', async () => {
    const { provider, target, sent } = fixture();
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
        expect(await provider.send({ ...target, endpoint: 'https://localhost/private' }, message)).toBe('failed');
        expect(await provider.send({ ...target, p256dh: 'invalid' }, message)).toBe('failed');
        expect(sent).toHaveLength(0);
        expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
    } finally {
        warn.mockRestore();
    }
});
function directory() {
    const path = mkdtempSync(join(tmpdir(), 'clowdy-web-push-'));
    cleanup.push(() => rmSync(path, { recursive: true, force: true }));
    return path;
}
test('accepts matching PEM files and raw VAPID private scalars', () => {
    const pair = keys();
    const path = join(directory(), 'vapid.pem');
    writeFileSync(path, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const env = {
        CLOWDY_BACKEND_VAPID_PUBLIC_KEY: pair.publicKey,
        CLOWDY_BACKEND_VAPID_PRIVATE_KEY: path,
        CLOWDY_BACKEND_VAPID_SUBJECT: 'mailto:push@clowdy.app',
    };
    expect(createPushProviders(readBackendPush(env)).web?.vapidPublicKey).toBe(pair.publicKey);
    const d = pair.privateKey.export({ format: 'jwk' }).d!;
    expect(
        createPushProviders(readBackendPush({ ...env, CLOWDY_BACKEND_VAPID_PRIVATE_KEY: d })).web?.vapidPublicKey
    ).toBe(pair.publicKey);
});
test('fails fast on partial, mismatched or invalid VAPID configuration without exposing keys', () => {
    const pair = keys();
    const raw = pair.privateKey.export({ format: 'jwk' }).d!;
    expect(() => readBackendPush({ CLOWDY_BACKEND_VAPID_PUBLIC_KEY: pair.publicKey })).toThrow('go together');
    expect(() => readBackendPush({ CLOWDY_BACKEND_VAPID_SUBJECT: 'https://clowdy.app' })).toThrow('go together');
    for (const [pub, priv, subject] of [
        [keys().publicKey, raw, 'mailto:push@clowdy.app'],
        [pair.publicKey, raw, 'http://clowdy.app'],
        [pair.publicKey, raw, 'mailto:'],
        [pair.publicKey, Buffer.alloc(32).toString('base64url'), 'mailto:push@clowdy.app'],
        ['invalid', raw, 'mailto:push@clowdy.app'],
    ]) {
        expect(() => vapidConfig(pub!, priv!, subject!)).toThrow('Invalid VAPID');
        expect(() => vapidConfig(pub!, priv!, subject!)).not.toThrow(raw);
    }
    const wrongCurve = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey;
    expect(() => vapidConfig(pair.publicKey, wrongCurve, 'https://clowdy.app')).toThrow('Invalid VAPID');
});
test('persists one VAPID pair across reopening and keeps overrides out of the database', async () => {
    const path = directory();
    let store = await BackendStore.openSqlite(path);
    const first = await ensureWebPushProvider(store, undefined, 'https://my.clowdy.app');
    const concurrent = await Promise.all(Array.from({ length: 4 }, () => ensureWebPushProvider(store)));
    expect(concurrent.every(provider => provider.vapidPublicKey === first.vapidPublicKey)).toBe(true);
    const rows = await store.db.read(tx => tx.all<{ subject: string }>('SELECT * FROM web_push_keys'));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.subject).toBe('https://my.clowdy.app');
    await store.close();
    store = await BackendStore.openSqlite(path);
    cleanup.push(() => store.close());
    expect((await ensureWebPushProvider(store)).vapidPublicKey).toBe(first.vapidPublicKey);
    const override = { ...keys(), subject: 'mailto:override@clowdy.app' };
    expect((await ensureWebPushProvider(store, override)).vapidPublicKey).toBe(override.publicKey);
    expect((await ensureWebPushProvider(store)).vapidPublicKey).toBe(first.vapidPublicKey);
});
test('uses the fallback VAPID subject on a local backend', async () => {
    const store = await BackendStore.openSqlite(directory());
    cleanup.push(() => store.close());
    await ensureWebPushProvider(store, undefined, 'http://localhost:1234');
    expect(await store.db.read(tx => tx.one<{ subject: string }>('SELECT subject FROM web_push_keys'))).toEqual({
        subject: 'mailto:noreply@clowdy.app',
    });
});

test('pins public DNS results, keeps Host and TLS identity, and disables proxies', async () => {
    const sent: { url: URL; init: BunFetchRequestInit }[] = [];
    const provider = new WebPushProvider(
        { ...keys(), subject: 'https://clowdy.app' },
        {
            resolve: async () => ['93.184.216.34'],
            fetch: async (url, init) => {
                sent.push({ url, init });
                return new Response(null, { status: 201 });
            },
        }
    );
    expect(await provider.send(subscription().target, message)).toBe('sent');
    expect(sent[0]!.url.href).toBe('https://93.184.216.34/send/secret');
    expect(new Headers(sent[0]!.init.headers).get('host')).toBe('push.example');
    expect(sent[0]!.init.tls?.serverName).toBe('push.example');
    expect(sent[0]!.init.tls?.rejectUnauthorized).toBe(true);
    expect(sent[0]!.init.proxy).toBe('');
});
test.each([['127.0.0.1'], ['10.0.0.1'], ['169.254.169.254'], ['93.184.216.34', '::1'], []])(
    'rejects DNS answers containing private addresses',
    async (...addresses) => {
        let sent = 0;
        const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const provider = new WebPushProvider(
                { ...keys(), subject: 'https://clowdy.app' },
                {
                    retryDelayMs: 1,
                    resolve: async () => addresses,
                    fetch: async () => {
                        sent++;
                        return new Response(null, { status: 201 });
                    },
                }
            );
            expect(await provider.send(subscription().target, message)).toBe('failed');
            expect(sent).toBe(0);
        } finally {
            warn.mockRestore();
        }
    }
);

test('Bun fetch sends pinned HTTPS with original host certificate validation', async () => {
    const dir = directory();
    const generated = Bun.spawnSync([
        'openssl',
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=push.example',
        '-addext',
        'subjectAltName=DNS:push.example',
        '-keyout',
        join(dir, 'key.pem'),
        '-out',
        join(dir, 'cert.pem'),
    ]);
    expect(generated.exitCode).toBe(0);
    const cert = readFileSync(join(dir, 'cert.pem'), 'utf8');
    const key = readFileSync(join(dir, 'key.pem'), 'utf8');
    const received: string[] = [];
    const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        tls: { cert, key },
        async fetch(request) {
            received.push(request.headers.get('host')!);
            await request.arrayBuffer();
            return new Response(null, { status: 201 });
        },
    });
    cleanup.push(() => server.stop(true));
    const target = { ...subscription().target, endpoint: `https://push.example:${server.port}/secret` };
    const provider = new WebPushProvider(
        { ...keys(), subject: 'https://clowdy.app' },
        {
            retryDelayMs: 1,
            resolve: async () => ['93.184.216.34'],
            fetch: async (pinned, init) => {
                // Only the test transport maps the already checked IP to this local HTTPS fixture.
                expect(pinned.hostname).toBe('93.184.216.34');
                const local = new URL(pinned);
                local.hostname = '127.0.0.1';
                return fetch(local, { ...init, tls: { ...init.tls, ca: cert } });
            },
        }
    );
    expect(await provider.send(target, message)).toBe('sent');
    expect(received).toEqual([`push.example:${server.port}`]);
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
        expect(
            await provider.send(
                { ...target, endpoint: target.endpoint.replace('push.example', 'other.example') },
                message
            )
        ).toBe('failed');
        expect(received).toHaveLength(1);
    } finally {
        warn.mockRestore();
    }
});
