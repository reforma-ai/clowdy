import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createECDH, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttp2Server } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_PUSH_TITLE_LENGTH } from '@clowdy/protocol';
import { SQL } from 'bun';

import { BackendAuth } from '../src/backend/auth';
import { PostgresBackendDatabase, queryAll } from '../src/backend/database';
import { BackendMachines } from '../src/backend/machines';
import { migratePostgres } from '../src/backend/postgres/schema';
import { ApnsProvider } from '../src/backend/push/apns';
import { FcmProvider } from '../src/backend/push/fcm';
import { BackendPush } from '../src/backend/push/service';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { WorkerPushEvents } from '../src/backend/worker/pushEvents';
import { WorkerStore } from '../src/backend/worker/store';
import { BackendWorker } from '../src/backend/worker/worker';
import { getChat } from '../src/db/chats';
import { upsertChatReadState } from '../src/db/clientState';
import { interactiveClient } from './backend-interactive-helper';
import { cleanTempDirs, ScriptEngine, scriptEngines, startHarness, waitFor } from './helpers';

import type { AddressInfo } from 'node:net';
import type { BackendPushEvent, BackendPushRegistration, BackendWebPushRegistration } from '@clowdy/protocol';
import type { PushMessage, PushProvider, PushRemoval, PushResult, PushTarget } from '../src/backend/push/provider';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
    await cleanTempDirs();
});

class FakeProvider implements PushProvider {
    readonly sent: (PushTarget & PushMessage)[] = [];
    result: PushResult = 'sent';
    gate: Promise<void> | undefined;
    readonly removed: (PushTarget & PushRemoval)[] = [];
    removalGate: Promise<void> | undefined;

    async send({ appId, token, drawsStatus }: PushTarget, message: PushMessage): Promise<PushResult> {
        this.sent.push({ appId, token, drawsStatus, ...message });
        await this.gate;
        return this.result;
    }

    async remove(target: PushTarget, event: PushRemoval): Promise<PushResult> {
        this.removed.push({ ...target, ...event });
        await this.removalGate;
        return this.result;
    }
}

class FakeWebProvider {
    readonly vapidPublicKey = 'test-vapid-key';
    readonly sent: ({ endpoint: string; p256dh: string; auth: string } & PushMessage)[] = [];
    result: PushResult = 'sent';
    gate: Promise<void> | undefined;

    async send(target: { endpoint: string; p256dh: string; auth: string }, message: PushMessage): Promise<PushResult> {
        this.sent.push({ endpoint: target.endpoint, p256dh: target.p256dh, auth: target.auth, ...message });
        await this.gate;
        return this.result;
    }
}

const browserKey = createECDH('prime256v1');
browserKey.generateKeys();
const webSubscription = (fields: Partial<BackendWebPushRegistration> = {}): BackendWebPushRegistration => ({
    platform: 'web',
    endpoint: 'https://push.example.com/subscription/1',
    p256dh: browserKey.getPublicKey().toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
    locale: 'en',
    scope: 'chats-and-threads',
    replies: true,
    completionSound: true,
    attentionSound: false,
    ...fields,
});

const TOKEN = 'fcm-token:of-the-phone_1';
const phone = (fields: Partial<BackendPushRegistration> = {}): BackendPushRegistration => ({
    platform: 'android',
    appId: 'app.clowdy.mobile',
    token: TOKEN,
    locale: 'en',
    scope: 'chats-and-threads',
    replies: true,
    completionSound: true,
    attentionSound: true,
    ...fields,
});
const news = (fields: Partial<BackendPushEvent> & { revision?: number } = {}): BackendPushEvent => ({
    projectId: 'prj_1',
    chatId: 'cht_1',
    kind: 'completion',
    thread: false,
    title: 'Fix the login',
    ...fields,
});

