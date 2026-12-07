// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GitHubSetup } from './GitHubSetup';

import type { GitHubRepositoryAccess } from '@clowdy/protocol';
import type { PlaceFacts } from './gitFacts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const mocks = vi.hoisted(() => ({
    refresh: vi.fn(),
    access: vi.fn(),
    open: vi.fn(),
    event: undefined as ((event: { data: { type: string } }) => void) | undefined,
}));
vi.mock('../../stores', () => ({
    useRootStore: () => ({
        transport: {
            getGitHubRepositoryAccess: mocks.access,
            subscribe: (_: number, callback: typeof mocks.event) => {
                mocks.event = callback;
                return () => {};
            },
        },
    }),
}));
vi.mock('../openWith', () => ({ openEffects: { openUrl: mocks.open } }));
vi.mock('../settings/github/GitHubAppConnection', () => ({
    GitHubAppConnection: () => <span>Connect GitHub for repository access</span>,
}));
vi.mock('./gitFacts', () => ({
    gitFactsOf: () => ({ refresh: mocks.refresh }),
    placeRef: ({ folderId, workspaceId }: { folderId: string; workspaceId: string }) => ({ folderId, workspaceId }),
}));

let container: HTMLDivElement;
let root: Root;
const facts = { key: { projectId: 'space', folderId: 'folder', workspaceId: 'worktree' } } as PlaceFacts;
const repo = { owner: 'team', name: 'second', installUrl: 'https://github.com/apps/clowdy-app/installations/new' };
const render = async (state: GitHubRepositoryAccess) => {
    mocks.access.mockResolvedValue(state);
    await act(async () => root.render(<GitHubSetup facts={facts} />));
};
beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});
afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
});

describe('Contextual GitHub repository access', () => {
    it('names the repository and opens its additive installation grant', async () => {
        await render({ state: 'grant_required', ...repo });
        expect(container.textContent).toContain('team/second');
        expect(container.textContent).toContain('keeping your existing repository access');
        const button = [...container.querySelectorAll('button')].find(
            item => item.textContent === 'Grant GitHub access'
        )!;
        await act(async () => button.click());
        expect(mocks.open).toHaveBeenCalledWith(repo.installUrl);
        expect(mocks.access).toHaveBeenCalledWith('space', { folderId: 'folder', workspaceId: 'worktree' });
    });

    it('offers connection in context without Settings', async () => {
        await render({ state: 'login_required', ...repo });
        expect(container.textContent).toContain('Connect GitHub for repository access');
        expect(container.textContent).not.toContain('Settings');
    });

    it('rechecks on return and refreshes repository facts once granted', async () => {
        await render({ state: 'grant_required', ...repo });
        mocks.access.mockResolvedValue({ state: 'granted', ...repo });
        await act(async () => window.dispatchEvent(new Event('focus')));
        expect(mocks.refresh).toHaveBeenCalledWith(facts.key);
        expect(container.textContent).toBe('');
    });

    it('rechecks connection events and hides the prompt for other hosts', async () => {
        await render({ state: 'grant_required', ...repo });
        mocks.access.mockResolvedValue({ state: 'not_github' });
        await act(async () => mocks.event?.({ data: { type: 'github.changed' } }));
        expect(container.textContent).toBe('');
    });

    it('retains an actionable recheck after an unavailable response', async () => {
        await render({ state: 'unavailable', ...repo });
        expect(container.textContent).toContain('GitHub access could not be checked');
        expect(container.textContent).toContain('Recheck GitHub access');
        expect(container.textContent).not.toContain('Grant GitHub access');
    });
});
