import { describe, expect, test, vi } from 'vitest';

import { BACKEND_CHANNELS, type BackendsBridge } from '../../shared/backends';
import { registerBackendsIpc } from './ipc';

function setup(trusted: boolean) {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const service = {
        list: vi.fn(async () => []),
        readCache: vi.fn(async () => null),
        writeCache: vi.fn(async () => undefined),
        openAdministration: vi.fn(),
        addRemote: vi.fn(),
        rename: vi.fn(),
        leave: vi.fn(),
        remove: vi.fn(),
        retry: vi.fn(),
        request: vi.fn(),
        signIn: vi.fn(),
        cancelSignIn: vi.fn(),
        signOut: vi.fn(),
        pendingSignIn: vi.fn(),
        ensureWorkspace: vi.fn(),
        onSignInChange: vi.fn(),
        onWorkspaceStatus: vi.fn(),
        onChange: vi.fn(),
    } satisfies BackendsBridge;

    registerBackendsIpc(
        { handle: (channel, handler) => void handlers.set(channel, handler as never) },
        () => {
            if (!trusted) throw new Error('Untrusted sender');
        },
        service
    );

    return { handlers, service };
}

describe('backends IPC', () => {
    test('registers every request channel, and each one refuses an untrusted sender', () => {
        const { handlers, service } = setup(false);
        // Exclude main-to-renderer push channels and remote-device pause channels owned by `registerIpc` in `src/main/ipc.ts`.
        const channels = Object.entries(BACKEND_CHANNELS).filter(
            ([name]) =>
                name !== 'changed' &&
                name !== 'signInChanged' &&
                name !== 'workspaceStatus' &&
                name !== 'remoteDevicesPausedChanged' &&
                name !== 'remoteDevicesPaused' &&
                name !== 'workPlace' &&
                name !== 'setWorkPlace' &&
                name !== 'setRemoteDevicesPaused'
        );

        expect([...handlers.keys()].sort()).toEqual(channels.map(([, channel]) => channel).sort());

        for (const handler of handlers.values()) expect(() => handler({}, {})).toThrow('Untrusted sender');

        expect(service.list).not.toHaveBeenCalled();
    });

    test('checks the payload types before the service sees them', async () => {
        const { handlers, service } = setup(true);

        expect(() => handlers.get(BACKEND_CHANNELS.addRemote)!({}, { name: 1, url: 'x', token: 't' })).toThrow();
        expect(() => handlers.get(BACKEND_CHANNELS.addRemote)!({}, null)).toThrow();
        expect(() => handlers.get(BACKEND_CHANNELS.request)!({}, { connectionId: 'a', method: 'GET' })).toThrow();
        expect(() => handlers.get(BACKEND_CHANNELS.remove)!({}, { id: 'a' })).toThrow();
        expect(() => handlers.get(BACKEND_CHANNELS.leave)!({}, { id: 'a' })).toThrow();
        expect(() => handlers.get(BACKEND_CHANNELS.ensureWorkspace)!({}, { connectionId: 'a' })).toThrow();
        expect(() => handlers.get(BACKEND_CHANNELS.ensureWorkspace)!({}, null)).toThrow();

        handlers.get(BACKEND_CHANNELS.ensureWorkspace)!({}, { connectionId: 'a', machineId: 'm1' });
        expect(service.ensureWorkspace).toHaveBeenCalledWith({ connectionId: 'a', machineId: 'm1' });

        handlers.get(BACKEND_CHANNELS.leave)!({}, 'a');

        expect(service.leave).toHaveBeenCalledWith('a');

        handlers.get(BACKEND_CHANNELS.request)!({}, { connectionId: 'a', method: 'GET', path: '/v1/x', extra: 1 });

        expect(service.request).toHaveBeenCalledWith({ connectionId: 'a', method: 'GET', path: '/v1/x' });
        expect(service.addRemote).not.toHaveBeenCalled();
    });

    test('validates cache keys and JSON before forwarding cache operations', async () => {
        const { handlers, service } = setup(true);
        const read = handlers.get(BACKEND_CHANNELS.readCache)!;
        const write = handlers.get(BACKEND_CHANNELS.writeCache)!;
        expect(() => read({}, '')).toThrow();
        expect(() => write({}, 'account', 42)).toThrow();
        expect(() => write({}, 'account', '{')).toThrow();
        await read({}, 'backend/account/outbox');
        await write({}, 'backend/account/outbox', '[1]');
        await write({}, 'backend/account/outbox', null);
        expect(service.readCache).toHaveBeenCalledExactlyOnceWith('backend/account/outbox');
        expect(service.writeCache.mock.calls).toEqual([
            ['backend/account/outbox', '[1]'],
            ['backend/account/outbox', null],
        ]);
    });

    test('passes the sign-in input by its fields only, and never a token', () => {
        const { handlers, service } = setup(true);
        const signIn = handlers.get(BACKEND_CHANNELS.signIn)!;

        expect(() => signIn({}, null)).toThrow();
        expect(() => signIn({}, { name: 'Team', url: 1 })).toThrow();
        expect(() => signIn({}, { connectionId: 5 })).toThrow();

        signIn({}, { name: 'Team', url: 'https://b.example', token: 'secret', state: 'x' });
        signIn({}, { connectionId: 'bk_0123456789abcdef', url: 'https://elsewhere.example' });

        expect(service.signIn.mock.calls).toEqual([
            [{ name: 'Team', url: 'https://b.example' }],
            [{ connectionId: 'bk_0123456789abcdef' }],
        ]);

        expect(() => handlers.get(BACKEND_CHANNELS.signOut)!({}, { id: 'a' })).toThrow();
        handlers.get(BACKEND_CHANNELS.signOut)!({}, 'a');
        handlers.get(BACKEND_CHANNELS.cancelSignIn)!({});

        expect(service.signOut).toHaveBeenCalledWith('a');
        expect(service.cancelSignIn).toHaveBeenCalledOnce();
    });
});

