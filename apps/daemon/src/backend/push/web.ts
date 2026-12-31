import {
    createCipheriv,
    createECDH,
    createPrivateKey,
    createPublicKey,
    ECDH,
    generateKeyPairSync,
    hkdfSync,
    randomBytes,
    sign,
} from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';

import { queryOne } from '../database';
import { askTwice, PUSH_REQUEST_TIMEOUT_MS, PUSH_TTL_SECONDS, reportFailure } from './provider';

import type { KeyObject } from 'node:crypto';
import type { BackendWebPushPayload } from '@clowdy/protocol';
import type { BackendStore } from '../store';
import type { PushMessage, PushResult } from './provider';

export interface WebPushTarget {
    endpoint: string;
    p256dh: string;
    auth: string;
}

export interface VapidConfig {
    publicKey: string;
    privateKey: KeyObject;
    subject: string;
}

interface WebPushOptions {
    allowPrivateEndpoints?: boolean;
    retryDelayMs?: number;
    fetch?: (url: URL, init: BunFetchRequestInit) => Promise<Response>;
    resolve?: (hostname: string) => Promise<string[]>;
}

/** Buffer's decoder accepts malformed input, so check the canonical unpadded encoding too. */
export function decodeWebPushKey(value: string, bytes: number): Buffer {
    const decoded = Buffer.from(value, 'base64url');
    if (decoded.length !== bytes || decoded.toString('base64url') !== value) throw new Error('Invalid Web Push key');
    return decoded;
}

export function webPushPublicKey(value: string): Buffer {
    const key = decodeWebPushKey(value, 65);
    if (key[0] !== 4) throw new Error('Invalid Web Push public key');
    // OpenSSL validates that the uncompressed point belongs to P-256.
    ECDH.convertKey(key, 'prime256v1', undefined, undefined, 'uncompressed');
    return key;
}

export function validVapidSubject(subject: string): boolean {
    const url = URL.parse(subject);
    return (
        !!url &&
        !url.username &&
        !url.password &&
        ((url.protocol === 'https:' && !!url.hostname) ||
            (url.protocol === 'mailto:' && /^[^\s@]+@[^\s@]+$/.test(url.pathname)))
    );
}

/** Imports a raw P-256 scalar or a PEM key, and verifies its public half before use. */
export function vapidConfig(publicKey: string, privateKey: string | KeyObject, subject: string): VapidConfig {
    try {
        const point = webPushPublicKey(publicKey);
        let key: KeyObject;
        if (typeof privateKey !== 'string') key = privateKey;
        else if (privateKey.includes('-----BEGIN')) key = createPrivateKey(privateKey);
        else {
            const scalar = decodeWebPushKey(privateKey, 32);
            const ecdh = createECDH('prime256v1');
            ecdh.setPrivateKey(scalar);
            if (!ecdh.getPublicKey().equals(point)) throw new Error();
            key = createPrivateKey({
                key: {
                    kty: 'EC',
                    crv: 'P-256',
                    d: privateKey,
                    x: point.subarray(1, 33).toString('base64url'),
                    y: point.subarray(33).toString('base64url'),
                },
                format: 'jwk',
            });
        }
        if (
            key.type !== 'private' ||
            key.asymmetricKeyType !== 'ec' ||
            key.asymmetricKeyDetails?.namedCurve !== 'prime256v1' ||
            !validVapidSubject(subject)
        )
            throw new Error();
        const jwk = createPublicKey(key).export({ format: 'jwk' });
        const actual = Buffer.concat([
            Buffer.from([4]),
            Buffer.from(jwk.x!, 'base64url'),
            Buffer.from(jwk.y!, 'base64url'),
        ]);
        if (!actual.equals(point)) throw new Error();
        return { publicKey, privateKey: key, subject };
    } catch {
        // Parser errors can quote private key material.
        throw new Error('Invalid VAPID P-256 key pair or subject');
    }
}

