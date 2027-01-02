import { plainTextToDoc } from '@clowdy/components/RichInput';
import { describe, expect, it, vi } from 'vitest';

import { newChatDefaults } from '../features/chats/newChatDefaults';
import {
    COLLAPSED_TASKS_LIMIT,
    COMMENT_DRAFTS_LIMIT,
    initialUiFromSearch,
    SIDE_PANEL_CHATS_LIMIT,
    SIDE_PANEL_PLACES_LIMIT,
    UiStore,
} from './UiStore';

import type { Run } from '@clowdy/protocol';
import type { KeyValueStorage } from './storage';

function memoryStorage(initial: Record<string, string> = {}): KeyValueStorage & { data: Record<string, string> } {
    const data = { ...initial };

    return {
        data,
        getItem: key => data[key] ?? null,
        setItem: (key, value) => void (data[key] = value),
        removeItem: key => void delete data[key],
    };
}

describe('UiStore', () => {
    it('keeps the saved name when a worktree gains a canonical path and clears it from both paths', () => {
        const storage = memoryStorage();
        const names = new UiStore(storage).worktreeNames;
        names.save('space-one', ['alias'], '  Remote devices  ');
        names.save('space-one', ['canonical', 'alias']);

        const restored = new UiStore(storage).worktreeNames;
        expect(restored.find('space-one', ['canonical'])?.name).toBe('Remote devices');
        expect(restored.find('space-two', ['canonical'])).toBeUndefined();
        restored.save('space-one', ['alias'], ' ');
        expect(new UiStore(storage).worktreeNames.find('space-one', ['canonical', 'alias'])).toBeUndefined();
    });

    it('keeps names saved by another window when editing a different worktree', () => {
        const storage = memoryStorage();
        const first = new UiStore(storage).worktreeNames;
        expect(first.find('space-one', ['first'])).toBeUndefined();
        new UiStore(storage).worktreeNames.save('space-one', ['second'], 'Second');
        first.save('space-one', ['first'], 'First');

        const restored = new UiStore(storage).worktreeNames;
        expect(restored.find('space-one', ['first'])?.name).toBe('First');
        expect(restored.find('space-one', ['second'])?.name).toBe('Second');
    });

    it('keeps completion read state after restart and shows another completion in the same chat', () => {
        const storage = memoryStorage();
        const ui = new UiStore(storage).forProject('p1');
        const finishedAt = Date.now() + 1;
        const run: Run = {
            id: 'r1',
            rootRunId: 'r1',
            chatId: 'c1',
            projectId: 'p1',
            role: 'orchestrator',
            name: 'Orchestrator',
            summary: '',
            engine: 'codex',
            status: 'succeeded',
            createdAt: 0,
            finishedAt,
        };

        expect(new UiStore(storage).forProject('p1').hasUnreadCompletion(run)).toBe(true);
        ui.markCompletionSeen(run);
        const restored = new UiStore(storage).forProject('p1');
        expect(restored.hasUnreadCompletion(run)).toBe(false);
        expect(restored.hasUnreadCompletion({ ...run, finishedAt: finishedAt + 1 })).toBe(true);
    });

    it('remembers the seen generation and treats a new generation as unread even at the same time', () => {
        const storage = memoryStorage({ 'clowdy:ui:p1:chat-completions': JSON.stringify({ since: 1, seen: {} }) });
        const ui = new UiStore(storage).forProject('p1');
        const chat = { id: 'c1', completion: { id: 'first', at: 10, runId: 'r1' } };
        expect(ui.hasUnreadChatCompletion(chat, undefined, true)).toBe(true);
        ui.markChatCompletionSeen(chat, undefined, true);
        const restored = new UiStore(storage).forProject('p1');
        expect(restored.hasUnreadChatCompletion(chat, undefined, true)).toBe(false);
        expect(
            restored.hasUnreadChatCompletion(
                { ...chat, completion: { ...chat.completion, id: 'second' } },
                undefined,
                true
            )
        ).toBe(true);
        expect(restored.hasUnreadChatCompletion({ id: 'c1' }, undefined, true)).toBe(false);
    });

    it('keeps historical unread and read state using the original turn time', () => {
        const storage = memoryStorage({
            'clowdy:ui:p1:chat-completions': JSON.stringify({ since: 100, seen: { 'r-seen': 220 } }),
        });
        const ui = new UiStore(storage).forProject('p1');
        const completion = { id: 'legacy', at: 500, runId: 'r-new', legacyFinishedAt: 200 };
        expect(ui.hasUnreadChatCompletion({ id: 'unread', completion }, undefined, true)).toBe(true);
        expect(
            ui.hasUnreadChatCompletion({ id: 'read', completion: { ...completion, runId: 'r-seen' } }, undefined, true)
        ).toBe(false);
        expect(
            ui.hasUnreadChatCompletion(
                { id: 'older', completion: { ...completion, legacyFinishedAt: 90 } },
                undefined,
                true
            )
        ).toBe(false);
    });

    it('keeps a live completion unread across restart even when the daemon clock is behind', () => {
        const storage = memoryStorage({ 'clowdy:ui:p1:chat-completions': JSON.stringify({ since: 1000, seen: {} }) });
        const ui = new UiStore(storage).forProject('p1');
        const chat = { id: 'c1', completion: { id: 'remote-generation', at: 100, runId: 'r1' } };
        ui.noteChatCompletion(chat.id, chat.completion.id);
        const restored = new UiStore(storage).forProject('p1');
        expect(restored.hasUnreadChatCompletion(chat, undefined, true)).toBe(true);
        restored.markChatCompletionSeen(chat, undefined, true);
        expect(new UiStore(storage).forProject('p1').hasUnreadChatCompletion(chat, undefined, true)).toBe(false);
    });

    it('recognizes a new snapshot generation after restart when the daemon clock is behind', () => {
        const storage = memoryStorage({ 'clowdy:ui:p1:chat-completions': JSON.stringify({ since: 1000, seen: {} }) });
        new UiStore(storage).forProject('p1').observeChatCompletion({ id: 'c1' });
        const chat = { id: 'c1', completion: { id: 'remote-after-restart', at: 100, runId: 'r1' } };
        const restored = new UiStore(storage).forProject('p1');
        restored.observeChatCompletion(chat);
        expect(restored.hasUnreadChatCompletion(chat, undefined, true)).toBe(true);
        restored.markChatCompletionSeen(chat, undefined, true);
        const again = new UiStore(storage).forProject('p1');
        again.observeChatCompletion(chat);
        expect(again.hasUnreadChatCompletion(chat, undefined, true)).toBe(false);
    });

    it('hydrates remote daemon read state per daemon project and emits mark-read callbacks once per new generation', () => {
        const storage = memoryStorage({
            'clowdy:ui:space-1:chat-completions': JSON.stringify({ since: 1000, seen: {} }),
        });
        const onMarkChatRead = vi.fn();
        const ui = new UiStore(storage, undefined, undefined, undefined, undefined, onMarkChatRead).forProject(
            'space-1'
        );
        const localChat = { id: 'c-local', projectId: 'p-local', completion: { id: 'g-local', at: 1500, runId: 'r1' } };
        const peerChat = { id: 'c-peer', projectId: 'p-peer', completion: { id: 'g-peer', at: 1500, runId: 'r2' } };

        ui.noteChatCompletion(localChat.id, localChat.completion.id);
        ui.applyRemoteReadState('p-local', { since: 1000, seen: { 'c-local': 'g-local' } });
        ui.applyRemoteReadState('p-peer', { since: 2000, seen: {} });

        expect([
            ui.hasUnreadChatCompletion(localChat, undefined, true),
            ui.hasUnreadChatCompletion(peerChat, undefined, true),
            ui.hasUnreadChatCompletion(
                { id: 'c-local-new', projectId: 'p-local', completion: { id: 'g-new', at: 1500, runId: 'r3' } },
                undefined,
                true
            ),
        ]).toEqual([false, false, true]);

        const nextLocal = { ...localChat, completion: { id: 'g-local-2', at: 2500, runId: 'r1' } };
        ui.markChatCompletionSeen(nextLocal, undefined, true, { sync: false });
        expect(onMarkChatRead).not.toHaveBeenCalled();

        const nextPeer = { ...peerChat, completion: { id: 'g-peer-2', at: 2500, runId: 'r2' } };
        ui.markChatCompletionSeen(nextPeer, undefined, true);
        ui.markChatCompletionSeen(nextPeer, undefined, true);
        expect(onMarkChatRead).toHaveBeenCalledTimes(1);
        expect(onMarkChatRead).toHaveBeenCalledWith({
            uiProjectId: 'space-1',
            projectId: 'p-peer',
            targetKey: 'c-peer',
            generationId: 'g-peer-2',
        });
    });

    it('reports a reply that was seen even when replies are marked read on arrival', () => {
        const onMarkChatRead = vi.fn();
        const ui = new UiStore(memoryStorage(), undefined, undefined, undefined, undefined, onMarkChatRead).forProject(
            'p1'
        );
        const reply = { id: 'reply:c1', projectId: 'p1', completion: { id: 'g1', at: 5, runId: 'r1' } };
        // What the activity store does while the setting for replies is off.
        ui.markChatCompletionSeen(reply, undefined, true, { sync: false });
        expect(onMarkChatRead).not.toHaveBeenCalled();
        ui.markChatCompletionSeen(reply, undefined, true);
        expect(onMarkChatRead).toHaveBeenCalledWith(
            expect.objectContaining({ targetKey: 'reply:c1', generationId: 'g1' })
        );
    });

    it('reports each failure of a chat once, and takes marks it does not know', () => {
        const onMarkChatRead = vi.fn();
        const ui = new UiStore(memoryStorage(), undefined, undefined, undefined, undefined, onMarkChatRead).forProject(
            'p1'
        );
        const chat = { id: 'c1', projectId: 'p1' };
        const failed = { id: 'r1', status: 'failed', finishedAt: 5 } as const;
        ui.markChatCompletionSeen(chat, failed, true);
        ui.markChatCompletionSeen(chat, failed, true);
        ui.markChatCompletionSeen(chat, { id: 'r1', status: 'running' }, true);
        ui.markChatCompletionSeen(chat, { ...failed, finishedAt: 9 }, true);
        expect(onMarkChatRead.mock.calls.map(([{ targetKey, generationId }]) => [targetKey, generationId])).toEqual([
            ['failure:c1', 'r1:5'],
            ['failure:c1', 'r1:9'],
        ]);

        const done = { ...chat, completion: { id: 'g1', at: 5, runId: 'r1' } };
        ui.applyRemoteReadState('p1', { since: 1, seen: { 'failure:c1': 'r1:5', 'later:c1': 'x' } });
        expect(ui.hasUnreadChatCompletion(done, undefined, true)).toBe(true);
        ui.applyRemoteReadState('p1', { since: 1, seen: { c1: 'g1', 'later:c1': 'x' } });
        expect(ui.hasUnreadChatCompletion(done, undefined, true)).toBe(false);
    });

    it('marks each question generation without changing its waiting state', () => {
        const onMarkChatRead = vi.fn();
        const ui = new UiStore(memoryStorage(), undefined, undefined, undefined, undefined, onMarkChatRead).forProject(
            'p1'
        );
        const chat = { id: 'c1', projectId: 'p1' };
        const question = { id: 'r1', status: 'waiting_user', attentionSeq: 3 } as const;
        ui.markChatCompletionSeen(chat, question, true);
        ui.markChatCompletionSeen(chat, question, true);
        ui.markChatCompletionSeen(chat, { ...question, attentionSeq: 7 }, true);
        expect(onMarkChatRead.mock.calls.map(([{ targetKey, generationId }]) => [targetKey, generationId])).toEqual([
            ['question:c1', 'r1:3'],
            ['question:c1', 'r1:7'],
        ]);
        expect(ui.hasSeenSystemNotification('question:c1', 'r1:7')).toBe(true);
        expect(ui.hasSeenSystemNotification('question:c1', 'r1:8')).toBe(false);
    });

    it('migrates local Desktop history once without letting remote Web baselines overwrite Desktop history', () => {
        // 1. Web connects first with a stale browser baseline and stale seen generation: it seeds `now` and drops stale pre-baseline entries.
        const webStorage = memoryStorage({
            'clowdy:ui:p1:chat-completions': JSON.stringify({
                since: 100,
                seen: {},
                generations: { 'c-hist': 'g-old', 'c-web-read': 'g-web-now' },
            }),
        });
        const webUi = new UiStore(webStorage).forProject('p1');
        const histChat = { id: 'c-hist', projectId: 'p1', completion: { id: 'g-hist', at: 500, runId: 'r-hist' } };
        const webReadChat = {
            id: 'c-web-read',
            projectId: 'p1',
            completion: { id: 'g-web-now', at: 1800, runId: 'r-web' },
        };
        const desktopReadChat = {
            id: 'c-desk-read',
            projectId: 'p1',
            completion: { id: 'g-desk', at: 1200, runId: 'r-desk' },
        };
        const legacyReadChat = {
            id: 'c-legacy-read',
            projectId: 'p1',
            completion: { id: 'g-leg', at: 1800, runId: 'r-leg', legacyFinishedAt: 1250 },
        };
        const unreadChat = {
            id: 'c-unread',
            projectId: 'p1',
            completion: { id: 'g-unread', at: 1500, runId: 'r-unread' },
        };
        const chats = [histChat, webReadChat, desktopReadChat, legacyReadChat, unreadChat];

        const webUpdate = webUi.reconcileRemoteReadState('p1', undefined, chats, { isLocal: false, now: 2000 });
        expect(webUpdate).toEqual({ seedSince: 2000, seen: { 'c-web-read': 'g-web-now' } });
        expect([
            webUi.hasUnreadChatCompletion(histChat, undefined, true),
            webUi.hasUnreadChatCompletion(webReadChat, undefined, true),
        ]).toEqual([false, false]);

        // 2. Desktop connects after Web seeded `since: 2000`: Desktop restores its earlier `since: 1000` with its seen set once.
        const desktopStorage = memoryStorage({
            'clowdy:ui:p1:chat-completions': JSON.stringify({
                since: 1000,
                seen: { 'r-leg': 1250 },
                generations: { 'c-desk-read': 'g-desk' },
            }),
        });
        const desktopUi = new UiStore(desktopStorage).forProject('p1');
        const daemonAfterWeb = { since: 2000, seen: { 'c-web-read': 'g-web-now' } };
        const desktopUpdate = desktopUi.reconcileRemoteReadState('p1', daemonAfterWeb, chats, { isLocal: true });
        expect(desktopUpdate).toEqual({
            since: 1000,
            seen: { 'c-desk-read': 'g-desk', 'c-legacy-read': 'g-leg' },
        });
        desktopUi.markReadStateMigrated('p1');

        const daemonAfterDesktop = {
            since: 1000,
            seen: { 'c-web-read': 'g-web-now', 'c-desk-read': 'g-desk', 'c-legacy-read': 'g-leg' },
        };
        // Restarting Desktop after migration sends no further migration update and preserves exact unread state.
        const restartedDesktop = new UiStore(desktopStorage).forProject('p1');
        expect(
            restartedDesktop.reconcileRemoteReadState('p1', daemonAfterDesktop, chats, { isLocal: true })
        ).toBeUndefined();
        expect([
            restartedDesktop.hasUnreadChatCompletion(histChat, undefined, true),
            restartedDesktop.hasUnreadChatCompletion(webReadChat, undefined, true),
            restartedDesktop.hasUnreadChatCompletion(desktopReadChat, undefined, true),
            restartedDesktop.hasUnreadChatCompletion(legacyReadChat, undefined, true),
            restartedDesktop.hasUnreadChatCompletion(unreadChat, undefined, true),
        ]).toEqual([false, false, false, false, true]);
    });

    it('ignores an out-of-order stale remote read state while a newer local mark-seen push is in flight', () => {
        const storage = memoryStorage({
            'clowdy:ui:p1:chat-completions': JSON.stringify({
                since: 1,
                seen: {},
                generations: { c1: 'g2' },
            }),
        });
        const ui = new UiStore(storage).forProject('p1');
        const chatV2 = { id: 'c1', projectId: 'p1', completion: { id: 'g2', at: 20, runId: 'r1' } };

        // Reconciling a stale daemon snapshot (`g1`) preserves newer local `g2` and queues `g2` to push.
        expect(
            ui.reconcileRemoteReadState('p1', { since: 1, seen: { c1: 'g1' } }, [chatV2], { isLocal: true })
        ).toEqual({ seen: { c1: 'g2' } });
        expect(ui.hasUnreadChatCompletion(chatV2, undefined, true)).toBe(false);

        // An out-of-order `chatRead.upserted` with `g1` while `g2` is still pending is ignored.
        ui.applyRemoteReadState('p1', { since: 1, seen: { c1: 'g1' } });
        expect(ui.hasUnreadChatCompletion(chatV2, undefined, true)).toBe(false);

        ui.applyRemoteReadState('p1', { since: 1, seen: { c1: 'g2' } });
        expect(ui.hasUnreadChatCompletion(chatV2, undefined, true)).toBe(false);
    });

    it('opens a place of a project from elsewhere: a task (in the side panel), a run, a chat', () => {
        const ui = new UiStore().forProject('p1');

        ui.openTask('t1');
        expect([ui.taskId, ui.sidePanelOpen, ui.sidePanelTab, ui.sidePanelExpanded]).toEqual([
            't1',
            true,
            'tasks',
            false,
        ]);
        ui.openTask(null);
        expect([ui.taskId, ui.sidePanelOpen, ui.sidePanelTab]).toEqual([null, true, 'tasks']);
        ui.openRun('r1');
        expect([ui.runId]).toEqual(['r1']);
        ui.openChat('c1');
        expect([ui.chatId, ui.runId]).toEqual(['c1', null]);
    });

    it('forgets what an older version kept of the open document, and the Docs section', () => {
        const storage = memoryStorage({
            'clowdy:ui:p1': '{"section":"docs","docPath":"decisions/pricing.md","docFolderId":"fld_api"}',
        });
        const ui = new UiStore(storage).forProject('p1');
        expect(ui).not.toHaveProperty('docPath');
        expect(Object.keys(ui.view)).not.toContain('docPath');
    });

    it('keeps a chat and one of its runs apart: opening one clears the other, and so does the new-chat row', () => {
        const ui = new UiStore().forProject('p1');

        ui.openChat('c1');
        ui.openRun('r1');
        expect([ui.chatId, ui.runId, ui.draft]).toEqual(['c1', 'r1', false]);

        ui.openDraft();
        expect([ui.runId, ui.draft]).toEqual([null, true]);

        ui.openRun('r1');
        expect(ui.draft).toBe(false);

        ui.openDraft();
        ui.openChat('c2');
        expect([ui.chatId, ui.runId, ui.draft]).toEqual(['c2', null, false]);
    });

    it("opens a task's draft with its words in a new worktree, and the same draft again with what was written in it", () => {
        const ui = new UiStore(memoryStorage()).forProject('p1');
        const words = plainTextToDoc('Complete task CAR-1');

        ui.openChat('c1');
        ui.openTaskDraft('t-1', words, { mode: 'new' });

        const draftId = ui.draftId!;

        expect([ui.draft, ui.draftWorkspace, ui.draftFolderId]).toEqual([true, { mode: 'new' }, null]);
        expect(ui.newChatDrafts.get(draftId)).toMatchObject({ taskId: 't-1', doc: words });

        // Moving the page's place keeps the draft the task's.
        ui.setDraftWorkspace({ mode: 'main', branch: 'dev' });

        const edited = plainTextToDoc('Complete task CAR-1 and add tests');

        ui.newChatDrafts.updateDoc(draftId, edited);
        ui.openChat('c2');
        ui.openTaskDraft('t-1', words, { mode: 'new' });

        expect([ui.draftId, ui.draftWorkspace, ui.newChatDrafts.get(draftId)?.doc]).toEqual([
            draftId,
            { mode: 'main', branch: 'dev' },
            edited,
        ]);
        expect(ui.newChatDrafts.drafts).toHaveLength(1);

        // The ordinary new-chat page is another draft, whatever place it is opened in.
        ui.openDraft([], null, { mode: 'main', branch: 'dev' });
        expect(ui.draftId).not.toBe(draftId);
        expect(ui.newChatDrafts.get(ui.draftId!)?.taskId).toBeUndefined();
    });

    it("shows a task's draft again from the place that history kept, with its task and where it works", () => {
        const ui = new UiStore(memoryStorage()).forProject('p1');

        ui.openChat('c1');
        ui.openTaskDraft('t-1', plainTextToDoc('Complete task CAR-1'), { mode: 'new' });
        ui.setDraftFolder('f-2');

        const place = ui.view;
        const draftId = ui.draftId!;

        ui.openChat('c2');
        ui.show(place);

        expect([ui.draft, ui.draftId, ui.draftFolderId, ui.draftWorkspace]).toEqual([
            true,
            draftId,
            'f-2',
            { mode: 'new' },
        ]);
        expect(ui.newChatDrafts.get(draftId)).toMatchObject({ taskId: 't-1', folderId: 'f-2' });
        expect(ui.newChatDrafts.drafts).toHaveLength(1);
    });

    it('keeps pending files with their draft across navigation and restores its current location from history', () => {
        const ui = new UiStore(memoryStorage()).forProject('p1');
        const first = new File(['first'], 'first.md');
        const second = new File(['second'], 'second.md');
        ui.openDraft([first], null, { mode: 'existing', path: '/one' });
        const firstId = ui.draftId!;
        const oldView = ui.view;
        ui.setDraftWorkspace({ mode: 'existing', path: '/moved' });
        ui.openDraft([second], null, { mode: 'existing', path: '/two' });
        expect(ui.takePendingFiles()).toEqual([second]);
        ui.show(oldView);
        expect([ui.draftId, ui.draftWorkspace, ui.takePendingFiles()]).toEqual([
            firstId,
            { mode: 'existing', path: '/moved' },
            [first],
        ]);
        ui.newChatDrafts.remove(firstId);
        ui.show(oldView);
        expect(ui.draft).toBe(false);
    });

    it('holds the files a hand-off gives the new-chat page until the page takes them, once, and does not keep them', () => {
        const storage = memoryStorage();
        const ui = new UiStore(storage).forProject('p1');
        const file = new File(['conversation'], 'chat-conversation.md');

        ui.openDraft();
        expect(ui.pendingFiles).toEqual([]);

        ui.openChat('c1');
        ui.openDraft([file]);
        expect([ui.draft, ui.pendingFiles]).toEqual([true, [file]]);
        expect(JSON.stringify(storage.data)).not.toContain('chat-conversation');

        expect(ui.takePendingFiles()).toEqual([file]);
        expect(ui.takePendingFiles()).toEqual([]);
        expect(ui.pendingFiles).toEqual([]);
    });

    it('does not keep the new-chat row between sessions, but shows it again with back and forward', () => {
        const storage = memoryStorage();
        const first = new UiStore(storage).forProject('p1');

        first.openDraft();

        expect(new UiStore(storage).forProject('p1').draft).toBe(false);

        const view = first.view;

        first.openChat('c1');
        first.show(view);

        expect(first.draft).toBe(true);
    });

    it('remembers each project on its own and restores it in a new window', () => {
        const storage = memoryStorage();
        const first = new UiStore(storage);

        first.forProject('p1').openTask('t7');
        first.forProject('p1').setTasksView('list');
        first.forProject('p2').openChat('c3');

        const second = new UiStore(storage);

        expect(second.forProject('p1')).toMatchObject({
            taskId: 't7',
            tasksView: 'list',
            sidePanelOpen: true,
            sidePanelTab: 'tasks',
        });
        expect(second.forProject('p2')).toMatchObject({ chatId: 'c3', tasksView: 'board' });
        expect(second.forProject('p3').chatId).toBeNull();
    });

    describe('the scope of the Tasks screen and its options', () => {
        const held = (...ids: string[]) => new Map(ids.map(id => [id, {} as { archivedAt?: number }]));

        it("starts at the roots, with the sub-tasks hidden, the board on a task's page and nothing folded", () => {
            const ui = new UiStore().forProject('p1');

            expect([ui.tasksScope, ui.tasksSubtasks, ui.taskPageView, ui.tasksCollapsed]).toEqual([
                null,
                false,
                'board',
                [],
            ]);
        });

        it('keeps the scope, the sub-tasks toggle, the task page view and the folds per project across a restart', () => {
            const storage = memoryStorage();
            const first = new UiStore(storage);

            first.forProject('p1').setTasksScope('t-31');
            first.forProject('p1').setTasksSubtasks(true);
            first.forProject('p1').setTaskPageView('list');
            first.forProject('p1').toggleTaskCollapsed('t-32');
            first.forProject('p1').toggleTaskCollapsed('t-35');
            first.forProject('p2').setTasksScope('t-9');

            const second = new UiStore(storage);

            expect(second.forProject('p1')).toMatchObject({
                tasksScope: 't-31',
                tasksSubtasks: true,
                taskPageView: 'list',
                tasksCollapsed: ['t-32', 't-35'],
                tasksView: 'board',
            });
            expect(second.forProject('p2')).toMatchObject({
                tasksScope: 't-9',
                tasksSubtasks: false,
                taskPageView: 'board',
                tasksCollapsed: [],
            });
            expect(second.forProject('p3')).toMatchObject({
                tasksScope: null,
                tasksSubtasks: false,
                tasksCollapsed: [],
            });
        });

        it('reads a project stored before they existed: the defaults, and the rest as it was', () => {
            const ui = new UiStore(
                memoryStorage({ 'clowdy:ui:p1': '{"section":"tasks","taskId":"t7","tasksView":"list"}' })
            ).forProject('p1');

            // The section an older version stored is ignored: there is one screen.
            expect(ui).toMatchObject({
                taskId: 't7',
                tasksView: 'list',
                tasksScope: null,
                tasksSubtasks: false,
                taskPageView: 'board',
                tasksCollapsed: [],
            });
        });

        it('takes what it can from a stored value of a shape it does not know, and the defaults for the rest', () => {
            const damaged = (value: object) =>
                new UiStore(memoryStorage({ 'clowdy:ui:p1': JSON.stringify(value) })).forProject('p1');

            expect(
                damaged({ tasksScope: 5, tasksSubtasks: 'yes', taskPageView: 'cards', tasksCollapsed: 't-1' })
            ).toMatchObject({ tasksScope: null, tasksSubtasks: false, taskPageView: 'board', tasksCollapsed: [] });
            expect(
                damaged({ tasksScope: { id: 't-1' }, tasksSubtasks: 1, taskPageView: null, tasksCollapsed: null })
            ).toMatchObject({ tasksScope: null, tasksSubtasks: false, taskPageView: 'board', tasksCollapsed: [] });
            // A list with something else in it keeps its ids, once each.
            expect(damaged({ tasksCollapsed: ['t-1', 7, null, 't-2', 't-1', {}] }).tasksCollapsed).toEqual([
                't-1',
                't-2',
            ]);
        });

        it('keeps no more folds than the limit, the newest ones, from storage and as they are made', () => {
            const many = Array.from({ length: COLLAPSED_TASKS_LIMIT + 50 }, (_, index) => `t-${index}`);
            const ui = new UiStore(
                memoryStorage({ 'clowdy:ui:p1': JSON.stringify({ tasksCollapsed: many }) })
            ).forProject('p1');

            expect(ui.tasksCollapsed).toHaveLength(COLLAPSED_TASKS_LIMIT);
            expect(ui.tasksCollapsed.at(-1)).toBe(many.at(-1));

            ui.toggleTaskCollapsed('t-new');

            expect(ui.tasksCollapsed).toHaveLength(COLLAPSED_TASKS_LIMIT);
            expect(ui.tasksCollapsed.at(-1)).toBe('t-new');
            expect(ui.tasksCollapsed).not.toContain('t-50');
        });

        it('is not a place of the window: the view has no scope and no open task', () => {
            const ui = new UiStore().forProject('p1');

            ui.setTasksScope('t-31');
            ui.openTask('t-33');

            expect(ui.view).not.toHaveProperty('tasksScope');
            expect(ui.view).not.toHaveProperty('taskId');
            expect(ui.view).not.toHaveProperty('tasksSubtasks');
        });

        it('sets the scope without moving the window, and closes the open task and the archive in the same step', () => {
            const ui = new UiStore().forProject('p1');

            ui.openChat('c1');
            ui.setTasksScope('t-31');

            expect([ui.chatId, ui.taskId]).toEqual(['c1', null]);

            ui.openTask('t-33');
            ui.setTasksArchive(true);
            ui.openTask('t-33', { reveal: false });
            ui.setTasksScope('t-32');
            expect([ui.taskId, ui.tasksScope, ui.tasksArchive]).toEqual([null, 't-32', false]);

            ui.openTask('t-24');
            expect(ui.tasksScope).toBe('t-32');
        });

        it('resolves the scope against the tasks the project holds: the roots when its task is gone, deleted or archived, without forgetting it', () => {
            const ui = new UiStore().forProject('p1');

            expect(ui.resolveTasksScope(held('t-31'))).toBeNull();

            ui.setTasksScope('t-31');

            expect(ui.resolveTasksScope(held('t-31', 't-32'))).toBe('t-31');
            expect(ui.resolveTasksScope(held('t-32'))).toBeNull();
            expect(ui.resolveTasksScope(new Map([['t-31', { archivedAt: 5000 }]]))).toBeNull();
            // Nothing was written: the task comes back with its scope.
            expect(ui.tasksScope).toBe('t-31');
            expect(ui.resolveTasksScope(held('t-31'))).toBe('t-31');
        });

        it('folds and opens the insides of a task, and opens several at once', () => {
            const ui = new UiStore().forProject('p1');

            ui.toggleTaskCollapsed('t-32');
            ui.toggleTaskCollapsed('t-35');
            expect(ui.tasksCollapsed).toEqual(['t-32', 't-35']);

            ui.toggleTaskCollapsed('t-32');
            expect(ui.tasksCollapsed).toEqual(['t-35']);

            ui.toggleTaskCollapsed('t-32');
            ui.expandTasks(['t-35', 't-99']);
            expect(ui.tasksCollapsed).toEqual(['t-32']);

            const before = ui.tasksCollapsed;

            ui.expandTasks(['t-99']);
            expect(ui.tasksCollapsed).toBe(before);
        });

        it('lets go of the folds of tasks the project no longer holds, and only of those', () => {
            const ui = new UiStore().forProject('p1');

            ui.toggleTaskCollapsed('t-32');
            ui.toggleTaskCollapsed('t-35');
            ui.toggleTaskCollapsed('t-gone');
            ui.forgetCollapsedTasks(held('t-32', 't-35', 't-36'));
            expect(ui.tasksCollapsed).toEqual(['t-32', 't-35']);

            const before = ui.tasksCollapsed;

            ui.forgetCollapsedTasks(held('t-32', 't-35'));
            expect(ui.tasksCollapsed).toBe(before);
        });

        it('forgets them with the project', () => {
            const storage = memoryStorage();
            const store = new UiStore(storage);

            store.forProject('p1').setTasksScope('t-31');
            store.forgetProject('p1');

            expect(new UiStore(storage).forProject('p1').tasksScope).toBeNull();
        });
    });

    describe("the comment a task's composer holds and has not sent", () => {
        it('is kept per task, and is empty for a task that has none', () => {
            const ui = new UiStore().forProject('p1');

            ui.setCommentDraft('t-32', 'Half a thought');
            ui.setCommentDraft('t-35', 'Another');

            expect([ui.commentDraft('t-32'), ui.commentDraft('t-35'), ui.commentDraft('t-36')]).toEqual([
                'Half a thought',
                'Another',
                '',
            ]);
            expect(new UiStore().forProject('p1').commentDraft('t-32')).toBe('');
        });

        it('is forgotten when its text is emptied, or holds only whitespace', () => {
            const ui = new UiStore().forProject('p1');

            ui.setCommentDraft('t-32', 'Half a thought');
            ui.setCommentDraft('t-32', '');

            expect(ui.commentDraft('t-32')).toBe('');

            ui.setCommentDraft('t-32', 'Again');
            ui.setCommentDraft('t-32', ' \n ');

            expect(ui.commentDraft('t-32')).toBe('');
        });

        it('is not stored, so a restart starts without it, and is no part of the place history shows', () => {
            const storage = memoryStorage();
            const ui = new UiStore(storage).forProject('p1');

            ui.setCommentDraft('t-32', 'Half a thought');
            ui.openTask('t-32');

            expect(JSON.stringify(storage.data)).not.toContain('Half a thought');
            expect(JSON.stringify(ui.view)).not.toContain('Half a thought');
            expect(new UiStore(storage).forProject('p1').commentDraft('t-32')).toBe('');
        });

        it('is one per project', () => {
            const store = new UiStore();

            store.forProject('p1').setCommentDraft('t-32', 'Half a thought');

            expect(store.forProject('p2').commentDraft('t-32')).toBe('');
        });

        it('keeps no more than the limit: the draft written longest ago goes, and writing again makes a draft the newest', () => {
            const ui = new UiStore().forProject('p1');

            for (let index = 0; index < COMMENT_DRAFTS_LIMIT; index++)
                ui.setCommentDraft(`t-${index}`, `Draft ${index}`);

            // The oldest is written again and so is the newest now: the next one in line goes instead.
            ui.setCommentDraft('t-0', 'Draft 0, longer');
            ui.setCommentDraft('t-new', 'One more');

            expect(ui.commentDraft('t-1')).toBe('');
            expect(ui.commentDraft('t-0')).toBe('Draft 0, longer');
            expect(ui.commentDraft('t-new')).toBe('One more');
            expect(ui.commentDraft(`t-${COMMENT_DRAFTS_LIMIT - 1}`)).toBe(`Draft ${COMMENT_DRAFTS_LIMIT - 1}`);
        });
    });

    describe('opening a task on the Tasks screen', () => {
        /** 31 holds 32 and 35, 32 holds 33; 24 is a root; 38 is archived. */
        const tasks = new Map<string, { id: string; parentId?: string; archivedAt?: number }>([
            ['t-24', { id: 't-24' }],
            ['t-31', { id: 't-31' }],
            ['t-32', { id: 't-32', parentId: 't-31' }],
            ['t-33', { id: 't-33', parentId: 't-32' }],
            ['t-35', { id: 't-35', parentId: 't-31' }],
            ['t-38', { id: 't-38', archivedAt: 5 }],
        ]);
        const open = () => new UiStore(undefined, undefined, () => tasks).forProject('p1');

        it('keeps the scope and the folds wherever the opened task is', () => {
            const ui = open();

            ui.setTasksScope('t-35');
            ui.toggleTaskCollapsed('t-32');
            ui.openTask('t-33');

            expect([ui.taskId, ui.tasksScope]).toEqual(['t-33', 't-35']);
            expect(ui.tasksCollapsed).toEqual(['t-32']);

            ui.openTask('t-24');

            expect([ui.taskId, ui.tasksScope]).toEqual(['t-24', 't-35']);
        });

        it('puts the screen where a task that was just made will show, though the project does not hold it yet', () => {
            const ui = open();

            ui.setTasksScope('t-31');
            // Made inside CAR-32: a card of the level of CAR-32, so the board of one level goes there.
            ui.openTask('t-new', { madeIn: 't-32' });

            expect([ui.taskId, ui.tasksScope]).toEqual(['t-new', 't-32']);

            // Made at the roots, from inside a task.
            ui.openTask('t-newer', { madeIn: null });

            expect([ui.taskId, ui.tasksScope]).toEqual(['t-newer', null]);

            // Made inside the scope: it stays.
            ui.setTasksScope('t-31');
            ui.openTask('t-newest', { madeIn: 't-31' });

            expect([ui.taskId, ui.tasksScope]).toEqual(['t-newest', 't-31']);
        });

        it('leaves the screen where it is when the screen opens a task it draws itself', () => {
            const ui = open();

            ui.openTask('t-33', { reveal: false });

            expect([ui.taskId, ui.tasksScope]).toEqual(['t-33', null]);
        });

        it('leaves the scope alone for a task the project does not hold, and for the one that closes the panel', () => {
            const ui = open();

            ui.setTasksScope('t-31');
            ui.openTask('t-38');
            ui.openTask('t-missing');

            expect(ui.tasksScope).toBe('t-31');

            ui.openTask(null);

            expect([ui.taskId, ui.tasksScope]).toEqual([null, 't-31']);
        });

        it("leaves the archive view for a task of the board opened from elsewhere, and stays in it for an archived task and for the screen's own clicks", () => {
            const ui = open();

            ui.setTasksArchive(true);
            ui.openTask('t-38');
            ui.openTask('t-missing');
            ui.openTask('t-24', { reveal: false });
            ui.openTask(null);

            expect(ui.tasksArchive).toBe(true);

            ui.openTask('t-24');

            expect([ui.tasksArchive, ui.taskId]).toEqual([false, 't-24']);

            ui.setTasksArchive(true);
            // A task just made, which the project does not hold yet, is where the person looks next.
            ui.openTask('t-new', { madeIn: null });

            expect(ui.tasksArchive).toBe(false);
        });

        it('does not keep the archive view between sessions, and it is no place of the history', () => {
            const storage = memoryStorage();
            const ui = new UiStore(storage).forProject('p1');

            ui.setTasksArchive(true);

            expect(ui.tasksArchive).toBe(true);
            expect(Object.keys(ui.view)).not.toContain('tasksArchive');
            expect(new UiStore(storage).forProject('p1').tasksArchive).toBe(false);
        });

        it("does nothing to the scope without the project's tasks, as a window state of its own has none", () => {
            const ui = new UiStore().forProject('p1');

            ui.setTasksScope('t-35');
            ui.openTask('t-24');

            expect(ui.tasksScope).toBe('t-35');
        });
    });

    it('starts from defaults when the stored value is damaged', () => {
        const ui = new UiStore(
            memoryStorage({ 'clowdy:ui:p1': '{"section":"nope","taskId":5,"tasksView":"cards"}' })
        ).forProject('p1');

        expect(ui).toMatchObject({ taskId: null, tasksView: 'board' });
        expect(new UiStore(memoryStorage({ 'clowdy:ui:p1': 'not json' })).forProject('p1').chatId).toBeNull();
    });

    it('keeps working when storage throws', () => {
        const broken: KeyValueStorage = {
            getItem: () => {
                throw new Error('blocked');
            },
            setItem: () => {
                throw new Error('blocked');
            },
        };
        const ui = new UiStore(broken).forProject('p1');

        expect(() => ui.openTask('t1')).not.toThrow();
        expect(ui.taskId).toBe('t1');
    });

    it('shuts Settings when a place is shown, as back and forward show one: Settings is a window over a place, not a place', () => {
        const store = new UiStore();
        const ui = store.forProject('p1');

        store.openSettings('skills');
        store.restore(ui, { ...ui.view, chatId: 'c1' });

        expect([store.settingsOpen, store.settingsPage, ui.chatId]).toEqual([false, 'skills', 'c1']);
    });

    it('keeps the Settings page it was left on, and opens on another when asked', () => {
        const store = new UiStore();

        store.openSettings();
        expect(store.settingsPage).toBe('appearance');
        store.showSettingsPage('skills');
        store.openSettings();
        expect(store.settingsPage).toBe('skills');
        store.openSettings('providers');
        expect([store.settingsOpen, store.settingsPage]).toEqual([true, 'providers']);
    });

    it('ignores a section an older version stored under the name Chats, and keeps the chat', () => {
        const ui = new UiStore(memoryStorage({ 'clowdy:ui:p1': '{"section":"chats","chatId":"c-1"}' })).forProject(
            'p1'
        );

        expect(ui).toMatchObject({ chatId: 'c-1' });
    });

    it('starts from what the page URL preselects, ahead of the stored state', () => {
        const initial = initialUiFromSearch(
            '?fixtures=1&panel=open&panelTab=tasks&task=t-24&view=list&chat=c-1&run=r-1'
        );
        const ui = new UiStore(
            memoryStorage({ 'clowdy:ui:p1': '{"section":"agents","tasksView":"board"}' }),
            initial
        ).forProject('p1');

        expect(ui).toMatchObject({
            taskId: 't-24',
            tasksView: 'list',
            chatId: 'c-1',
            runId: 'r-1',
            sidePanelOpen: true,
            sidePanelTab: 'tasks',
        });
    });

    it('folds every chat until its threads are opened, and keeps what the person opened per project across a restart', () => {
        const storage = memoryStorage();
        const store = new UiStore(storage);
        const ui = store.forProject('p1');

        expect(ui.expandedChats).toEqual([]);

        ui.toggleChatExpanded('c-1');
        ui.toggleChatExpanded('c-2');
        ui.toggleChatExpanded('c-1');
        expect(ui.expandedChats).toEqual(['c-2']);
        expect(store.forProject('p2').expandedChats).toEqual([]);

        expect(new UiStore(storage).forProject('p1').expandedChats).toEqual(['c-2']);
    });

    it('opens the folds above a chat without closing any, and changes nothing when they are open', () => {
        const ui = new UiStore().forProject('p1');

        ui.toggleChatExpanded('a');
        ui.expandChats(['b', 'a']);
        expect(ui.expandedChats).toEqual(['a', 'b']);

        const before = ui.expandedChats;

        ui.expandChats(['a', 'b']);
        expect(ui.expandedChats).toBe(before);
    });

    it('reads the folds of threads from the page URL, and drops what is damaged in storage', () => {
        expect(initialUiFromSearch('?expand=c-6,c-6a')).toEqual({ expandedChats: ['c-6', 'c-6a'] });
        expect(
            new UiStore(memoryStorage({ 'clowdy:ui:p1': '{"expandedChats":"c-1"}' })).forProject('p1')
        ).toMatchObject({ expandedChats: [] });
        expect(
            new UiStore(memoryStorage({ 'clowdy:ui:p1': '{"expandedChats":["c-1",5]}' })).forProject('p1').expandedChats
        ).toEqual(['c-1']);
    });

    it('folds each running-agents strip by default and remembers a chat’s manual toggles', () => {
        const storage = memoryStorage();
        const store = new UiStore(storage);
        const ui = store.forProject('p1');

        expect(ui.agentsFolded('c1')).toBe(true);
        expect(ui.agentsFolded('c2')).toBe(true);

        ui.toggleAgentsFolded('c1');
        expect(ui.agentsFolded('c1')).toBe(false);
        expect(ui.agentsFolded('c2')).toBe(true);
        expect(store.forProject('p2').agentsFolded('c1')).toBe(true);
        const restored = new UiStore(storage).forProject('p1');
        expect(restored.agentsFolded('c1')).toBe(false);
        expect(restored.agentsFolded('c2')).toBe(true);

        ui.toggleAgentsFolded('c1');
        expect(new UiStore(storage).forProject('p1').agentsFolded('c1')).toBe(true);
    });

    it('uses the folded default for projects that saved a legacy project-wide open choice', () => {
        for (const legacy of ['"agentsFolded":false', '"agentsExpanded":true']) {
            const storage = memoryStorage({ 'clowdy:ui:p1': `{${legacy},"sidePanelOpen":true}` });
            const ui = new UiStore(storage).forProject('p1');

            expect(ui.agentsFolded('c1')).toBe(true);
            expect(ui.agentsFolded('c2')).toBe(true);
            expect(ui.sidePanelOpen).toBe(true);
        }
    });

    it('keeps the side panel closed until the person opens it, and remembers it per project', () => {
        const storage = memoryStorage();
        const store = new UiStore(storage);
        const ui = store.forProject('p1');

        expect(ui.sidePanelOpen).toBe(false);

        ui.toggleSidePanel();
        expect(ui.sidePanelOpen).toBe(true);
        expect(store.forProject('p2').sidePanelOpen).toBe(false);
        expect(new UiStore(storage).forProject('p1').sidePanelOpen).toBe(true);

        ui.toggleSidePanel();
        expect(new UiStore(storage).forProject('p1').sidePanelOpen).toBe(false);
    });

    it('reads the side panel from the page URL', () => {
        expect(initialUiFromSearch('?panel=open')).toEqual({ sidePanelOpen: true });
        expect(initialUiFromSearch('?panel=closed')).toEqual({ sidePanelOpen: false });
        expect(new UiStore(memoryStorage(), initialUiFromSearch('?panel=open')).forProject('p1').sidePanelOpen).toBe(
            true
        );
    });

    it('starts the side panel on Files and keeps each project’s chosen tab', () => {
        const storage = memoryStorage();
        const store = new UiStore(storage);
        const ui = store.forProject('p1');

        expect(ui.sidePanelTab).toBe('files');

        ui.showSidePanelTab('changes');
        expect(ui.sidePanelTab).toBe('changes');
        expect(store.forProject('p2').sidePanelTab).toBe('files');
        expect(new UiStore(storage).forProject('p1').sidePanelTab).toBe('changes');
    });

    it('shuts the side panel, and does nothing to a shut one', () => {
        const ui = new UiStore(memoryStorage()).forProject('p1');

        ui.closeSidePanel();
        expect(ui.sidePanelOpen).toBe(false);

        ui.toggleSidePanel();
        ui.closeSidePanel();
        expect(ui.sidePanelOpen).toBe(false);
    });

    it('keeps each tab expanded independently, per project and between sessions', () => {
        const storage = memoryStorage();
        const store = new UiStore(storage);
        const ui = store.forProject('p1');

        expect(ui.sidePanelExpanded).toBe(false);

        ui.toggleSidePanel();
        ui.toggleSidePanelExpanded();
        expect(ui.sidePanelExpanded).toBe(true);

        // A shut panel keeps the choice, and comes back expanded.
        ui.toggleSidePanel();
        expect(ui.sidePanelExpanded).toBe(true);
        ui.toggleSidePanelTab('terminal');
        expect([ui.sidePanelOpen, ui.sidePanelExpanded]).toEqual([true, false]);
        ui.showSidePanelTab('files');
        expect(ui.sidePanelExpanded).toBe(true);

        expect(store.forProject('p2').sidePanelExpanded).toBe(false);
        expect(new UiStore(storage).forProject('p1').sidePanelExpanded).toBe(true);

        ui.toggleSidePanelExpanded();
        expect(new UiStore(storage).forProject('p1').sidePanelExpanded).toBe(false);
    });

    it('shuts a panel that covers the chat when a chat is chosen, and leaves the choice of the expanded size', () => {
        const ui = new UiStore(memoryStorage()).forProject('p1');
        const choose = [
            ['a chat', () => ui.openChat('c1')],
            ['the chat that is open already', () => ui.openChat(ui.chatId)],
            ['a run', () => ui.openRun('r1')],
            ['the new-chat row', () => ui.openDraft()],
        ] as const;

        for (const [, open] of choose) {
            ui.sidePanelOpen = true;
            ui.sidePanelExpanded = true;
            open();
            expect([ui.sidePanelOpen, ui.sidePanelExpanded]).toEqual([false, true]);
        }

        // The panel comes back where the chat has not moved, expanded as it was left.
        ui.toggleSidePanel();
        expect([ui.sidePanelOpen, ui.sidePanelExpanded]).toEqual([true, true]);
    });

    it('leaves a panel beside the chat, and a shut one, as they are when a chat is chosen', () => {
        const ui = new UiStore(memoryStorage()).forProject('p1');

        ui.sidePanelOpen = true;
        ui.openChat('c1');
        ui.openRun('r1');
        ui.openDraft();
        expect([ui.sidePanelOpen, ui.sidePanelExpanded]).toEqual([true, false]);

        ui.sidePanelOpen = false;
        ui.sidePanelExpanded = true;
        ui.openChat('c2');
        ui.openRun('r2');
        ui.openDraft();
        expect([ui.sidePanelOpen, ui.sidePanelExpanded]).toEqual([false, true]);
    });

    it('shuts a panel that covers the chat when history shows another chat, and not when it shows the same one', () => {
        const ui = new UiStore(memoryStorage()).forProject('p1');

        ui.openChat('c1');
        ui.sidePanelOpen = true;
        ui.sidePanelExpanded = true;

        ui.show({ ...ui.view });
        expect([ui.sidePanelOpen, ui.sidePanelExpanded]).toEqual([true, true]);

        ui.show({ ...ui.view, chatId: 'c2' });
        expect([ui.sidePanelOpen, ui.sidePanelExpanded]).toEqual([false, true]);
    });

    it('opens the side panel on a tab from a shut panel or another tab, and never shuts it', () => {
        const ui = new UiStore(memoryStorage()).forProject('p1');

        ui.openSidePanelTab('files');
        expect([ui.sidePanelOpen, ui.sidePanelTab]).toEqual([true, 'files']);

        ui.openSidePanelTab('files');
        expect([ui.sidePanelOpen, ui.sidePanelTab]).toEqual([true, 'files']);

        ui.openSidePanelTab('terminal');
        expect([ui.sidePanelOpen, ui.sidePanelTab]).toEqual([true, 'terminal']);

        ui.toggleSidePanel();
        ui.openSidePanelTab('terminal');
        expect([ui.sidePanelOpen, ui.sidePanelTab]).toEqual([true, 'terminal']);
    });

    it("sets the side panel to one of its three sizes: beside the chat, in the chat's place, or hidden", () => {
        const ui = new UiStore(memoryStorage()).forProject('p1');
        const state = () => [ui.sidePanelOpen, ui.sidePanelExpanded];

        expect(state()).toEqual([false, false]);

        ui.setSidePanelSize('wide');
        expect(state()).toEqual([true, true]);

        ui.setSidePanelSize('half');
        expect(state()).toEqual([true, false]);

        ui.setSidePanelSize('hide');
        expect(state()).toEqual([false, false]);

        ui.setSidePanelSize('half');
        ui.setSidePanelSize('half');
        expect(state()).toEqual([true, false]);
    });

    it('keeps the choice of the expanded size when the panel is hidden, so it comes back in it by the keys', () => {
        const ui = new UiStore(memoryStorage()).forProject('p1');

        ui.setSidePanelSize('wide');
        ui.setSidePanelSize('hide');
        expect([ui.sidePanelOpen, ui.sidePanelExpanded]).toEqual([false, true]);

        ui.toggleSidePanel();
        expect([ui.sidePanelOpen, ui.sidePanelExpanded]).toEqual([true, true]);
    });

    it("puts Files in the chat's place while the window is too narrow for it beside it, and leaves the other tabs and the choice alone", () => {
        const store = new UiStore(memoryStorage());
        const ui = store.forProject('p1');

        ui.openSidePanelTab('files');
        expect([ui.sidePanelTabIsFull, ui.sidePanelCoversChat]).toEqual([false, false]);

        store.setWindowFitsHalf(false);
        expect([ui.sidePanelTabIsFull, ui.sidePanelCoversChat, ui.sidePanelExpanded]).toEqual([true, true, false]);

        for (const tab of ['terminal'] as const) {
            ui.showSidePanelTab(tab);
            expect([ui.sidePanelTabIsFull, ui.sidePanelCoversChat]).toEqual([false, false]);
        }

        // Wider again, the project's own choice is back: nothing was kept.
        ui.showSidePanelTab('files');
        store.setWindowFitsHalf(true);
        expect([ui.sidePanelTabIsFull, ui.sidePanelCoversChat, ui.sidePanelExpanded]).toEqual([false, false, false]);
    });

    it('sets the size of a panel that is full for the width of the window as it does for Tasks: shown or hidden, and the choice as it was', () => {
        const store = new UiStore(memoryStorage());
        const ui = store.forProject('p1');

        ui.showSidePanelTab('files');
        store.setWindowFitsHalf(false);

        ui.setSidePanelSize('half');
        expect([ui.sidePanelOpen, ui.sidePanelExpanded, ui.sidePanelCoversChat]).toEqual([true, false, true]);

        ui.setSidePanelSize('hide');
        expect([ui.sidePanelOpen, ui.sidePanelExpanded]).toEqual([false, false]);
    });

    it('knows that Files, Changes and Tasks are a list beside a view', () => {
        const ui = new UiStore(memoryStorage()).forProject('p1');

        expect(
            (['files', 'terminal', 'tasks', 'changes'] as const).map(tab => {
                ui.showSidePanelTab(tab);

                return ui.sidePanelTabHasTree;
            })
        ).toEqual([true, false, true, true]);
    });

    it("puts Changes beside the chat while the window fits it, and in the chat's place while it does not, as Files is", () => {
        const store = new UiStore(memoryStorage());
        const ui = store.forProject('p1');

        ui.showSidePanelTab('changes');
        ui.toggleSidePanel();
        expect([ui.sidePanelNoHalf, ui.sidePanelTabIsFull, ui.sidePanelCoversChat]).toEqual([null, false, false]);

        store.setWindowFitsHalf(false);
        expect([ui.sidePanelNoHalf, ui.sidePanelTabIsFull, ui.sidePanelCoversChat]).toEqual(['window', true, true]);

        // Nothing is kept for it: in a wider window the project's own choice is back.
        store.setWindowFitsHalf(true);
        expect([ui.sidePanelNoHalf, ui.sidePanelCoversChat, ui.sidePanelExpanded]).toEqual([null, false, false]);

        // The tabs that do not have a tree stay beside the chat in a narrow window.
        store.setWindowFitsHalf(false);
        ui.showSidePanelTab('terminal');
        expect([ui.sidePanelNoHalf, ui.sidePanelCoversChat]).toEqual([null, false]);
    });

    it('opens the Tasks tab beside the chat by default, and covers the chat when expanded or when the window is too narrow', () => {
        const store = new UiStore(memoryStorage());
        const ui = store.forProject('p1');

        ui.showSidePanelTab('tasks');
        expect(ui.sidePanelCoversChat).toBe(false);

        ui.toggleSidePanel();
        expect([ui.sidePanelCoversChat, ui.sidePanelExpanded]).toEqual([false, false]);

        ui.toggleSidePanelExpanded();
        expect([ui.sidePanelCoversChat, ui.sidePanelExpanded]).toEqual([true, true]);

        ui.toggleSidePanelExpanded();
        expect([ui.sidePanelCoversChat, ui.sidePanelExpanded]).toEqual([false, false]);

        // Too narrow a window puts it in the chat's place, as it does Files.
        store.setWindowFitsHalf(false);
        expect([ui.sidePanelNoHalf, ui.sidePanelCoversChat]).toEqual(['window', true]);
        store.setWindowFitsHalf(true);

        ui.showSidePanelTab('files');
        expect(ui.sidePanelCoversChat).toBe(false);

        ui.toggleSidePanelExpanded();
        expect(ui.sidePanelCoversChat).toBe(true);
    });

    it('shuts an expanded Tasks panel when a chat is chosen while leaving a half one open', () => {
        const ui = new UiStore(memoryStorage()).forProject('p1');

        ui.openSidePanelTab('tasks');
        ui.openChat('c1');
        expect([ui.sidePanelOpen, ui.sidePanelTab, ui.sidePanelExpanded]).toEqual([true, 'tasks', false]);

        ui.setSidePanelSize('wide');
        ui.openChat('c2');
        expect([ui.sidePanelOpen, ui.sidePanelTab, ui.sidePanelExpanded]).toEqual([false, 'tasks', true]);

        // Another tab, beside the chat, is left alone by a chat choice.
        ui.openSidePanelTab('files');
        ui.openChat('c3');
        expect([ui.sidePanelOpen, ui.sidePanelTab]).toEqual([true, 'files']);
    });

    it('keeps a size of its own for the Tasks tab, as for the other tabs', () => {
        const storage = memoryStorage();
        const ui = new UiStore(storage).forProject('p1');

        ui.showSidePanelTab('tasks');
        ui.setSidePanelSize('half');
        expect([ui.sidePanelOpen, ui.sidePanelExpanded, ui.sidePanelCoversChat]).toEqual([true, false, false]);

        ui.setSidePanelSize('hide');
        expect([ui.sidePanelOpen, ui.sidePanelExpanded]).toEqual([false, false]);

        ui.toggleSidePanelExpanded();
        ui.setSidePanelSize('wide');
        ui.setSidePanelSize('hide');
        expect([ui.sidePanelOpen, ui.sidePanelExpanded]).toEqual([false, true]);
        expect(new UiStore(storage).forProject('p1').sidePanelExpanded).toBe(true);
    });

    it('opens the side panel on a tab, and shuts it when that tab is already shown', () => {
        const ui = new UiStore(memoryStorage()).forProject('p1');

        ui.toggleSidePanelTab('terminal');
        expect([ui.sidePanelOpen, ui.sidePanelTab]).toEqual([true, 'terminal']);

        ui.showSidePanelTab('files');
        ui.toggleSidePanelTab('terminal');
        expect([ui.sidePanelOpen, ui.sidePanelTab]).toEqual([true, 'terminal']);

        ui.toggleSidePanelTab('terminal');
        expect([ui.sidePanelOpen, ui.sidePanelTab]).toEqual([false, 'terminal']);

        ui.toggleSidePanelTab('files');
        expect([ui.sidePanelOpen, ui.sidePanelTab]).toEqual([true, 'files']);
    });

    it('reads the side panel tab from the page URL, and drops a tab that is not one', () => {
        expect(initialUiFromSearch('?panel=open&panelTab=files')).toEqual({
            sidePanelOpen: true,
            sidePanelTab: 'files',
        });
        expect(initialUiFromSearch('?panelTab=terminal')).toEqual({ sidePanelTab: 'terminal' });
        expect(initialUiFromSearch('?panelTab=docs')).toEqual({});
        expect(initialUiFromSearch('?panelTab=tasks')).toEqual({ sidePanelTab: 'tasks' });
        expect(initialUiFromSearch('?panelTab=changes')).toEqual({ sidePanelTab: 'changes' });
        expect(
            new UiStore(memoryStorage({ 'clowdy:ui:p1': '{"sidePanelTab":"docs"}' })).forProject('p1').sidePanelTab
        ).toBe('files');
        expect(
            new UiStore(memoryStorage({ 'clowdy:ui:p1': '{"sidePanelTab":"changes"}' })).forProject('p1').sidePanelTab
        ).toBe('changes');
        expect(initialUiFromSearch('?panelTab=checks')).toEqual({});
        expect(
            new UiStore(memoryStorage({ 'clowdy:ui:p1': '{"sidePanelTab":"terminal"}' })).forProject('p1').sidePanelTab
        ).toBe('terminal');
        expect(
            new UiStore(memoryStorage({ 'clowdy:ui:p1': '{"sidePanelTab":"info"}' })).forProject('p1').sidePanelTab
        ).toBe('info');
        // A stored tab that is none (one a later version had, or damage) falls back to Files.
        expect(
            new UiStore(memoryStorage({ 'clowdy:ui:p1': '{"sidePanelTab":"checks"}' })).forProject('p1').sidePanelTab
        ).toBe('files');
    });

    it('reads the default fold of the strip from the fixture URL and keeps toggles separate', () => {
        expect(initialUiFromSearch('?agents=folded')).toEqual({ agentsFolded: true });
        expect(initialUiFromSearch('?agents=open')).toEqual({ agentsFolded: false });
        const storage = memoryStorage({ 'clowdy:ui:p1': '{"agentsFoldedByChat":{"c1":true}}' });
        const open = new UiStore(storage, initialUiFromSearch('?agents=open')).forProject('p1');
        expect(open.agentsFolded('c1')).toBe(false);
        expect(open.agentsFolded('c2')).toBe(false);
        open.toggleAgentsFolded('c1');
        expect(open.agentsFolded('c1')).toBe(true);
        expect(open.agentsFolded('c2')).toBe(false);
    });

    it('drops damaged running-agents fold preferences from storage', () => {
        const storage = memoryStorage({ 'clowdy:ui:p1': '{"agentsFoldedByChat":{"c1":false,"c2":"no"}}' });
        const ui = new UiStore(storage).forProject('p1');
        expect(ui.agentsFolded('c1')).toBe(false);
        expect(ui.agentsFolded('c2')).toBe(true);
        expect(
            new UiStore(memoryStorage({ 'clowdy:ui:p1': '{"agentsFoldedByChat":[false]}' }))
                .forProject('p1')
                .agentsFolded('0')
        ).toBe(true);
    });

    it('groups the list by folder until it is turned off, folds a group on its own, and keeps both per project across a restart', () => {
        const storage = memoryStorage();
        const store = new UiStore(storage);
        const ui = store.forProject('p1');

        expect([ui.groupByFolder, ui.collapsedFolders]).toEqual([true, []]);

        ui.setChatListLayout('simple');
        ui.toggleFolderCollapsed('fld-api');
        ui.toggleFolderCollapsed('fld-notes');
        ui.toggleFolderCollapsed('fld-api');
        expect(ui.collapsedFolders).toEqual(['fld-notes']);
        expect(store.forProject('p2')).toMatchObject({ groupByFolder: true, collapsedFolders: [] });
        expect(new UiStore(storage).forProject('p1')).toMatchObject({
            groupByFolder: false,
            collapsedFolders: ['fld-notes'],
        });
    });

    it('keeps worktree grouping, card order and folds per project across a restart', () => {
        const storage = memoryStorage();
        const store = new UiStore(storage);
        const ui = store.forProject('p1');

        expect(ui.groupByWorktree).toBe(true);
        ui.setGroupByWorktree(false);
        ui.setWorktreeOrder(['tree-b', 'tree-a']);
        ui.toggleWorktreeCollapsed('tree-a');
        ui.toggleDeviceCollapsed('enrolled:team:machine_build');
        expect(store.forProject('p2')).toMatchObject({
            groupByWorktree: true,
            worktreeOrder: [],
            collapsedDevices: [],
        });
        expect(new UiStore(storage).forProject('p1')).toMatchObject({
            groupByWorktree: false,
            worktreeOrder: ['tree-b', 'tree-a'],
            collapsedWorktrees: ['tree-a'],
            collapsedDevices: ['enrolled:team:machine_build'],
        });
        ui.expandDevice('enrolled:team:machine_build');
        expect(ui.collapsedDevices).toEqual([]);
    });

    it('keeps later concurrent creations first when their responses arrive out of order', () => {
        const storage = memoryStorage();
        const ui = new UiStore(storage).forProject('p1');
        const older = '@worktree:folder:older';
        const newer = '@worktree:folder:newer';
        const other = '@worktree:another:other';
        ui.setWorktreeOrder([other, '@worktree:folder:manual']);
        ui.placeNewWorktree('folder', [newer], 200, 'cht_b');
        const restored = new UiStore(storage).forProject('p1');
        restored.placeNewWorktree('folder', [older], 200, 'cht_a');
        expect(restored.worktreeOrder).toEqual([newer, older, other, '@worktree:folder:manual']);
        restored.setWorktreeOrder([older, other, newer, '@worktree:folder:manual']);
        restored.placeNewWorktree('folder', [newer], 200, 'cht_b');
        expect(restored.worktreeOrder).toEqual([older, other, newer, '@worktree:folder:manual']);
    });

    it('places a pending worktree first after a drag between other worktrees', () => {
        const ui = new UiStore(memoryStorage()).forProject('p1');
        const pending = '@worktree:folder:pending';
        const first = '@worktree:folder:first';
        const second = '@worktree:folder:second';
        ui.markWorktreesMoved([first, second]);
        ui.setWorktreeOrder([second, first, pending]);
        ui.placeNewWorktree('folder', [pending], 100, 'cht_a');
        expect(ui.worktreeOrder).toEqual([pending, second, first]);
    });

    it('keeps each chat layout per project across a restart', () => {
        const storage = memoryStorage();
        const store = new UiStore(storage);
        const ui = store.forProject('p1');

        ui.setChatListLayout('simple');
        expect([ui.groupByFolder, ui.groupByWorktree]).toEqual([false, false]);
        ui.setChatListLayout('worktree');
        expect([ui.groupByFolder, ui.groupByWorktree]).toEqual([true, true]);
        expect(new UiStore(storage).forProject('p1')).toMatchObject({ groupByFolder: true, groupByWorktree: true });
        expect(store.forProject('p2')).toMatchObject({ groupByFolder: true, groupByWorktree: true });
        ui.setChatListLayout('folder');
        expect([ui.groupByFolder, ui.groupByWorktree]).toEqual([true, false]);
    });

    it('uses the default layout for the old worktree-only layout', () => {
        const storage = memoryStorage({ 'clowdy:ui:p1': '{"groupByFolder":false,"groupByWorktree":true}' });

        expect(new UiStore(storage).forProject('p1')).toMatchObject({ groupByFolder: true, groupByWorktree: true });
    });

    it('defaults to folders and worktrees while preserving saved layouts', () => {
        const read = (value: string) => new UiStore(memoryStorage({ 'clowdy:ui:p1': value })).forProject('p1');

        expect(new UiStore(memoryStorage()).forProject('p1')).toMatchObject({
            groupByFolder: true,
            groupByWorktree: true,
        });
        expect(read('{"groupByFolder":true,"groupByWorktree":false}')).toMatchObject({
            groupByFolder: true,
            groupByWorktree: false,
        });
        expect(read('{"groupByFolder":false}')).toMatchObject({ groupByFolder: true, groupByWorktree: true });
        expect(read('{"chatId":"c1"}')).toMatchObject({ groupByFolder: true, groupByWorktree: true });
    });

    it('opens the folded group of a chat opened from elsewhere, and changes nothing when it is open', () => {
        const ui = new UiStore().forProject('p1');

        ui.toggleFolderCollapsed('fld-api');
        ui.expandFolder('fld-web');
        expect(ui.collapsedFolders).toEqual(['fld-api']);

        const before = ui.collapsedFolders;

        ui.expandFolder('fld-web');
        expect(ui.collapsedFolders).toBe(before);

        ui.expandFolder('fld-api');
        expect(ui.collapsedFolders).toEqual([]);
    });

    it('reads the grouping and the folded groups from the page URL, and drops what is damaged in storage', () => {
        expect(initialUiFromSearch('?group=1&collapsed=fld-api,fld-notes')).toEqual({
            groupByFolder: true,
            collapsedFolders: ['fld-api', 'fld-notes'],
        });
        expect(initialUiFromSearch('?group=0')).toEqual({ groupByFolder: false });
        // A choice that was kept stays, and what is not a choice reads as the default, grouped.
        expect(
            new UiStore(
                memoryStorage({ 'clowdy:ui:p1': '{"groupByFolder":false,"groupByWorktree":false}' })
            ).forProject('p1').groupByFolder
        ).toBe(false);
        expect(
            new UiStore(
                memoryStorage({ 'clowdy:ui:p1': '{"groupByFolder":"yes","collapsedFolders":"fld-api"}' })
            ).forProject('p1')
        ).toMatchObject({ groupByFolder: true, collapsedFolders: [] });
        expect(
            new UiStore(memoryStorage({ 'clowdy:ui:p1': '{"collapsedFolders":["fld-api",5]}' })).forProject('p1')
                .collapsedFolders
        ).toEqual(['fld-api']);
    });

    it('makes the new-chat row for a folder, and forgets the folder once another page opens; back and forward bring it again', () => {
        const ui = new UiStore().forProject('p1');

        ui.openDraft();
        expect(ui.draftFolderId).toBeNull();

        ui.openDraft([], 'fld-api');
        expect([ui.draft, ui.draftFolderId]).toEqual([true, 'fld-api']);

        const view = ui.view;

        ui.openChat('c1');
        expect([ui.draft, ui.draftFolderId]).toEqual([false, null]);

        ui.show(view);
        expect([ui.draft, ui.draftFolderId]).toEqual([true, 'fld-api']);

        ui.openRun('r1');
        expect(ui.draftFolderId).toBeNull();
    });

    it('changes the folder of the open new-chat page without opening another page, and null is the main folder', () => {
        const ui = new UiStore().forProject('p1');

        ui.openDraft([], 'fld-api');
        ui.setDraftFolder('fld-notes');
        expect([ui.draft, ui.draftFolderId]).toEqual([true, 'fld-notes']);

        // The folder is part of the place the window shows (`view`).
        expect(ui.view).toMatchObject({ draft: true, draftFolderId: 'fld-notes' });

        ui.setDraftFolder(null);
        expect([ui.draft, ui.draftFolderId]).toEqual([true, null]);
    });

    it('keeps no folder when no new-chat page is open', () => {
        const ui = new UiStore().forProject('p1');

        ui.openChat('c1');
        ui.setDraftFolder('fld-api');
        expect([ui.draft, ui.draftFolderId]).toEqual([false, null]);
    });

    describe('the chat beside an automation', () => {
        const DOC = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Notes' }] }] };
        const beside = { page: 'automation', automationId: 'auto_1', withChat: true };
        const open = () => {
            const project = new UiStore().forProject('p');
            project.openAutomations({ page: 'automation', automationId: 'auto_1' });
            project.openAutomationChat('auto_1', DOC, () => true);
            return project;
        };

        it('keeps the automation on show when the first message makes the chat', () => {
            const project = open();
            expect({ isNew: project.draftId !== null, place: project.automations }).toEqual({
                isNew: true,
                place: beside,
            });

            project.openMadeChat('c-1');

            expect({ chatId: project.chatId, place: project.automations }).toEqual({ chatId: 'c-1', place: beside });
        });

        it('opens the same chat again, and a new one when that one was deleted', () => {
            const project = open();
            project.openMadeChat('c-1');
            project.openChat('c-2');
            expect(project.automations).toBeNull();

            project.openAutomationChat('auto_1', DOC, chatId => chatId === 'c-1');
            expect(project.chatId).toBe('c-1');

            project.openAutomationChat('auto_1', DOC, () => false);
            expect({ isNew: project.draftId !== null, place: project.automations }).toEqual({
                isNew: true,
                place: beside,
            });
        });

        it('gives another automation a chat of its own', () => {
            const project = open();
            project.openMadeChat('c-1');

            project.openAutomationChat('auto_2', DOC, () => true);

            expect(project.draftId).not.toBeNull();
        });
    });

    describe('where the new chat works in its folder', () => {
        it("starts in the folder's own checkout, whatever the page was before, and is part of the place (`view`)", () => {
            const ui = new UiStore().forProject('p1');

            ui.openDraft();
            expect(ui.draftWorkspace).toBeNull();

            ui.setDraftWorkspace({ mode: 'new', base: 'origin/dev' });
            expect(ui.view).toMatchObject({ draft: true, draftWorkspace: { mode: 'new', base: 'origin/dev' } });

            // Opening the page again, for a folder or not, starts it over.
            ui.openDraft([], 'fld-api');
            expect(ui.draftWorkspace).toBeNull();
        });

        it('is forgotten once a chat or a run opens, and brought back with the page by back and forward', () => {
            const ui = new UiStore().forProject('p1');

            ui.openDraft([], 'fld-api');
            ui.setDraftWorkspace({ mode: 'existing', path: '/work/api-fix' });

            const view = ui.view;

            ui.openChat('c1');
            expect(ui.draftWorkspace).toBeNull();

            ui.show(view);
            expect([ui.draft, ui.draftFolderId, ui.draftWorkspace]).toEqual([
                true,
                'fld-api',
                { mode: 'existing', path: '/work/api-fix' },
            ]);

            ui.openRun('r1');
            expect(ui.draftWorkspace).toBeNull();
        });

        it('resets to the default fallback when the folder changes, and stays when the same folder is picked again', () => {
            const ui = new UiStore().forProject('p1');
            const previous = newChatDefaults.worktree;
            try {
                newChatDefaults.setWorktree('last');
                ui.openDraft([], 'fld-api');
                ui.setDraftWorkspace({ mode: 'new', base: 'main' });
                ui.setDraftFolder('fld-api');
                expect(ui.draftWorkspace).toEqual({ mode: 'new', base: 'main' });

                // A worktree or a base belongs to the repository it was chosen for, so another folder falls back to New worktree.
                ui.setDraftFolder('fld-notes');
                expect(ui.draftWorkspace).toEqual({ mode: 'new' });
                expect(ui.draftWorkspaceAutomatic).toBe(true);

                ui.setDraftWorkspace({ mode: 'existing', path: '/work/notes-wt' });
                ui.setDraftFolder(null);
                expect(ui.draftWorkspace).toEqual({ mode: 'new' });
                expect(ui.draftWorkspaceAutomatic).toBe(true);

                // Folder checkout preference keeps null on folder switch.
                newChatDefaults.setWorktree('main');
                ui.setDraftWorkspace({ mode: 'new', base: 'main' });
                ui.setDraftFolder('fld-api');
                expect(ui.draftWorkspace).toBeNull();
                expect(ui.draftWorkspaceAutomatic).toBe(false);
            } finally {
                newChatDefaults.setWorktree(previous);
            }
        });

        it('applies the default fallback workspace when switching the draft device', () => {
            const ui = new UiStore().forProject('p1');
            const previous = newChatDefaults.worktree;
            try {
                newChatDefaults.setWorktree('new');
                ui.openDraft([], 'fld-api', null, null, 'local');
                ui.setDraftDaemon('enrolled:team:remote');
                expect(ui.draftDaemonId).toBe('enrolled:team:remote');
                expect(ui.draftFolderId).toBeNull();
                expect(ui.draftWorkspace).toEqual({ mode: 'new' });
                expect(ui.draftWorkspaceAutomatic).toBe(true);

                newChatDefaults.setWorktree('last');
                ui.setDraftWorkspace({ mode: 'existing', path: '/remote/wt' });
                ui.setDraftDaemon('enrolled:team:other');
                expect(ui.draftWorkspace).toEqual({ mode: 'new' });
                expect(ui.draftWorkspaceAutomatic).toBe(true);

                newChatDefaults.setWorktree('main');
                ui.setDraftDaemon('local');
                expect(ui.draftWorkspace).toBeNull();
                expect(ui.draftWorkspaceAutomatic).toBe(false);
            } finally {
                newChatDefaults.setWorktree(previous);
            }
        });

        it('preserves and clears automaticWorkspace across draft reopen, history navigation, and storage reload', () => {
            const storage = memoryStorage();
            const ui = new UiStore(storage).forProject('p1');

            ui.openDraft([], null, { mode: 'new' }, null, 'local', { automaticWorkspace: true });
            const draftId = ui.draftId!;
            const view = ui.view;
            ui.newChatDrafts.updateDoc(draftId, plainTextToDoc('Hello'));
            expect(ui.draftWorkspaceAutomatic).toBe(true);

            // Reopening via openDraftId and history show() keeps automaticWorkspace until confirmed.
            ui.openChat('c1');
            expect(ui.draftWorkspaceAutomatic).toBe(false);
            ui.openDraftId(draftId);
            expect(ui.draftWorkspaceAutomatic).toBe(true);

            ui.openChat('c1');
            ui.show(view);
            expect(ui.draftWorkspaceAutomatic).toBe(true);

            // Persisted automaticWorkspace survives reload.
            const reloaded = new UiStore(storage).forProject('p1');
            reloaded.openDraftId(draftId);
            expect(reloaded.draftWorkspaceAutomatic).toBe(true);

            // Confirming clears the persisted flag.
            reloaded.confirmAutomaticDraftWorkspace();
            expect(reloaded.draftWorkspaceAutomatic).toBe(false);
            const reloadedAfterConfirm = new UiStore(storage).forProject('p1');
            reloadedAfterConfirm.openDraftId(draftId);
            expect(reloadedAfterConfirm.draftWorkspaceAutomatic).toBe(false);
        });

        it('is kept only with the new-chat page open', () => {
            const ui = new UiStore().forProject('p1');

            ui.openChat('c1');
            ui.setDraftWorkspace({ mode: 'new' });
            expect(ui.draftWorkspace).toBeNull();
        });

        describe("the daemon's row of the worktree it chose", () => {
            const row = {
                id: 'wks_found',
                folderId: 'fld-api',
                path: '/work/api-fix',
                branch: 'fix',
                managed: false,
                ready: true,
            };
            const existing = { mode: 'existing', path: '/work/api-fix' } as const;
            const chosen = () => {
                const ui = new UiStore().forProject('p1');

                ui.openDraft([], 'fld-api', existing);
                ui.setDraftWorkspaceRow(row);

                return ui;
            };

            it('is kept by the page, and starts empty', () => {
                const ui = new UiStore().forProject('p1');

                ui.openDraft([], 'fld-api', existing);
                expect(ui.draftWorkspaceRow).toBeNull();

                ui.setDraftWorkspaceRow(row);
                expect(ui.draftWorkspaceRow).toEqual(row);
            });

            it('stays when the same worktree is chosen again, and goes when the choice changes', () => {
                const ui = chosen();

                ui.setDraftWorkspace({ mode: 'existing', path: '/work/api-fix' });
                expect(ui.draftWorkspaceRow).toEqual(row);

                ui.setDraftWorkspace({ mode: 'existing', path: '/work/api-other' });
                expect(ui.draftWorkspaceRow).toBeNull();

                ui.setDraftWorkspaceRow(row);
                ui.setDraftWorkspace({ mode: 'new' });
                expect(ui.draftWorkspaceRow).toBeNull();

                ui.setDraftWorkspaceRow(row);
                ui.setDraftWorkspace(null);
                expect(ui.draftWorkspaceRow).toBeNull();
            });

            it('goes with the folder, and stays when the same folder is picked again', () => {
                const ui = chosen();

                ui.setDraftFolder('fld-api');
                expect(ui.draftWorkspaceRow).toEqual(row);

                ui.setDraftFolder('fld-notes');
                expect(ui.draftWorkspaceRow).toBeNull();
            });

            it('goes when a chat or a run opens, when the page is opened again and when a place is shown again (the page asks for the one it is given)', () => {
                const ui = chosen();
                const view = ui.view;

                ui.openChat('c1');
                expect(ui.draftWorkspaceRow).toBeNull();

                ui.show(view);
                expect(ui.draftWorkspaceRow).toBeNull();

                ui.setDraftWorkspaceRow(row);
                ui.openRun('r1');
                expect(ui.draftWorkspaceRow).toBeNull();

                ui.openDraft([], 'fld-api', existing);
                expect(ui.draftWorkspaceRow).toBeNull();
            });

            it('is not part of the place that history keeps, and is kept only with the new-chat page open', () => {
                const ui = chosen();

                expect(ui.view).not.toHaveProperty('draftWorkspaceRow');

                ui.openChat('c1');
                ui.setDraftWorkspaceRow(row);
                expect(ui.draftWorkspaceRow).toBeNull();
            });
        });
    });

    describe('the agent the new chat starts on', () => {
        it('keeps the requested agent when an existing draft is reopened', () => {
            const ui = new UiStore().forProject('p1');

            ui.openDraft();
            expect(ui.draftEngine).toBeNull();

            ui.openDraft([], null, null, 'codex');
            expect(ui.draftEngine).toBe('codex');

            const draftId = ui.draftId!;
            ui.openChat('c1');
            ui.openDraftId(draftId);
            expect(ui.draftEngine).toBe('codex');
            ui.openDraft();
            expect(ui.draftEngine).toBe('codex');
        });

        it('is part of the place (`view`): forgotten once a chat or a run opens, and brought back with the page by back and forward', () => {
            const ui = new UiStore().forProject('p1');

            ui.openDraft([], 'fld-api', { mode: 'existing', path: '/work/api-fix' }, 'codex');
            expect(ui.view).toMatchObject({ draft: true, draftFolderId: 'fld-api', draftEngine: 'codex' });

            const view = ui.view;

            ui.openChat('c1');
            expect(ui.draftEngine).toBeNull();

            ui.show(view);
            expect([ui.draft, ui.draftEngine]).toEqual([true, 'codex']);

            ui.openRun('r1');
            expect(ui.draftEngine).toBeNull();
        });

        it('stays when the folder of the page changes: the agent is no choice about a folder', () => {
            const ui = new UiStore().forProject('p1');

            ui.openDraft([], 'fld-api', null, 'grok');
            ui.setDraftFolder('fld-notes');
            expect(ui.draftEngine).toBe('grok');
        });
    });

    it('ignores URL values that name no view, and a section, which is gone', () => {
        expect(initialUiFromSearch('?section=tasks&view=cards')).toEqual({});
        expect(initialUiFromSearch('')).toEqual({});
    });

    it('opens Settings on the list of projects or on the page of one, and shows the list again when a page is chosen', () => {
        const ui = new UiStore();

        ui.openProjectSettings('p1');
        expect([ui.settingsOpen, ui.settingsPage, ui.settingsProjectId]).toEqual([true, 'projects', 'p1']);

        ui.openProjectSettings();
        expect(ui.settingsProjectId).toBeNull();

        ui.openProjectSettings('p1');
        ui.showSettingsPage('skills');
        ui.showSettingsPage('projects');
        expect(ui.settingsProjectId).toBeNull();
    });

    it('shows the page of a project over Settings > Projects, or the list again, without changing the page of Settings', () => {
        const ui = new UiStore();

        ui.openSettings('providers');
        ui.setSettingsProject('p1');
        expect([ui.settingsPage, ui.settingsProjectId]).toEqual(['providers', 'p1']);

        ui.setSettingsProject(null);
        expect([ui.settingsPage, ui.settingsProjectId]).toEqual(['providers', null]);
    });

    it('forgets a removed project: its window state, its stored copy, and its page in Settings', () => {
        const storage = memoryStorage({ 'clowdy:ui:p1': JSON.stringify({ chatId: 'c1' }) });
        const ui = new UiStore(storage as KeyValueStorage);

        expect(ui.forProject('p1').chatId).toBe('c1');
        ui.openProjectSettings('p1');
        ui.forgetProject('p1');

        expect(ui.settingsProjectId).toBeNull();
        expect(storage.data).toEqual({});
        expect(ui.forProject('p1').chatId).toBeNull();
    });

    describe('side panel memory modes', () => {
        it('shares panel state across spaces in global mode and persists it', () => {
            const storage = memoryStorage();
            let mode: 'global' | 'space' | 'place' | 'chat' = 'global';
            const store = new UiStore(storage, {}, undefined, () => true, { mode: () => mode });
            const p1 = store.forProject('p1');
            const p2 = store.forProject('p2');

            p1.openSidePanelTab('terminal');
            p1.toggleSidePanelExpanded();
            expect([p2.sidePanelOpen, p2.sidePanelTab, p2.sidePanelExpanded]).toEqual([true, 'terminal', true]);

            p2.closeSidePanel();
            expect(p1.sidePanelOpen).toBe(false);

            p1.openSidePanelTab('changes');
            const restored = new UiStore(storage, {}, undefined, () => true, { mode: () => mode });
            expect([restored.forProject('p2').sidePanelOpen, restored.forProject('p2').sidePanelTab]).toEqual([
                true,
                'changes',
            ]);
        });

        it('remembers panel state per space in space mode without leaking across spaces or places', () => {
            const storage = memoryStorage();
            let place = 'fld_1';
            const store = new UiStore(storage, {}, undefined, () => true, {
                mode: () => 'space',
                placeKey: () => place,
            });
            const p1 = store.forProject('p1');
            const p2 = store.forProject('p2');

            p1.openSidePanelTab('terminal');
            place = 'wks_1';
            expect([p1.sidePanelOpen, p1.sidePanelTab]).toEqual([true, 'terminal']);
            expect([p2.sidePanelOpen, p2.sidePanelTab]).toEqual([false, 'files']);
        });

        it('remembers panel state per folder or worktree in place mode and caps stored entries', () => {
            const storage = memoryStorage();
            let place = 'fld_1';
            const store = new UiStore(storage, {}, undefined, () => true, {
                mode: () => 'place',
                placeKey: () => place,
            });
            const ui = store.forProject('p1');

            ui.openSidePanelTab('terminal');
            place = 'wks_1';
            expect([ui.sidePanelOpen, ui.sidePanelTab]).toEqual([false, 'files']);

            ui.openSidePanelTab('changes');
            place = 'fld_1';
            expect([ui.sidePanelOpen, ui.sidePanelTab]).toEqual([true, 'terminal']);

            place = 'wks_1';
            expect([ui.sidePanelOpen, ui.sidePanelTab]).toEqual([true, 'changes']);

            const restored = new UiStore(storage, {}, undefined, () => true, {
                mode: () => 'place',
                placeKey: () => place,
            }).forProject('p1');
            expect([restored.sidePanelOpen, restored.sidePanelTab]).toEqual([true, 'changes']);

            // Exceeding the cap drops the oldest place.
            for (let i = 0; i <= SIDE_PANEL_PLACES_LIMIT + 5; i++) {
                place = `wks_cap_${i}`;
                ui.openSidePanelTab('tasks');
            }
            const saved = JSON.parse(storage.data['clowdy:ui:p1']!) as { sidePanelByPlace: Record<string, unknown> };
            expect(Object.keys(saved.sidePanelByPlace)).toHaveLength(SIDE_PANEL_PLACES_LIMIT);
        });

        it('remembers panel state per chat in chat mode, promotes drafts, and caps stored entries', () => {
            const storage = memoryStorage();
            const store = new UiStore(storage, {}, undefined, () => true, { mode: () => 'chat' });
            const ui = store.forProject('p1');

            ui.openChat('c1');
            ui.openSidePanelTab('terminal');

            ui.openChat('c2');
            expect([ui.sidePanelOpen, ui.sidePanelTab]).toEqual([false, 'files']);
            ui.openSidePanelTab('changes');

            ui.openChat('c1');
            expect([ui.sidePanelOpen, ui.sidePanelTab]).toEqual([true, 'terminal']);

            // Draft keeps its own tab and hands it over to the created chat.
            ui.openDraft();
            const draftId = ui.draftId!;
            ui.openSidePanelTab('tasks');
            ui.promoteDraftSidePanel(draftId, 'c3');
            ui.openChat('c3');
            expect([ui.sidePanelOpen, ui.sidePanelTab]).toEqual([true, 'tasks']);

            const restored = new UiStore(storage, {}, undefined, () => true, { mode: () => 'chat' }).forProject('p1');
            restored.openChat('c3');
            expect([restored.sidePanelOpen, restored.sidePanelTab]).toEqual([true, 'tasks']);

            for (let i = 0; i <= SIDE_PANEL_CHATS_LIMIT + 5; i++) {
                ui.openChat(`c_cap_${i}`);
                ui.openSidePanelTab('files');
            }
            const saved = JSON.parse(storage.data['clowdy:ui:p1']!) as { sidePanelByChat: Record<string, unknown> };
            expect(Object.keys(saved.sidePanelByChat)).toHaveLength(SIDE_PANEL_CHATS_LIMIT);
        });

        it('keeps an expanded panel open on the source place when switching to another place', () => {
            let place = 'fld_1';
            const store = new UiStore(memoryStorage(), {}, undefined, () => true, {
                mode: () => 'place',
                placeKey: () => place,
            });
            const ui = store.forProject('p1');

            ui.openSidePanelTab('tasks');
            ui.setSidePanelSize('wide');
            expect(ui.sidePanelCoversChat).toBe(true);

            place = 'wks_1';
            ui.openChat('c_wks');
            expect(ui.sidePanelOpen).toBe(false);

            // Switching back to the source place preserves its open Tasks panel until a chat choice there dismisses it.
            place = 'fld_1';
            expect([ui.sidePanelOpen, ui.sidePanelTab]).toEqual([true, 'tasks']);

            ui.openChat('c_main');
            expect([ui.sidePanelOpen, ui.sidePanelTab]).toEqual([false, 'tasks']);
        });
    });

    it('updates the open draft header when a remote new-chat draft update arrives', () => {
        const ui = new UiStore(memoryStorage()).forProject('p1');
        const created = ui.newChatDrafts.createOrOpen('fld-1', null);
        ui.openDraftId(created.id);

        ui.applyRemoteNewChatDraft(
            {
                id: created.id,
                projectId: 'p1',
                folderId: 'fld-2',
                workspace: { mode: 'new', base: 'origin/main' },
                doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Remote' }] }] },
                files: [],
                attachments: [],
                engine: 'codex',
                revision: 2,
                updatedAt: 200,
            },
            undefined,
            'local'
        );

        expect([ui.draftFolderId, ui.draftWorkspace, ui.draftEngine]).toEqual([
            'fld-2',
            { mode: 'new', base: 'origin/main' },
            'codex',
        ]);

        // Deleting the currently open draft remotely replaces draftId with a live draft so typing still persists.
        expect(ui.applyRemoteNewChatDraftDelete(created.id, 'local', 'p1')).toBe(true);
        expect(ui.draft).toBe(true);
        expect(ui.draftId).toBeTruthy();
        expect(ui.draftId).not.toBe(created.id);
        expect(ui.newChatDrafts.get(ui.draftId!)).toBeDefined();
        ui.dispose();
    });

    it('hydrates remote UI order echo-free without altering per-device layout, folds, or selection', () => {
        const storage = memoryStorage();
        const onOrderChange = vi.fn();
        const ui = new UiStore(
            storage,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            onOrderChange
        ).forProject('p1');

        ui.setChatListLayout('folder');
        ui.toggleFolderCollapsed('fld-1');
        ui.toggleWorktreeCollapsed('@worktree:fld-1:wt-a');
        ui.toggleChatExpanded('c-1');
        ui.openChat('c-1');

        const applied = ui.applyRemoteUiOrder('local\0p1', {
            worktreeOrder: ['@worktree:fld-1:wt-b', '@worktree:fld-1:wt-a'],
            worktreeCreations: { '@worktree:fld-1:wt-b': { time: 500, chatId: 'c-2' } },
            worktreeMoves: ['@worktree:fld-1:wt-b'],
            chatOrder: ['c-2', 'c-1'],
            revision: 2,
            updatedAt: 1000,
        });

        expect(applied).toBe(true);
        expect(onOrderChange).not.toHaveBeenCalled();
        expect({
            worktreeOrder: ui.worktreeOrder,
            worktreeCreations: ui.worktreeCreations,
            worktreeMoves: ui.worktreeMoves,
            chatOrder: ui.chatOrder,
            groupByFolder: ui.groupByFolder,
            groupByWorktree: ui.groupByWorktree,
            collapsedFolders: ui.collapsedFolders,
            collapsedWorktrees: ui.collapsedWorktrees,
            expandedChats: ui.expandedChats,
            chatId: ui.chatId,
        }).toEqual({
            worktreeOrder: ['@worktree:fld-1:wt-b', '@worktree:fld-1:wt-a'],
            worktreeCreations: { '@worktree:fld-1:wt-b': { time: 500, chatId: 'c-2' } },
            worktreeMoves: ['@worktree:fld-1:wt-b'],
            chatOrder: ['c-2', 'c-1'],
            groupByFolder: true,
            groupByWorktree: false,
            collapsedFolders: ['fld-1'],
            collapsedWorktrees: ['@worktree:fld-1:wt-a'],
            expandedChats: ['c-1'],
            chatId: 'c-1',
        });

        // Duplicate or older revisions are ignored without touching current order.
        expect(
            ui.applyRemoteUiOrder('local\0p1', {
                worktreeOrder: ['@worktree:fld-1:stale'],
                worktreeCreations: {},
                worktreeMoves: [],
                chatOrder: ['c-stale'],
                revision: 2,
                updatedAt: 900,
            })
        ).toBe(false);
        expect(ui.worktreeOrder).toEqual(['@worktree:fld-1:wt-b', '@worktree:fld-1:wt-a']);

        // No-op mutations do not fire outbound notifications; real mutations do.
        ui.setWorktreeOrder(['@worktree:fld-1:wt-b', '@worktree:fld-1:wt-a']);
        ui.markWorktreesMoved(['@worktree:fld-1:wt-b']);
        ui.setChatOrder(['c-2', 'c-1']);
        expect(onOrderChange).not.toHaveBeenCalled();

        ui.setChatOrder(['c-1', 'c-2']);
        expect(onOrderChange).toHaveBeenCalledTimes(1);
        expect(onOrderChange).toHaveBeenCalledWith('p1');
        ui.dispose();
    });

    it('sanitizes invalid legacy UI order keys and preserves other daemons during multi-daemon merge', () => {
        const storage = memoryStorage({
            'clowdy:ui:space-1': JSON.stringify({
                worktreeOrder: ['', '@worktree:fld_a:%2Fa', '@worktree:fld_b:%2Fb'],
                worktreeCreations: {
                    '@worktree:fld_a:%2Fa': { time: 123.9, chatId: 'c-a1' },
                    '@worktree:fld_bad:%2Fbad': { time: 10, chatId: 'bad id with spaces' },
                    '@worktree:fld_b:%2Fb': { time: 456, chatId: 'c-b1' },
                },
                worktreeMoves: ['', '@worktree:fld_b:%2Fb'],
                chatOrder: ['c-a1', 'invalid chat!', 'c-b1'],
            }),
        });
        const ui = new UiStore(storage).forProject('space-1');

        expect(ui.uiOrderInput()).toEqual({
            worktreeOrder: ['@worktree:fld_a:%2Fa', '@worktree:fld_b:%2Fb'],
            worktreeCreations: {
                '@worktree:fld_a:%2Fa': { time: 123, chatId: 'c-a1' },
                '@worktree:fld_b:%2Fb': { time: 456, chatId: 'c-b1' },
            },
            worktreeMoves: ['@worktree:fld_b:%2Fb'],
            chatOrder: ['c-a1', 'c-b1'],
        });

        ui.applyRemoteUiOrder(
            'daemon-a\0prj-a',
            {
                worktreeOrder: ['@worktree:fld_a:%2Fa2', '@worktree:fld_a:%2Fa'],
                worktreeCreations: { '@worktree:fld_a:%2Fa2': { time: 999, chatId: 'c-a2' } },
                worktreeMoves: ['@worktree:fld_a:%2Fa2'],
                chatOrder: ['c-a2', 'c-a1'],
                revision: 1,
                updatedAt: 1000,
            },
            {
                folderIds: new Set(['fld_b']),
                chatIds: new Set(['c-b1']),
                worktreeKeys: new Set(['@worktree:fld_b:%2Fb']),
            }
        );

        expect(ui.uiOrderInput()).toEqual({
            worktreeOrder: ['@worktree:fld_a:%2Fa2', '@worktree:fld_a:%2Fa', '@worktree:fld_b:%2Fb'],
            worktreeCreations: {
                '@worktree:fld_b:%2Fb': { time: 456, chatId: 'c-b1' },
                '@worktree:fld_a:%2Fa2': { time: 999, chatId: 'c-a2' },
            },
            worktreeMoves: ['@worktree:fld_a:%2Fa2', '@worktree:fld_b:%2Fb'],
            chatOrder: ['c-a2', 'c-a1', 'c-b1'],
        });
        ui.dispose();
    });
});

