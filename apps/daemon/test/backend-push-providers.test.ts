import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ApnsProvider } from '../src/backend/push/apns';
import { createPushProviders, readBackendPush } from '../src/backend/push/config';
import { FcmProvider } from '../src/backend/push/fcm';

import type { IncomingHttpHeaders } from 'node:http2';
import type { AddressInfo } from 'node:net';
import type { PushMessage } from '../src/backend/push/provider';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const TITLE = 'Secret plan';
const message = (fields: Partial<PushMessage> = {}): PushMessage => ({
    title: TITLE,
    body: 'Finished',
    kind: 'completion',
    data: { projectId: 'prj_1', chatId: 'cht_1', machineId: 'machine_1' },
    sound: true,
    ...fields,
});
const claims = (jwt: string) => {
    const [header, payload] = jwt.split('.').map(part => Buffer.from(part, 'base64url').toString());
    return { header: JSON.parse(header!), payload: JSON.parse(payload!) };
};

function fcm(answers: { status: number; body?: unknown; headers?: Record<string, string> }[]) {
    const sent: { path: string; authorization: string | null; body: any }[] = [];
    const assertions: string[] = [];
    const server = Bun.serve({
        port: 0,
        async fetch(request) {
            const { pathname } = new URL(request.url);
            if (pathname === '/token') {
                assertions.push(String((await request.formData()).get('assertion')));
                return Response.json({ access_token: `access_${assertions.length}`, expires_in: 3600 });
            }
            sent.push({
                path: pathname,
                authorization: request.headers.get('authorization'),
                body: await request.json(),
            });
            const { status, body, headers } = answers.shift() ?? { status: 200 };
            return Response.json(body ?? {}, { status, headers });
        },
    });
    cleanup.push(() => server.stop(true));
    const provider = new FcmProvider(
        { projectId: 'clowdy-test', clientEmail: 'push@clowdy-test.example', privateKey: rsa.privateKey },
        { tokenUrl: `${server.url}token`, apiUrl: server.url.origin, retryDelayMs: 1 }
    );
    return { provider, sent, assertions };
}

const fcmError = (status: number, errorCode: string) => ({
    status,
    body: {
        error: {
            code: status,
            message: `Bad token phone-token for ${TITLE}`,
            status: 'NOT_FOUND',
            details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode }],
        },
    },
});
const android = { appId: 'app.clowdy.mobile', token: 'phone-token' };