function privateAddress(host: string): boolean {
    if (isIP(host) === 4) {
        const [a, b] = host.split('.').map(Number) as [number, number];
        return (
            a === 0 ||
            a === 10 ||
            a === 127 ||
            host === '168.63.129.16' ||
            (a === 192 && b === 0) ||
            (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168) ||
            (a === 100 && b >= 64 && b <= 127) ||
            a >= 224 ||
            (a === 198 && (b === 18 || b === 19))
        );
    }
    // Global unicast only. This also rejects mapped IPv4, ULA, link-local, multicast and unspecified addresses.
    if (isIP(host) === 6)
        return (
            !/^[23][0-9a-f]{0,3}:/.test(host) ||
            host.startsWith('2001:db8:') ||
            host.startsWith('2002:') ||
            host.startsWith('2001::') ||
            host.startsWith('2001:0:')
        );
    return (
        !host.includes('.') ||
        /(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|home|corp|test|invalid)$/.test(host) ||
        host.endsWith('.home.arpa') ||
        host === 'metadata.google.internal'
    );
}

export function webPushEndpoint(endpoint: string, allowPrivate = false): URL {
    const url = endpoint.length <= 2048 ? URL.parse(endpoint) : null;
    if (
        !url ||
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.hash ||
        (!allowPrivate &&
            privateAddress(
                url.hostname
                    .replace(/^\[|\]$/g, '')
                    .toLowerCase()
                    .replace(/\.$/, '')
            ))
    )
        throw new Error('Invalid Web Push endpoint');
    return url;
}

export function validateWebSubscription(target: WebPushTarget): boolean {
    try {
        webPushEndpoint(target.endpoint);
        webPushPublicKey(target.p256dh);
        decodeWebPushKey(target.auth, 16);
        return true;
    } catch {
        return false;
    }
}

