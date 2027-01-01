import { SSH_RELAY_MAX_FRAME_BYTES, SSH_RELAY_SUBPROTOCOL, terminalTokenProtocol } from '@clowdy/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMobileBackendsBridge, type MobileBackendsOptions } from './mobileBackends';

const CLOUD = 'https://cloud.clowdy.app';
const CUSTOM = 'https://work.example';
const CLOUD_TOKEN = 'cloud_credential_1234567890123456';
const CUSTOM_TOKEN = 'custom_credential_123456789012345';
const NOW = 1_800_000_000_000;
const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function boundary(
    options: { saved?: object[]; secrets?: Record<string, string>; secretFailure?: boolean; now?: () => number } = {}
) {
    const preferences = new Map<string, string>();
    const secrets = new Map(Object.entries(options.secrets ?? {}));
    if (options.saved) preferences.set('clowdy:mobile:backends', JSON.stringify(options.saved));
    const requests: { url: string; method: string; headers: Headers; body: Record<string, unknown> }[] = [];
    let reply: (request: (typeof requests)[number]) => Response | Promise<Response> = request => {
        if (request.url.endsWith('/v1/identity'))
            return json({
                backendId: request.url.startsWith(CLOUD) ? 'cloud-backend' : 'custom-backend',
                principal: { kind: 'client' },
                user: { id: 'member-1', name: 'Max' },
            });
        return json({ ok: true });
    };
    const dependencies: MobileBackendsOptions = {
        preferences: {
            get: async ({ key }) => ({ value: preferences.get(key) ?? null }),
            set: async ({ key, value }) => {
                preferences.set(key, value);
            },
            remove: async ({ key }) => {
                preferences.delete(key);
            },
        },
        secrets: {
            secretGet: async ({ key }) => {
                if (options.secretFailure) throw new Error('Key invalidated');
                return { value: secrets.get(key) ?? null };
            },
            secretSet: async ({ key, value }) => {
                secrets.set(key, value);
            },
            secretDelete: async ({ key }) => {
                secrets.delete(key);
            },
        },
        fetch: async (input, init) => {
            const request = {
                url: String(input),
                method: init?.method ?? 'GET',
                headers: new Headers(init?.headers),
                body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
            };
            requests.push(request);
            return reply(request);
        },
        now: options.now ?? (() => NOW),
        closeBrowser: vi.fn(async () => {}),
        deviceName: 'Clowdy on iPhone',
    };
    const controller = createMobileBackendsBridge(dependencies);
    return {
        controller,
        bridge: controller.bridge,
        requests,
        preferences,
        secrets,
        dependencies,
        respond: (next: typeof reply) => {
            reply = next;
        },
    };
}

function signInServer(
    env: ReturnType<typeof boundary>,
    {
        poll,
        backendId = 'cloud-backend',
    }: { poll?: (request: (typeof env.requests)[number]) => Response | Promise<Response>; backendId?: string } = {}
) {
    env.respond(request => {
        if (request.url.endsWith('/auth/desktop/start'))
            return json({
                id: 'transaction-123',
                pollSecret: 'secret_123456789012345678901',
                state: request.body.state,
                backendId,
                verificationCode: 'ABCD-EFGH',
                expiresAt: NOW + 300_000,
            });
        if (request.url.endsWith('/auth/desktop/poll'))
            return (
                poll?.(request) ??
                json({
                    status: 'complete',
                    state: request.body.state,
                    backendId,
                    expiresAt: NOW + 60_000,
                    credential: { token: CLOUD_TOKEN, principal: { kind: 'client', backendId, userId: 'member-1' } },
                })
            );
        if (request.url.endsWith('/v1/identity'))
            return json({
                backendId,
                principal: { kind: 'client', backendId, userId: 'member-1' },
                user: {
                    id: 'member-1',
                    name: 'Max',
                    email: 'max@example.com',
                    avatar: { kind: 'uploaded', updatedAt: 123 },
                },
            });
        return json({ ok: true });
    });
}

afterEach(() => {
    vi.useRealTimers();
});

