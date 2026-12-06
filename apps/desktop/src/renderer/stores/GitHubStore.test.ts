import { describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { GitHubStore } from './GitHubStore';
import { RootStore } from './RootStore';

import type { GitHubSetup } from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';

const setupOf = (login: string): GitHubSetup => ({
    git: { id: 'git', name: 'Git', installed: true, installGuide: 'https://git-scm.com/downloads' },
    gh: { id: 'gh', name: 'GitHub CLI', installed: true, installGuide: 'https://github.com/cli/cli#installation' },
    signIn: { status: 'signed-in', login, checkedAt: 1 },
});

function storeOf(read: () => Promise<GitHubSetup>) {
    const transport = {
        getGitHubSetup: vi.fn(read),
        installGitHubTool: vi.fn(async () => undefined),
        startGitHubSignIn: vi.fn(async () => undefined),
        cancelGitHubSignIn: vi.fn(async () => undefined),
    };

    return { transport, store: new GitHubStore(transport as unknown as Transport) };
}

describe('GitHubStore', () => {
    it('reads nothing until the page asks, and then goes from idle through loading to ready', async () => {
        const { transport, store } = storeOf(async () => setupOf('dev'));

        expect(store.status).toBe('idle');
        expect(transport.getGitHubSetup).not.toHaveBeenCalled();

        const reading = store.refresh();

        expect(store.status).toBe('loading');

        await reading;

        expect(store.status).toBe('ready');
        expect(store.setup?.signIn?.login).toBe('dev');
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
        expect(store.setup?.signIn?.login).toBe('dev');

        fail = false;
        await store.refresh();

        expect(store.status).toBe('ready');
        expect(store.error).toBe('');
    });

    it('lets the newest read win, however late an older answer comes, and ends when the newest has', async () => {
        const answers: Array<(setup: GitHubSetup) => void> = [];
        const { store } = storeOf(() => new Promise(resolve => answers.push(resolve)));
        const first = store.refresh();
        const second = store.refresh();

        answers[1]!(setupOf('new'));
        await second;
        answers[0]!(setupOf('old'));
        await first;

        expect(store.setup?.signIn?.login).toBe('new');
    });

    it('reads again once for any number of daemon events, and not at all before the page asked', async () => {
        const { transport, store } = storeOf(async () => setupOf('dev'));

        store.changed();
        await Promise.resolve();

        expect(transport.getGitHubSetup).not.toHaveBeenCalled();

        await store.refresh();
        transport.getGitHubSetup.mockClear();

        store.changed();
        store.changed();
        store.changed();
        await Promise.resolve();

        expect(transport.getGitHubSetup).toHaveBeenCalledTimes(1);
    });

    it('sends the install and the sign-in to the daemon', async () => {
        const { transport, store } = storeOf(async () => setupOf('dev'));

        await store.install('gh');
        await store.signIn();
        await store.cancelSignIn();

        expect(transport.installGitHubTool).toHaveBeenCalledWith('gh');
        expect(transport.startGitHubSignIn).toHaveBeenCalledTimes(1);
        expect(transport.cancelGitHubSignIn).toHaveBeenCalledTimes(1);
    });
});

describe('RootStore github', () => {
    it('reads the setup again on a github.changed event from any project, once the page has asked', async () => {
        const root = new RootStore(new FixtureTransport(), {
            storage: { getItem: () => null, setItem: () => undefined },
        });
        const read = vi.spyOn(root.github, 'refresh');

        root.handleEvent({ cursor: 1, at: 0, projectId: 'p-car', data: { type: 'github.changed' } });
        await Promise.resolve();

        expect(read).not.toHaveBeenCalled();

        await root.github.refresh();
        read.mockClear();
        root.handleEvent({ cursor: 2, at: 0, projectId: 'p-car', data: { type: 'github.changed' } });
        root.handleEvent({ cursor: 3, at: 0, projectId: 'unknown', data: { type: 'github.changed' } });
        await Promise.resolve();

        expect(read).toHaveBeenCalledTimes(1);

        root.dispose();
    });
});
