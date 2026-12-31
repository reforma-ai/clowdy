// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TransportError } from '../../daemon/transport';
import { useGitHubRepositoryAccess } from '../../shared/useGitHubRepositoryAccess';
import { GitHubAccessCard } from './GitHubAccessCard';
import { GitHubModeMenu } from './GitHubModeMenu';

import type { GitHubRepositoryAccess as Access } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { Transport } from '../../daemon/transport';
import type { PlaceFacts } from './gitFacts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const mocks = vi.hoisted(() => ({
    refresh: vi.fn(),
    access: vi.fn(),
    setMode: vi.fn(),
    open: vi.fn(),
    event: undefined as ((event: { data: { type: string } }) => void) | undefined,
}));
const transport = {
    getRootSnapshot: async () => ({ cursor: 42 }),
    getGitHubRepositoryAccess: mocks.access,
    setGitHubRepositoryAccessMode: mocks.setMode,
    subscribe: (_: number, callback: typeof mocks.event) => {
        mocks.event = callback;
        return () => {};
    },
};
vi.mock('../../stores', () => ({ useRootStore: () => ({ transport, githubFor: () => ({ status: 'ready' }) }) }));
vi.mock('../openWith', () => ({ openEffects: { openUrl: mocks.open } }));
vi.mock('../settings/github/GitHubAppConnection', () => ({
    GitHubAppConnection: ({ intro }: { intro: ReactNode }) => <div>{intro}Connect GitHub App</div>,
}));
vi.mock('./gitFacts', () => ({
    gitFactsOf: () => ({ refresh: mocks.refresh }),
    placeRef: ({ folderId, workspaceId }: { folderId: string; workspaceId: string }) => ({ folderId, workspaceId }),
}));

let container: HTMLDivElement;
let root: Root;
const key = { projectId: 'space', folderId: 'folder', workspaceId: 'worktree' };
const place = { folderId: 'folder', workspaceId: 'worktree' };
const repo = {
    owner: 'team',
    name: 'second',
    installUrl: 'https://github.com/apps/clowdy-app/installations/new',
    mode: 'native',
} as const;
const app = { ...repo, mode: 'app' } as const;
function Card({ placeKey = key, needsSetup = true }: { placeKey?: PlaceFacts['key']; needsSetup?: boolean }) {
    const controller = useGitHubRepositoryAccess({
        transport: transport as unknown as Transport,
        projectId: placeKey.projectId,
        place: { folderId: placeKey.folderId, workspaceId: placeKey.workspaceId },
        onAccessChanged: () => mocks.refresh(placeKey),
    });
    const facts = { key: placeKey, access: 'no_gh', pullRequest: { loading: false } } as PlaceFacts;
    return <GitHubAccessCard facts={facts} controller={controller} needsSetup={needsSetup} />;
}
const render = async (state: Access, placeKey: PlaceFacts['key'] = key, needsSetup = true) => {
    mocks.access.mockResolvedValue(state);
    await act(async () => root.render(<Card placeKey={placeKey} needsSetup={needsSetup} />));
};
const CLI_MISSING = 'GitHub CLI is not installed';
const mode = (name: 'CLI' | 'App') => button(name)!;
const selected = (name: 'CLI' | 'App') => mode(name).getAttribute('aria-checked') === 'true';
const button = (name: string) => [...container.querySelectorAll('button')].find(item => item.textContent === name);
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