describe('mobile backend connections', () => {
    it('keeps Cloud available and persists custom servers without credentials in Preferences', async () => {
        const env = boundary();
        expect(await env.bridge.list()).toMatchObject([
            { id: 'cloud', builtin: true, url: CLOUD, status: 'signedOut' },
        ]);
        const custom = await env.bridge.addRemote({ name: 'Work', url: CUSTOM, token: CUSTOM_TOKEN });
        expect(await env.bridge.list()).toMatchObject([
            { id: 'cloud', status: 'signedOut' },
            { id: custom.id, url: CUSTOM, backendId: 'custom-backend', status: 'connected' },
        ]);
        expect(env.secrets.get(`clowdy:backend:${custom.id}`)).toBe(CUSTOM_TOKEN);
        expect(env.preferences.get('clowdy:mobile:backends')).not.toContain(CUSTOM_TOKEN);
        expect(await createMobileBackendsBridge(env.dependencies).bridge.list()).toMatchObject([
            { id: 'cloud' },
            { id: custom.id, status: 'connected' },
        ]);
    });

    it('sends each request with only its server credential', async () => {
        const env = boundary({ secrets: { 'clowdy:backend:cloud': CLOUD_TOKEN } });
        const custom = await env.bridge.addRemote({ name: 'Work', url: CUSTOM, token: CUSTOM_TOKEN });
        env.requests.length = 0;
        await Promise.all([
            env.bridge.request({ connectionId: 'cloud', method: 'GET', path: '/v1/spaces' }),
            env.bridge.request({ connectionId: custom.id, method: 'GET', path: '/v1/machines' }),
        ]);
        expect(
            env.requests.map(request => [
                request.url,
                request.headers.get('authorization'),
                request.headers.get('x-clowdy-backend-protocol'),
            ])
        ).toEqual([
            [`${CLOUD}/v1/spaces`, `Bearer ${CLOUD_TOKEN}`, '1'],
            [`${CUSTOM}/v1/machines`, `Bearer ${CUSTOM_TOKEN}`, '1'],
        ]);
    });

    it.each([false, true])(
        'recovers a missing or invalidated keystore entry (%s) as signed out',
        async secretFailure => {
            const env = boundary({
                secretFailure,
                saved: [{ id: 'work', name: 'Work', url: CUSTOM, backendId: 'custom-backend' }],
            });
            expect(await env.bridge.list()).toMatchObject([
                { id: 'cloud', status: 'signedOut' },
                { id: 'work', status: 'signedOut' },
            ]);
            expect(await env.bridge.request({ connectionId: 'work', method: 'GET', path: '/v1/spaces' })).toEqual({
                ok: false,
                status: 401,
                error: 'unauthorized',
            });
            expect(env.requests).toEqual([]);
        }
    );

    it('refuses saved credentials after their expiry without sending them', async () => {
        const env = boundary({
            saved: [{ id: 'cloud', name: 'Cloud', url: CLOUD, backendId: 'cloud-backend', expiresAt: NOW - 1 }],
            secrets: { 'clowdy:backend:cloud': CLOUD_TOKEN },
        });
        expect(await env.bridge.request({ connectionId: 'cloud', method: 'GET', path: '/v1/spaces' })).toEqual({
            ok: false,
            status: 401,
            error: 'unauthorized',
        });
        expect(await env.bridge.list()).toMatchObject([{ status: 'signedOut' }]);
        expect(env.requests).toEqual([]);
    });

    it('marks a backend 401 unauthorized while keeping the revocable credential', async () => {
        const env = boundary({ secrets: { 'clowdy:backend:cloud': CLOUD_TOKEN } });
        await env.bridge.list();
        env.respond(() => json({ error: 'unauthorized' }, 401));
        expect(await env.bridge.request({ connectionId: 'cloud', method: 'GET', path: '/v1/spaces' })).toEqual({
            ok: false,
            status: 401,
            error: 'unauthorized',
        });
        expect(await env.bridge.list()).toMatchObject([{ status: 'unauthorized' }]);
        expect(env.secrets.get('clowdy:backend:cloud')).toBe(CLOUD_TOKEN);
    });

    it.each([
        '/v1/pair',
        '/v1/worker/connect',
        '/v1/client-trust/physical-requests',
        '/v1/client-trust/physical-code',
        '/v1/../auth/session',
        '/v1/%2e%2e/auth/session',
    ])('blocks non-client route %s before native I/O', async path => {
        const env = boundary();
        expect(await env.bridge.request({ connectionId: 'cloud', method: 'POST', path })).toEqual({
            ok: false,
            status: 403,
            error: 'forbidden',
        });
        expect(env.requests).toEqual([]);
    });

    it.each(['http://work.example', 'https://user:password@work.example', 'https://work.example/path'])(
        'refuses unsafe server origin %s',
        async url => {
            const env = boundary();
            await expect(env.bridge.addRemote({ name: 'Work', url, token: CUSTOM_TOKEN })).rejects.toThrow();
            expect(env.requests).toEqual([]);
        }
    );

    it('accepts HTTP loopback development origins', async () => {
        const env = boundary();
        expect(
            await env.bridge.addRemote({ name: 'Dev', url: 'http://127.0.0.1:3344', token: CUSTOM_TOKEN })
        ).toMatchObject({ url: 'http://127.0.0.1:3344', status: 'connected' });
    });

    it('does not let a different backend replace the identity saved at a server origin', async () => {
        const env = boundary({
            saved: [{ id: 'cloud', name: 'Cloud', url: CLOUD, backendId: 'original-backend' }],
            secrets: { 'clowdy:backend:cloud': CLOUD_TOKEN },
        });
        expect(await env.bridge.list()).toMatchObject([{ backendId: 'original-backend', status: 'unauthorized' }]);
    });

    it('blocks further client I/O after a saved backend identity changes', async () => {
        const env = boundary({
            saved: [{ id: 'cloud', name: 'Cloud', url: CLOUD, backendId: 'original-backend' }],
            secrets: { 'clowdy:backend:cloud': CLOUD_TOKEN },
        });
        await env.bridge.list();
        env.requests.length = 0;
        expect(await env.bridge.request({ connectionId: 'cloud', method: 'GET', path: '/v1/spaces' })).toEqual({
            ok: false,
            status: 409,
            error: 'backend_mismatch',
        });
        await expect(env.bridge.ensureWorkspace!({ connectionId: 'cloud', machineId: 'machine-1' })).rejects.toThrow();
        expect(env.requests).toEqual([]);
    });

    it('verifies organization ownership before opening its administration page', async () => {
        const env = boundary({ secrets: { 'clowdy:backend:cloud': CLOUD_TOKEN } });
        const open = vi.fn();
        env.dependencies.openExternal = open;
        await env.bridge.list();
        env.respond(request =>
            request.url.endsWith('/v1/identity')
                ? json({
                      backendId: 'cloud-backend',
                      principal: { kind: 'client' },
                      user: { id: 'member-1', name: 'Max' },
                  })
                : json({ id: 'space-1', teamId: 'other-org' })
        );
        await expect(
            env.bridge.openAdministration('cloud', { organizationId: 'org-1', spaceId: 'space-1' })
        ).rejects.toThrow();
        expect(open).not.toHaveBeenCalled();
        env.respond(request =>
            request.url.endsWith('/v1/identity')
                ? json({
                      backendId: 'cloud-backend',
                      principal: { kind: 'client' },
                      user: { id: 'member-1', name: 'Max' },
                  })
                : json({ id: 'space-1', teamId: 'org-1' })
        );
        await env.bridge.openAdministration('cloud', { organizationId: 'org-1', spaceId: 'space-1' });
        expect(open).toHaveBeenCalledWith(`${CLOUD}/?organization=org-1&page=space&space=space-1`);
    });

    it('probes workspace health and returns an authenticated backend tunnel', async () => {
        const env = boundary({ secrets: { 'clowdy:backend:cloud': CLOUD_TOKEN } });
        await env.bridge.list();
        env.respond(() =>
            json({
                ok: true,
                workspace: { revision: 5, operations: ['health', 'snapshot', 'interactive', 'workspace-command'] },
            })
        );
        expect(await env.bridge.ensureWorkspace!({ connectionId: 'cloud', machineId: 'machine-1' })).toEqual({
            daemonId: 'enrolled:cloud:machine-1',
            url: `${CLOUD}/v1/machines/machine-1/daemon`,
            token: CLOUD_TOKEN,
            status: 'connected',
            backendTunnel: true,
            capabilities: { revision: 5, operations: ['health', 'snapshot', 'interactive', 'workspace-command'] },
        });
    });
});