describe('FCM', () => {
    test.each([true, false])(
        'lets capable Android apps draw a data-only status notification (sound %s)',
        async sound => {
            const { provider, sent } = fcm([]);
            expect(
                await provider.send(
                    { ...android, drawsStatus: true },
                    message({ sound, spaceName: 'Clowdy', revision: 12, eventId: 'cmp_1' })
                )
            ).toBe('sent');
            expect(sent[0]!.body).toEqual({
                message: {
                    token: 'phone-token',
                    data: {
                        projectId: 'prj_1',
                        chatId: 'cht_1',
                        machineId: 'machine_1',
                        title: TITLE,
                        body: 'Finished',
                        kind: 'completion',
                        space: 'Clowdy',
                        sound: String(sound),
                        operation: 'show',
                        revision: '12',
                        eventId: 'cmp_1',
                    },
                    android: { priority: 'HIGH', ttl: '3600s' },
                },
            });
        }
    );

    test('keeps repeated old-worker shows unversioned and sends no removals to an old app', async () => {
        const { provider, sent } = fcm([]);
        await provider.send({ ...android, drawsStatus: true }, message());
        await provider.send({ ...android, drawsStatus: true }, message());
        await provider.remove(android, { chatIds: ['cht_1'], revision: 12, machineId: 'machine_1' });
        expect(sent).toHaveLength(2);
        expect(sent.map(({ body }) => body.message.data)).toEqual([
            {
                projectId: 'prj_1',
                chatId: 'cht_1',
                machineId: 'machine_1',
                title: TITLE,
                body: 'Finished',
                kind: 'completion',
                space: '',
                sound: 'true',
            },
            {
                projectId: 'prj_1',
                chatId: 'cht_1',
                machineId: 'machine_1',
                title: TITLE,
                body: 'Finished',
                kind: 'completion',
                space: '',
                sound: 'true',
            },
        ]);
    });

    test.each([28, 200])(
        'batches normal-priority removals by their UTF-8 payload size (ID length %s)',
        async length => {
            const { provider, sent } = fcm([]);
            const chatIds = Array.from(
                { length: 1000 },
                (_, i) => `cht_${String(i).padStart(4, '0')}${'a'.repeat(length - 8)}`
            );
            expect(
                await provider.remove(
                    { ...android, drawsStatus: true },
                    { chatIds, revision: 42, machineId: 'machine_1' }
                )
            ).toBe('sent');
            expect(sent.flatMap(({ body }) => JSON.parse(body.message.data.chatIds))).toEqual(chatIds);
            expect(
                sent.every(
                    ({ body }) =>
                        Buffer.byteLength(JSON.stringify(body.message.data)) <= 3500 &&
                        JSON.parse(body.message.data.chatIds).length <= 100 &&
                        Object.values(body.message.data).every(value => typeof value === 'string')
                )
            ).toBe(true);
            expect(
                sent.every(
                    ({ body }) =>
                        body.message.data.operation === 'remove' &&
                        body.message.data.revision === '42' &&
                        body.message.android.priority === 'NORMAL' &&
                        body.message.android.ttl === '2419200s' &&
                        body.message.notification === undefined
                )
            ).toBe(true);
            if (length === 28) expect(sent).toHaveLength(10);
        }
    );

    test('signs in once with the service account and sends what the phone app expects', async () => {
        const { provider, sent, assertions } = fcm([]);
        expect(await provider.send(android, message())).toBe('sent');
        expect(await provider.send(android, message({ sound: false }))).toBe('sent');

        expect(assertions).toHaveLength(1);
        const { header, payload } = claims(assertions[0]!);
        expect(header).toEqual({ alg: 'RS256', typ: 'JWT' });
        expect(payload).toMatchObject({
            iss: 'push@clowdy-test.example',
            scope: 'https://www.googleapis.com/auth/firebase.messaging',
            aud: 'https://oauth2.googleapis.com/token',
        });
        expect(payload.exp - payload.iat).toBe(3600);
        const [signed, signature] = assertions[0]!.split(/\.(?=[^.]*$)/);
        expect(verify('sha256', Buffer.from(signed!), rsa.publicKey, Buffer.from(signature!, 'base64url'))).toBe(true);

        expect(sent[0]).toEqual({
            path: '/v1/projects/clowdy-test/messages:send',
            authorization: 'Bearer access_1',
            body: {
                message: {
                    token: 'phone-token',
                    notification: { title: TITLE, body: 'Finished' },
                    data: { projectId: 'prj_1', chatId: 'cht_1', machineId: 'machine_1' },
                    android: {
                        priority: 'HIGH',
                        ttl: '3600s',
                        notification: { tag: 'cht_1', channel_id: 'chat-activity', sound: 'default' },
                    },
                },
            },
        });
        expect(sent[1]!.body.message.android.notification).toEqual({
            tag: 'cht_1',
            channel_id: 'chat-activity-silent',
        });
    });

    test('tells a phone that is gone from an error, and says nothing private about it', async () => {
        const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const { provider } = fcm([fcmError(404, 'UNREGISTERED'), fcmError(403, 'SENDER_ID_MISMATCH')]);
            expect(await provider.send(android, message())).toBe('gone');
            expect(await provider.send(android, message())).toBe('failed');
            expect(warn.mock.calls).toEqual([['A push through FCM failed: 403 SENDER_ID_MISMATCH']]);
        } finally {
            warn.mockRestore();
        }
    });

    test('signs in again once when Google refuses the access token', async () => {
        const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const refused = fcmError(401, 'UNAUTHENTICATED');
            const { provider, sent, assertions } = fcm([refused, { status: 200 }, refused, refused]);
            expect(await provider.send(android, message())).toBe('sent');
            expect(sent.map(({ authorization }) => authorization)).toEqual(['Bearer access_1', 'Bearer access_2']);
            expect(await provider.send(android, message())).toBe('failed');
            expect([sent.length, assertions.length]).toEqual([4, 3]);
        } finally {
            warn.mockRestore();
        }
    });

    test('asks once more when Google is busy, and no more than that', async () => {
        const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const busy = { ...fcmError(503, 'UNAVAILABLE'), headers: { 'retry-after': '0' } };
            const once = fcm([busy]);
            expect(await once.provider.send(android, message())).toBe('sent');
            expect(once.sent).toHaveLength(2);
            const always = fcm([busy, fcmError(429, 'QUOTA_EXCEEDED'), busy]);
            expect(await always.provider.send(android, message())).toBe('failed');
            expect(always.sent).toHaveLength(2);
        } finally {
            warn.mockRestore();
        }
    });
});