describe('GitHub access of a repository in the Changes tab', () => {
    it('keeps the GitHub CLI setup and asks nothing of the app while the repository uses Git and GitHub CLI', async () => {
        await render({ state: 'login_required', ...repo });
        expect(container.textContent).toContain(CLI_MISSING);
        expect(container.textContent).not.toContain('GitHub App is not connected');
        expect(mocks.access).toHaveBeenCalledTimes(1);
        expect(mocks.access).toHaveBeenCalledWith('space', place);
    });

    it('offers the GitHub App on the card of a missing GitHub CLI, and goes back the same way', async () => {
        await render({ state: 'login_required', ...repo });
        expect(selected('CLI')).toBe(true);
        mocks.setMode.mockResolvedValue({ state: 'login_required', ...app });
        await act(async () => mode('App').click());
        expect(mocks.setMode).toHaveBeenCalledWith('space', place, 'app', { owner: 'team', name: 'second' });
        expect(selected('App')).toBe(true);
        expect(container.textContent).toContain('GitHub App is not connected');
        expect(container.textContent).not.toContain(CLI_MISSING);

        mocks.setMode.mockResolvedValue({ state: 'login_required', ...repo });
        await act(async () => mode('CLI').click());
        expect(mocks.setMode).toHaveBeenLastCalledWith('space', place, 'native', { owner: 'team', name: 'second' });
        expect(container.textContent).toContain(CLI_MISSING);
    });

    it('is not there while GitHub CLI works', async () => {
        await render({ state: 'login_required', ...repo }, key, false);
        expect(container.textContent).toBe('');
    });

    it('says nothing of the choice of access to a member of a shared device, which its owner makes', async () => {
        mocks.access.mockRejectedValue(new TransportError('Only the machine owner can access this endpoint', 403));
        await act(async () => root.render(<Card />));
        expect(container.textContent).toContain(CLI_MISSING);
        expect(button('App')).toBeUndefined();

        function ModeMenu() {
            const controller = useGitHubRepositoryAccess({
                transport: transport as unknown as Transport,
                projectId: 'space',
                place,
            });
            return <GitHubModeMenu controller={controller} disabled={false} />;
        }
        await act(async () => root.render(<ModeMenu />));
        expect(container.textContent).toBe('');
    });

    it('reports a refresh error on the GitHub CLI card, and recovers on Recheck', async () => {
        await render({ state: 'granted', ...repo });
        mocks.access.mockRejectedValueOnce(new Error('The request took longer than its time limit'));
        await act(async () => window.dispatchEvent(new Event('focus')));
        expect(container.querySelectorAll('[role="group"][aria-label="GitHub CLI setup"]')).toHaveLength(1);
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('took longer than its time limit');

        await act(async () => container.querySelector<HTMLElement>('[aria-label="Recheck GitHub"]')!.click());
        expect(mocks.refresh).toHaveBeenCalledWith(key);
        expect(container.querySelector('[role="alert"]')).toBeNull();
    });

    it('reports a refresh error where GitHub CLI works, and recovers on Try again', async () => {
        await render({ state: 'granted', ...repo }, key, false);
        mocks.access.mockRejectedValueOnce(new Error('The request took longer than its time limit'));
        await act(async () => window.dispatchEvent(new Event('focus')));
        expect(container.textContent).toContain('GitHub access problem');
        expect(container.textContent).toContain('The request took longer than its time limit');

        let finish: (value: Access) => void = () => {};
        mocks.access.mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
        await act(async () => button('Try again')!.click());
        expect(button('Try again')!.getAttribute('data-pending')).toBe('true');
        await act(async () => finish({ state: 'granted', ...repo }));
        expect(container.textContent).toBe('');
    });

    it('shows the GitHub CLI setup before the mode is known and for other hosts', async () => {
        mocks.access.mockReturnValue(new Promise(() => {}));
        await act(async () => root.render(<Card />));
        expect(container.textContent).toContain(CLI_MISSING);
        await render({ state: 'not_github' });
        expect(container.textContent).toContain(CLI_MISSING);
    });

    it('fails closed for a repository switched to the app: grant, no GitHub CLI fallback, and the way back', async () => {
        await render({ state: 'grant_required', ...app });
        expect(container.textContent).toContain('GitHub App has no access');
        expect(container.textContent).toContain('team/second');
        expect(container.textContent).not.toContain(CLI_MISSING);
        await act(async () => button('Grant GitHub access')!.click());
        expect(mocks.open).toHaveBeenCalledWith(app.installUrl);

        mocks.setMode.mockResolvedValue({ state: 'grant_required', ...repo });
        await act(async () => mode('CLI').click());
        expect(mocks.setMode).toHaveBeenCalledWith('space', place, 'native', { owner: 'team', name: 'second' });
        expect(mocks.refresh).toHaveBeenCalledWith(key);
        expect(container.textContent).toContain(CLI_MISSING);
    });

    it('offers connection in context when the app has no account', async () => {
        await render({ state: 'login_required', ...app });
        expect(container.textContent).toContain('GitHub App is not connected');
        expect(container.textContent).toContain('Connect GitHub App');
    });

    it('keeps the initial and unchanged granted reads from refreshing git facts', async () => {
        await render({ state: 'granted', ...app });
        expect(mocks.refresh).not.toHaveBeenCalled();
        await act(async () => window.dispatchEvent(new Event('focus')));
        expect(mocks.refresh).not.toHaveBeenCalled();
    });

    it('rechecks on return and hides the card once the app repository is granted', async () => {
        await render({ state: 'grant_required', ...app });
        mocks.access.mockResolvedValue({ state: 'granted', ...app });
        await act(async () => window.dispatchEvent(new Event('focus')));
        expect(mocks.refresh).toHaveBeenCalledWith(key);
        expect(container.textContent).toBe('');
    });

    it('rechecks on connection events', async () => {
        await render({ state: 'grant_required', ...app });
        mocks.refresh.mockClear();
        mocks.access.mockResolvedValue({ state: 'not_github' });
        await act(async () => mocks.event?.({ data: { type: 'github.changed' } }));
        expect(mocks.refresh).toHaveBeenCalledWith(key);
        expect(container.textContent).toContain(CLI_MISSING);
    });

    it('retains an actionable recheck when the app grant cannot be checked', async () => {
        await render({ state: 'unavailable', ...app });
        expect(container.textContent).toContain('Couldn’t check Clowdy GitHub App access for team/second');
        expect(button('Try again')).toBeDefined();
        expect(button('Grant GitHub access')).toBeUndefined();
    });

    it('shows the switch as pending and reports a refused switch', async () => {
        await render({ state: 'grant_required', ...app });
        let fail: (error: Error) => void = () => {};
        mocks.setMode.mockReturnValue(new Promise((_, reject) => (fail = reject)));
        await act(async () => mode('CLI').click());
        expect(selected('CLI')).toBe(true);
        expect(button('Grant GitHub access')!.disabled).toBe(true);
        await act(async () => fail(new Error('The remote changed')));
        expect(container.querySelector('[role="alert"]')?.textContent).toBe('The remote changed');
        expect(button('Grant GitHub access')!.disabled).toBe(false);
        expect(selected('App')).toBe(true);
    });

    it('ignores a switch that answers after the folder changed', async () => {
        await render({ state: 'grant_required', ...app });
        let finish: (value: Access) => void = () => {};
        mocks.setMode.mockReturnValue(new Promise(resolve => (finish = resolve)));
        await act(async () => mode('CLI').click());
        await render(
            { state: 'grant_required', ...app, owner: 'other', name: 'third' },
            { ...key, folderId: 'elsewhere' }
        );
        await act(async () => finish({ state: 'grant_required', ...repo }));
        expect(container.textContent).toContain('other/third');
    });

    it('ignores a read that started before a switch', async () => {
        await render({ state: 'grant_required', ...app });
        let late: (value: Access) => void = () => {};
        mocks.access.mockReturnValue(new Promise(resolve => (late = resolve)));
        await act(async () => window.dispatchEvent(new Event('focus')));
        mocks.setMode.mockResolvedValue({ state: 'grant_required', ...repo });
        mocks.access.mockResolvedValue({ state: 'grant_required', ...repo });
        await act(async () => mode('CLI').click());
        await act(async () => late({ state: 'grant_required', ...app }));
        expect(container.textContent).toContain(CLI_MISSING);
    });
});
