// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_PROJECT_ID,
    FIXTURE_WORKSPACE_CHAT_ID,
    type FixtureSetupScript,
    fixtureSetup,
    withFixtureSetup,
    withFixtureWorkspace,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { ProjectProvider, ProjectUiProvider, RootStore, RootStoreProvider } from '../../stores';
import { CheckoutOverview } from './CheckoutOverview';

import type { KeyValueStorage } from '../../stores/storage';
import type { CheckoutSelection } from '../sidePanel/currentPlace';

vi.mock('@clowdy/components/Toast', () => ({
    toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn(), show: vi.fn() },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const memoryStorage = (): KeyValueStorage => {
    const data: Record<string, string> = {};

    return { getItem: key => data[key] ?? null, setItem: (key, value) => void (data[key] = value) };
};

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore | undefined;

const project = () => store!.selectedProject!;
const ui = () => store!.ui.forProject(FIXTURE_PROJECT_ID);

async function openFixture(
    script: FixtureSetupScript,
    options?: { ready?: boolean }
): Promise<{ checkout: CheckoutSelection; data: ReturnType<typeof createFixtureData> }> {
    store?.dispose();
    const data = withFixtureSetup(withFixtureWorkspace(createFixtureData()), script);
    if (options?.ready !== undefined) {
        const chat = data.chats.find(candidate => candidate.id === FIXTURE_WORKSPACE_CHAT_ID)!;
        if (chat.workspace) chat.workspace.ready = options.ready;
    }
    store = new RootStore(new FixtureTransport({ data }), { storage: memoryStorage() });
    await store.load();
    const chat = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!;
    const workspace = chat.workspace!;
    const folder = project().project.folders.find(candidate => candidate.id === workspace.folderId)!;
    return { checkout: { folder, workspace, daemonId: null, title: workspace.branch ?? folder.path }, data };
}

const draw = (checkout: CheckoutSelection) =>
    act(async () => {
        reactRoot.render(
            <RootStoreProvider value={store!}>
                <ProjectProvider value={project()}>
                    <ProjectUiProvider value={ui()}>
                        <PlaceTransportProvider value={store!.transport}>
                            <CheckoutOverview checkout={checkout} missing={false} />
                        </PlaceTransportProvider>
                    </ProjectUiProvider>
                </ProjectProvider>
            </RootStoreProvider>
        );
    });

beforeEach(() => {
    window.matchMedia = ((query: string) => ({
        matches: query.includes('reduce'),
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
    })) as unknown as typeof window.matchMedia;
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    store?.dispose();
    store = undefined;
});

describe('CheckoutOverview pending worktree setup', () => {
    it('shows the live workspace setup card instead of the not-prepared alert while preparing', async () => {
        const { checkout } = await openFixture('running');

        await draw(checkout);
        await draw(checkout);

        expect(container.textContent).toContain(m.desktop_worktree_step_preparing());
        expect(container.textContent).toContain('bun install');
        expect(container.textContent).not.toContain(m.desktop_conversation_worktree_not_prepared_yet());
    });

    it('shows retry and continue actions when worktree setup fails', async () => {
        const { checkout } = await openFixture('failed');

        await draw(checkout);
        await draw(checkout);

        expect(container.textContent).toContain(m.desktop_worktree_step_failed());
        expect(container.textContent).toContain(m.desktop_try_again());
        expect(container.textContent).toContain(m.desktop_worktree_step_continue_anyway());
    });

    it('falls back to the not-prepared alert when only an older completed setup step exists', async () => {
        const { checkout } = await openFixture('done', { ready: false });

        await draw(checkout);
        await draw(checkout);

        expect(container.textContent).toContain(m.desktop_conversation_worktree_not_prepared_yet());
        expect(container.textContent).not.toContain(m.desktop_worktree_step_prepared());
    });

    it('transitions to the ready overview live when the chat workspace becomes ready', async () => {
        const { checkout, data } = await openFixture('running');

        await draw(checkout);
        await draw(checkout);

        expect(container.textContent).toContain(m.desktop_worktree_step_preparing());
        const newChatButton = () =>
            [...container.querySelectorAll('button')].find(button =>
                button.textContent?.includes(m.desktop_conversation_new_chat())
            )!;
        expect(newChatButton().disabled).toBe(true);

        const fixtureChat = data.chats.find(candidate => candidate.id === FIXTURE_WORKSPACE_CHAT_ID)!;
        if (fixtureChat.workspace) fixtureChat.workspace.ready = true;
        await act(async () => {
            runInAction(() => {
                const current = project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!;
                project().chats.set(FIXTURE_WORKSPACE_CHAT_ID, {
                    ...current,
                    workspace: { ...current.workspace!, ready: true },
                });
            });
        });
        await draw(checkout);

        expect(container.textContent).not.toContain(m.desktop_worktree_step_preparing());
        expect(container.textContent).not.toContain(m.desktop_conversation_worktree_not_prepared_yet());
        expect(newChatButton().disabled).toBe(false);
    });

    it('falls through an uncached chat without setup to find another chat holding the failed setup', async () => {
        const { checkout, data } = await openFixture('failed');
        const setupChat = data.chats.find(candidate => candidate.id === FIXTURE_WORKSPACE_CHAT_ID)!;
        const setupRun = data.runs.find(candidate => candidate.id === setupChat.orchestratorRunId)!;
        const newerChatId = 'c-newer-no-setup';
        const newerRunId = 'r-newer-no-setup';

        data.items[newerRunId] = [
            {
                id: 'itm-newer-1',
                runId: newerRunId,
                seq: 1,
                at: setupRun.finishedAt! + 5_000,
                body: { kind: 'user', text: 'Try again later' },
            },
        ];
        await act(async () => {
            runInAction(() => {
                project().runs.set(newerRunId, {
                    ...setupRun,
                    id: newerRunId,
                    chatId: newerChatId,
                    status: 'failed',
                    finishedAt: (setupRun.finishedAt ?? 0) + 10_000,
                });
                project().chats.set(newerChatId, {
                    ...setupChat,
                    id: newerChatId,
                    orchestratorRunId: newerRunId,
                    updatedAt: setupChat.updatedAt + 10_000,
                });
            });
        });

        await draw(checkout);
        await draw(checkout);
        await draw(checkout);

        expect(container.textContent).toContain(m.desktop_worktree_step_failed());
        expect(container.textContent).toContain(m.desktop_try_again());
        expect(container.textContent).not.toContain(m.desktop_conversation_worktree_not_prepared_yet());
    });

    it('prefers an archived chat actively preparing the worktree over an idle unarchived chat', async () => {
        const { checkout, data } = await openFixture('running');
        const setupChat = data.chats.find(candidate => candidate.id === FIXTURE_WORKSPACE_CHAT_ID)!;
        const setupRun = data.runs.find(candidate => candidate.id === setupChat.orchestratorRunId)!;
        const idleChatId = 'c-idle-unarchived';
        const idleRunId = 'r-idle-unarchived';

        data.items[idleRunId] = [];
        await act(async () => {
            runInAction(() => {
                project().chats.set(FIXTURE_WORKSPACE_CHAT_ID, {
                    ...project().chats.get(FIXTURE_WORKSPACE_CHAT_ID)!,
                    archivedAt: Date.now(),
                });
                project().runs.set(idleRunId, {
                    ...setupRun,
                    id: idleRunId,
                    chatId: idleChatId,
                    status: 'succeeded',
                    finishedAt: Date.now(),
                });
                project().chats.set(idleChatId, {
                    ...setupChat,
                    id: idleChatId,
                    orchestratorRunId: idleRunId,
                    archivedAt: undefined,
                });
            });
        });

        await draw(checkout);
        await draw(checkout);

        expect(container.textContent).toContain(m.desktop_worktree_step_preparing());
        expect(container.textContent).not.toContain(m.desktop_conversation_worktree_not_prepared_yet());
    });

    it('falls through a chat whose older failed setup was followed by a completed setup', async () => {
        const { checkout, data } = await openFixture('failed');
        const setupChat = data.chats.find(candidate => candidate.id === FIXTURE_WORKSPACE_CHAT_ID)!;
        const setupRun = data.runs.find(candidate => candidate.id === setupChat.orchestratorRunId)!;
        const newerChatId = 'c-newer-older-error';
        const newerRunId = 'r-newer-older-error';
        const baseAt = (setupRun.finishedAt ?? 1_000_000) + 5_000;

        data.items[newerRunId] = [
            {
                id: 'itm-older-fail',
                runId: newerRunId,
                seq: 1,
                at: baseAt,
                body: {
                    kind: 'tool',
                    toolCallId: `workspace:${setupChat.workspace!.id}`,
                    name: 'workspace',
                    input: {
                        path: setupChat.workspace!.path,
                        branch: setupChat.workspace!.branch,
                        base: 'origin/main',
                    },
                    state: 'error',
                    error: 'Old failure',
                    setup: fixtureSetup('failed', baseAt),
                },
            },
            {
                id: 'itm-newer-done',
                runId: newerRunId,
                seq: 2,
                at: baseAt + 1_000,
                body: {
                    kind: 'tool',
                    toolCallId: `workspace:${setupChat.workspace!.id}`,
                    name: 'workspace',
                    input: {
                        path: setupChat.workspace!.path,
                        branch: setupChat.workspace!.branch,
                        base: 'origin/main',
                    },
                    state: 'done',
                    setup: fixtureSetup('done', baseAt + 1_000),
                },
            },
        ];
        await act(async () => {
            runInAction(() => {
                project().runs.set(newerRunId, {
                    ...setupRun,
                    id: newerRunId,
                    chatId: newerChatId,
                    status: 'failed',
                    finishedAt: baseAt + 2_000,
                });
                project().chats.set(newerChatId, {
                    ...setupChat,
                    id: newerChatId,
                    orchestratorRunId: newerRunId,
                    updatedAt: baseAt + 2_000,
                });
            });
        });

        await draw(checkout);
        await draw(checkout);
        await draw(checkout);

        expect(container.textContent).toContain(m.desktop_worktree_step_failed());
        expect(container.textContent).not.toContain('Old failure');
        expect(container.textContent).toContain(m.desktop_try_again());
    });
});