async function apns(answers: { status: number; reason?: string }[]) {
    const sent: { headers: IncomingHttpHeaders; body: any }[] = [];
    let connections = 0;
    const server = createServer();
    server.on('session', () => connections++);
    server.on('stream', (stream, headers) => {
        let body = '';
        stream.on('data', chunk => {
            body += chunk;
        });
        stream.on('end', () => {
            sent.push({ headers, body: JSON.parse(body) });
            const { status, reason } = answers.shift() ?? { status: 200 };
            stream.respond({ ':status': status });
            stream.end(reason ? JSON.stringify({ reason }) : '');
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const provider = new ApnsProvider(
        { key: ec.privateKey, keyId: 'KEY1234567', teamId: 'TEAM123456' },
        { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, retryDelayMs: 1 }
    );
    cleanup.push(() => {
        provider.close();
        server.close();
    });
    return { provider, sent, connections: () => connections };
}
const ios = { appId: 'app.clowdy.mobile', token: 'ab'.repeat(32) };

describe('APNs', () => {
    test('sends over one connection with one provider token', async () => {
        const { provider, sent, connections } = await apns([]);
        expect(await provider.send(ios, message({ spaceName: 'Clowdy' }))).toBe('sent');
        const chatId = 'c'.repeat(200);
        expect(
            await provider.send(
                ios,
                message({ sound: false, data: { projectId: 'prj_1', chatId, machineId: 'machine_1' } })
            )
        ).toBe('sent');
        expect(connections()).toBe(1);

        const { headers, body } = sent[0]!;
        expect(headers).toMatchObject({
            ':method': 'POST',
            ':path': `/3/device/${ios.token}`,
            'apns-topic': 'app.clowdy.mobile',
            'apns-push-type': 'alert',
            'apns-priority': '10',
        });
        expect(Number(headers['apns-expiration']) - Date.now() / 1000).toBeGreaterThan(3500);
        expect(body).toEqual({
            aps: {
                alert: { title: TITLE, body: 'Finished', subtitle: 'Clowdy' },
                'mutable-content': 1,
                sound: 'default',
            },
            kind: 'completion',
            space: 'Clowdy',
            projectId: 'prj_1',
            chatId: 'cht_1',
            machineId: 'machine_1',
        });
        expect(sent[1]!.body.aps).toEqual({ alert: { title: TITLE, body: 'Finished' }, 'mutable-content': 1 });
        const collapse = sent.map(each => String(each.headers['apns-collapse-id']));
        expect(collapse.every(id => id.length <= 64)).toBe(true);
        expect(collapse[0]).not.toBe(collapse[1]);

        const jwt = String(headers.authorization).replace('bearer ', '');
        expect(sent[1]!.headers.authorization).toBe(headers.authorization);
        expect(claims(jwt)).toMatchObject({
            header: { alg: 'ES256', kid: 'KEY1234567' },
            payload: { iss: 'TEAM123456' },
        });
        const [signed, signature] = jwt.split(/\.(?=[^.]*$)/);
        expect(
            verify(
                'sha256',
                Buffer.from(signed!),
                { key: ec.publicKey, dsaEncoding: 'ieee-p1363' },
                Buffer.from(signature!, 'base64url')
            )
        ).toBe(true);
    });

    test('renews the provider token within the hour', async () => {
        const { provider, sent } = await apns([]);
        const now = Date.now();
        const clock = spyOn(Date, 'now').mockReturnValue(now);
        try {
            await provider.send(ios, message());
            clock.mockReturnValue(now + 49 * 60_000);
            await provider.send(ios, message());
            clock.mockReturnValue(now + 51 * 60_000);
            await provider.send(ios, message());
        } finally {
            clock.mockRestore();
        }
        const tokens = sent.map(({ headers }) => headers.authorization);
        expect(tokens[1]).toBe(tokens[0]!);
        expect(tokens[2]).not.toBe(tokens[0]!);
    });

    test('renews a refused provider token once, and not more often than Apple allows', async () => {
        const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
        const expired = { status: 403, reason: 'ExpiredProviderToken' };
        const { provider, sent } = await apns([{ status: 200 }, expired, { status: 200 }, expired]);
        const now = Date.now();
        const clock = spyOn(Date, 'now').mockReturnValue(now);
        try {
            await provider.send(ios, message());
            clock.mockReturnValue(now + 21 * 60_000);
            expect(await provider.send(ios, message())).toBe('sent');
            expect(sent).toHaveLength(3);
            expect(sent[2]!.headers.authorization).not.toBe(sent[1]!.headers.authorization);
            // The new token is refused as well: another one so soon would be too much.
            expect(await provider.send(ios, message())).toBe('failed');
            expect(sent).toHaveLength(4);
        } finally {
            clock.mockRestore();
            warn.mockRestore();
        }
    });

    test('knows a phone that is gone, and asks once more when Apple is busy', async () => {
        const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const { provider, sent } = await apns([
                { status: 410, reason: 'Unregistered' },
                { status: 400, reason: 'BadDeviceToken' },
                { status: 400, reason: 'BadTopic' },
                { status: 503, reason: 'Shutdown' },
            ]);
            expect(await provider.send(ios, message())).toBe('gone');
            expect(await provider.send(ios, message())).toBe('gone');
            expect(await provider.send(ios, message())).toBe('failed');
            expect(await provider.send(ios, message())).toBe('sent');
            expect(sent).toHaveLength(5);
            expect(warn.mock.calls).toEqual([['A push through APNs failed: 400 BadTopic']]);
        } finally {
            warn.mockRestore();
        }
    });

    test('a push fails quietly while Apple cannot be reached', async () => {
        const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            const provider = new ApnsProvider(
                { key: ec.privateKey, keyId: 'KEY1234567', teamId: 'TEAM123456' },
                { origin: 'http://127.0.0.1:1', retryDelayMs: 1 }
            );
            cleanup.push(() => provider.close());
            expect(await provider.send(ios, message())).toBe('failed');
            expect(JSON.stringify(warn.mock.calls)).not.toContain(ios.token);
        } finally {
            warn.mockRestore();
        }
    });
});

describe('settings', () => {
    function files() {
        const directory = mkdtempSync(join(tmpdir(), 'clowdy-push-keys-'));
        cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
        const write = (name: string, text: string) => {
            writeFileSync(join(directory, name), text);
            return join(directory, name);
        };
        const pem = { type: 'pkcs8', format: 'pem' } as const;
        return {
            missing: join(directory, 'missing'),
            broken: write('broken', '{"private_key": "do not quote me"'),
            account: write(
                'account.json',
                JSON.stringify({
                    type: 'service_account',
                    project_id: 'clowdy-test',
                    client_email: 'push@clowdy-test.example',
                    private_key: rsa.privateKey.export(pem),
                })
            ),
            key: write('key.p8', String(ec.privateKey.export(pem))),
        };
    }
    const ids = { CLOWDY_BACKEND_APNS_KEY_ID: 'KEY1234567', CLOWDY_BACKEND_APNS_TEAM_ID: 'TEAM123456' };

    test('each platform is on only with all its settings', () => {
        const { account, key } = files();
        expect(createPushProviders(readBackendPush({}))).toEqual({});
        expect(
            Object.keys(createPushProviders(readBackendPush({ CLOWDY_BACKEND_FCM_SERVICE_ACCOUNT: account })))
        ).toEqual(['android']);
        expect(Object.keys(createPushProviders(readBackendPush({ CLOWDY_BACKEND_APNS_KEY: key, ...ids })))).toEqual([
            'ios',
        ]);
    });

    test('a partial or unreadable set stops the start and quotes no key', () => {
        const { account, key, missing, broken } = files();
        for (const [env, text] of [
            [{ CLOWDY_BACKEND_APNS_KEY: key }, 'go together'],
            [ids, 'go together'],
            [{ CLOWDY_BACKEND_APNS_KEY: missing, ...ids }, 'CLOWDY_BACKEND_APNS_KEY names a file that cannot be read'],
            [{ CLOWDY_BACKEND_APNS_KEY: account, ...ids }, 'CLOWDY_BACKEND_APNS_KEY holds no valid private key'],
            [{ CLOWDY_BACKEND_APNS_KEY: key, ...ids, CLOWDY_BACKEND_APNS_KEY_ID: 'short' }, 'APNS_KEY_ID must be'],
            [{ CLOWDY_BACKEND_FCM_SERVICE_ACCOUNT: missing }, 'FCM_SERVICE_ACCOUNT names a file that cannot be read'],
            [{ CLOWDY_BACKEND_FCM_SERVICE_ACCOUNT: broken }, 'is not the JSON key of a Firebase service account'],
            [{ CLOWDY_BACKEND_FCM_SERVICE_ACCOUNT: key }, 'is not the JSON key of a Firebase service account'],
        ] as [Record<string, string>, string][]) {
            expect(() => readBackendPush(env)).toThrow(text);
            expect(() => readBackendPush(env)).not.toThrow('do not quote me');
        }
    });
});