describe('the time a provider keeps trying', () => {
    const message = (ttlSeconds?: number): PushMessage => ({
        title: 'Box',
        body: 'Approve SSH key request',
        data: { projectId: 'ssh-approval', chatId: 'ssh-approval', machineId: 'machine_1' },
        sound: true,
        kind: 'ssh-approval',
        ...(ttlSeconds && { ttlSeconds }),
    });
    const target = { appId: 'app.clowdy.mobile', token: 'ab'.repeat(32) };

    test('is what the push says on Android, else an hour', async () => {
        const ttls: string[] = [];
        const server = Bun.serve({
            port: 0,
            fetch: async request => {
                if (new URL(request.url).pathname === '/token')
                    return Response.json({ access_token: 'access', expires_in: 3600 });
                ttls.push(((await request.json()) as { message: { android: { ttl: string } } }).message.android.ttl);
                return Response.json({});
            },
        });
        cleanup.push(() => server.stop(true));
        const apiUrl = `http://127.0.0.1:${server.port}`;
        const provider = new FcmProvider(
            {
                projectId: 'test',
                clientEmail: 'push@example.com',
                privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey,
            },
            { apiUrl, tokenUrl: `${apiUrl}/token` }
        );
        expect(await provider.send(target, message(90))).toBe('sent');
        expect(await provider.send(target, message())).toBe('sent');
        expect(ttls).toEqual(['90s', '3600s']);
    });

    test('is what the push says on iOS, else an hour', async () => {
        const left: number[] = [];
        const server = createHttp2Server();
        server.on('stream', (stream, headers) => {
            left.push(Number(headers['apns-expiration']) - Date.now() / 1000);
            stream.respond({ ':status': 200 });
            stream.end();
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        cleanup.push(() => void server.close());
        const provider = new ApnsProvider(
            { key: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey, keyId: 'KEY', teamId: 'TEAM' },
            { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
        );
        cleanup.push(() => provider.close());
        expect(await provider.send(target, message(90))).toBe('sent');
        expect(await provider.send(target, message())).toBe('sent');
        expect(left[0]).toBeGreaterThan(80);
        expect(left[0]).toBeLessThanOrEqual(90);
        expect(left[1]).toBeGreaterThan(3500);
    });

    test('sets mutable-content and Space metadata on iOS chat pushes but not SSH approvals', async () => {
        const payloads: Record<string, unknown>[] = [];
        const server = createHttp2Server();
        server.on('stream', stream => {
            let raw = '';
            stream.setEncoding('utf8');
            stream.on('data', chunk => {
                raw += chunk;
            });
            stream.on('end', () => {
                payloads.push(JSON.parse(raw) as Record<string, unknown>);
                stream.respond({ ':status': 200 });
                stream.end();
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        cleanup.push(() => void server.close());
        const provider = new ApnsProvider(
            { key: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey, keyId: 'KEY', teamId: 'TEAM' },
            { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
        );
        cleanup.push(() => provider.close());

        expect(
            await provider.send(target, {
                title: 'Work',
                body: 'Finished',
                data: { projectId: 'p1', chatId: 'c1', machineId: 'm1' },
                sound: true,
                kind: 'completion',
                spaceName: 'Reforma',
            })
        ).toBe('sent');
        expect(
            await provider.send(target, {
                title: 'Box',
                body: 'Approve SSH key request',
                data: { projectId: 'ssh-approval', chatId: 'ssh-approval', machineId: 'm1' },
                sound: true,
                kind: 'ssh-approval',
                ttlSeconds: 90,
            })
        ).toBe('sent');

        expect(payloads[0]).toEqual({
            aps: {
                alert: { title: 'Work', body: 'Finished', subtitle: 'Reforma' },
                sound: 'default',
                'mutable-content': 1,
            },
            projectId: 'p1',
            chatId: 'c1',
            machineId: 'm1',
            kind: 'completion',
            space: 'Reforma',
        });
        expect(payloads[1]).toEqual({
            aps: {
                alert: { title: 'Box', body: 'Approve SSH key request' },
                sound: 'default',
            },
            projectId: 'ssh-approval',
            chatId: 'ssh-approval',
            machineId: 'm1',
            kind: 'ssh-approval',
        });
    });
});

for (const dialect of ['sqlite', 'postgres'] as const) {
    describe.skipIf(dialect === 'postgres' && !process.env.CLOWDY_TEST_POSTGRES_URL)(dialect, () => {
        async function openStore(directory: string): Promise<BackendStore> {
            if (dialect === 'sqlite') return BackendStore.openSqlite(directory);
            const administrator = new SQL({ url: process.env.CLOWDY_TEST_POSTGRES_URL!, max: 1 });
            const name = `clowdy_push_${crypto.randomUUID().replaceAll('-', '')}`;
            await administrator.unsafe(`CREATE DATABASE "${name}" TEMPLATE template0`);
            cleanup.push(async () => {
                await administrator.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`);
                await administrator.close();
            });
            const url = new URL(process.env.CLOWDY_TEST_POSTGRES_URL!);
            url.pathname = name;
            const migration = new SQL({ url: url.href, bigint: true, max: 1 });
            await migratePostgres(migration);
            await migration.close();
            return BackendStore.open(new PostgresBackendDatabase(url.href), { directory });
        }

        async function backend({ isConfigured = true, webConfigured = false } = {}) {
            const directory = mkdtempSync(join(tmpdir(), 'clowdy-push-'));
            cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
            const store = await openStore(directory);
            cleanup.push(() => store.close());
            const { admin, client, user } = (await store.db.write(tx => store.bootstrap(tx)))!;
            const auth = new BackendAuth(store);
            const machines = new BackendMachines(store);
            const android = new FakeProvider();
            const ios = new FakeProvider();
            const web = new FakeWebProvider();
            const server = startBackend(store, {
                push: { ...(isConfigured && { android, ios }), ...(webConfigured && { web }) },
                web: { respond: () => undefined },
            });
            cleanup.push(() => server.stop(true));
            const url = `http://127.0.0.1:${server.port}`;
            const call = async <T = unknown>(token: string, method: string, path: string, body?: unknown) => {
                const response = await fetch(`${url}${path}`, {
                    method,
                    headers: {
                        authorization: `Bearer ${token}`,
                        'x-clowdy-backend-protocol': '1',
                        'content-type': 'application/json',
                    },
                    ...(body !== undefined && { body: JSON.stringify(body) }),
                });
                return { status: response.status, body: (await response.json()) as T };
            };
            const signIn = async (userId = user.id) =>
                (await store.db.write(tx => store.issue(tx, { backendId: store.backendId, kind: 'client', userId })))
                    .token;
            const register = (token: string, fields: Partial<BackendPushRegistration> = {}) =>
                call<{ active: boolean }>(token, 'PUT', '/v1/session/push', phone(fields));
            const rows = () =>
                store.db.read(tx =>
                    queryAll<{ token: string; locale: string }>(tx, 'SELECT * FROM push_registrations')
                );
            const pair = (userId = user.id) =>
                store.db.write(async tx => {
                    const { code } = await machines.createPairing(tx, admin.principal, userId);
                    return machines.pair(tx, {
                        code,
                        machineKey: crypto.randomUUID(),
                        name: 'Box',
                        platform: 'linux',
                        arch: 'x64',
                    });
                });
            /** A machine as the backend sees it: what it was told, and a way to speak. */
            const connect = async (paired: Awaited<ReturnType<typeof pair>>, canPush = true) => {
                const states: boolean[] = [];
                let closed = 0;
                const socket = new WebSocket(`${url.replace('http', 'ws')}/v1/worker/connect`, {
                    headers: {
                        authorization: `Bearer ${paired.credential.token}`,
                        'x-clowdy-backend-protocol': '1',
                    },
                } as never);
                cleanup.push(() => socket.close());
                const welcome = Promise.withResolvers<void>();
                socket.onclose = ({ code }) => {
                    closed = code;
                };
                socket.onmessage = ({ data }) => {
                    const message = JSON.parse(String(data));
                    if (message.type === 'welcome') welcome.resolve();
                    if (message.type === 'push-state') states.push(message.active);
                };
                await new Promise(resolve => {
                    socket.onopen = resolve;
                });
                socket.send(
                    JSON.stringify({
                        type: 'hello',
                        platform: 'linux',
                        arch: 'x64',
                        capabilities: { version: '1.0.0', ops: [], ...(canPush && { push: true }) },
                    })
                );
                await welcome.promise;
                return {
                    states,
                    closed: () => closed,
                    push: (event: unknown = news()) =>
                        socket.send(JSON.stringify({ type: 'push', id: crypto.randomUUID(), event })),
                    /** After what was sent before it was read. */
                    settle: async () => {
                        await Bun.sleep(100);
                    },
                };
            };
            return {
                url,
                store,
                auth,
                admin,
                client,
                user,
                android,
                ios,
                web,
                call,
                signIn,
                register,
                rows,
                pair,
                connect,
                server,
            };
        }

        async function statusPhone() {
            const rig = await backend();
            const token = await rig.signIn();
            await rig.register(token, { drawsStatus: true });
            const { machine } = await rig.pair();
            const service = new BackendPush(rig.store, { android: rig.android, ios: rig.ios });
            cleanup.push(() => service.close());
            return { ...rig, token, service, machineId: machine.id };
        }

        test('removes only versioned notifications sent to capable Android phones', async () => {
            const { service, machineId, signIn, register, android, ios } = await statusPhone();
            await register(await signIn(), { token: 'older-android-token' });
            await register(await signIn(), { platform: 'ios', token: 'ab'.repeat(32) });
            await service.deliver(machineId, news({ revision: 10 }));
            await service.remove(machineId, { chatIds: ['cht_1', 'cht_never_pushed'], revision: 11 });
            expect(android.sent).toHaveLength(2);
            expect(ios.sent).toHaveLength(1);
            expect(android.removed.map(({ token, chatIds, revision }) => ({ token, chatIds, revision }))).toEqual([
                { token: TOKEN, chatIds: ['cht_1'], revision: expect.any(Number) },
            ]);
            expect(ios.removed).toEqual([]);
        });

        test('registration refresh never forces another account active machine', async () => {
            const { store, admin, user, pair, connect, signIn, register } = await backend();
            const bob = await store.db.write(tx => store.createUser(tx, admin.principal, 'Bob'));
            await register(bob.credential.token, { token: 'bob-phone-token-123' });
            const other = await connect(await pair(bob.user.id));
            await waitFor(() => other.states.length === 1, 'Bob active state');
            await register(await signIn(user.id));
            await Bun.sleep(1200);
            expect(other.states).toEqual([true]);
        });

        test('restored computer cursors cannot make server revisions go backwards', async () => {
            const { service, machineId, android } = await statusPhone();
            await service.deliver(machineId, news({ revision: 5000 }));
            await service.sync(machineId, {
                snapshotId: 'before',
                part: 0,
                complete: true,
                keepChatIds: ['cht_1'],
                revision: 5001,
            });
            await service.deliver(machineId, news({ revision: 10 }));
            await service.remove(machineId, { chatIds: ['cht_1'], revision: 11 });
            expect(android.sent).toHaveLength(2);
            expect(android.removed).toHaveLength(1);
            expect(android.sent[1]!.revision).toBeGreaterThan(android.sent[0]!.revision!);
            expect(android.removed[0]!.revision).toBeGreaterThan(android.sent[1]!.revision!);
        });

        test('prepares shows in source order even when the first database connection is delayed', async () => {
            const { store, machineId, android } = await statusPhone();
            const gate = Promise.withResolvers<void>();
            let first = true;
            const db: BackendStore['db'] = {
                read: work => store.db.read(work),
                async write(work) {
                    if (first) {
                        first = false;
                        await gate.promise;
                    }
                    return store.db.write(work);
                },
                close: async () => undefined,
            };
            const service = new BackendPush({ db } as BackendStore, { android });
            const show = service.deliver(machineId, news({ revision: 10 }));
            const remove = service.remove(machineId, { chatIds: ['cht_1'], revision: 11 });
            gate.resolve();
            await Promise.all([show, remove]);
            expect(android.removed.map(({ chatIds, revision }) => ({ chatIds, revision }))).toEqual([
                { chatIds: ['cht_1'], revision: expect.any(Number) },
            ]);
        });

        test('a late removal result cannot mark a newer show removed', async () => {
            const { service, machineId, android } = await statusPhone();
            await service.deliver(machineId, news({ revision: 10 }));
            const gate = Promise.withResolvers<void>();
            android.removalGate = gate.promise;
            const removal = service.remove(machineId, { chatIds: ['cht_1'], revision: 11 });
            await waitFor(() => android.removed.length === 1, 'the pending removal');
            await service.deliver(machineId, news({ revision: 12 }));
            gate.resolve();
            await removal;
            await service.remove(machineId, { chatIds: ['cht_1'], revision: 13 });
            await service.deliver(machineId, news({ revision: 10 }));
            expect(android.sent).toHaveLength(3);
            expect(android.sent[1]!.revision).toBeGreaterThan(android.sent[0]!.revision!);
            expect(android.removed).toHaveLength(2);
            expect(android.removed[1]!.revision).toBeGreaterThan(android.sent[1]!.revision!);
        });

        test('a slow show cannot delay a read removal', async () => {
            const { service, machineId, android } = await statusPhone();
            const gate = Promise.withResolvers<void>();
            android.gate = gate.promise;
            const show = service.deliver(machineId, news({ revision: 10 }));
            await waitFor(() => android.sent.length === 1, 'the pending show');
            await service.remove(machineId, { chatIds: ['cht_1'], revision: 11 });
            expect(android.removed[0]!.revision).toBeGreaterThan(android.sent[0]!.revision!);
            gate.resolve();
            await show;
            await service.deliver(machineId, news({ revision: 10 }));
            expect(android.sent).toHaveLength(2);
        });

        test('token refresh keeps known recipients and targets their new token', async () => {
            const { service, machineId, android, token, register } = await statusPhone();
            await service.deliver(machineId, news({ revision: 10 }));
            await register(token, { drawsStatus: true });
            await register(token, { drawsStatus: true, token: 'rotated-android-token' });
            await service.remove(machineId, { chatIds: ['cht_1'], revision: 11 });
            expect(android.removed.map(({ token, chatIds }) => ({ token, chatIds }))).toEqual([
                { token: 'rotated-android-token', chatIds: ['cht_1'] },
            ]);
        });

        test('server restart keeps monotonic ordering after a computer database reset', async () => {
            const { service, store, machineId, android } = await statusPhone();
            await service.deliver(machineId, news({ revision: 5000 }));
            const restarted = new BackendPush(store, { android });
            await restarted.sync(machineId, {
                snapshotId: 'new',
                part: 0,
                complete: true,
                keepChatIds: [],
                revision: 1,
            });
            expect(android.removed).toHaveLength(1);
            expect(android.removed[0]!.revision).toBeGreaterThan(android.sent[0]!.revision!);
            await restarted.deliver(machineId, news({ revision: 2 }));
            expect(android.sent[1]!.revision).toBeGreaterThan(android.removed[0]!.revision);
        });

        test('partial and disconnected snapshots never remove chats from unseen later chunks', async () => {
            const { service, machineId, android } = await statusPhone();
            await service.deliver(machineId, news({ revision: 5 }));
            await service.deliver(machineId, news({ chatId: 'cht_2', revision: 6 }));
            await service.sync(machineId, {
                snapshotId: 'batch',
                part: 0,
                complete: false,
                keepChatIds: ['cht_1'],
                revision: 20,
            });
            expect(android.removed).toEqual([]);
            await service.sync(machineId, {
                snapshotId: 'batch',
                part: 1,
                complete: true,
                keepChatIds: ['cht_2'],
                revision: 20,
            });
            expect(android.removed).toEqual([]);
            await service.sync(machineId, {
                snapshotId: 'lost',
                part: 0,
                complete: false,
                keepChatIds: [],
                revision: 21,
            });
            service.disconnected(machineId);
            await service.sync(machineId, {
                snapshotId: 'lost',
                part: 1,
                complete: true,
                keepChatIds: [],
                revision: 21,
            });
            expect(android.removed).toEqual([]);
            await service.sync(machineId, {
                snapshotId: 'full',
                part: 0,
                complete: true,
                keepChatIds: ['cht_2'],
                revision: 22,
            });
            expect(android.removed.map(({ chatIds }) => chatIds)).toEqual([['cht_1']]);
        });

        test('a delivery-gap resync retries removals that FCM accepted but the phone missed', async () => {
            const { service, machineId, android, token, register } = await statusPhone();
            await service.deliver(machineId, news({ revision: 10 }));
            await service.remove(machineId, { chatIds: ['cht_1'], revision: 11 });
            await register(token, { drawsStatus: true });
            await service.sync(machineId, {
                snapshotId: 'gap',
                part: 0,
                complete: true,
                keepChatIds: [],
                revision: 11,
            });
            expect(android.removed.map(({ chatIds, revision }) => ({ chatIds, revision }))).toEqual([
                { chatIds: ['cht_1'], revision: expect.any(Number) },
                { chatIds: ['cht_1'], revision: expect.any(Number) },
            ]);
        });

        test('forgets old removals, which snapshots do not keep alive, and no notification that may still show', async () => {
            const { service, machineId, android, store } = await statusPhone();
            const day = 24 * 60 * 60_000;
            const snapshot = (snapshotId: string) => ({ snapshotId, part: 0, complete: true, keepChatIds: ['cht_2'] });
            const age = (ms: number) =>
                store.db.write(tx => tx.execute('UPDATE push_deliveries SET "updatedAt"=$1', [Date.now() - ms]));
            await service.deliver(machineId, news({ chatId: 'cht_1' }));
            await service.deliver(machineId, news({ chatId: 'cht_2' }));
            await service.remove(machineId, { chatIds: ['cht_1'] });
            await age(6 * day);
            await service.forgetExpired();
            await service.sync(machineId, snapshot('six-days'));
            expect(android.removed.map(({ chatIds }) => chatIds)).toEqual([['cht_1'], ['cht_1']]);
            await service.forgetExpired(Date.now() + 2 * day);
            await service.sync(machineId, snapshot('eight-days'));
            expect(android.removed).toHaveLength(2);
            await service.remove(machineId, { chatIds: ['cht_2'] });
            expect(android.removed.at(-1)?.chatIds).toEqual(['cht_2']);
        });

        test('removals bypass the real-push budget and never target a chat that was not sent', async () => {
            const { service, machineId, android } = await statusPhone();
            const chatIds = Array.from({ length: 31 }, (_, i) => `cht_${i}`);
            for (const chatId of chatIds) await service.deliver(machineId, news({ chatId, revision: 10 }));
            await service.remove(machineId, { chatIds, revision: 11 });
            expect(android.sent).toHaveLength(30);
            expect(android.removed[0]?.chatIds.sort()).toEqual(chatIds.slice(0, 30).sort());
        });

        test('tells the machine when the first phone comes and the last one signs out', async () => {
            const { pair, connect, signIn, register, call, android, rows } = await backend();
            const machine = await connect(await pair());
            await waitFor(() => machine.states.length === 1, 'the first state');
            const token = await signIn();
            expect(await register(token)).toEqual({ status: 200, body: { active: true } });
            await waitFor(() => machine.states.length === 2, 'the phone');
            expect(await register(token)).toEqual({ status: 200, body: { active: true } });
            await waitFor(() => machine.states.length === 3, 'the unchanged registration to request reconciliation');

            machine.push();
            await waitFor(() => android.sent.length === 1, 'the push');
            expect((await call(token, 'POST', '/v1/session/revoke')).status).toBe(200);
            expect(await rows()).toEqual([]);
            machine.push();
            await waitFor(() => machine.states.length === 4, 'the sign-out');
            expect(machine.states).toEqual([false, true, true, false]);
            expect(android.sent).toHaveLength(1);
        });

        test('the live socket of the app tells the machine as well', async () => {
            const { url, pair, connect, signIn, rows } = await backend();
            const machine = await connect(await pair());
            await waitFor(() => machine.states.length === 1, 'the first state');
            const client = await interactiveClient(url, await signIn());
            cleanup.push(() => client.socket.close());
            expect(await client.request('PUT', '/v1/session/push', phone())).toMatchObject({
                status: 200,
                body: { active: true },
            });
            await waitFor(() => machine.states.length === 2, 'the phone');
            expect(await client.request('PUT', '/v1/session/push', phone())).toMatchObject({
                status: 200,
                body: { active: true },
            });
            await waitFor(
                () => machine.states.length === 3,
                'the unchanged socket registration to request reconciliation'
            );
            expect(await client.request('DELETE', '/v1/session/push')).toMatchObject({ status: 200 });
            await waitFor(() => machine.states.length === 4, 'the phone to leave');
            expect(machine.states).toEqual([false, true, true, false]);
            expect(await rows()).toEqual([]);
        });

        test('sends the title, the words of the app in the language of the phone, and its sound', async () => {
            const { pair, connect, signIn, register, android, ios } = await backend();
            await register(await signIn(), { locale: 'ru-RU', attentionSound: false });
            await register(await signIn(), { platform: 'ios', token: 'AB'.repeat(32), locale: 'pt', replies: false });
            const paired = await pair();
            const machine = await connect(paired);
            for (const kind of ['completion', 'reply', 'attention', 'failure'] as const) machine.push(news({ kind }));
            await waitFor(() => android.sent.length === 4 && ios.sent.length === 3, 'the pushes');

            expect(android.sent[0]).toEqual({
                appId: 'app.clowdy.mobile',
                token: TOKEN,
                title: 'Fix the login',
                body: 'Готово',
                kind: 'completion',
                drawsStatus: 0,
                data: { projectId: 'prj_1', chatId: 'cht_1', machineId: paired.machine.id },
                sound: true,
            });
            expect(android.sent.map(({ body, sound }) => [body, sound])).toEqual([
                ['Готово', true],
                ['Ответил', true],
                ['Нужен твой ответ', false],
                ['Ошибка', false],
            ]);
            expect(ios.sent.map(({ body }) => body)).toEqual(['Finished', 'Needs your answer', 'Failed']);
            expect(ios.sent[0]!.token).toBe('ab'.repeat(32));
        });

        test('uses the registered drawing capability and passes only the cleaned Space name', async () => {
            const { pair, connect, signIn, register, android } = await backend();
            const token = await signIn();
            await register(token, { drawsStatus: true });
            const machine = await connect(await pair());
            machine.push({ ...news({ spaceName: '  Clowdy\napp\u0000 ' }), text: 'Never send the message' });
            await waitFor(() => android.sent.length === 1, 'the status push');
            expect(android.sent[0]).toMatchObject({ drawsStatus: 1, spaceName: 'Clowdy app' });
            expect(android.sent[0]).not.toHaveProperty('text');
            // An old app registering the same session restores plain FCM presentation.
            await register(token);
            machine.push(news());
            await waitFor(() => android.sent.length === 2, 'the plain push');
            expect(android.sent[1]).toMatchObject({ drawsStatus: 0 });
            expect(android.sent[1]).not.toHaveProperty('spaceName');
        });

        test('follows what each phone wants to hear', async () => {
            const { pair, connect, signIn, register, android } = await backend();
            for (const scope of ['chats', 'chats-and-threads', 'attention', 'none'] as const)
                await register(await signIn(), { scope, token: `token-of-phone-${scope}` });
            const machine = await connect(await pair());
            const heard = async (event: Partial<BackendPushEvent>) => {
                android.sent.length = 0;
                machine.push(news(event));
                await machine.settle();
                return android.sent.map(({ token }) => token.replace('token-of-phone-', '')).sort();
            };
            expect(await heard({})).toEqual(['chats', 'chats-and-threads']);
            expect(await heard({ thread: true })).toEqual(['chats-and-threads']);
            expect(await heard({ kind: 'failure' })).toEqual(['attention', 'chats', 'chats-and-threads']);
            expect(await heard({ kind: 'attention', thread: true })).toEqual(['attention', 'chats-and-threads']);
        });

        test('wakes every phone of the owner for an SSH key, whatever it wants to hear of chats', async () => {
            const rig = await backend({ webConfigured: true });
            const { pair, connect, signIn, register, call, url, android, ios, web, store, auth, user } = rig;
            await register(await signIn(), { scope: 'none', attentionSound: false, drawsStatus: true });
            await register(await signIn(), { platform: 'ios', token: 'ab'.repeat(32), scope: 'none', locale: 'ru' });
            const browser = await store.db.write(tx => auth.openSession(tx, user.id, url));
            expect(await call(browser.apiToken, 'PUT', '/v1/session/push', webSubscription())).toMatchObject({
                body: { active: true },
            });
            const machine = await connect(await pair());
            const wake = news({
                projectId: 'ssh-approval',
                chatId: 'ssh-approval',
                kind: 'ssh-approval',
                title: 'Box',
                eventId: 'ssh-approval:1',
            });
            machine.push(wake);
            await waitFor(() => android.sent.length === 1 && ios.sent.length === 1, 'the wakes');
            await machine.settle();
            const expected = {
                title: 'Box',
                kind: 'ssh-approval',
                sound: true,
                ttlSeconds: 90,
                eventId: 'ssh-approval:1',
            };
            expect(android.sent).toMatchObject([{ ...expected, body: 'Approve SSH key request' }]);
            expect(android.sent[0]).not.toHaveProperty('revision');
            expect(ios.sent).toMatchObject([{ ...expected, body: 'Подтвердите запрос SSH-ключа' }]);
            expect(web.sent).toEqual([]);
            expect(await store.db.read(tx => queryAll(tx, 'SELECT * FROM push_deliveries'))).toEqual([]);
            android.result = 'gone';
            machine.push(wake);
            await waitFor(async () => (await rig.rows()).length === 1, 'the dead token to go');
        });

        test('a worker sends an SSH wake, and no chat title, while no phone wants to hear of chats', async () => {
            const { url, store, pair, signIn, register, android } = await backend();
            await register(await signIn(), { scope: 'none' });
            const { machine, credential } = await pair();
            const directory = mkdtempSync(join(tmpdir(), 'clowdy-push-worker-'));
            const workerStore = new WorkerStore(directory);
            cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
            cleanup.push(() => workerStore.close());
            workerStore.saveMembership({
                backendId: store.backendId,
                machineId: machine.id,
                url,
                token: credential.token,
                ca: null,
            });
            const worker = new BackendWorker(workerStore, { version: '1.0.0', onPushState: () => undefined });
            cleanup.push(() => worker.stop());
            worker.start();
            await waitFor(() => worker.connected(store.backendId), 'the worker');
            worker.push(news());
            worker.push(news({ kind: 'ssh-approval', title: 'Box' }));
            await waitFor(() => android.sent.length > 0, 'the wake');
            expect(android.sent.map(({ title }) => title)).toEqual(['Box']);
        });

        test('a phone that wants nothing keeps the titles on the machine', async () => {
            const { pair, connect, signIn, register } = await backend();
            await register(await signIn(), { scope: 'none' });
            const machine = await connect(await pair());
            await waitFor(() => machine.states.length === 1, 'the state');
            expect(machine.states).toEqual([false]);
        });

        test('every way of ending a session takes its phone away', async () => {
            const { store, auth, admin, user, client, call, signIn, register, rows } = await backend();
            const credentialId = (token: string) => store.db.read(tx => store.credentialId(tx, token));
            const ends: Record<string, (token: string) => Promise<unknown>> = {
                unregister: token => call(token, 'DELETE', '/v1/session/push'),
                revoke: async token =>
                    call(client.token, 'POST', '/v1/credentials/revoke', { id: await credentialId(token) }),
                others: () => call(client.token, 'POST', '/v1/sessions/revoke-others', {}),
                'password change': () => store.db.write(tx => auth.revokeAll(tx, user.id)),
            };
            for (const [name, end] of Object.entries(ends)) {
                const token = await signIn();
                expect((await register(token)).body).toEqual({ active: true });
                expect(await rows()).toHaveLength(1);
                await end(token);
                expect(await rows(), name).toEqual([]);
            }
            await register(await signIn());
            expect((await call(admin.token, 'POST', `/v1/users/${user.id}/credentials`, {})).status).toBe(200);
            expect(await rows()).toEqual([]);

            const bob = await store.db.write(tx => store.createUser(tx, admin.principal, 'Bob'));
            await register(bob.credential.token);
            await call(admin.token, 'POST', `/v1/users/${bob.user.id}/state`, { disabled: true });
            expect(await rows()).toEqual([]);
        });

        test('a session that ran out or an account that is disabled hears nothing, even while its row is there', async () => {
            const { store, pair, connect, signIn, register, android, user, rows } = await backend();
            const token = await signIn();
            await register(token);
            const machine = await connect(await pair());
            const id = await store.db.read(tx => store.credentialId(tx, token));
            await store.db.write(tx =>
                tx.execute('UPDATE credential_lifecycle SET "expiresAt"=$1 WHERE id=$2', [Date.now() - 1, id])
            );
            machine.push();
            await machine.settle();
            expect(await rows()).toHaveLength(1);
            expect(android.sent).toEqual([]);

            await store.db.write(async tx => {
                await tx.execute('UPDATE credential_lifecycle SET "expiresAt"=NULL WHERE id=$1', [id]);
            });
            machine.push();
            await waitFor(() => android.sent.length === 1, 'the push of a live session');
            // Without the route, which would also close the connection.
            await store.db.write(tx => tx.execute('UPDATE users SET "disabledAt"=1 WHERE id=$1', [user.id]));
            machine.push();
            await machine.settle();
            expect(android.sent).toHaveLength(1);
        });

        test('forgets a dead token and tells the machine', async () => {
            const { pair, connect, signIn, register, android, rows } = await backend();
            await register(await signIn());
            const machine = await connect(await pair());
            await waitFor(() => machine.states.at(-1) === true, 'the phone');
            android.result = 'failed';
            machine.push();
            await machine.settle();
            expect(await rows()).toHaveLength(1);
            android.result = 'gone';
            machine.push();
            await waitFor(() => machine.states.at(-1) === false, 'the phone to be gone');
            expect(await rows()).toEqual([]);
        });

        test('a token belongs to the account that registered it last', async () => {
            const { store, admin, pair, connect, signIn, register, android, rows } = await backend();
            const bob = await store.db.write(tx => store.createUser(tx, admin.principal, 'Bob'));
            await register(await signIn());
            await register(bob.credential.token);
            expect(await rows()).toHaveLength(1);
            const ada = await connect(await pair());
            const his = await connect(await pair(bob.user.id));
            ada.push();
            his.push(news({ chatId: 'cht_bob' }));
            await waitFor(() => android.sent.length > 0, 'the push for Bob');
            await ada.settle();
            expect(android.sent.map(({ data }) => data.chatId)).toEqual(['cht_bob']);
        });

        test('keeps a bounded number of phones for an account, the latest ones', async () => {
            const { signIn, register, rows } = await backend();
            for (let i = 0; i < 12; i++) {
                await register(await signIn(), { token: `token-of-phone-${i}` });
                await Bun.sleep(2);
            }
            const tokens = (await rows()).map(({ token }) => token);
            expect(tokens).toHaveLength(10);
            expect(tokens).not.toContain('token-of-phone-1');
            expect(tokens).toContain('token-of-phone-11');
        });

        test('only an app session registers, and only with a token of its platform', async () => {
            const { store, auth, user, admin, pair, url, call, signIn, register, rows } = await backend();
            const token = await signIn();
            for (const fields of [
                { token: 'short' },
                { token: 'has spaces in the token' },
                { token: 'x'.repeat(2000) },
                { platform: 'ios', token: TOKEN },
                { platform: 'ios', token: 'abc'.repeat(33) },
                { platform: 'web' },
                { appId: 'com.example.other' },
                { locale: 'not a locale' },
                { scope: 'all' },
                { extra: true },
                { drawsStatus: false },
                { platform: 'ios', token: 'ab'.repeat(32), drawsStatus: true },
            ])
                expect((await register(token, fields as never)).status, JSON.stringify(fields)).toBe(400);
            const browser = await store.db.write(tx => auth.openSession(tx, user.id, url));
            const { credential } = await pair();
            expect((await register(browser.apiToken)).status).toBe(403);
            expect((await call(browser.apiToken, 'DELETE', '/v1/session/push')).status).toBe(200);
            for (const other of [credential.token, admin.token]) {
                expect((await register(other)).status).toBe(403);
                expect((await call(other, 'DELETE', '/v1/session/push')).status).toBe(403);
            }
            expect(await rows()).toEqual([]);
        });

        test('browser sessions discover and manage push with session platform boundaries', async () => {
            const { store, auth, user, admin, url, call, signIn, pair, web } = await backend({ webConfigured: true });
            const browser = await store.db.write(tx => auth.openSession(tx, user.id, url));
            const desktop = await signIn();
            const input = webSubscription();
            for (const token of [desktop, browser.apiToken])
                expect(await call(token, 'GET', '/v1/session/push')).toEqual({
                    status: 200,
                    body: { web: { active: true, vapidPublicKey: web.vapidPublicKey } },
                });
            expect((await call(admin.token, 'GET', '/v1/session/push')).status).toBe(403);
            expect((await call((await pair()).credential.token, 'GET', '/v1/session/push')).status).toBe(403);
            expect((await call(desktop, 'PUT', '/v1/session/push', input)).status).toBe(400);
            expect((await call(browser.apiToken, 'PUT', '/v1/session/push', phone())).status).toBe(403);
            expect(await call(browser.apiToken, 'PUT', '/v1/session/push', input)).toEqual({
                status: 200,
                body: { active: true },
            });
            const read = () => store.db.read(tx => tx.all('SELECT * FROM web_push_registrations'));
            expect(await read()).toHaveLength(1);
            expect((await read())[0]).toMatchObject({ sessionId: browser.id, endpoint: input.endpoint });
            expect((await call(browser.apiToken, 'DELETE', '/v1/session/push')).status).toBe(200);
            expect(await read()).toEqual([]);
            for (const fields of [
                { endpoint: 'http://push.example.com/sub' },
                { endpoint: `https://push.example.com/${'x'.repeat(2048)}` },
                { p256dh: 'bad' },
                { p256dh: Buffer.alloc(65, 4).toString('base64url') },
                { auth: Buffer.alloc(15).toString('base64url') },
                { appId: 'app.clowdy.mobile' },
            ])
                expect((await call(browser.apiToken, 'PUT', '/v1/session/push', { ...input, ...fields })).status).toBe(
                    400
                );
        });

        test('browser push registration activates workers and applies notification preferences', async () => {
            const { store, auth, user, url, call, pair, connect, web } = await backend({ webConfigured: true });
            const browser = await store.db.write(tx => auth.openSession(tx, user.id, url));
            const paired = await pair();
            const machine = await connect(paired);
            await waitFor(() => machine.states.length === 1, 'inactive worker state');
            expect(machine.states).toEqual([false]);
            await call(browser.apiToken, 'PUT', '/v1/session/push', webSubscription({ locale: 'ru', replies: false }));
            await waitFor(() => machine.states.at(-1) === true, 'browser push activation');
            machine.push(news({ kind: 'attention', spaceName: 'Private space', eventId: 'cmp_1' }));
            machine.push(news({ kind: 'reply' }));
            await waitFor(() => web.sent.length === 1, 'browser attention push');
            await machine.settle();
            expect(web.sent).toHaveLength(1);
            expect(web.sent[0]).toMatchObject({
                title: 'Fix the login',
                body: 'Нужен твой ответ',
                kind: 'attention',
                sound: false,
                spaceName: 'Private space',
                eventId: 'cmp_1',
                data: { projectId: 'prj_1', chatId: 'cht_1', machineId: paired.machine.id },
            });
            await call(browser.apiToken, 'DELETE', '/v1/session/push');
            await waitFor(() => machine.states.at(-1) === false, 'browser push deactivation');
        });

        test('browser push configuration and registration work over the interactive socket', async () => {
            const { store, auth, user, url, pair, connect, web } = await backend({ webConfigured: true });
            const session = await store.db.write(tx => auth.openSession(tx, user.id, url));
            const machine = await connect(await pair());
            await waitFor(() => machine.states.length === 1, 'inactive worker state');
            const client = await interactiveClient(url, session.apiToken);
            cleanup.push(() => client.socket.close());
            expect(await client.request('GET', '/v1/session/push')).toMatchObject({
                status: 200,
                body: { web: { active: true, vapidPublicKey: web.vapidPublicKey } },
            });
            expect(await client.request('PUT', '/v1/session/push', webSubscription())).toMatchObject({
                status: 200,
                body: { active: true },
            });
            await waitFor(() => machine.states.at(-1) === true, 'web socket registration');
            expect(await client.request('DELETE', '/v1/session/push')).toMatchObject({ status: 200 });
            await waitFor(() => machine.states.at(-1) === false, 'web socket unregistration');
        });

        test('web endpoint follows the latest session and caps registrations per account', async () => {
            const { store, auth, user, url, call } = await backend({ webConfigured: true });
            const rows = () =>
                store.db.read(tx =>
                    tx.all<{ sessionId: string; endpoint: string }>('SELECT * FROM web_push_registrations')
                );
            const first = await store.db.write(tx => auth.openSession(tx, user.id, url));
            const second = await store.db.write(tx => auth.openSession(tx, user.id, url));
            const input = webSubscription();
            await call(first.apiToken, 'PUT', '/v1/session/push', input);
            await call(second.apiToken, 'PUT', '/v1/session/push', input);
            expect(await rows()).toHaveLength(1);
            expect((await rows())[0]!.sessionId).toBe(second.id);
            for (let i = 0; i < 12; i++) {
                const session = await store.db.write(tx => auth.openSession(tx, user.id, url));
                await call(
                    session.apiToken,
                    'PUT',
                    '/v1/session/push',
                    webSubscription({ endpoint: `https://push.example.com/${i}` })
                );
                await Bun.sleep(2);
            }
            expect(await rows()).toHaveLength(10);
            expect((await rows()).map(row => row.endpoint)).not.toContain('https://push.example.com/0');
            expect((await rows()).map(row => row.endpoint)).toContain('https://push.example.com/11');
        });

        test('web pushes ignore expired sessions and disabled users and forget expired registrations', async () => {
            const { store, auth, user, url, call, pair, web } = await backend({ webConfigured: true });
            const browser = await store.db.write(tx => auth.openSession(tx, user.id, url));
            await call(browser.apiToken, 'PUT', '/v1/session/push', webSubscription());
            const paired = await pair();
            const push = new BackendPush(store, { web });
            expect(await push.activeMachines(user.id)).toEqual(new Set([paired.machine.id]));
            await store.db.write(tx =>
                tx.execute('UPDATE browser_sessions SET "expiresAt"=$1 WHERE id=$2', [Date.now() - 1, browser.id])
            );
            expect(await push.activeMachines(user.id)).toEqual(new Set());
            await push.deliver(paired.machine.id, news());
            expect(web.sent).toEqual([]);
            await push.forgetExpired();
            expect(await store.db.read(tx => tx.all('SELECT * FROM web_push_registrations'))).toEqual([]);
            const next = await store.db.write(tx => auth.openSession(tx, user.id, url));
            await call(next.apiToken, 'PUT', '/v1/session/push', webSubscription());
            await store.db.write(tx => tx.execute('UPDATE users SET "disabledAt"=1 WHERE id=$1', [user.id]));
            expect(await push.activeMachines(user.id)).toEqual(new Set());
            await push.deliver(paired.machine.id, news());
            expect(web.sent).toEqual([]);
        });

        test('web gone responses preserve renewed subscriptions and remove only the matching registration', async () => {
            const { store, auth, user, url, call, pair, web } = await backend({ webConfigured: true });
            const browser = await store.db.write(tx => auth.openSession(tx, user.id, url));
            const input = webSubscription();
            await call(browser.apiToken, 'PUT', '/v1/session/push', input);
            const paired = await pair();
            const push = new BackendPush(store, { web });
            const changed = spyOn(push, 'changed');
            const rows = () => store.db.read(tx => tx.all('SELECT * FROM web_push_registrations'));
            const gate = Promise.withResolvers<void>();
            web.gate = gate.promise;
            web.result = 'gone';
            const sending = push.deliver(paired.machine.id, news());
            await waitFor(() => web.sent.length === 1, 'in-flight web push');
            await store.db.write(tx => push.registerWeb(tx, browser.id, input));
            gate.resolve();
            await sending;
            expect(await rows()).toHaveLength(1);
            web.gate = undefined;
            await push.deliver(paired.machine.id, news());
            expect(await rows()).toEqual([]);
            expect(changed).toHaveBeenCalled();
            await push.remove(paired.machine.id, { chatIds: ['cht_1'] });
            await push.sync(paired.machine.id, { snapshotId: 'snapshot_1', part: 0, complete: true, keepChatIds: [] });
            expect(web.sent).toHaveLength(2);
            changed.mockRestore();
        });

        test('a server without web keys reports inactive and keeps no browser subscription', async () => {
            const { store, auth, user, url, call } = await backend();
            const browser = await store.db.write(tx => auth.openSession(tx, user.id, url));
            expect(await call(browser.apiToken, 'GET', '/v1/session/push')).toEqual({
                status: 200,
                body: { web: { active: false } },
            });
            expect(await call(browser.apiToken, 'PUT', '/v1/session/push', webSubscription())).toEqual({
                status: 200,
                body: { active: false },
            });
            expect(await store.db.read(tx => tx.all('SELECT * FROM web_push_registrations'))).toEqual([]);
        });

        test('a server without keys says so, keeps no token and asks for no title', async () => {
            const { pair, connect, signIn, register, rows, android } = await backend({ isConfigured: false });
            const machine = await connect(await pair());
            expect(await register(await signIn())).toEqual({ status: 200, body: { active: false } });
            expect(await rows()).toEqual([]);
            machine.push();
            await waitFor(() => machine.states.length === 1, 'the state');
            await Bun.sleep(1200);
            expect(machine.states).toEqual([false]);
            expect(android.sent).toEqual([]);
            expect(machine.closed()).toBe(0);
        });

        test('an older worker hears nothing it does not know', async () => {
            const { pair, connect, signIn, register } = await backend();
            await register(await signIn());
            const paired = await pair();
            const machine = await connect(paired, false);
            await Bun.sleep(1200);
            expect(machine.states).toEqual([]);
        });

        test('drops what is not an event and what is too much, and keeps the connection', async () => {
            const { pair, connect, signIn, register, android } = await backend();
            await register(await signIn());
            const machine = await connect(await pair());
            for (const event of [
                null,
                'text',
                news({ title: 'x'.repeat(MAX_PUSH_TITLE_LENGTH + 1) }),
                news({ spaceName: 'x'.repeat(MAX_PUSH_TITLE_LENGTH + 1) }),
                news({ kind: 'advert' as never }),
                news({ chatId: '../etc' }),
                { ...news(), thread: 'yes' },
            ])
                machine.push(event);
            machine.push(news({ title: 'Two\nlines\u0000' }));
            await waitFor(() => android.sent.length === 1, 'the valid push');
            expect(android.sent[0]!.title).toBe('Two lines');
            for (let i = 0; i < 40; i++) machine.push();
            await waitFor(() => android.sent.length >= 30, 'the pushes within the limit');
            await machine.settle();
            await machine.settle();
            expect(android.sent).toHaveLength(30);
            expect(machine.closed()).toBe(0);
        });

        test('a slow provider holds up neither the machine nor the database', async () => {
            const { store, pair, connect, signIn, register, android, rows } = await backend();
            const token = await signIn();
            await register(token);
            const machine = await connect(await pair());
            const gate = Promise.withResolvers<void>();
            android.gate = gate.promise;
            android.result = 'gone';
            machine.push();
            machine.push(news({ chatId: 'cht_2' }));
            await waitFor(() => android.sent.length === 2, 'both pushes');
            await store.db.write(async () => undefined);
            // The phone registers again meanwhile: the late answer is about its earlier registration.
            await Bun.sleep(2);
            expect((await register(token)).body).toEqual({ active: true });
            gate.resolve();
            await machine.settle();
            expect(await rows()).toHaveLength(1);
        });

        test('never logs a title, Space name or token, and keeps no title or Space name', async () => {
            const spies = (['log', 'warn', 'error'] as const).map(name =>
                spyOn(console, name).mockImplementation(() => undefined)
            );
            try {
                const { store, pair, connect, signIn, register, android } = await backend();
                await register(await signIn());
                const machine = await connect(await pair());
                android.send = async () => {
                    throw new Error(`Fix the login to ${TOKEN}`);
                };
                machine.push(news({ spaceName: 'Private Space' }));
                await machine.settle();
                const written = JSON.stringify(spies.flatMap(({ mock }) => mock.calls));
                expect(written).toContain('A push was not delivered');
                expect(written).not.toContain('Fix the login');
                expect(written).not.toContain(TOKEN);
                expect(written).not.toContain('Private Space');
                const audit = await store.db.read(tx => tx.all('SELECT detail FROM audit_events'));
                expect(JSON.stringify(audit)).not.toContain('Fix the login');
                expect(JSON.stringify(audit)).not.toContain('Private Space');
            } finally {
                for (const spy of spies) spy.mockRestore();
            }
        });

        test('a chat on a computer reaches the phone, unless it is read first', async () => {
            const { url, store, pair, signIn, register, android, server } = await backend();
            const paired = await pair();
            const engine = new ScriptEngine(async function* () {
                yield { type: 'done', result: 'ok' };
            });
            const h = await startHarness({}, { engines: scriptEngines(engine) });
            cleanup.push(() => h.stop());
            const directory = mkdtempSync(join(tmpdir(), 'clowdy-push-worker-'));
            const workerStore = new WorkerStore(directory);
            cleanup.push(() => {
                workerStore.close();
                rmSync(directory, { recursive: true, force: true });
            });
            workerStore.saveMembership({
                backendId: store.backendId,
                url,
                machineId: paired.machine.id,
                token: paired.credential.token,
                ca: null,
            });
            const changes: boolean[] = [];
            const left: BackendPushEvent[] = [];
            const events = new WorkerPushEvents(
                h.store,
                event => {
                    left.push(event);
                    worker.push(event);
                },
                200,
                { remove: event => worker.removePush(event), sync: event => worker.syncPush(event) }
            );
            const worker = new BackendWorker(workerStore, {
                ops: {},
                onPushState: active => {
                    changes.push(active);
                    events.setActive(active);
                },
            });
            cleanup.push(() => {
                worker.stop();
                events.stop();
            });
            worker.start();
            await waitFor(() => worker.connected(store.backendId), 'the connection');
            const chatIn = (text: string) => {
                const { chat } = h.ok('chat.create', { projectId: h.personal.id });
                h.ok('chat.send', { chatId: chat.id, text });
                return chat.id as string;
            };
            const completionOf = (chatId: string) =>
                h
                    .published()
                    .find(
                        ({ data }) => data.type === 'chat.upserted' && data.chat.id === chatId && data.chat.completion
                    );

            const early = chatIn('Nobody is told');
            await waitFor(() => completionOf(early), 'the first chat');
            await Bun.sleep(400);
            expect(left).toEqual([]);

            const pushSession = await signIn();
            await register(pushSession, { drawsStatus: true });
            await waitFor(() => changes.length === 1, 'the phone');
            const chatId = chatIn('Fix the login');
            await waitFor(() => android.sent.length === 1, 'the push');
            expect(android.sent[0]).toMatchObject({
                body: 'Finished',
                spaceName: 'Personal',
                data: { projectId: h.personal.id, chatId, machineId: paired.machine.id },
            });

            const firstCompletion = getChat(h.store.db, chatId)!.completion!;
            upsertChatReadState(h.store, h.personal.id, { seen: { [chatId]: firstCompletion.id } });
            await waitFor(() => android.removed.length === 1, 'the read removal through the worker socket');
            expect(android.removed[0]).toMatchObject({
                chatIds: [chatId],
                machineId: paired.machine.id,
            });
            // Android reports a delivery gap by repeating the unchanged registration on resume.
            await register(pushSession, { drawsStatus: true });
            await waitFor(() => android.removed.length === 2, 'the unchanged registration to retry the removal');

            const read = chatIn('Read at once');
            await waitFor(() => completionOf(read), 'the second completion');
            const { completion } = getChat(h.store.db, read)!;
            upsertChatReadState(h.store, h.personal.id, { seen: { [read]: completion!.id } });
            await Bun.sleep(400);
            expect(left).toHaveLength(1);
            expect(android.removed).toHaveLength(2);

            server.workers.disconnect(paired.machine.id);
            await waitFor(() => changes.length === 3, 'the end of the connection');
            expect(changes).toEqual([true, true, false]);
        });
    });
}
