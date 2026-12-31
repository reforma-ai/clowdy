import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_PUSH_TITLE_LENGTH } from '@clowdy/protocol';
import { SQL } from 'bun';

import { BackendAuth } from '../src/backend/auth';
import { PostgresBackendDatabase, queryAll } from '../src/backend/database';
import { BackendMachines } from '../src/backend/machines';
import { migratePostgres } from '../src/backend/postgres/schema';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { WorkerPushEvents } from '../src/backend/worker/pushEvents';
import { WorkerStore } from '../src/backend/worker/store';
import { BackendWorker } from '../src/backend/worker/worker';
import { getChat } from '../src/db/chats';
import { upsertChatReadState } from '../src/db/clientState';
import { interactiveClient } from './backend-interactive-helper';
import { cleanTempDirs, ScriptEngine, scriptEngines, startHarness, waitFor } from './helpers';

import type { BackendPushEvent, BackendPushRegistration } from '@clowdy/protocol';
import type { PushMessage, PushProvider, PushResult, PushTarget } from '../src/backend/push/provider';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
    await cleanTempDirs();
});

class FakeProvider implements PushProvider {
    readonly sent: (PushTarget & PushMessage)[] = [];
    result: PushResult = 'sent';
    gate: Promise<void> | undefined;

    async send({ appId, token, drawsStatus }: PushTarget, message: PushMessage): Promise<PushResult> {
        this.sent.push({ appId, token, drawsStatus, ...message });
        await this.gate;
        return this.result;
    }
}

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
const news = (fields: Partial<BackendPushEvent> = {}): BackendPushEvent => ({
    projectId: 'prj_1',
    chatId: 'cht_1',
    kind: 'completion',
    thread: false,
    title: 'Fix the login',
    ...fields,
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

        async function backend({ isConfigured = true } = {}) {
            const directory = mkdtempSync(join(tmpdir(), 'clowdy-push-'));
            cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
            const store = await openStore(directory);
            cleanup.push(() => store.close());
            const { admin, client, user } = (await store.db.write(tx => store.bootstrap(tx)))!;
            const auth = new BackendAuth(store);
            const machines = new BackendMachines(store);
            const android = new FakeProvider();
            const ios = new FakeProvider();
            const server = startBackend(store, {
                ...(isConfigured && { push: { android, ios } }),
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
                call,
                signIn,
                register,
                rows,
                pair,
                connect,
                server,
            };
        }

        test('tells the machine when the first phone comes and the last one signs out', async () => {
            const { pair, connect, signIn, register, call, android, rows } = await backend();
            const machine = await connect(await pair());
            await waitFor(() => machine.states.length === 1, 'the first state');
            const token = await signIn();
            expect(await register(token)).toEqual({ status: 200, body: { active: true } });
            await waitFor(() => machine.states.length === 2, 'the phone');

            machine.push();
            await waitFor(() => android.sent.length === 1, 'the push');
            expect((await call(token, 'POST', '/v1/session/revoke')).status).toBe(200);
            expect(await rows()).toEqual([]);
            machine.push();
            await waitFor(() => machine.states.length === 3, 'the sign-out');
            expect(machine.states).toEqual([false, true, false]);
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
            expect(await client.request('DELETE', '/v1/session/push')).toMatchObject({ status: 200 });
            await waitFor(() => machine.states.length === 3, 'the phone to leave');
            expect(machine.states).toEqual([false, true, false]);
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
            for (const other of [browser.apiToken, credential.token, admin.token]) {
                expect((await register(other)).status).toBe(403);
                expect((await call(other, 'DELETE', '/v1/session/push')).status).toBe(403);
            }
            expect(await rows()).toEqual([]);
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
                200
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

            await register(await signIn());
            await waitFor(() => changes.length === 1, 'the phone');
            const chatId = chatIn('Fix the login');
            await waitFor(() => android.sent.length === 1, 'the push');
            expect(android.sent[0]).toMatchObject({
                body: 'Finished',
                spaceName: 'Personal',
                data: { projectId: h.personal.id, chatId, machineId: paired.machine.id },
            });

            const read = chatIn('Read at once');
            await waitFor(() => completionOf(read), 'the second completion');
            const { completion } = getChat(h.store.db, read)!;
            upsertChatReadState(h.store, h.personal.id, { seen: { [read]: completion!.id } });
            await Bun.sleep(400);
            expect(left).toHaveLength(1);

            server.workers.disconnect(paired.machine.id);
            await waitFor(() => changes.length === 2, 'the end of the connection');
            expect(changes).toEqual([true, false]);
        });
    });
}
