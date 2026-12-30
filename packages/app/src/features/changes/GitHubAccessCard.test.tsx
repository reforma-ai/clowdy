// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TransportError } from '../../daemon/transport';
import { GitHubRepositoryAccess, useGitHubRepositoryAccess } from '../../shared/GitHubRepositoryAccess';
import { GitHubAccessCard } from './GitHubAccessCard';
import { GitHubModeMenu } from './GitHubModeMenu';

import type { GitHubRepositoryAccess as Access } from '@clowdy/protocol';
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
vi.mock('../../stores', () => ({ useRootStore: () => ({ transport }) }));
vi.mock('../openWith', () => ({ openEffects: { openUrl: mocks.open } }));
vi.mock('../settings/github/GitHubAppConnection', () => ({
    GitHubAppConnection: () => <span>Connect the GitHub App</span>,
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
const gh = <span>GitHub CLI is not installed</span>;
const render = async (state: Access, placeKey: PlaceFacts['key'] = key) => {
    mocks.access.mockResolvedValue(state);
    await act(async () =>
        root.render(<GitHubAccessCard facts={{ key: placeKey } as PlaceFacts}>{gh}</GitHubAccessCard>)
    );
};
const renderSettings = async (state: Access) => {
    mocks.access.mockResolvedValue(state);
    await act(async () =>
        root.render(
            <GitHubRepositoryAccess transport={transport as unknown as Transport} projectId="space" place={place} />
        )
    );
};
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
        expect(container.textContent).toBe('GitHub CLI is not installed');
        expect(mocks.access).toHaveBeenCalledTimes(1);
        expect(mocks.access).toHaveBeenCalledWith('space', place);
    });

    it('says nothing of the choice of access to a member of a shared device, which its owner makes', async () => {
        mocks.access.mockRejectedValue(new TransportError('Only the machine owner can access this endpoint', 403));
        await act(async () => root.render(<GitHubAccessCard facts={{ key } as PlaceFacts}>{gh}</GitHubAccessCard>));
        expect(container.textContent).toBe('GitHub CLI is not installed');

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

    it('reports a refresh error for a native repository without offering the app, and recovers on Try again', async () => {
        await render({ state: 'granted', ...repo });
        expect(container.textContent).toBe('GitHub CLI is not installed');

        mocks.access.mockRejectedValueOnce(new Error('The request took longer than its time limit'));
        await act(async () => window.dispatchEvent(new Event('focus')));
        expect(container.textContent).toContain('GitHub access problem');
        expect(container.textContent).toContain('The request took longer than its time limit');
        expect(container.textContent).not.toContain('uses Git and GitHub CLI');
        expect(button('Use GitHub App')).toBeUndefined();
        const retry = button('Try again')!;
        expect(retry).toBeDefined();
        expect(retry.disabled).toBe(false);
        expect(retry.getAttribute('data-size')).toBe('xs');

        let finish: (value: Access) => void = () => {};
        mocks.access.mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
        await act(async () => retry.click());
        expect(button('Try again')!.getAttribute('data-pending')).toBe('true');
        expect(button('Try again')!.disabled).toBe(false);

        await act(async () => finish({ state: 'granted', ...repo }));
        expect(container.textContent).toBe('GitHub CLI is not installed');
    });

    it('shows the GitHub CLI setup before the mode is known and for other hosts', async () => {
        mocks.access.mockReturnValue(new Promise(() => {}));
        await act(async () => root.render(<GitHubAccessCard facts={{ key } as PlaceFacts}>{gh}</GitHubAccessCard>));
        expect(container.textContent).toBe('GitHub CLI is not installed');
        await render({ state: 'not_github' });
        expect(container.textContent).toBe('GitHub CLI is not installed');
    });

    it('fails closed for a repository switched to the app: grant, no GitHub CLI fallback, and the way back', async () => {
        await render({ state: 'grant_required', ...app });
        expect(container.textContent).toContain('team/second uses the Clowdy GitHub App');
        expect(container.textContent).not.toContain('GitHub CLI is not installed');
        await act(async () => button('Grant GitHub access')!.click());
        expect(mocks.open).toHaveBeenCalledWith(app.installUrl);

        mocks.setMode.mockResolvedValue({ state: 'grant_required', ...repo });
        await act(async () => button('Use Git and GitHub CLI')!.click());
        expect(mocks.setMode).toHaveBeenCalledWith('space', place, 'native', { owner: 'team', name: 'second' });
        expect(mocks.refresh).toHaveBeenCalledWith(key);
        expect(container.textContent).toBe('GitHub CLI is not installed');
    });

    it('offers connection in context when the app has no account', async () => {
        await render({ state: 'login_required', ...app });
        expect(container.textContent).toContain('Connect the GitHub App');
        expect(container.textContent).not.toContain('uses the Clowdy GitHub App');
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
        expect(container.textContent).toBe('GitHub CLI is not installed');
    });

    it('retains an actionable recheck when the app grant cannot be checked', async () => {
        await render({ state: 'unavailable', ...app });
        expect(container.textContent).toContain('Couldn’t check Clowdy GitHub App access for team/second');
        expect(container.textContent).not.toContain('uses the Clowdy GitHub App');
        expect(button('Try again')).toBeDefined();
        expect(button('Grant GitHub access')).toBeUndefined();
    });

    it('shows the switch as pending and reports a refused switch', async () => {
        await render({ state: 'grant_required', ...app });
        let fail: (error: Error) => void = () => {};
        mocks.setMode.mockReturnValue(new Promise((_, reject) => (fail = reject)));
        await act(async () => button('Use Git and GitHub CLI')!.click());
        expect(button('Use Git and GitHub CLI')!.getAttribute('data-pending')).toBe('true');
        expect(button('Grant GitHub access')!.disabled).toBe(true);
        await act(async () => fail(new Error('The remote changed')));
        expect(container.querySelector('[role="alert"]')?.textContent).toBe('The remote changed');
        expect(button('Grant GitHub access')!.disabled).toBe(false);
    });

    it('ignores a switch that answers after the folder changed', async () => {
        await render({ state: 'grant_required', ...app });
        let finish: (value: Access) => void = () => {};
        mocks.setMode.mockReturnValue(new Promise(resolve => (finish = resolve)));
        await act(async () => button('Use Git and GitHub CLI')!.click());
        await render(
            { state: 'grant_required', ...app, owner: 'other', name: 'third' },
            { ...key, folderId: 'elsewhere' }
        );
        await act(async () => finish({ state: 'grant_required', ...repo }));
        expect(container.textContent).toContain('other/third uses the Clowdy GitHub App');
    });

    it('ignores a read that started before a switch', async () => {
        await render({ state: 'grant_required', ...app });
        let late: (value: Access) => void = () => {};
        mocks.access.mockReturnValue(new Promise(resolve => (late = resolve)));
        await act(async () => window.dispatchEvent(new Event('focus')));
        mocks.setMode.mockResolvedValue({ state: 'grant_required', ...repo });
        mocks.access.mockResolvedValue({ state: 'grant_required', ...repo });
        await act(async () => button('Use Git and GitHub CLI')!.click());
        await act(async () => late({ state: 'grant_required', ...app }));
        expect(container.textContent).toBe('GitHub CLI is not installed');
    });
});

describe('GitHub access of a folder in Settings', () => {
    const modeButton = (mode: 'native' | 'app') =>
        button(mode === 'native' ? 'Git and GitHub CLI' : 'Clowdy GitHub App')!;
    const selected = (mode: 'native' | 'app') => modeButton(mode).getAttribute('aria-checked') === 'true';

    it('shows both modes and switches the repository to the optional app on request', async () => {
        await renderSettings({ state: 'login_required', ...repo });
        expect(selected('native')).toBe(true);
        expect(selected('app')).toBe(false);
        mocks.setMode.mockResolvedValue({ state: 'login_required', ...app });
        await act(async () => modeButton('app').click());
        expect(mocks.setMode).toHaveBeenCalledWith('space', place, 'app', { owner: 'team', name: 'second' });
        expect(selected('app')).toBe(true);
    });

    it('keeps a granted app repository visible so it can go back', async () => {
        await renderSettings({ state: 'granted', ...app });
        expect(selected('app')).toBe(true);
        expect(selected('native')).toBe(false);
    });
});