class FakeSocket {
    static all: FakeSocket[] = [];
    onopen?: () => void;
    onclose?: () => void;
    onerror?: () => void;
    onmessage?: (event: { data: unknown }) => void;
    protocol = '';
    bufferedAmount = 0;
    sent: string[] = [];
    close = vi.fn(() => this.onclose?.());
    constructor(
        readonly url: string,
        readonly protocols: string[]
    ) {
        FakeSocket.all.push(this);
    }
    open(protocol = SSH_RELAY_SUBPROTOCOL) {
        this.protocol = protocol;
        this.onopen?.();
    }
    send(data: string) {
        this.sent.push(data);
    }
}

describe('SSH key relay', () => {
    const DAEMON = 'enrolled:cloud:machine-1';
    const operations = ['health', 'snapshot', 'interactive', 'workspace-command', 'ssh-agent-relay'];

    async function relay({ offered = operations, user = 'member-1' } = {}) {
        FakeSocket.all = [];
        const env = boundary({ secrets: { 'clowdy:backend:cloud': CLOUD_TOKEN } });
        env.dependencies.WebSocket = FakeSocket as unknown as typeof WebSocket;
        const controller = createMobileBackendsBridge(env.dependencies);
        const state = { health: 200, revision: 9, offered, user, identity: 200 };
        env.respond(({ url }) => {
            if (url.endsWith('/v1/identity'))
                return json(
                    {
                        backendId: 'cloud-backend',
                        principal: { kind: 'client' },
                        user: { id: state.user, name: 'Max' },
                    },
                    state.identity
                );
            if (url.endsWith('/v1/machines')) return json([{ id: 'machine-1', name: 'build-box' }]);
            return json({ ok: true, workspace: { revision: state.revision, operations: state.offered } }, state.health);
        });
        await controller.bridge.list();
        const ensure = () => controller.bridge.ensureWorkspace!({ connectionId: 'cloud', machineId: 'machine-1' });
        const handlers = { onOpen: vi.fn(), onMessage: vi.fn(), onClose: vi.fn() };
        const abort = new AbortController();
        const open = async () => {
            const opened = controller.openSshRelay(DAEMON, handlers, abort.signal);
            opened.catch(() => undefined);
            await vi.waitFor(() => expect(FakeSocket.all.length).toBeGreaterThan(0));
            return { opened, socket: FakeSocket.all.at(-1)! };
        };
        return { ...env, controller, state, ensure, handlers, abort, open };
    }

    it('offers connected devices that take keys, by account, and keeps them through another probe', async () => {
        const env = await relay();
        const changed = vi.fn();
        env.controller.onSshRelayChange(changed);
        expect(env.controller.sshRelayTargets()).toEqual([]);
        await env.ensure();
        const [target] = env.controller.sshRelayTargets();
        expect(target).toMatchObject({
            daemonId: DAEMON,
            machineId: 'machine-1',
            deviceKey: 'cloud-backend:member-1:machine-1',
            revision: 9,
        });
        expect(changed).toHaveBeenCalled();
        const probing = env.ensure();
        expect(env.controller.sshRelayTargets()).toHaveLength(1);
        await probing;
        expect(env.controller.sshRelayTargets()[0]!.connected).toBe(target!.connected);

        env.state.revision = 8;
        await env.ensure();
        expect(target!.connected.aborted).toBe(true);
        const [older] = env.controller.sshRelayTargets();
        expect(older!.revision).toBe(8);
        env.state.health = 503;
        await env.ensure();
        expect(older!.connected.aborted).toBe(true);
        expect(env.controller.sshRelayTargets()).toEqual([]);
    });

    it('offers no device that takes no keys, lost its backend or belongs to another account', async () => {
        const env = await relay({ offered: operations.slice(0, -1) });
        await env.ensure();
        expect(env.controller.sshRelayTargets()).toEqual([]);
        env.state.offered = operations;
        await env.ensure();
        expect(env.controller.sshRelayTargets()).toHaveLength(1);
        env.state.identity = 503;
        await env.controller.bridge.retry('cloud');
        expect(env.controller.sshRelayTargets()).toEqual([]);
        env.state.identity = 200;
        await env.controller.bridge.retry('cloud');
        expect(env.controller.sshRelayTargets()).toHaveLength(1);
        env.state.user = 'member-2';
        await env.controller.bridge.retry('cloud');
        expect(env.controller.sshRelayTargets()).toEqual([]);
    });

    it('opens the channel with the token apart from the address, and learns the name of the device', async () => {
        const env = await relay();
        await env.ensure();
        const { opened, socket } = await env.open();
        expect(socket.url).toBe('wss://cloud.clowdy.app/v1/machines/machine-1/daemon/v1/ssh-agent/relay');
        expect(socket.protocols).toEqual([SSH_RELAY_SUBPROTOCOL, terminalTokenProtocol(CLOUD_TOKEN)]);
        socket.open();
        await opened;
        const { send } = env.handlers.onOpen.mock.calls[0]![0];
        send({ type: 'active' });
        expect(socket.sent).toEqual(['{"type":"active"}']);
        socket.onmessage!({ data: '{"type":"close","connection":"c1"}' });
        expect(env.handlers.onMessage).toHaveBeenCalledWith({ type: 'close', connection: 'c1' });
        await vi.waitFor(() => expect(env.controller.sshRelayTargets()[0]!.name).toBe('build-box'));
        socket.onclose!();
        socket.onclose!();
        send({ type: 'active' });
        expect(env.handlers.onClose).toHaveBeenCalledTimes(1);
        expect(socket.sent).toHaveLength(1);
    });

    it.each([
        ['a malformed message', '{"type":"other"}'],
        ['a binary message', new Blob([])],
        ['a message that is too large', ' '.repeat(SSH_RELAY_MAX_FRAME_BYTES + 1)],
    ])('closes on %s', async (_, data) => {
        const env = await relay();
        await env.ensure();
        const { opened, socket } = await env.open();
        socket.open();
        await opened;
        socket.onmessage!({ data });
        expect(socket.close).toHaveBeenCalled();
        expect(env.handlers.onMessage).not.toHaveBeenCalled();
        expect(env.handlers.onClose).toHaveBeenCalledTimes(1);
    });

    it('closes with its caller or the device, and fails when it never opened', async () => {
        const env = await relay();
        await env.ensure();
        const first = await env.open();
        first.socket.open('another.protocol');
        await expect(first.opened).rejects.toThrow();
        expect(env.handlers.onOpen).not.toHaveBeenCalled();
        expect(env.handlers.onClose).not.toHaveBeenCalled();

        FakeSocket.all = [];
        const second = await env.open();
        second.socket.open();
        await second.opened;
        await env.controller.bridge.signOut('cloud');
        expect(second.socket.close).toHaveBeenCalled();
        expect(env.handlers.onClose).toHaveBeenCalledTimes(1);
        await expect(env.controller.openSshRelay(DAEMON, env.handlers, env.abort.signal)).rejects.toThrow();
    });

    it('connects a machine a push names, and tells when another try is worth it', async () => {
        const env = await relay();
        expect(await env.controller.ensureMachine('machine-1')).toBe(true);
        expect(env.controller.sshRelayTargets()).toMatchObject([{ machineId: 'machine-1', name: 'build-box' }]);
        const before = env.requests.length;
        expect(await env.controller.ensureMachine('not-listed')).toBe(true);
        expect(env.requests.slice(before).map(({ url }) => url)).toEqual([`${CLOUD}/v1/machines`]);
        expect(await env.controller.ensureMachine('../identity')).toBe(true);
        expect(env.requests).toHaveLength(before + 1);
        env.state.health = 503;
        expect(await env.controller.ensureMachine('machine-1')).toBe(false);
        env.state.identity = 503;
        await env.controller.bridge.retry('cloud');
        expect(await env.controller.ensureMachine('machine-1')).toBe(false);
    });
});

