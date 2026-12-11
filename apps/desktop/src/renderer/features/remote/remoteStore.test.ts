import { describe, expect, it, vi } from 'vitest';

import { RemoteEnvironments } from './remoteStore';

import type { RemoteBridge, RemoteEnvironment, RemoteState } from '../../../shared/remote';

const build: RemoteEnvironment = { id: 'env_build', name: 'Build server', host: 'build.example.com' };
const local: RemoteState = { environments: [build], activeId: null, status: { state: 'idle' } };
const connected: RemoteState = {
    environments: [build],
    activeId: 'env_build',
    status: { state: 'connected', serverVersion: '0.1.0', protocol: 4 },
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
        expect(store.remote).toBe(false);
        expect(store.active).toBeUndefined();
        expect(store.status).toEqual({ state: 'idle' });
    });

    it('is on this computer while no environment is active', async () => {
        const { bridge } = bridgeOf(local);
        const store = new RemoteEnvironments();

        await store.start(bridge).loaded;

        expect(store.available).toBe(true);
        expect(store.remote).toBe(false);
        expect(store.environments).toEqual([build]);
        expect(store.statusOf('env_build')).toEqual({ state: 'idle' });
        expect(store.interrupted).toBe(false);
    });

    it('is remote with the active environment, which has the state status; the others are idle', async () => {
        const { bridge } = bridgeOf(connected);
        const store = new RemoteEnvironments();

        await store.start(bridge).loaded;

        expect(store.remote).toBe(true);
        expect(store.active).toEqual(build);
        expect(store.statusOf('env_build').state).toBe('connected');
        expect(store.statusOf('env_other')).toEqual({ state: 'idle' });
    });

    it('follows the changes the main process sends, and stops when told to', async () => {
        const { bridge, send, listeners } = bridgeOf(local);
        const store = new RemoteEnvironments();
        const started = store.start(bridge);

        await started.loaded;
        send(connected);

        expect(store.remote).toBe(true);

        started.stop();

        expect(listeners.size).toBe(0);
    });

    it('keeps a change that arrived before the first read answered', async () => {
        const { bridge, send } = bridgeOf(local);
        const store = new RemoteEnvironments();
        const started = store.start(bridge);

        send(connected);
        await started.loaded;

        expect(store.remote).toBe(true);
    });

    it('says the read failed when the first answer is refused', async () => {
        const bridge = { state: vi.fn().mockRejectedValue(new Error('no')), onChange: () => () => undefined };
        const store = new RemoteEnvironments();

        await store.start(bridge as unknown as RemoteBridge).loaded;

        expect(store.state).toBeUndefined();
        expect(store.readFailed).toBe(true);
    });

    it('is interrupted while the active connection is lost or failed, and not for the others', () => {
        const store = new RemoteEnvironments();

        store.apply({ ...connected, status: { state: 'reconnecting', since: 1, reason: 'dropped' } });
        expect(store.interrupted).toBe(true);

        store.apply({ ...connected, status: { state: 'failed', failure: 'unreachable', message: '' } });
        expect(store.interrupted).toBe(true);

        store.apply(connected);
        expect(store.interrupted).toBe(false);

        store.apply({ ...local, status: { state: 'failed', failure: 'unreachable', message: '' } });
        expect(store.interrupted).toBe(false);
    });

    it('shows the restart notice until it is closed, and again when a new one comes', () => {
        const store = new RemoteEnvironments();
        const noticed = (notice: string): RemoteState => ({
            ...connected,
            status: { state: 'connected', serverVersion: '0.1.0', protocol: 4, notice },
        });

        store.apply(noticed('Runs were interrupted'));
        expect(store.notice).toBe('Runs were interrupted');

        store.dismissNotice();
        store.apply(noticed('Runs were interrupted'));
        expect(store.notice).toBeUndefined();

        store.apply(noticed('Restarted again'));
        expect(store.notice).toBe('Restarted again');
    });

    it('tells the same restart notice again after the connection went down and came back', () => {
        const store = new RemoteEnvironments();
        const noticed: RemoteState = {
            ...connected,
            status: { state: 'connected', serverVersion: '0.1.0', protocol: 4, notice: 'Runs were interrupted' },
        };

        store.apply(noticed);
        store.dismissNotice();
        store.apply(noticed);
        expect(store.notice).toBeUndefined();

        store.apply({
            ...connected,
            status: { state: 'reconnecting', since: 1, reason: 'the daemon stopped answering' },
        });
        store.apply(noticed);
        expect(store.notice).toBe('Runs were interrupted');
    });
});

describe('enrolled selection', () => {
    it('keeps enrolled identity remote without manufacturing an SSH environment', () => {
        const store = new RemoteEnvironments();
        store.apply({
            ...local,
            enrolled: { connectionId: 'missing', backendId: 'b', userId: 'u', machineId: 'm' },
            status: { state: 'failed', failure: 'auth', message: 'Workspace access revoked' },
        });
        expect(store.remote).toBe(true);
        expect(store.active).toBeUndefined();
        expect(store.interrupted).toBe(true);
        expect(store.environmentName).toBe('Enrolled machine');
        expect(store.statusOf(build.id)).toEqual({ state: 'idle' });
        store.apply(local);
        expect(store.remote).toBe(false);
        expect(store.environmentName).toBeUndefined();
    });
});
