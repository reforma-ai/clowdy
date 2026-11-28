import { describe, expect, test, vi } from 'vitest';

import { type LaunchChoice, launchMessage, settleAtLaunch } from './launch';

import type { RemoteEnvironment, RemoteState, RemoteStatus } from '../../shared/remote';

const ENVIRONMENT: RemoteEnvironment = { id: 'env_aaaaaaaaaaaaaaaa', name: 'Build server', host: 'build.example.com' };

/** A service whose answers to `retry` come from `retries`, in order. */
function fake(active: boolean, retries: RemoteStatus[] = []) {
    const state = (): RemoteState => ({
        environments: [ENVIRONMENT],
        activeId: active ? ENVIRONMENT.id : null,
        status: { state: 'idle' },
    });
    const remote = {
        state: vi.fn(state),
        retry: vi.fn(async () => retries.shift() ?? { state: 'connected' as const, serverVersion: '1', protocol: 1 }),
        disconnect: vi.fn(async () => undefined),
    };

    return remote;
}

const connected: RemoteStatus = { state: 'connected', serverVersion: '1', protocol: 1 };
const failed: RemoteStatus = { state: 'failed', failure: 'unreachable', message: 'Nobody home' };

function choose(...choices: LaunchChoice[]) {
    return vi.fn(async () => choices.shift() ?? 'quit');
}

describe('settling the remote environment at launch', () => {
    test('goes on without a question when it is connected, or when no environment was active', async () => {
        const ask = choose();

        expect(await settleAtLaunch(fake(true), connected, { timeoutMs: 20_000, ask })).toBe(true);
        expect(await settleAtLaunch(fake(false), { state: 'idle' }, { timeoutMs: 20_000, ask })).toBe(true);
        expect(ask).not.toHaveBeenCalled();
    });

    test.each<RemoteStatus>([
        failed,
        { state: 'needs-trust', keyType: 'ssh-ed25519', fingerprint: 'SHA256:abc' },
        { state: 'connecting' },
        { state: 'reconnecting', since: 1, reason: 'Dropped' },
    ])('asks when it is %j', async status => {
        const ask = choose('quit');

        expect(await settleAtLaunch(fake(true), status, { timeoutMs: 20_000, ask })).toBe(false);
        expect(ask).toHaveBeenCalledWith(ENVIRONMENT, status);
    });

    test('Use this Mac leaves the environment and goes on', async () => {
        const remote = fake(true);

        expect(await settleAtLaunch(remote, failed, { timeoutMs: 20_000, ask: choose('local') })).toBe(true);
        expect(remote.disconnect).toHaveBeenCalledTimes(1);
        expect(remote.retry).not.toHaveBeenCalled();
    });

    test('Quit ends the launch and leaves the environment as it was', async () => {
        const remote = fake(true);

        expect(await settleAtLaunch(remote, failed, { timeoutMs: 20_000, ask: choose('quit') })).toBe(false);
        expect(remote.disconnect).not.toHaveBeenCalled();
    });

    test('Retry tries again for the same time, asks again while it fails, and goes on once connected', async () => {
        const remote = fake(true, [failed, connected]);
        const ask = choose('retry', 'retry');

        expect(await settleAtLaunch(remote, failed, { timeoutMs: 20_000, ask })).toBe(true);
        expect(remote.retry).toHaveBeenCalledTimes(2);
        expect(remote.retry).toHaveBeenCalledWith(20_000);
        expect(ask).toHaveBeenCalledTimes(2);
        expect(remote.disconnect).not.toHaveBeenCalled();
    });

    test('Retry and then Use this Mac works as well', async () => {
        const remote = fake(true, [failed]);

        expect(await settleAtLaunch(remote, failed, { timeoutMs: 20_000, ask: choose('retry', 'local') })).toBe(true);
        expect(remote.disconnect).toHaveBeenCalledTimes(1);
    });
});

describe('what the person is told', () => {
    test('a failure says its own message', () => {
        expect(launchMessage(ENVIRONMENT, failed)).toEqual({
            message: 'Could not connect to Build server',
            detail: 'Nobody home',
        });
    });

    test('a host key to trust shows its fingerprint and says where to trust it', () => {
        const { message, detail } = launchMessage(ENVIRONMENT, {
            state: 'needs-trust',
            keyType: 'ssh-ed25519',
            fingerprint: 'SHA256:abc',
        });

        expect(message).toBe('Build server needs its host key trusted');
        expect(detail).toContain('SHA256:abc');
        expect(detail).toContain('Settings');
    });

    test('a connection that did not settle says so', () => {
        expect(launchMessage(ENVIRONMENT, { state: 'connecting' }).detail).toBe(
            'The connection did not come up in time'
        );
    });
});
