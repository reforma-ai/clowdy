import { describe, expect, test, vi } from 'vitest';

import { BACKEND_CHANNELS, type BackendsBridge } from '../../shared/backends';
import { registerBackendsIpc } from './ipc';

function setup(trusted: boolean) {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const service = {
        list: vi.fn(async () => []),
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
        onSignInChange: vi.fn(),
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
        const channels = Object.entries(BACKEND_CHANNELS).filter(
            ([name]) => name !== 'changed' && name !== 'signInChanged'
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

        handlers.get(BACKEND_CHANNELS.leave)!({}, 'a');

        expect(service.leave).toHaveBeenCalledWith('a');

        handlers.get(BACKEND_CHANNELS.request)!({}, { connectionId: 'a', method: 'GET', path: '/v1/x', extra: 1 });

        expect(service.request).toHaveBeenCalledWith({ connectionId: 'a', method: 'GET', path: '/v1/x' });
        expect(service.addRemote).not.toHaveBeenCalled();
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
