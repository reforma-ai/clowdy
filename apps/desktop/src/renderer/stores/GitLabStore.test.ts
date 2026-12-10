import { describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { TransportError } from '../daemon/transport';
import { GitLabStore } from './GitLabStore';
import { RootStore } from './RootStore';

import type { GitLabSetup } from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';

const setupOf = (login: string, ...more: string[]): GitLabSetup => ({
    glab: { id: 'glab', name: 'GitLab CLI', installed: true, installGuide: 'https://gitlab.com/gitlab-org/cli' },
    hosts: [
        {
            host: 'gitlab.com',
            builtIn: true,
            signIn: { status: 'signed-in', login, checkedAt: 1 },
            signInMethod: 'device',
        },
        ...more.map(host => ({ host, signInMethod: 'terminal' as const })),
    ],
});

function storeOf(read: () => Promise<GitLabSetup>) {
    const transport = {
        getGitLabSetup: vi.fn(read),
        installGitLab: vi.fn(async () => undefined),
        startGitLabSignIn: vi.fn(async (_host: string) => undefined),
        cancelGitLabSignIn: vi.fn(async () => undefined),
        addGitLabHost: vi.fn(async (host: string) => setupOf('dev', host)),
        removeGitLabHost: vi.fn(async (_host: string) => setupOf('dev')),
    };

    return { transport, store: new GitLabStore(transport as unknown as Transport) };
}

describe('GitLabStore', () => {
    it('reads nothing until something asks, and then goes from idle through loading to ready', async () => {
        const { transport, store } = storeOf(async () => setupOf('dev'));

        expect(store.status).toBe('idle');
        expect(transport.getGitLabSetup).not.toHaveBeenCalled();

        const reading = store.refresh();

        expect(store.status).toBe('loading');

        await reading;

        expect(store.status).toBe('ready');
        expect(store.setup?.hosts[0]?.signIn?.login).toBe('dev');
    });

    it('keeps the last answer when a later read fails, and says so', async () => {
        let fail = false;
        const { store } = storeOf(async () => {
            if (fail) throw new Error('The daemon did not answer');

            return setupOf('dev');
        });

        await store.refresh();
        fail = true;
        await store.refresh();

        expect(store.status).toBe('failed');
        expect(store.error).toBe('The daemon did not answer');
        expect(store.setup?.hosts[0]?.signIn?.login).toBe('dev');
    });

    it('reads again once for any number of daemon events, and not at all before anything asked', async () => {
        const { transport, store } = storeOf(async () => setupOf('dev'));

        store.changed();
        await Promise.resolve();

        expect(transport.getGitLabSetup).not.toHaveBeenCalled();

        await store.refresh();
        transport.getGitLabSetup.mockClear();
        store.changed();
        store.changed();
        await Promise.resolve();

        expect(transport.getGitLabSetup).toHaveBeenCalledTimes(1);
    });

    it('sends the install and the sign-in for a host to the daemon', async () => {
        const { transport, store } = storeOf(async () => setupOf('dev'));

        await store.install();
        await store.signIn('gitlab.example.com');
        await store.cancelSignIn();

        expect(transport.installGitLab).toHaveBeenCalledTimes(1);
        expect(transport.startGitLabSignIn).toHaveBeenCalledWith('gitlab.example.com');
        expect(transport.cancelGitLabSignIn).toHaveBeenCalledTimes(1);
    });

    it('takes the setup a host change answers, over a read that was under way', async () => {
        const answers: Array<(setup: GitLabSetup) => void> = [];
        const { store } = storeOf(() => new Promise(resolve => answers.push(resolve)));
        const reading = store.refresh();

        await store.addHost('gitlab.example.com');

        expect(store.setup?.hosts.map(host => host.host)).toEqual(['gitlab.com', 'gitlab.example.com']);

        answers[0]!(setupOf('old'));
        await reading;

        expect(store.setup?.hosts.map(host => host.host)).toEqual(['gitlab.com', 'gitlab.example.com']);

        await store.removeHost('gitlab.example.com');

        expect(store.setup?.hosts.map(host => host.host)).toEqual(['gitlab.com']);
    });

    it('rejects with the daemon reason when a host is refused, and keeps the setup', async () => {
        const { transport, store } = storeOf(async () => setupOf('dev'));

        await store.refresh();
        transport.addGitLabHost.mockRejectedValueOnce(new TransportError('This is a GitHub host', 400));

        await expect(store.addHost('github.com')).rejects.toThrow('This is a GitHub host');
        expect(store.setup?.hosts).toHaveLength(1);
    });
});

describe('RootStore gitlab', () => {
    it('reads the setup again on a gitlab.changed event, once something has asked', async () => {
        const root = new RootStore(new FixtureTransport(), {
            storage: { getItem: () => null, setItem: () => undefined },
        });
        const read = vi.spyOn(root.gitlab, 'refresh');

        root.handleEvent({ cursor: 1, at: 0, projectId: 'p-car', data: { type: 'gitlab.changed' } });
        await Promise.resolve();

        expect(read).not.toHaveBeenCalled();

        await root.gitlab.refresh();
        read.mockClear();
        root.handleEvent({ cursor: 2, at: 0, projectId: 'p-car', data: { type: 'gitlab.changed' } });
        root.handleEvent({ cursor: 3, at: 0, projectId: 'unknown', data: { type: 'gitlab.changed' } });
        await Promise.resolve();

        expect(read).toHaveBeenCalledTimes(1);

        root.dispose();
    });
});
