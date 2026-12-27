// @vitest-environment happy-dom
import { observable, runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GitHubSetup } from './GitHubSetup';

import type { GitHubSetup as GitHubSetupState } from '@clowdy/protocol';
import type { PlaceFacts } from './gitFacts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const mocks = vi.hoisted(() => ({
    openSettings: vi.fn(),
    setSettingsDaemonId: vi.fn(),
    refresh: vi.fn(),
    github: { setup: undefined } as { setup: unknown },
    command: vi.fn(),
}));
vi.mock('../../stores', () => ({
    useRootStore: () => ({
        command: mocks.command,
        transport: {},
        daemonIdForTransport: () => 'local',
        github: mocks.github,
        githubFor: () => mocks.github,
        ui: { openSettings: mocks.openSettings, setSettingsDaemonId: mocks.setSettingsDaemonId },
    }),
}));
vi.mock('./gitFacts', () => ({ gitFactsOf: () => ({ refresh: mocks.refresh }) }));

let container: HTMLDivElement;
let root: Root;
const facts = {
    key: { projectId: 'remote-space', folderId: 'remote-folder', workspaceId: 'worktree' },
    access: 'no_gh',
    pullRequest: { loading: false },
} as PlaceFacts;
const render = async (value = facts) => act(async () => root.render(<GitHubSetup facts={value} />));
const button = (text: string) =>
    [...container.querySelectorAll('button')].find(
        item => item.getAttribute('aria-label') === text || item.textContent?.includes(text)
    )!;
const press = async (text: string) =>
    act(async () => {
        button(text).click();
    });
const setupOf = (installed: boolean, signedIn?: boolean) =>
    ({
        git: { id: 'git', name: 'Git', installed: true, installGuide: 'https://git-scm.com/downloads' },
        gh: { id: 'gh', name: 'GitHub CLI', installed, installGuide: 'https://github.com/cli/cli#installation' },
        ...(signedIn !== undefined && {
            signIn: { status: signedIn ? 'signed-in' : 'signed-out', checkedAt: 1, ...(signedIn && { login: 'dev' }) },
        }),
    }) as GitHubSetupState;

beforeEach(() => {
    mocks.github = observable({ setup: undefined as unknown });
    mocks.openSettings.mockReset();
    mocks.setSettingsDaemonId.mockReset();
    mocks.refresh.mockReset();
    mocks.command.mockReset();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});
afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
});

describe('GitHub setup in the Changes sidebar', () => {
    it('says GitHub CLI is not installed, and sends the person to Settings > Source control to set it up', async () => {
        await render();

        expect(container.textContent).toContain('GitHub CLI is not installed');
        expect(container.textContent).toContain('Required for pull requests');

        await press('Set up GitHub');

        expect(mocks.openSettings).toHaveBeenCalledWith('source-control');
    });

    it('says GitHub CLI is not signed in, and offers the same way', async () => {
        await render({ ...facts, access: 'not_signed_in' } as PlaceFacts);

        expect(container.textContent).toContain('GitHub CLI is not signed in');

        await press('Set up GitHub');

        expect(mocks.openSettings).toHaveBeenCalledWith('source-control');
    });

    it('starts no chat and sends no command: the setup is made in Settings, not by an agent', async () => {
        await render();
        await press('Set up GitHub');

        expect(mocks.command).not.toHaveBeenCalled();
        expect(container.textContent).not.toContain('Ask an agent');
    });

    it('offers recheck for a setup made some other way, and keeps the place', async () => {
        await render({ ...facts, access: 'not_signed_in' } as PlaceFacts);
        expect(button('Recheck GitHub').textContent).toContain('Recheck');
        await press('Recheck GitHub');

        expect(mocks.refresh).toHaveBeenCalledWith(facts.key);
    });

    it('holds the recheck while the pull request is being read', async () => {
        await render({ ...facts, pullRequest: { loading: true } } as PlaceFacts);

        expect(button('Recheck GitHub').disabled).toBe(true);
    });

    it('reads the pull request again when Settings changes what gh is, and not when it first reads it', async () => {
        await render();

        act(() => runInAction(() => (mocks.github.setup = setupOf(false))));
        expect(mocks.refresh).not.toHaveBeenCalled();

        act(() => runInAction(() => (mocks.github.setup = setupOf(true, false))));
        expect(mocks.refresh).toHaveBeenCalledTimes(1);
        expect(mocks.refresh).toHaveBeenCalledWith(facts.key);

        act(() => runInAction(() => (mocks.github.setup = setupOf(true, true))));
        expect(mocks.refresh).toHaveBeenCalledTimes(2);

        // The same answer read again says nothing new.
        act(() => runInAction(() => (mocks.github.setup = setupOf(true, true))));
        expect(mocks.refresh).toHaveBeenCalledTimes(2);
    });

    it('refreshes an idle per-peer GitHubStore once on mount', async () => {
        const peerRefresh = vi.fn().mockResolvedValue(undefined);
        const peerGithub = observable({ setup: undefined as unknown, status: 'idle', refresh: peerRefresh });
        const rootStore = await import('../../stores');
        vi.spyOn(rootStore, 'useRootStore').mockReturnValue({
            command: mocks.command,
            transport: {},
            daemonIdForTransport: () => 'local',
            github: mocks.github,
            githubFor: () => peerGithub,
            ui: { openSettings: mocks.openSettings, setSettingsDaemonId: mocks.setSettingsDaemonId },
        } as unknown as ReturnType<typeof rootStore.useRootStore>);

        await render();

        expect(peerRefresh).toHaveBeenCalledTimes(1);
        vi.restoreAllMocks();
    });
});
