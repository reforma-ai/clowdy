// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_PROJECT_ID,
    FIXTURE_WORKSPACE_CHAT_ID,
    withFixtureWorkspace,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { ProjectProvider, ProjectUiProvider, RootStore, RootStoreProvider, useProjectState } from '../../stores';
import { MentionChip } from './MentionChip';
import { type ConversationLinks, useStreamLinks } from './useStreamLinks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let captured: ConversationLinks | undefined;

function Probe({ chatId }: { chatId: string }) {
    const chat = useProjectState().chats.get(chatId);
    captured = useStreamLinks(chat);
    return null;
}

describe('useStreamLinks', () => {
    afterEach(() => {
        captured = undefined;
        vi.restoreAllMocks();
    });

    it('runs a command in the worktree of the chat it stands in, whichever chat is open, and not where there is no Terminal tab', async () => {
        const store = new RootStore(new FixtureTransport({ data: withFixtureWorkspace(createFixtureData()) }));
        await store.load();
        store.selectProject(FIXTURE_PROJECT_ID);
        const state = store.projectState(FIXTURE_PROJECT_ID)!;
        await state.load();
        store.projectUi(FIXTURE_PROJECT_ID).openChat('c-1');
        const root = createRoot(document.createElement('div'));
        const draw = () =>
            act(async () =>
                root.render(
                    <RootStoreProvider value={store}>
                        <ProjectProvider value={state}>
                            <Probe chatId={FIXTURE_WORKSPACE_CHAT_ID} />
                        </ProjectProvider>
                    </RootStoreProvider>
                )
            );

        try {
            await draw();
            await act(async () => void (await captured!.onRunCommand!('git status')));

            const { workspace } = state.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!;

            expect(await store.transport.listTerminals(FIXTURE_PROJECT_ID)).toMatchObject([
                { workspaceId: workspace!.id, cwd: workspace!.path },
            ]);

            vi.spyOn(store.ui, 'hasPanelTab').mockReturnValue(false);
            await act(async () => root.render(null));
            await draw();
            expect(captured!.onRunCommand).toBeUndefined();
        } finally {
            await act(async () => root.unmount());
            store.dispose();
        }
    });

    it('keeps attachment and image loader functions stable when chat metadata updates', async () => {
        const data = createFixtureData();
        const store = new RootStore(new FixtureTransport({ data }));
        await store.load();
        store.selectProject(FIXTURE_PROJECT_ID);
        const state = store.projectState(FIXTURE_PROJECT_ID)!;
        await state.load();
        const container = document.createElement('div');
        const root = createRoot(container);
        const draw = () =>
            act(async () =>
                root.render(
                    <RootStoreProvider value={store}>
                        <ProjectProvider value={state}>
                            <ProjectUiProvider value={store.projectUi(FIXTURE_PROJECT_ID)}>
                                <Probe chatId="c-1" />
                            </ProjectUiProvider>
                        </ProjectProvider>
                    </RootStoreProvider>
                )
            );

        try {
            await draw();

            const first = captured!;
            expect(first.attachmentBlob).toBeTypeOf('function');
            expect(first.annotationBlob).toBeTypeOf('function');
            expect(first.imagePathBlob).toBeTypeOf('function');

            // Agents name images by the full path; a daemon behind the relay takes only paths inside the checkout.
            const resolvePath = vi.spyOn(store.transport, 'resolvePath');
            await first.imagePathBlob!(`${first.cwd}/shot.png`).catch(() => undefined);
            expect(resolvePath.mock.calls[0]?.[2]).toBe('shot.png');

            const currentChat = state.chats.get('c-1')!;
            await act(async () => {
                state.chats.set('c-1', {
                    ...currentChat,
                    updatedAt: currentChat.updatedAt + 1000,
                    title: 'Updated while working',
                });
            });
            await draw();

            const second = captured!;
            expect(second.attachmentBlob).toBe(first.attachmentBlob);
            expect(second.annotationBlob).toBe(first.annotationBlob);
            expect(second.imagePathBlob).toBe(first.imagePathBlob);
        } finally {
            act(() => root.unmount());
            store.dispose();
        }
    });

    it('resolves the started provider for referenced chats and mention chips', async () => {
        const data = createFixtureData();
        const store = new RootStore(new FixtureTransport({ data }));
        await store.load();
        store.selectProject(FIXTURE_PROJECT_ID);
        const state = store.projectState(FIXTURE_PROJECT_ID)!;
        await state.load();
        const c1 = state.chats.get('c-1')!;
        state.chats.set('c-legacy', { ...c1, id: 'c-legacy', engine: undefined, orchestratorRunId: 'r-orch-1' });
        state.chats.set('c-unstarted', { ...c1, id: 'c-unstarted', engine: 'claude', orchestratorRunId: undefined });
        state.runs.set('r-orch-1', { ...state.runs.get('r-orch-1')!, engine: 'codex' });
        const container = document.createElement('div');
        const root = createRoot(container);

        try {
            await act(async () =>
                root.render(
                    <RootStoreProvider value={store}>
                        <ProjectProvider value={state}>
                            <ProjectUiProvider value={store.projectUi(FIXTURE_PROJECT_ID)}>
                                <Probe chatId="c-1" />
                                <MentionChip
                                    deleteNode={() => {}}
                                    mention={{
                                        id: 'chat:c-legacy',
                                        label: 'Legacy',
                                        kind: 'chat',
                                        trigger: '@',
                                        data: { chatId: 'c-legacy', title: 'Legacy' },
                                    }}
                                />
                                <MentionChip
                                    deleteNode={() => {}}
                                    mention={{
                                        id: 'chat:c-unstarted',
                                        label: 'Unstarted',
                                        kind: 'chat',
                                        trigger: '@',
                                        data: { chatId: 'c-unstarted', title: 'Unstarted' },
                                    }}
                                />
                            </ProjectUiProvider>
                        </ProjectProvider>
                    </RootStoreProvider>
                )
            );

            expect(captured!.chatOfId?.('c-legacy')?.engine).toBe('codex');
            expect(captured!.chatOfId?.('c-unstarted')?.engine).toBeUndefined();
            const chips = [...container.querySelectorAll('[data-chip]')];
            expect(chips[0]?.querySelector('[data-provider="codex"]')).not.toBeNull();
            expect(chips[1]?.querySelector('[data-provider]')).toBeNull();
        } finally {
            act(() => root.unmount());
            store.dispose();
        }
    });
});