/** RFC 8291 single-record aes128gcm. The ephemeral encryption key is independent of the VAPID signing key. */
export function encryptWebPush(target: Pick<WebPushTarget, 'p256dh' | 'auth'>, payload: Uint8Array): Buffer {
    // 4096 total bytes minus the 86-byte header, delimiter and GCM tag.
    if (payload.byteLength > 3993) throw new Error('Web Push payload is too large');
    const receiver = webPushPublicKey(target.p256dh);
    const auth = decodeWebPushKey(target.auth, 16);
    const sender = createECDH('prime256v1');
    sender.generateKeys();
    const publicKey = sender.getPublicKey();
    const salt = randomBytes(16);
    const ikm = hkdfSync(
        'sha256',
        sender.computeSecret(receiver),
        auth,
        Buffer.concat([Buffer.from('WebPush: info\0'), receiver, publicKey]),
        32
    );
    const key = hkdfSync('sha256', Buffer.from(ikm), salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
    const nonce = hkdfSync('sha256', Buffer.from(ikm), salt, Buffer.from('Content-Encoding: nonce\0'), 12);
    const cipher = createCipheriv('aes-128-gcm', Buffer.from(key), Buffer.from(nonce));
    const record = Buffer.concat([
        cipher.update(Buffer.concat([payload, Buffer.from([2])])),
        cipher.final(),
        cipher.getAuthTag(),
    ]);
    const header = Buffer.alloc(86);
    salt.copy(header);
    header.writeUInt32BE(4096, 16);
    header[20] = 65;
    publicKey.copy(header, 21);
    return Buffer.concat([header, record]);
}

export class WebPushProvider {
    readonly vapidPublicKey: string;
    constructor(
        private readonly config: VapidConfig,
        private readonly options: WebPushOptions = {}
    ) {
        this.config = vapidConfig(config.publicKey, config.privateKey, config.subject);
        this.vapidPublicKey = config.publicKey;
    }

    /** Pin DNS to a public address while checking TLS against the original host. */
    private async request(url: URL, init: BunFetchRequestInit): Promise<Response> {
        const send = this.options.fetch ?? fetch;
        if (this.options.allowPrivateEndpoints) return send(url, init);
        const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
        const resolve =
            this.options.resolve ??
            (async (host: string) => (await lookup(host, { all: true })).map(answer => answer.address));
        let timer: ReturnType<typeof setTimeout> | undefined;
        const addresses = isIP(hostname)
            ? [hostname]
            : await Promise.race([
                  resolve(hostname),
                  new Promise<never>((_, reject) => {
                      timer = setTimeout(() => reject(new Error('DNS timeout')), PUSH_REQUEST_TIMEOUT_MS);
                  }),
              ]).finally(() => clearTimeout(timer));
        if (!addresses.length || addresses.some(address => !isIP(address) || privateAddress(address)))
            throw new Error('Invalid Web Push endpoint address');
        const pinned = new URL(url);
        pinned.hostname = addresses[0]!.includes(':') ? `[${addresses[0]}]` : addresses[0]!;
        const headers = new Headers(init.headers);
        headers.set('Host', url.host);
        return send(pinned, {
            ...init,
            headers,
            proxy: '',
            keepalive: false,
            tls: {
                serverName: hostname,
                rejectUnauthorized: true,
                checkServerIdentity: (_, cert) => checkServerIdentity(hostname, cert),
            },
        });
    }

    async send(target: WebPushTarget, message: PushMessage): Promise<PushResult> {
        try {
            const url = webPushEndpoint(target.endpoint, this.options.allowPrivateEndpoints);
            const { title, body, kind, spaceName, sound, data, eventId } = message;
            const payload: BackendWebPushPayload = { title, body, kind, spaceName, sound, data, eventId };
            const encrypted = encryptWebPush(target, Buffer.from(JSON.stringify(payload)));
            const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
            const claims = Buffer.from(
                JSON.stringify({
                    aud: url.origin,
                    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
                    sub: this.config.subject,
                })
            ).toString('base64url');
            const unsigned = `${header}.${claims}`;
            const signature = sign('sha256', Buffer.from(unsigned), {
                key: this.config.privateKey,
                dsaEncoding: 'ieee-p1363',
            }).toString('base64url');
            const answer = await askTwice(async () => {
                const response = await this.request(url, {
                    method: 'POST',
                    redirect: 'error',
                    signal: AbortSignal.timeout(PUSH_REQUEST_TIMEOUT_MS),
                    headers: {
                        Authorization: `vapid t=${unsigned}.${signature}, k=${this.vapidPublicKey}`,
                        TTL: String(PUSH_TTL_SECONDS),
                        'Content-Encoding': 'aes128gcm',
                        'Content-Type': 'application/octet-stream',
                        Urgency: kind === 'attention' || kind === 'failure' ? 'high' : 'normal',
                    },
                    body: new Uint8Array(encrypted),
                });
                const retry = response.headers.get('retry-after');
                const seconds = retry === null ? Number.NaN : Number(retry);
                const delay = Number.isFinite(seconds)
                    ? seconds * 1000
                    : retry
                      ? Date.parse(retry) - Date.now()
                      : Number.NaN;
                await response.body?.cancel();
                return { status: response.status, ...(Number.isFinite(delay) && { retryAfterMs: Math.max(0, delay) }) };
            }, this.options.retryDelayMs);
            if ([200, 201, 202].includes(answer.status)) return 'sent';
            if (answer.status === 404 || answer.status === 410) return 'gone';
            reportFailure('Web Push', answer);
        } catch {
            reportFailure('Web Push', { status: 0 });
        }
        return 'failed';
    }
}

/** ON CONFLICT then SELECT lets concurrent replicas converge on the database's singleton key pair. */
export async function ensureWebPushProvider(
    store: BackendStore,
    configured?: VapidConfig,
    defaultSubject?: string
): Promise<WebPushProvider> {
    if (configured) return new WebPushProvider(configured);
    const subject = defaultSubject?.startsWith('https://') ? defaultSubject : 'mailto:noreply@clowdy.app';
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = publicKey.export({ format: 'jwk' });
    const publicPoint = Buffer.concat([
        Buffer.from([4]),
        Buffer.from(jwk.x!, 'base64url'),
        Buffer.from(jwk.y!, 'base64url'),
    ]).toString('base64url');
    const saved = await store.db.write(async tx => {
        await tx.execute(
            `INSERT INTO web_push_keys (id,"publicKey","privateKey",subject,"createdAt")
            VALUES (1,$1,$2,$3,$4) ON CONFLICT(id) DO NOTHING`,
            [publicPoint, String(privateKey.export({ type: 'pkcs8', format: 'pem' })), subject, Date.now()]
        );
        return queryOne<{ publicKey: string; privateKey: string; subject: string }>(
            tx,
            'SELECT * FROM web_push_keys WHERE id=1'
        );
    });
    if (!saved) throw new Error('Could not load VAPID key pair');
    return new WebPushProvider(vapidConfig(saved.publicKey, saved.privateKey, saved.subject));
}