test('administration accepts only registered connection IDs and typed scope fields', () => {
    const { handlers, service } = setup(true);
    const open = handlers.get(BACKEND_CHANNELS.openAdministration)!;
    expect(() => open({}, { url: 'https://evil.test' })).toThrow();
    expect(() => open({}, 'a', { organizationId: 1 })).toThrow();
    expect(() => open({}, 'a', { organizationId: 'org', spaceId: null })).toThrow();
    open({}, 'a', { organizationId: 'org', spaceId: 'same', url: 'https://evil.test', token: 'secret' });
    expect(service.openAdministration).toHaveBeenCalledWith('a', { organizationId: 'org', spaceId: 'same' });
});

describe('backend transport input', () => {
    const address = { name: 'Fixture', url: 'https://backend.example', token: 'fixture-only' };
    const ssh = { host: 'fixture.example', user: 'tester', port: 2222, identityFile: '/fixture/key' };
    const fingerprint = `SHA256:${'A'.repeat(43)}`;

    test('preserves SSH settings, explicit host confirmation and edit identity', () => {
        const { handlers, service } = setup(true);
        const result = { id: 'saved' };
        service.addRemote.mockReturnValue(result as never);
        const input = { ...address, url: 'http://127.0.0.1:8080', ssh, fingerprint, id: 'saved', ca: 'fixture-ca' };

        expect(handlers.get(BACKEND_CHANNELS.addRemote)!({}, input)).toBe(result);
        expect(service.addRemote).toHaveBeenCalledExactlyOnceWith(input);
    });

    test('allows SSH without first-contact confirmation for an already trusted host', () => {
        const { handlers, service } = setup(true);
        const input = { ...address, url: 'http://127.0.0.1:8080', ssh: { host: 'fixture-alias' } };
        handlers.get(BACKEND_CHANNELS.addRemote)!({}, input);
        expect(service.addRemote).toHaveBeenCalledExactlyOnceWith(input);
    });

    test.each([
        { ssh: null },
        { ssh: [] },
        { ssh: 'fixture' },
        { ssh: {} },
        { ssh: { ...ssh, host: 'invalid host' } },
        { ssh: { ...ssh, user: 12 } },
        { ssh: { ...ssh, port: '22' } },
        { ssh: { ...ssh, port: 65536 } },
        { ssh: { ...ssh, identityFile: 'key\nfile' } },
        { ssh: { ...ssh, identityFile: '' } },
        { ssh: { ...ssh, transport: 'address' } },
        { ssh, fingerprint: null },
        { ssh, fingerprint: 'SHA256:invalid' },
        { ssh, fingerprint: 42 },
        { fingerprint },
        { id: null },
        { id: '' },
        { id: 42 },
        { id: 'x'.repeat(101) },
        { id: 'saved\n' },
    ])('rejects malformed transport fields before dispatch, case %#', fields => {
        const { handlers, service } = setup(true);
        expect(() =>
            handlers.get(BACKEND_CHANNELS.addRemote)!({}, { ...address, url: 'http://127.0.0.1:8080', ...fields })
        ).toThrow();
        expect(service.addRemote).not.toHaveBeenCalled();
    });

    test.each([{ ssh }, { fingerprint }, { connectionId: 'saved', ssh }, { connectionId: 'saved', fingerprint }])(
        'refuses unsupported sign-in transport fields before dispatch, case %#',
        fields => {
            const { handlers, service } = setup(true);
            expect(() => handlers.get(BACKEND_CHANNELS.signIn)!({}, { ...address, ...fields })).toThrow();
            expect(service.signIn).not.toHaveBeenCalled();
        }
    );

    test('rejects an address URL combined with SSH before dispatch', () => {
        const { handlers, service } = setup(true);
        expect(() => handlers.get(BACKEND_CHANNELS.addRemote)!({}, { ...address, ssh, fingerprint })).toThrow();
        expect(service.addRemote).not.toHaveBeenCalled();
    });

    test.each([undefined, null, 'fixture-ca'])('retains address transport and optional CA compatibility (%s)', ca => {
        const { handlers, service } = setup(true);
        handlers.get(BACKEND_CHANNELS.addRemote)!({}, { ...address, ca, id: 'saved' });
        expect(service.addRemote).toHaveBeenCalledExactlyOnceWith({
            ...address,
            id: 'saved',
            ...(typeof ca === 'string' && { ca }),
        });
    });

    test('retains remote connection listing and retry', async () => {
        const { handlers, service } = setup(true);
        expect(await handlers.get(BACKEND_CHANNELS.list)!({})).toEqual([]);
        handlers.get(BACKEND_CHANNELS.retry)!({}, 'cloud');
        expect(service.retry).toHaveBeenCalledExactlyOnceWith('cloud');
        expect(service.addRemote).not.toHaveBeenCalled();
    });
});
