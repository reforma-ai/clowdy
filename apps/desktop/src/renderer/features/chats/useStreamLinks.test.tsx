// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { ProjectProvider, ProjectUiProvider, RootStore, RootStoreProvider, useProjectState } from '../../stores';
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
});