describe('revoke-first sign out', () => {
    it.each([200, 401])('forgets the credential only after revocation status %s', async status => {
        const env = boundary({ secrets: { 'clowdy:backend:cloud': CLOUD_TOKEN } });
        await env.bridge.list();
        let release!: (response: Response) => void;
        env.respond(
            () =>
                new Promise(resolve => {
                    release = resolve;
                })
        );
        const signOut = env.bridge.signOut('cloud');
        await vi.waitFor(() => {
            expect(release).toBeTypeOf('function');
        });
        expect(env.secrets.get('clowdy:backend:cloud')).toBe(CLOUD_TOKEN);
        release(json({ ok: status === 200 }, status));
        expect(await signOut).toMatchObject({ status: 'signedOut', user: null });
        expect(env.secrets.has('clowdy:backend:cloud')).toBe(false);
    });

    it.each(['offline', 'server-error'])('keeps the credential when revocation fails with %s', async failure => {
        const env = boundary({ secrets: { 'clowdy:backend:cloud': CLOUD_TOKEN } });
        await env.bridge.list();
        env.respond(() => {
            if (failure === 'offline') throw new TypeError('Offline');
            return json({ error: 'unavailable' }, 503);
        });
        await expect(env.bridge.signOut('cloud')).rejects.toThrow();
        expect(env.secrets.get('clowdy:backend:cloud')).toBe(CLOUD_TOKEN);
        expect(await env.bridge.list()).toMatchObject([{ status: 'connected' }]);
    });

    it('sends DELETE /v1/session/push before revoke without blocking sign out when it stalls or fails', async () => {
        const env = boundary({ secrets: { 'clowdy:backend:cloud': CLOUD_TOKEN } });
        await env.bridge.list();
        env.requests.length = 0;
        const stop = env.controller.onBeforeSignOut((_id, deletePush) => deletePush());
        env.respond(request => {
            if (request.url.endsWith('/v1/session/push')) {
                return new Promise(() => undefined);
            }
            return json({ ok: true });
        });
        const signedOut = await env.bridge.signOut('cloud');
        expect(signedOut).toMatchObject({ status: 'signedOut', user: null });
        expect(env.requests.map(req => [req.method, new URL(req.url).pathname])).toEqual([
            ['DELETE', '/v1/session/push'],
            ['POST', '/v1/session/revoke'],
        ]);
        stop();
    });
});

