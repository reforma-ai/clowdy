// @vitest-environment happy-dom
import { plainTextToDoc } from '@clowdy/components/RichInput';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { TaskChip } from '../../shared/TaskChip';
import { RootStore, RootStoreProvider } from '../../stores';
import { newChatDraftKey } from '../chats/composerDrafts';
import { setFiles } from '../chats/composerFiles';
import { startTask, taskDraftDoc } from '../tasks/commands';
import { Screen } from './Screen';

import type { Editor } from '@tiptap/core';
import type { KeyValueStorage } from '../../stores/storage';

// `Modal` cannot load under the desktop's Vitest (decorators), and no confirmation is opened here.
vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));
// Streamdown highlights code with Shiki, whose WebAssembly cannot load under happy-dom; the messages' words are what is checked here.
vi.mock('../../stream/Markdown', () => ({ Markdown: ({ text }: { text: string }) => <div>{text}</div> }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/*
 * Start on a task from the task list, end to end on the fixture project: the new-chat page opens with the task in the box, in a new worktree, and nothing is made until the
 * person sends the first message, which then makes the chat for the task. The test build has no MobX observer plugin, so the screen is drawn again by hand after a change.
 */

const memoryStorage = (): KeyValueStorage => {
    const data: Record<string, string> = {};

    return { getItem: key => data[key] ?? null, setItem: (key, value) => void (data[key] = value) };
};

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;

const ui = () => store.ui.forProject(FIXTURE_PROJECT_ID);
const draftKey = () => `${newChatDraftKey(FIXTURE_PROJECT_ID)}:${ui().draftId ?? ''}`;

const draw = () =>
    act(async () => {
        reactRoot.render(
            <RootStoreProvider value={store}>
                <Screen />
            </RootStoreProvider>
        );
    });

const field = () =>
    container.querySelector<HTMLElement>('[contenteditable="true"]') as (HTMLElement & { editor: Editor }) | null;

beforeEach(async () => {
    localStorage.clear();

    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    store = new RootStore(new FixtureTransport({ data: createFixtureData() }), { storage: memoryStorage() });
    await store.load();
    await store.refreshAgents();
    await draw();
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    setFiles(draftKey(), []);
    store.dispose();
    localStorage.clear();
});

describe('Start in new chat', () => {
    it('opens the new-chat page with the task in the box and makes nothing', async () => {
        const command = vi.spyOn(store, 'command');
        const project = store.selectedProject!;

        await act(async () => void startTask(project, ui(), 't-27'));
        await draw();

        expect(ui().draft).toBe(true);
        expect(ui().draftWorkspace).toEqual({ mode: 'new' });
        expect(container.querySelector('[contenteditable="true"][aria-label="Message"]')).not.toBeNull();
        // The chip is followed by a space, so the person goes on typing after it.
        expect(field()!.editor.getText()).toBe('Complete task CAR-27 ');
        expect(command).not.toHaveBeenCalled();
    });

    it('can be closed from the list while it holds only the words Start put in it, and not after the person wrote more', async () => {
        await act(async () => void startTask(store.selectedProject!, ui(), 't-27'));
        await draw();

        const closeButton = () => container.querySelector<HTMLElement>('button[aria-label="Close draft"]');

        expect(closeButton()).not.toBeNull();

        const [draft] = ui().newChatDrafts.drafts;

        await act(async () => ui().newChatDrafts.updateDoc(draft!.id, plainTextToDoc('Complete task CAR-27 and more')));
        await draw();

        expect(closeButton()).toBeNull();

        await act(async () =>
            ui().newChatDrafts.updateDoc(draft!.id, taskDraftDoc(store.selectedProject!.tasks.get('t-27')!))
        );
        await draw();
        await act(async () => closeButton()!.click());

        expect(ui().newChatDrafts.drafts).toEqual([]);
    });

    it('opens the draft after a file hovers over its row', async () => {
        await act(async () => void startTask(store.selectedProject!, ui(), 't-27'));
        const draft = ui().draftId;
        await act(async () => ui().openChat('c-2'));
        await draw();

        const row = container.querySelector(`[role="row"][data-key="@draft:${draft}"]`)!;
        const drag = new Event('dragover', { bubbles: true });
        Object.defineProperty(drag, 'dataTransfer', { value: { types: ['Files'] } });
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            act(() => {
                row.dispatchEvent(drag);
                vi.advanceTimersByTime(999);
            });
            expect(ui().draftId).toBeNull();

            act(() => vi.advanceTimersByTime(1));
            expect(ui().draftId).toBe(draft);
        } finally {
            vi.useRealTimers();
        }
    });

    it('makes the chat for the task when the first message is sent, in a new worktree', async () => {
        const command = vi.spyOn(store, 'command');

        await act(async () =>
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <TaskChip task={store.selectedProject!.tasks.get('t-27')!} />
                </RootStoreProvider>
            )
        );
        const chip = container.querySelector('button')!;
        for (let attempt = 0; attempt < 2; attempt++) {
            await act(async () => {
                chip.blur();
                chip.focus();
            });
            await act(async () => document.querySelector<HTMLButtonElement>('[data-start]')!.click());
        }
        expect(ui().newChatDrafts.drafts.filter(draft => draft.taskId === 't-27')).toHaveLength(1);
        expect(command).not.toHaveBeenCalled();
        await draw();
        await vi.waitFor(() => expect(container.textContent).not.toContain("Wait until the folder's worktrees"));
        await act(async () => {
            field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        });
        await vi.waitFor(() =>
            expect(command.mock.calls.filter(([input]) => input.type === 'chat.send')).toHaveLength(1)
        );

        const sent = command.mock.calls.map(([input]) => input);

        expect(sent.find(input => input.type === 'chat.create')).toMatchObject({
            projectId: FIXTURE_PROJECT_ID,
            taskId: 't-27',
            workspace: { mode: 'new' },
        });
        expect(sent.find(input => input.type === 'chat.send')).toMatchObject({ text: 'Complete task CAR-27' });
        // The chat is the task's, and the page it made it from is gone.
        expect(store.selectedProject!.chatsOfTask('t-27').length).toBeGreaterThan(0);
        expect(ui().newChatDrafts.drafts.filter(draft => draft.taskId === 't-27')).toEqual([]);
    });
});
