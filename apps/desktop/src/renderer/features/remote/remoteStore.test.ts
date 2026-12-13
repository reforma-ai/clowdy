import { describe, expect, it, vi } from 'vitest';

import { RemoteEnvironments } from './remoteStore';

import type { RemoteBridge, RemoteEnvironment, RemoteState } from '../../../shared/remote';

const build: RemoteEnvironment = { id: 'env_build', name: 'Build server', host: 'build.example.com' };
const lab: RemoteEnvironment = { id: 'env_lab', name: 'Home lab', host: '192.168.1.40' };
const idle: RemoteState = { environments: [build, lab], statuses: {} };
const connected: RemoteState = {
    environments: [build, lab],
    statuses: {
        env_build: { state: 'connected', serverVersion: '0.1.0', protocol: 4 },
        env_lab: { state: 'reconnecting', since: 1, reason: 'dropped' },
    },
};

function bridgeOf(first: RemoteState) {
    const listeners = new Set<(state: RemoteState) => void>();
    const bridge = {
        state: vi.fn(async () => first),
        onChange: vi.fn((listener: (state: RemoteState) => void) => {
            listeners.add(listener);

            return () => listeners.delete(listener);
        }),
    } as unknown as RemoteBridge;

    return { bridge, send: (state: RemoteState) => listeners.forEach(listener => listener(state)), listeners };
}

describe('RemoteEnvironments', () => {
    it('has nothing and is not available without a bridge', async () => {
        const store = new RemoteEnvironments();

        await store.start(undefined).loaded;

        expect(store.available).toBe(false);
        expect(store.environments).toEqual([]);
        expect(store.statusOf('env_build')).toEqual({ state: 'idle' });
    });

    it('reads saved environments and defaults omitted statuses to idle', async () => {
        const { bridge } = bridgeOf(idle);
        const store = new RemoteEnvironments();

        await store.start(bridge).loaded;

        expect(store.available).toBe(true);
        expect(store.environments).toEqual([build, lab]);
        expect(store.statusOf('env_build')).toEqual({ state: 'idle' });
    });

    it('tracks per-environment statuses independently', async () => {
        const { bridge } = bridgeOf(connected);
        const store = new RemoteEnvironments();

        await store.start(bridge).loaded;

        expect(store.statusOf('env_build').state).toBe('connected');
        expect(store.statusOf('env_lab').state).toBe('reconnecting');
        expect(store.statusOf('env_other')).toEqual({ state: 'idle' });
    });

    it('follows the changes the main process sends, and stops when told to', async () => {
        const { bridge, send, listeners } = bridgeOf(idle);
        const store = new RemoteEnvironments();
        const started = store.start(bridge);

        await started.loaded;
        send(connected);

        expect(store.statusOf('env_build').state).toBe('connected');

        started.stop();

        expect(listeners.size).toBe(0);
    });

    it('keeps a change that arrived before the first read answered', async () => {
        const { bridge, send } = bridgeOf(idle);
        const store = new RemoteEnvironments();
        const started = store.start(bridge);

        send(connected);
        await started.loaded;

        expect(store.statusOf('env_build').state).toBe('connected');
    });

    it('says the read failed when the first answer is refused', async () => {
        const bridge = { state: vi.fn().mockRejectedValue(new Error('no')), onChange: () => () => undefined };
        const store = new RemoteEnvironments();

        await store.start(bridge as unknown as RemoteBridge).loaded;

        expect(store.state).toBeUndefined();
        expect(store.readFailed).toBe(true);
    });
});