describe('mobile device grant sign in', () => {
    it('publishes the code before browser opening and wakes the poll to save a native credential', async () => {
        const env = boundary();
        await env.bridge.list();
        signInServer(env);
        const snapshots: unknown[] = [];
        env.bridge.onSignInChange(value => snapshots.push(value));
        const signedIn = env.bridge.signIn({ connectionId: 'cloud' });
        await vi.waitFor(async () => {
            expect(await env.bridge.pendingSignIn()).toMatchObject({
                connectionId: 'cloud',
                verificationCode: 'ABCD-EFGH',
                loopback: false,
                expiresAt: NOW + 300_000,
            });
        });
        const pending = await env.bridge.pendingSignIn();
        const start = env.requests[0]!;
        expect(start.body).toEqual({ state: expect.any(String), deviceName: 'Clowdy on iPhone' });
        expect(new URL(pending!.authorizeUrl!).searchParams.get('desktop')).toBe('transaction-123');
        expect(env.requests.some(request => request.url.endsWith('/auth/desktop/poll'))).toBe(false);
        env.controller.wakeSignInPoll();
        expect(await signedIn).toMatchObject({
            id: 'cloud',
            backendId: 'cloud-backend',
            status: 'connected',
            user: { id: 'member-1' },
        });
        expect(env.secrets.get('clowdy:backend:cloud')).toBe(CLOUD_TOKEN);
        expect(env.preferences.get('clowdy:mobile:backends')).not.toContain(CLOUD_TOKEN);
        expect(env.dependencies.closeBrowser).toHaveBeenCalledOnce();
        expect(snapshots.at(-1)).toBeNull();
    });

    it('hydrates the approved account profile before reporting sign in complete', async () => {
        const env = boundary();
        await env.bridge.list();
        signInServer(env);
        const signedIn = env.bridge.signIn({ connectionId: 'cloud' });
        await vi.waitFor(async () => {
            expect(await env.bridge.pendingSignIn()).not.toBeNull();
        });
        env.controller.wakeSignInPoll();
        expect(await signedIn).toMatchObject({
            user: {
                id: 'member-1',
                name: 'Max',
                email: 'max@example.com',
                avatar: { kind: 'uploaded', updatedAt: 123 },
            },
        });
        expect(await env.bridge.list()).toMatchObject([
            { status: 'connected', user: { name: 'Max', email: 'max@example.com' } },
        ]);
    });

    it('rejects a different principal returned during profile hydration', async () => {
        const env = boundary();
        await env.bridge.list();
        signInServer(env);
        const signedIn = env.bridge.signIn({ connectionId: 'cloud' });
        const rejected = expect(signedIn).rejects.toMatchObject({ reason: 'mismatch' });
        await vi.waitFor(async () => {
            expect(await env.bridge.pendingSignIn()).not.toBeNull();
        });
        env.respond(request =>
            request.url.endsWith('/auth/desktop/poll')
                ? json({
                      status: 'complete',
                      state: request.body.state,
                      backendId: 'cloud-backend',
                      credential: {
                          token: CLOUD_TOKEN,
                          principal: { kind: 'client', backendId: 'cloud-backend', userId: 'member-1' },
                      },
                  })
                : json({
                      backendId: 'cloud-backend',
                      principal: { kind: 'client', backendId: 'cloud-backend', userId: 'other-member' },
                      user: { id: 'other-member', name: 'Someone else' },
                  })
        );
        env.controller.wakeSignInPoll();
        await rejected;
        expect(await env.bridge.list()).toMatchObject([{ status: 'unauthorized', user: null }]);
    });

    it('never publishes a consent code when cancellation arrives during start', async () => {
        const env = boundary();
        await env.bridge.list();
        let release!: (response: Response) => void;
        let state: unknown;
        env.respond(request =>
            request.url.endsWith('/auth/desktop/start')
                ? new Promise(resolve => {
                      state = request.body.state;
                      release = resolve;
                  })
                : json({ ok: true })
        );
        const pending: unknown[] = [];
        env.bridge.onSignInChange(value => pending.push(value));
        const signedIn = env.bridge.signIn({ connectionId: 'cloud' });
        const rejected = expect(signedIn).rejects.toMatchObject({ reason: 'cancelled' });
        await vi.waitFor(() => {
            expect(release).toBeTypeOf('function');
        });
        const cancelled = env.bridge.cancelSignIn();
        release(
            json({
                id: 'transaction-123',
                pollSecret: 'secret_123456789012345678901',
                state,
                backendId: 'cloud-backend',
                verificationCode: 'ABCD-EFGH',
            })
        );
        expect(await cancelled).toBe(true);
        await rejected;
        expect(pending).toEqual([null]);
        expect(env.requests.at(-1)?.url).toBe(`${CLOUD}/auth/desktop/cancel`);
    });

    it('rejects a mismatched saved server before exposing a consent page', async () => {
        const env = boundary({ saved: [{ id: 'cloud', name: 'Cloud', url: CLOUD, backendId: 'original-backend' }] });
        await env.bridge.list();
        signInServer(env);
        await expect(env.bridge.signIn({ connectionId: 'cloud' })).rejects.toMatchObject({ reason: 'mismatch' });
        expect(await env.bridge.pendingSignIn()).toBeNull();
        expect(env.requests.at(-1)?.url).toBe(`${CLOUD}/auth/desktop/cancel`);
        expect(env.secrets.size).toBe(0);
    });

    it('serializes repeated wake events while a poll is in flight and allows completion to win cancellation', async () => {
        const env = boundary();
        await env.bridge.list();
        let release!: (response: Response) => void;
        let state: unknown;
        signInServer(env, {
            poll: request => {
                state = request.body.state;
                return new Promise(resolve => {
                    release = resolve;
                });
            },
        });
        const signedIn = env.bridge.signIn({ connectionId: 'cloud' });
        await vi.waitFor(async () => {
            expect(await env.bridge.pendingSignIn()).not.toBeNull();
        });
        env.controller.wakeSignInPoll();
        await vi.waitFor(() => {
            expect(release).toBeTypeOf('function');
        });
        env.controller.wakeSignInPoll();
        env.controller.wakeSignInPoll();
        const cancelled = env.bridge.cancelSignIn();
        release(
            json({
                status: 'complete',
                state,
                backendId: 'cloud-backend',
                expiresAt: NOW + 60_000,
                credential: {
                    token: CLOUD_TOKEN,
                    principal: { kind: 'client', backendId: 'cloud-backend', userId: 'member-1' },
                },
            })
        );
        expect(await signedIn).toMatchObject({ status: 'connected' });
        expect(await cancelled).toBe(false);
        expect(env.requests.filter(request => request.url.endsWith('/auth/desktop/poll'))).toHaveLength(1);
        expect(env.secrets.get('clowdy:backend:cloud')).toBe(CLOUD_TOKEN);
    });

    it('cancels a waiting transaction on the backend without saving a credential', async () => {
        const env = boundary();
        await env.bridge.list();
        signInServer(env);
        const signedIn = env.bridge.signIn({ connectionId: 'cloud' });
        const rejected = expect(signedIn).rejects.toMatchObject({ reason: 'cancelled' });
        await vi.waitFor(async () => {
            expect(await env.bridge.pendingSignIn()).not.toBeNull();
        });
        expect(await env.bridge.cancelSignIn()).toBe(true);
        await rejected;
        expect(env.requests.at(-1)?.url).toBe(`${CLOUD}/auth/desktop/cancel`);
        expect(env.secrets.size).toBe(0);
    });

    it('cancels the previous server transaction before switching to a custom server', async () => {
        const env = boundary();
        await env.bridge.list();
        signInServer(env);
        const cloudSignIn = env.bridge.signIn({ connectionId: 'cloud' });
        const cloudCancelled = expect(cloudSignIn).rejects.toMatchObject({ reason: 'cancelled' });
        await vi.waitFor(async () => {
            expect(await env.bridge.pendingSignIn()).toMatchObject({ url: CLOUD });
        });
        const customSignIn = env.bridge.signIn({ name: 'Work', url: CUSTOM });
        await cloudCancelled;
        await vi.waitFor(async () => {
            expect(await env.bridge.pendingSignIn()).toMatchObject({ url: CUSTOM, connectionId: null });
        });
        env.controller.wakeSignInPoll();
        const custom = await customSignIn;
        expect(custom).toMatchObject({ url: CUSTOM, status: 'connected' });
        expect(await env.bridge.list()).toMatchObject([
            { id: 'cloud', status: 'signedOut' },
            { id: custom.id, status: 'connected' },
        ]);
        expect(
            env.requests.filter(request => request.url.endsWith('/auth/desktop/poll')).map(request => request.url)
        ).toEqual([`${CUSTOM}/auth/desktop/poll`]);
    });

    it('revokes a completion credential whose state does not match the transaction', async () => {
        const env = boundary();
        await env.bridge.list();
        signInServer(env, {
            poll: () =>
                json({
                    status: 'complete',
                    state: 'another-sign-in',
                    backendId: 'cloud-backend',
                    credential: {
                        token: CLOUD_TOKEN,
                        principal: { kind: 'client', backendId: 'cloud-backend', userId: 'member-1' },
                    },
                }),
        });
        const signedIn = env.bridge.signIn({ connectionId: 'cloud' });
        const rejected = expect(signedIn).rejects.toMatchObject({ reason: 'mismatch' });
        await vi.waitFor(async () => {
            expect(await env.bridge.pendingSignIn()).not.toBeNull();
        });
        env.controller.wakeSignInPoll();
        await rejected;
        expect(
            env.requests.find(request => request.url.endsWith('/v1/session/revoke'))?.headers.get('authorization')
        ).toBe(`Bearer ${CLOUD_TOKEN}`);
        expect(env.secrets.size).toBe(0);
    });

    it('expires a waiting authorization after five minutes', async () => {
        let now = NOW;
        const env = boundary({ now: () => now });
        await env.bridge.list();
        signInServer(env);
        const signedIn = env.bridge.signIn({ connectionId: 'cloud' });
        const rejected = expect(signedIn).rejects.toMatchObject({ reason: 'expired' });
        await vi.waitFor(async () => {
            expect(await env.bridge.pendingSignIn()).not.toBeNull();
        });
        now = NOW + 300_000;
        env.controller.wakeSignInPoll();
        await rejected;
        expect(env.secrets.size).toBe(0);
    });
});