it('migrates a legacy checkout device once and keeps web and unchosen UI state unchosen', () => {
    const sync = { localDaemonId: 'computer', resolveTarget: () => undefined };
    const store = new UiStore(memoryStorage(), undefined, undefined, undefined, {}, undefined, sync);
    const ui = store.forProject('p');
    const checkout = { folder: { id: 'f', path: '/repo' }, title: 'Repo', daemonId: null };
    const legacy = { ...ui.view, checkout };
    delete legacy.deviceIdsVersion;
    ui.show(legacy);
    expect(ui.checkout?.daemonId).toBe('computer');
    const migrated = ui.view;
    ui.show(migrated);
    expect(ui.checkout?.daemonId).toBe('computer');
    ui.show({ ...ui.view, checkout: null, draftDaemonId: null });
    expect(ui.draftDaemonId).toBeNull();
    const web = new UiStore(memoryStorage()).forProject('p');
    web.show(legacy);
    expect(web.checkout?.daemonId).toBeNull();
    store.dispose();
});

describe('the window of a phone', () => {
    const phone = (storage = memoryStorage()) => {
        const ui = new UiStore(storage);
        ui.setCompact(true);
        return ui;
    };

    it('hides Browser and Ask on phones, keeps Browser on tablets, and restores both on wide screens', () => {
        const ui = phone();
        const project = ui.forProject('p');

        for (const tab of ['info', 'changes', 'tasks', 'files', 'terminal'] as const)
            expect(ui.hasPanelTab(tab)).toBe(true);

        for (const tab of ['browser', 'sideChats'] as const) {
            expect(ui.hasPanelTab(tab)).toBe(false);
            project.openSidePanelTab(tab);
            expect(project.sidePanelOpen).toBe(false);
        }

        ui.setCompact(true, false);
        expect(ui.hasPanelTab('browser')).toBe(true);
        expect(ui.hasPanelTab('sideChats')).toBe(false);

        ui.setCompact(false);
        expect(ui.hasPanelTab('browser')).toBe(true);
        expect(ui.hasPanelTab('sideChats')).toBe(true);
    });

    it('starts on the chat and leaves the panel of a wide window as it was', () => {
        const storage = memoryStorage();
        const ui = new UiStore(storage);
        const project = ui.forProject('p');
        project.openSidePanelTab('terminal');

        ui.setCompact(true);
        expect(project.sidePanelOpen).toBe(false);
        project.openSidePanelTab('changes');
        expect(project.sidePanelCoversChat).toBe(true);

        ui.setCompact(false);
        expect(project.sidePanelOpen).toBe(true);
        expect(project.sidePanelTab).toBe('terminal');
    });

    it('comes back to the chat from the list and from a tool when a chat is chosen', () => {
        const ui = phone();
        const project = ui.forProject('p');

        ui.setChatListOpen(true);
        project.openSidePanelTab('info');
        expect(ui.chatListOpen).toBe(false);
        project.showChat();
        expect(project.sidePanelOpen).toBe(false);

        ui.setChatListOpen(true);
        project.openChat('c');
        expect(ui.chatListOpen).toBe(false);
    });

    it('keeps the list on show when a draft is opened because the space has nothing else, and leaves it for one the person asks for', () => {
        const ui = phone();
        const project = ui.forProject('p');

        ui.setChatListOpen(true);
        project.settleOnDraft(null, null);
        expect(project.draft).toBe(true);
        expect(ui.chatListOpen).toBe(true);

        project.openDraft();
        expect(ui.chatListOpen).toBe(false);
    });

    it('keeps the list and covering panel on show when settling on another chat after the open one goes away', () => {
        const ui = phone();
        const project = ui.forProject('p');

        ui.setChatListOpen(true);
        project.settleOnChat('c-2');
        expect(project.chatId).toBe('c-2');
        expect(ui.chatListOpen).toBe(true);

        project.openSidePanelTab('info');
        expect(project.sidePanelCoversChat).toBe(true);
        project.settleOnChat('c-3');
        expect(project.chatId).toBe('c-3');
        expect(project.sidePanelOpen).toBe(true);

        project.openChat('c-4');
        expect(project.sidePanelOpen).toBe(false);
    });

    it('knows whether Settings was opened on a page', () => {
        const ui = phone();

        ui.openSettings();
        expect(ui.settingsPageShown).toBe(false);
        ui.openSettings('browser');
        expect(ui.settingsPageShown).toBe(true);
    });
});
