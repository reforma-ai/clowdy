// @vitest-environment happy-dom
import { observer } from 'mobx-react-lite';
import { act, Profiler } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID, withFixtureWorktrees } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { chatListPreferences } from './chatListPreferences';
import { Screen } from './Screen';

import type { ReactNode } from 'react';
import type { KeyValueStorage } from '../../stores/storage';

// `Modal` cannot load under the desktop's Vitest (decorators), and no confirmation is opened here.
vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));
vi.mock('./BranchPullRequestBadge', async importOriginal => ({
    BranchPullRequestBadge: observer(
        (await importOriginal<typeof import('./BranchPullRequestBadge')>()).BranchPullRequestBadge
    ),
}));
vi.mock('../chats/ChatView', () => ({
    ChatView: ({ chat, controls }: { chat: { id: string; title: string }; controls?: ReactNode }) => (
        <>
            <div data-testid="chat" data-chat-id={chat.id}>
                {chat.title}
            </div>
            {controls}
        </>
    ),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/*
 * Coming back to the window makes the Agents screen read the worktrees, the project info and the agents again. The daemon answers with the same content in new objects,
 * as JSON does (the fixture transport clones every answer), and a screen that is drawn again for that makes the list of chats, with every row and menu in it, run again
 * for nothing: in a real session this ran three times per focus and landed on the keystroke that happened to be typed then.
 */

const memoryStorage = (): KeyValueStorage => {
    const data: Record<string, string> = {};

    return { getItem: key => data[key] ?? null, setItem: (key, value) => void (data[key] = value) };
};

const settle = (ms = 80) => act(async () => void (await new Promise(resolve => setTimeout(resolve, ms))));

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;
let transport: FixtureTransport;
let commits: string[];

beforeEach(async () => {
    chatListPreferences.setShowUnusedWorktrees(true);
    chatListPreferences.setShowFinishedThreads(true);
    chatListPreferences.setExpandRunningAgents(false);
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    transport = new FixtureTransport({ data: withFixtureWorktrees(createFixtureData()) });
    store = new RootStore(transport, { storage: memoryStorage() });
    await store.load();
    commits = [];
    await act(async () => {
        store.ui.forProject(FIXTURE_PROJECT_ID).setGroupByWorktree(true);
        reactRoot.render(
            <RootStoreProvider value={store}>
                <Profiler id="screen" onRender={(_id, phase) => void commits.push(phase)}>
                    <Screen />
                </Profiler>
            </RootStoreProvider>
        );
    });
    // The first reads (worktrees, project info) land and the screen is drawn once for them.
    await settle(200);
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    store.dispose();
    chatListPreferences.setShowUnusedWorktrees(false);
    chatListPreferences.setExpandRunningAgents(true);
});

describe('coming back to the window', () => {
    it('reads the worktrees and the project info again', async () => {
        const worktrees = vi.spyOn(transport, 'getProjectWorktrees');
        const info = vi.spyOn(transport, 'getProjectsInfo');

        await act(async () => void window.dispatchEvent(new Event('focus')));
        await settle();

        expect(worktrees).toHaveBeenCalled();
        expect(info).toHaveBeenCalled();
    });

    it('does not draw the screen again when the daemon answers with what it knew', async () => {
        expect(container.querySelector('[role="row"]')).not.toBeNull();
        commits.length = 0;

        await act(async () => void window.dispatchEvent(new Event('focus')));
        await settle();
        await act(async () => void window.dispatchEvent(new Event('focus')));
        await settle();

        expect(commits).toEqual([]);
    });
});
