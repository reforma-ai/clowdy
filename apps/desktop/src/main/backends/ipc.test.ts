import { describe, expect, test, vi } from 'vitest';

import { BACKEND_CHANNELS, type BackendsBridge } from '../../shared/backends';
import { registerBackendsIpc } from './ipc';

function setup(trusted: boolean) {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const service = {
        list: vi.fn(async () => []),
        addRemote: vi.fn(),
        rename: vi.fn(),
        leave: vi.fn(),
        remove: vi.fn(),
        retry: vi.fn(),
        request: vi.fn(),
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
        const channels = Object.entries(BACKEND_CHANNELS).filter(([name]) => name !== 'changed');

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
});
