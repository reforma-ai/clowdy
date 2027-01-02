import { plainTextToDoc } from '@clowdy/components/RichInput';
import { autorun } from 'mobx';
import { describe, expect, it, vi } from 'vitest';

import { createUnavailableTransport } from '../daemon/config';
import { createFixtureData, FIXTURE_EMPTY_PROJECT_ID, FIXTURE_PROJECT_ID } from '../daemon/fixtureData';
import { FixtureTransport } from '../daemon/fixtureTransport';
import { overrideTransport } from '../daemon/testing';
import { TransportError } from '../daemon/transport';
import { Backends } from '../features/backends/backendsStore';
import { mockBackends, ok, TEAM_BACKEND } from '../features/backends/testing';
import { dropDraft, saveDraft } from '../features/chats/composerDrafts';
import { setFiles } from '../features/chats/composerFiles';
import { dropReplyQuote, setReplyQuote } from '../features/chats/composerQuotes';
import { nativeActivitySnapshot, openNativeActivity } from '../features/native-activity/nativeActivity';
import { notificationPreferences } from '../features/notifications/notificationPreferences';
import { sideChatsOf } from '../features/sideChats/sideChatsStore';
import { activitySections } from '../shell/activitySections';
import { RootStore } from './RootStore';

import type { Chat, ClowdyEvent, Run } from '@clowdy/protocol';
import type { KeyValueStorage } from './storage';

const projectId = FIXTURE_EMPTY_PROJECT_ID;
const memoryStorage = (): KeyValueStorage => {
    const data = new Map<string, string>([
        [`clowdy:ui:${projectId}:chat-completions`, JSON.stringify({ since: 1, seen: {} })],
    ]);
    return {
        getItem: key => data.get(key) ?? null,
        setItem: (key, value) => void data.set(key, value),
        removeItem: key => void data.delete(key),
    };
};
function chat(id: string, runId: string, parentChatId?: string): Chat {
    return {
        id,
        projectId,
        title: id,
        mode: 'default',
        orchestratorRunId: runId,
        parentChatId,
        createdAt: 1,
        updatedAt: 1,
    };
}
function run(id: string, status: Run['status'], options: Partial<Run> = {}): Run {
    return {
        id,
        projectId,
        rootRunId: id,
        chatId: `chat-${id}`,
        role: 'orchestrator',
        engine: 'codex',
        name: id,
        summary: id,
        status,
        createdAt: 1,
        ...options,
    };
}
let eventCursor = 1_000_000;
function event(data: ClowdyEvent['data']): ClowdyEvent {
    return { cursor: eventCursor++, at: 5, projectId, data };
}
function rootWith(chats: Chat[], runs: Run[], storage = memoryStorage()): RootStore {
    const data = createFixtureData();
    data.chats = chats;
    data.runs = runs;
    return new RootStore(new FixtureTransport({ data }), { storage });
}
const activityOf = (root: RootStore) => root.activity.spaces.find(space => space.projectId === projectId)!;

describe('Activity across spaces', () => {
    it('keeps running agents and unread completions visible after opening a Space in another organization', async () => {
        const active = run('other-org-working', 'running');
        const finished = run('other-org-done', 'succeeded', { finishedAt: 10 });
        const data = createFixtureData();
        data.chats = [
            chat('chat-other-org-working', active.id),
            {
                ...chat('chat-other-org-done', finished.id),
                completion: { id: 'other-org-completion', at: 10, runId: finished.id },
            },
        ];
        data.runs = [active, finished];
        const transport = new FixtureTransport({ data });
        const backends = new Backends();
        const teamSpace = { id: 'shop', teamId: 'team', name: 'Shop' };
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/organizations': ok([
                { id: 'own', shortId: 'own001', name: 'Personal', role: 'admin', personal: true },
                { id: 'team', shortId: 'team01', name: 'Team', role: 'member' },
            ]),
            'GET /v1/spaces': ok([teamSpace]),
        });
        await backends.start(bridge, transport).loaded;
        const root = new RootStore(transport, { storage: memoryStorage(), backends });
        try {
            await root.load();
            await backends.refreshWorker();
            await root.refreshSharedSpaces(true);
            const selected = root.shownProjects.find(project => project.name === teamSpace.name)!.id;
            root.selectProject(selected, { instant: true });
            const snapshot = nativeActivitySnapshot(root, true, 'dynamic-island');
            expect({
                selected: root.selectedProjectId,
                organization: root.activeOrganizationId,
                working: root.activity.spaces.find(space => space.projectId === projectId)?.working,
                unread: root.activity.spaces.find(space => space.projectId === projectId)?.unread,
                headerProjects: activitySections(root).map(section => section.project.id),
                nativeProjects: snapshot.groups.map(group => group.projectId),
                counts: snapshot.counts,
            }).toEqual({
                selected,
                organization: 'team',
                working: true,
                unread: true,
                headerProjects: [projectId],
                nativeProjects: [projectId],
                counts: { working: 1, unread: 1, attention: 0, drafts: 0 },
            });
        } finally {
            root.dispose();
        }
    });

    it('publishes native counts and navigation and removes stale activity on disconnect', async () => {
        const active = run('native', 'running');
        const target = chat('chat-native', active.id);
        const root = rootWith([target], [active]);
        await root.load();
        const snapshot = nativeActivitySnapshot(root, true);
        expect(snapshot.counts).toEqual({ working: 1, unread: 0, attention: 0, drafts: 0 });
        const entry = snapshot.groups.flatMap(group => group.entries).find(entry => entry.id === active.id)!;
        root.ui.openSettings('notifications');
        openNativeActivity(root, entry.target);
        expect(root.ui.forProject(projectId).chatId).toBe(target.id);
        root.handleFeedStatus('reconnecting');
        expect(nativeActivitySnapshot(root, true)).toMatchObject({
            status: 'unavailable',
            counts: { working: 0, unread: 0, attention: 0, drafts: 0 },
            groups: [],
        });
        root.dispose();
    });

    it.each([false, true])('opens a cross-space side chat from native activity (docked: %s)', async docked => {
        const active = run('ask-navigation', 'running');
        const target = { ...chat('ask-navigation', active.id), sideChat: true };
        const root = rootWith([target], [active]);
        await root.load();
        root.selectProject(FIXTURE_PROJECT_ID);
        const side = sideChatsOf(projectId);
        side.setDocked(docked);
        side.visible = false;
        const entry = nativeActivitySnapshot(root, true).groups.flatMap(group => group.entries)[0];
        openNativeActivity(root, entry.target);
        await vi.waitFor(() => expect(root.selectedProjectId).toBe(projectId));
        await vi.waitFor(() => expect([side.selected, side.visible]).toEqual([target.id, true]));
        if (docked) expect(root.ui.forProject(projectId).sidePanelTab).toBe('sideChats');
        root.dispose();
    });

    it('does not reveal a delayed Ask target after another chat is selected in the same space', async () => {
        const active = run('delayed-ask', 'running');
        const target = { ...chat('delayed-ask', active.id), sideChat: true };
        const data = createFixtureData();
        data.chats = [target, chat('other-chat', 'other-run')];
        data.runs = [active];
        const base = new FixtureTransport({ data });
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        const root = new RootStore(
            overrideTransport(base, {
                getProjectSnapshot: async id => {
                    if (id === projectId) await gate;
                    return base.getProjectSnapshot(id);
                },
            }),
            { storage: memoryStorage() }
        );
        await root.load();
        const side = sideChatsOf(projectId);
        side.visible = false;
        root.activity.open(projectId, target.id);
        root.ui.forProject(projectId).openChat('other-chat');
        release();
        await vi.waitFor(() => expect(root.projectState(projectId)?.status).toBe('ready'));
        expect([root.ui.forProject(projectId).chatId, side.visible]).toEqual(['other-chat', false]);
        root.dispose();
    });

    it('keeps one entry when an unfinished new-chat send has already created its working chat', async () => {
        const active = run('created-draft', 'running');
        const target = chat('chat-created-draft', active.id);
        const root = rootWith([target], [active]);
        await root.load();
        const drafts = root.ui.forProject(projectId).newChatDrafts;
        const draft = drafts.createOrOpen(null, null);
        drafts.updateDoc(draft.id, plainTextToDoc('Unsent'));
        drafts.updateOperation(draft.id, undefined, target);
        expect(activityOf(root).entries.map(e => [e.chatId, e.newDraftId, e.draft])).toEqual([
            [target.id, draft.id, true],
        ]);
        expect([root.activity.total, root.activity.draftTotal]).toEqual([1, 1]);
        expect(root.activity.countsForSpace(activityOf(root))).toEqual({
            working: 1,
            unread: 0,
            attention: 0,
            drafts: 1,
        });
        root.dispose();
    });
    it('marks a working chat with a reply draft without duplicating or counting it twice', async () => {
        const active = run('draft-working', 'running');
        const target = chat('chat-draft-working', active.id);
        const root = rootWith([target], [active]);
        await root.load();
        setReplyQuote(target.id, { role: 'assistant', text: 'Earlier' });
        expect([
            root.activity.total,
            root.activity.draftTotal,
            activityOf(root).entries.map(e => [e.chatId, e.draft]),
        ]).toEqual([1, 1, [[target.id, true]]]);
        dropReplyQuote(target.id);
        expect(root.activity.draftTotal).toBe(0);
        root.dispose();
    });

    it('restores a new-chat draft from another space after reopening', async () => {
        const storage = memoryStorage();
        const first = rootWith([], [], storage);
        await first.load();
        const drafts = first.ui.forProject(projectId).newChatDrafts;
        const draft = drafts.createOrOpen(null, null);
        drafts.updateDoc(draft.id, plainTextToDoc('Saved'));
        first.dispose();
        const second = rootWith([], [], storage);
        await second.load();
        expect(activityOf(second).entries.map(e => [e.newDraftId, e.title])).toEqual([[draft.id, 'Saved']]);
        second.dispose();
    });
    it('lists drafts in an unopened space without counting them as agents and removes them when cleared', async () => {
        const finished = run('draft-list', 'succeeded', { finishedAt: 10 });
        const target = chat('chat-draft-list', finished.id);
        const root = rootWith([target], [finished]);
        await root.load();
        saveDraft(target.id, plainTextToDoc('Unsent'));
        const newChats = root.ui.forProject(projectId).newChatDrafts;
        const newDraft = newChats.createOrOpen(null, null);
        newChats.updateDoc(newDraft.id, plainTextToDoc('New draft'));
        expect([
            root.activity.draftTotal,
            root.activity.total,
            activityOf(root).entries.map(e => [e.chatId, e.newDraftId, e.draft]),
        ]).toEqual([
            2,
            0,
            [
                [target.id, undefined, true],
                ['', newDraft.id, true],
            ],
        ]);
        dropDraft(target.id);
        newChats.remove(newDraft.id);
        expect(root.activity.draftTotal).toBe(0);
        root.dispose();
    });
    it('tracks repeated replies and the final completion as separate unread generations', async () => {
        notificationPreferences.setIntermediateReply(true);
        notificationPreferences.setScope('chats');
        const parent = run('reply-parent', 'waiting_background');
        const child = run('reply-child', 'running');
        const parentChat = chat('chat-reply-parent', parent.id);
        const root = rootWith([parentChat, chat('chat-reply-child', child.id, parentChat.id)], [parent, child]);
        await root.load();
        root.activity.chatCompletions = true;
        const first = { id: 'reply-1', at: 5, runId: parent.id };
        root.handleEvent(event({ type: 'chat.upserted', chat: { ...parentChat, intermediateReply: first } }));
        expect(activityOf(root).unread).toBe(true);
        expect([activityOf(root).working, root.activity.total]).toEqual([true, 2]);
        root.activity.markSeen(projectId, parent.id, 5, 'stale');
        expect(activityOf(root).unread).toBe(true);
        root.activity.markSeen(projectId, parent.id, 5, 'reply-1');
        expect(activityOf(root).unread).toBe(false);
        const second = { id: 'reply-2', at: 6, runId: parent.id };
        root.handleEvent(event({ type: 'chat.upserted', chat: { ...parentChat, intermediateReply: second } }));
        expect(activityOf(root).unread).toBe(true);
        root.handleEvent(event({ type: 'run.upserted', run: { ...child, status: 'succeeded', finishedAt: 7 } }));
        root.handleEvent(event({ type: 'run.upserted', run: { ...parent, status: 'succeeded', finishedAt: 8 } }));
        root.handleEvent(
            event({
                type: 'chat.upserted',
                chat: { ...parentChat, completion: { id: 'final', at: 8, runId: parent.id } },
            })
        );
        root.activity.markSeen(projectId, parent.id, 8, 'final');
        expect(activityOf(root).unread).toBe(false);
        root.dispose();
        notificationPreferences.setIntermediateReply(false);
    });
    it('recovers an unread reply from a snapshot even when the daemon clock is behind', async () => {
        notificationPreferences.setIntermediateReply(true);
        notificationPreferences.setScope('chats');
        const parent = run('reconnect-parent', 'succeeded', { finishedAt: 10 });
        const child = run('reconnect-child', 'running');
        const parentChat = chat('chat-reconnect-parent', parent.id);
        const childChat = chat('chat-reconnect-child', child.id, parentChat.id);
        const storage = memoryStorage();
        const root = rootWith([parentChat, childChat], [parent, child], storage);
        await root.load();
        root.activity.applySnapshot(
            { chatCompletions: true, chats: [parentChat, childChat], runs: [parent, child] },
            root.projects,
            1
        );
        const reply = { id: 'offline', at: 0, runId: parent.id };
        root.activity.applySnapshot(
            {
                chatCompletions: true,
                chats: [{ ...parentChat, intermediateReply: reply }, childChat],
                runs: [parent, child],
            },
            root.projects,
            2
        );
        expect(activityOf(root).unread).toBe(true);
        root.activity.markSeen(projectId, parent.id, 0, 'offline');
        root.activity.applySnapshot(
            {
                chatCompletions: true,
                chats: [{ ...parentChat, intermediateReply: reply }, childChat],
                runs: [parent, child],
            },
            root.projects,
            3
        );
        expect(activityOf(root).unread).toBe(false);
        root.dispose();
        const restarted = rootWith([{ ...parentChat, intermediateReply: reply }, childChat], [parent, child], storage);
        await restarted.load();
        restarted.activity.applySnapshot(
            {
                chatCompletions: true,
                chats: [{ ...parentChat, intermediateReply: reply }, childChat],
                runs: [parent, child],
            },
            restarted.projects,
            4
        );
        expect(activityOf(restarted).unread).toBe(false);
        restarted.dispose();
        notificationPreferences.setIntermediateReply(false);
    });
    it('waits for the shared completion generation before showing a parent as unread', async () => {
        const parent = run('generation-parent', 'succeeded', { finishedAt: 10 });
        const child = run('generation-child', 'running');
        const parentChat = chat('chat-generation-parent', parent.id);
        const root = rootWith([parentChat, chat('chat-generation-child', child.id, parentChat.id)], [parent, child]);
        await root.load();
        root.activity.chatCompletions = true;
        const ui = root.ui.forProject(projectId);
        ui.markChatCompletionSeen(parentChat, parent, true);
        expect(activityOf(root).unread).toBe(false);
        root.handleEvent(event({ type: 'run.upserted', run: { ...child, status: 'cancelled', finishedAt: 20 } }));
        expect(activityOf(root).unread).toBe(false);
        root.handleEvent(
            event({
                type: 'chat.upserted',
                chat: { ...parentChat, completion: { id: 'final', at: 0, runId: parent.id } },
            })
        );
        expect(activityOf(root).unread).toBe(true);
        root.activity.markSeen(projectId, parent.id, 0, 'stale');
        expect(activityOf(root).unread).toBe(true);
        root.activity.markSeen(projectId, parent.id, 0, 'final');
        expect(activityOf(root).unread).toBe(false);
        root.dispose();
    });

    it('does not announce a snapshot generation when the same event is replayed', async () => {
        const parent = run('snapshot-parent', 'succeeded', { finishedAt: 10 });
        const target = {
            ...chat('chat-snapshot-parent', parent.id),
            completion: { id: 'snapshot-id', at: 10, runId: parent.id },
        };
        const root = rootWith([target], [parent]);
        await root.load();
        root.activity.applySnapshot({ chatCompletions: true, chats: [target], runs: [parent] }, root.projects, 1);
        expect(root.activity.claimCompletion('snapshot-id')).toBe(false);
        expect(root.activity.claimCompletion('new-id')).toBe(true);
        expect(root.activity.claimCompletion('new-id')).toBe(false);
        root.dispose();
    });

    it('includes questions with their ancestors without counting them as working', async () => {
        const parent = run('attention-parent', 'succeeded');
        const question = run('attention-child', 'waiting_user', {
            parentRunId: parent.id,
            rootRunId: parent.id,
            chatId: undefined,
            role: 'executor',
            origin: 'native',
        });
        const root = rootWith([chat('chat-attention-parent', parent.id)], [parent, question]);
        await root.load();

        expect(activityOf(root)).toMatchObject({ working: false, attention: true });
        expect(
            activityOf(root).entries.map(entry => [entry.id, entry.context, entry.attention, entry.workingInside])
        ).toEqual([
            ['attention-parent', true, undefined, true],
            ['attention-child', undefined, true, false],
        ]);
        expect([root.activity.total, root.activity.attentionTotal]).toEqual([0, 1]);
        root.dispose();
    });

    it('keeps an unanswered question in attention after its notification was read', async () => {
        const question = run('waiting-question', 'waiting_user', { attentionSeq: 4 });
        const target = chat('question-chat', question.id);
        const root = rootWith([target], [question]);
        await root.load();
        root.projectUi(projectId).markChatCompletionSeen(target, question, true);
        expect(root.projectUi(projectId).hasSeenSystemNotification(`question:${target.id}`, `${question.id}:4`)).toBe(
            true
        );
        expect([
            activityOf(root).attention,
            root.activity.attentionTotal,
            root.activity.runs.get(question.id)?.status,
        ]).toEqual([true, 1, 'waiting_user']);
        root.dispose();
    });

    it('counts a thread that asks for the user apart from its working parent', async () => {
        const parent = run('thread-parent', 'running');
        const child = run('thread-question', 'running', { awaitingUser: true });
        const root = rootWith(
            [chat('chat-thread-parent', parent.id), chat('chat-thread-question', child.id, 'chat-thread-parent')],
            [parent, child]
        );
        await root.load();

        expect(activityOf(root).entries.map(entry => [entry.id, entry.attention])).toEqual([
            ['thread-parent', false],
            ['thread-question', true],
        ]);
        expect([root.activity.total, root.activity.attentionTotal]).toEqual([1, 1]);
        root.dispose();
    });

    it('keeps the chat provider or its run provider for active chats in an unopened space', async () => {
        const first = { ...chat('chat-provider-first', 'provider-first'), engine: 'claude' };
        const second = chat('chat-provider-second', 'provider-second');
        const root = rootWith([first, second], [run('provider-first', 'running'), run('provider-second', 'running')]);

        await root.load();
        expect(root.projectState(projectId)).toBeUndefined();
        expect(activityOf(root).entries.map(entry => [entry.chatId, entry.engine])).toEqual([
            ['chat-provider-first', 'claude'],
            ['chat-provider-second', 'codex'],
        ]);
        root.dispose();
    });

    it('accepts older snapshots without providers and updates the provider on later events', async () => {
        const active = run('provider-event', 'running');
        const target = chat('chat-provider-event', active.id);
        const data = createFixtureData();
        data.chats = [target];
        data.runs = [active];
        const base = new FixtureTransport({ data });
        const root = new RootStore(
            overrideTransport(base, {
                getRootSnapshot: async () => {
                    const snapshot = await base.getRootSnapshot();
                    for (const chat of snapshot.activity!.chats) delete chat.engine;
                    for (const run of snapshot.activity!.runs) delete run.engine;
                    return snapshot;
                },
            }),
            { storage: memoryStorage() }
        );

        await root.load();
        expect(activityOf(root).entries[0].engine).toBeUndefined();
        root.handleEvent(event({ type: 'run.upserted', run: active }));
        expect(activityOf(root).entries[0].engine).toBe('codex');
        root.handleEvent(event({ type: 'chat.upserted', chat: { ...target, engine: 'custom-agent' } }));
        expect(activityOf(root).entries[0].engine).toBe('custom-agent');
        root.dispose();
    });

    it('uses a loaded space provider with older snapshots without opening the space for activity', async () => {
        const active = run('loaded-provider', 'running');
        const target = chat('chat-loaded-provider', active.id);
        const data = createFixtureData();
        data.chats = [target];
        data.runs = [active];
        const base = new FixtureTransport({ data });
        const root = new RootStore(
            overrideTransport(base, {
                getRootSnapshot: async () => {
                    const snapshot = await base.getRootSnapshot();
                    for (const chat of snapshot.activity!.chats) delete chat.engine;
                    for (const run of snapshot.activity!.runs) delete run.engine;
                    return snapshot;
                },
            }),
            { storage: memoryStorage() }
        );

        await root.load();
        const engines: (string | undefined)[] = [];
        const stop = autorun(() => engines.push(activityOf(root).entries[0].engine));
        expect(root.projectState(projectId)).toBeUndefined();
        root.prepareProject(projectId);
        await vi.waitFor(() => expect(activityOf(root).entries[0].engine).toBe('codex'));
        expect(engines).toContain('codex');
        root.handleEvent(event({ type: 'chat.upserted', chat: { ...target, engine: 'claude' } }));
        expect(activityOf(root).entries[0].engine).toBe('claude');
        stop();
        root.dispose();
    });

    it('counts a waiting parent and two working children while another chat has an unread completion', async () => {
        const parent = run('parent', 'waiting_background');
        const first = run('first', 'running', {
            parentRunId: parent.id,
            rootRunId: parent.id,
            chatId: undefined,
            role: 'executor',
            origin: 'native',
        });
        const second = run('second', 'running', {
            parentRunId: parent.id,
            rootRunId: parent.id,
            chatId: undefined,
            role: 'executor',
            origin: 'native',
        });
        const finished = run('finished', 'succeeded', { finishedAt: 10 });
        const root = rootWith(
            [chat('chat-parent', parent.id), chat('chat-finished', finished.id)],
            [parent, first, second, finished]
        );
        await root.load();
        expect(root.projectState(projectId)).toBeUndefined();
        expect(activityOf(root)).toMatchObject({ working: true, unread: true });
        expect(activityOf(root).entries.map(entry => [entry.id, entry.kind])).toEqual([
            ['parent', 'chat'],
            ['first', 'subagent'],
            ['second', 'subagent'],
            ['finished', 'chat'],
        ]);
        expect(root.activity.total).toBe(3);
        expect(root.activity.unreadTotal).toBe(1);
        root.activity.markSeen(projectId, finished.id, 10);
        expect([activityOf(root).unread, root.activity.total, root.activity.unreadTotal]).toEqual([false, 3, 0]);
        root.handleEvent(event({ type: 'run.upserted', run: { ...finished, finishedAt: 20 } }));
        root.activity.markSeen(projectId, finished.id, 10);
        expect([activityOf(root).unread, root.activity.unreadTotal]).toEqual([true, 1]);
        root.dispose();
    });
    it('places active descendants under inactive ancestors without counting completed threads as unread', async () => {
        const parent = run('hier-parent', 'failed');
        const child = run('hier-child', 'running');
        const done = run('hier-done', 'succeeded', { finishedAt: 10 });
        const middle = run('hier-middle', 'blocked', {
            rootRunId: child.id,
            parentRunId: child.id,
            chatId: undefined,
            role: 'executor',
        });
        const worker = run('hier-worker', 'running', {
            rootRunId: child.id,
            parentRunId: middle.id,
            chatId: undefined,
            role: 'executor',
        });
        const root = rootWith(
            [
                chat('chat-hier-parent', parent.id),
                chat('chat-hier-child', child.id, 'chat-hier-parent'),
                chat('chat-hier-done', done.id, 'chat-hier-parent'),
            ],
            [parent, child, done, middle, worker]
        );
        await root.load();
        expect(activityOf(root).entries.map(entry => [entry.id, entry.depth, !!entry.context, !!entry.unread])).toEqual(
            [
                ['hier-parent', 0, true, false],
                ['hier-child', 1, false, false],
                ['hier-middle', 2, true, false],
                ['hier-worker', 3, false, false],
            ]
        );
        expect([root.activity.total, root.activity.unreadTotal, root.projectState(projectId)]).toEqual([
            2,
            0,
            undefined,
        ]);
        expect(activityOf(root).unread).toBe(false);
        root.handleEvent(event({ type: 'run.upserted', run: { ...middle, status: 'succeeded', finishedAt: 11 } }));
        expect(activityOf(root).entries.find(entry => entry.id === worker.id)?.depth).toBe(2);
        root.activity.markSeen(projectId, done.id, 10);
        expect(activityOf(root).unread).toBe(false);
        root.dispose();
    });

    it('keeps a cyclic chat hierarchy finite and retains its active entries', async () => {
        const first = run('cycle-first', 'running');
        const second = run('cycle-second', 'running');
        const root = rootWith(
            [
                chat('chat-cycle-first', first.id, 'chat-cycle-second'),
                chat('chat-cycle-second', second.id, 'chat-cycle-first'),
            ],
            [first, second]
        );
        await root.load();
        expect(activityOf(root).entries.map(entry => entry.id)).toEqual(['cycle-first', 'cycle-second']);
        expect(root.activity.total).toBe(2);
        root.dispose();
    });

    it('updates an unopened space when a draft or attachment hides and restores its chat completion', async () => {
        const finished = run('draft-finished', 'succeeded', { finishedAt: 10 });
        const target = chat('chat-draft-finished', finished.id);
        const root = rootWith([target], [finished]);
        await root.load();
        const seen: boolean[] = [];
        const stop = autorun(() => seen.push(activityOf(root).unread));
        saveDraft(target.id, plainTextToDoc('Unsent'));
        dropDraft(target.id);
        setFiles(target.id, [
            { key: 'attachment', name: 'note.txt', mediaType: 'text/plain', size: 1, status: 'ready' },
        ]);
        setFiles(target.id, []);
        expect(seen).toEqual([true, false, true, false, true]);
        stop();
        root.dispose();
    });
    it('does not show a completion under a still active thread', async () => {
        const finished = run('thread-parent', 'succeeded', { finishedAt: 10 });
        const child = run('thread-child', 'running');
        const root = rootWith(
            [chat('chat-thread-parent', finished.id), chat('chat-thread-child', child.id, 'chat-thread-parent')],
            [finished, child]
        );
        await root.load();
        expect(activityOf(root)).toMatchObject({ unread: false, working: true });
        root.dispose();
    });
    it('follows an archived intermediate thread to a restored working descendant', async () => {
        const finished = run('ancestor', 'succeeded', { finishedAt: 10 });
        const child = run('restored', 'running');
        const archived = { ...chat('archived-middle', 'archived-run', 'chat-ancestor'), archivedAt: 5 };
        const root = rootWith(
            [chat('chat-ancestor', finished.id), archived, chat('chat-restored', child.id, archived.id)],
            [finished, child]
        );
        await root.load();
        expect(activityOf(root)).toMatchObject({ unread: false, working: true });
        root.dispose();
    });
    it('tracks updates and deletion from spaces that have never been selected', async () => {
        const parent = run('event-parent', 'running');
        const target = chat('chat-event-parent', parent.id);
        const root = rootWith([], []);
        await root.load();
        root.handleEvent(event({ type: 'chat.upserted', chat: target }));
        root.handleEvent(event({ type: 'run.upserted', run: parent }));
        expect(activityOf(root).working).toBe(true);
        root.handleEvent(event({ type: 'chat.deleted', chatId: target.id, runIds: [parent.id] }));
        expect(activityOf(root)).toMatchObject({ working: false, unread: false, entries: [] });
        expect(root.projectState(projectId)).toBeUndefined();
        root.dispose();
    });
    it('reports unavailable during disconnection and when an older daemon lacks the activity snapshot', async () => {
        const root = rootWith([], []);
        await root.load();
        expect(root.activity.status).toBe('ready');
        root.handleFeedStatus('reconnecting');
        expect(root.activity.status).toBe('unavailable');
        root.handleFeedStatus('connected');
        await vi.waitFor(() => expect(root.activity.status).toBe('ready'));
        root.dispose();
        const base = new FixtureTransport();
        const old = new RootStore(
            overrideTransport(base, {
                getRootSnapshot: async () => {
                    const { activity: _activity, ...snapshot } = await base.getRootSnapshot();
                    return snapshot;
                },
            }),
            { storage: memoryStorage() }
        );
        await old.load();
        expect(old.activity.status).toBe('unavailable');
        old.dispose();
    });
    it('reconciles reconnect events around the snapshot cursor', async () => {
        const parent = run('reconnect-parent', 'running');
        const target = chat('chat-reconnect-parent', parent.id);
        const data = createFixtureData();
        data.chats = [target];
        data.runs = [parent];
        const base = new FixtureTransport({ data });
        let resolveSnapshot: ((value: Awaited<ReturnType<typeof base.getRootSnapshot>>) => void) | undefined;
        let reads = 0;
        const root = new RootStore(
            overrideTransport(base, {
                getRootSnapshot: async () => {
                    const snapshot = await base.getRootSnapshot();
                    if (++reads === 1) return snapshot;
                    return new Promise(resolve => {
                        resolveSnapshot = resolve;
                    });
                },
            }),
            { storage: memoryStorage() }
        );
        await root.load();
        const snapshot = await base.getRootSnapshot();
        snapshot.cursor = 10;
        root.handleFeedStatus('reconnecting');
        root.handleFeedStatus('connected');
        expect(activityOf(root).working).toBe(true);
        root.handleEvent({
            cursor: 20,
            at: 20,
            projectId,
            data: { type: 'run.upserted', run: { ...parent, status: 'succeeded', finishedAt: 20 } },
        });
        await vi.waitFor(() => expect(resolveSnapshot).toBeDefined());
        resolveSnapshot!(snapshot);
        await vi.waitFor(() => expect(activityOf(root)).toMatchObject({ working: false, unread: true }));
        root.handleEvent({ cursor: 9, at: 9, projectId, data: { type: 'run.upserted', run: parent } });
        expect(activityOf(root).working).toBe(false);
        root.dispose();
    });
    it('delivers events newer than the reconnect snapshot once to the notification handler', async () => {
        const parent = run('notification-parent', 'running');
        const data = createFixtureData();
        data.chats = [chat('chat-notification-parent', parent.id)];
        data.runs = [parent];
        const base = new FixtureTransport({ data });
        let resolveSnapshot: ((value: Awaited<ReturnType<typeof base.getRootSnapshot>>) => void) | undefined;
        let reads = 0;
        const activityEvent = vi.fn();
        const root = new RootStore(
            overrideTransport(base, {
                getRootSnapshot: async () => {
                    const snapshot = await base.getRootSnapshot();
                    if (++reads === 1) return snapshot;
                    return new Promise(resolve => {
                        resolveSnapshot = resolve;
                    });
                },
            }),
            { storage: memoryStorage(), activityEvent }
        );
        await root.load();
        const snapshot = await base.getRootSnapshot();
        const cursor = root.activity.cursor;
        snapshot.cursor = cursor + 20;
        root.handleFeedStatus('reconnecting');
        root.handleFeedStatus('connected');
        const fresh = {
            cursor: cursor + 30,
            at: 30,
            projectId,
            data: {
                type: 'chat.upserted' as const,
                chat: {
                    ...chat('chat-notification-parent', parent.id),
                    completion: { id: 'generation-1', at: 20, runId: parent.id },
                },
            },
        };
        root.handleEvent({ ...fresh, cursor: cursor + 10 });
        root.handleEvent(fresh);
        expect(activityEvent).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(resolveSnapshot).toBeDefined());
        resolveSnapshot!(snapshot);
        await vi.waitFor(() => expect(activityEvent).toHaveBeenCalled());
        root.handleEvent(fresh);
        expect(activityEvent).toHaveBeenCalledTimes(1);
        expect(activityEvent).toHaveBeenCalledWith(fresh, root, 'local');
        root.dispose();
    });
    it('retries activity after a second disconnect interrupts the first refresh', async () => {
        const parent = run('retry-parent', 'running');
        const data = createFixtureData();
        data.chats = [chat('chat-retry-parent', parent.id)];
        data.runs = [parent];
        const base = new FixtureTransport({ data });
        let firstRefresh: ((value: Awaited<ReturnType<typeof base.getRootSnapshot>>) => void) | undefined;
        let reads = 0;
        const root = new RootStore(
            overrideTransport(base, {
                getRootSnapshot: async () => {
                    const snapshot = await base.getRootSnapshot();
                    if (++reads === 2)
                        return new Promise(resolve => {
                            firstRefresh = resolve;
                        });
                    if (reads === 3) {
                        snapshot.cursor = 10;
                        snapshot.activity!.runs = [{ ...parent, status: 'succeeded', finishedAt: 10 }];
                    }
                    return snapshot;
                },
            }),
            { storage: memoryStorage() }
        );
        await root.load();
        const stale = await base.getRootSnapshot();
        root.handleFeedStatus('reconnecting');
        root.handleFeedStatus('connected');
        await vi.waitFor(() => expect(firstRefresh).toBeDefined());
        root.handleFeedStatus('reconnecting');
        root.handleFeedStatus('connected');
        root.handleEvent({ cursor: 10, at: 10, projectId, data: { type: 'notice', level: 'info', text: 'Caught up' } });
        await vi.waitFor(() => expect(root.activity.total).toBe(0));
        firstRefresh!(stale);
        await Promise.resolve();
        expect(root.activity.total).toBe(0);
        root.dispose();
    });
    it('shows the activity of a new Space once the feed has brought the Space', async () => {
        const data = createFixtureData();
        data.chats = [];
        data.runs = [];
        const base = new FixtureTransport({ data });
        let reads = 0;
        const project = { ...data.projects[0], id: 'new-space', name: 'New Space', personal: false };
        const active = { ...run('new-run', 'running'), projectId: project.id, chatId: 'new-chat' };
        const target = { ...chat('new-chat', active.id), projectId: project.id };
        const root = new RootStore(
            overrideTransport(base, {
                getRootSnapshot: async () => {
                    const snapshot = await base.getRootSnapshot();
                    if (++reads > 1) {
                        snapshot.cursor = 999_000_010;
                        snapshot.projects.push(project);
                        snapshot.activity = { chats: [target], runs: [active] };
                    }
                    return snapshot;
                },
            }),
            { storage: memoryStorage() }
        );
        await root.load();
        root.handleFeedStatus('reconnecting');
        root.handleFeedStatus('connected');
        await vi.waitFor(() => expect(reads).toBe(2));
        await Promise.resolve();
        expect(root.activity.total).toBe(0);
        root.handleEvent({
            cursor: 999_000_009,
            at: 9,
            projectId: project.id,
            data: { type: 'project.upserted', project, statuses: [] },
        });
        root.handleEvent({
            cursor: 999_000_010,
            at: 10,
            projectId: project.id,
            data: { type: 'run.upserted', run: active },
        });
        expect([
            root.activity.status,
            root.activity.total,
            root.projects.find(item => item.id === project.id)?.name,
        ]).toEqual(['ready', 1, 'New Space']);
        root.dispose();
    });
    it('shows nothing of a removed Space before the feed has removed it', async () => {
        const active = run('removed-run', 'running');
        const data = createFixtureData();
        data.chats = [chat('chat-removed-run', active.id)];
        data.runs = [active];
        const base = new FixtureTransport({ data });
        let reads = 0;
        const root = new RootStore(
            overrideTransport(base, {
                getRootSnapshot: async () => {
                    const snapshot = await base.getRootSnapshot();
                    if (++reads > 1) {
                        snapshot.cursor = 999_000_010;
                        snapshot.projects = snapshot.projects.filter(project => project.id !== projectId);
                        snapshot.activity = { chats: [], runs: [] };
                    }
                    return snapshot;
                },
            }),
            { storage: memoryStorage() }
        );
        await root.load();
        expect(root.activity.total).toBe(1);
        root.handleFeedStatus('reconnecting');
        root.handleFeedStatus('connected');
        await vi.waitFor(() => expect(reads).toBe(2));
        await vi.waitFor(() => expect(root.activity.total).toBe(0));
        root.handleEvent({ cursor: 999_000_010, at: 10, projectId, data: { type: 'project.deleted' } });
        expect([
            root.activity.status,
            root.activity.total,
            root.projects.some(project => project.id === projectId),
        ]).toEqual(['ready', 0, false]);
        root.dispose();
    });
    it('opens an agent in its space and leaves settings', async () => {
        const parent = run('open-parent', 'running');
        const child = run('open-child', 'running', {
            parentRunId: parent.id,
            rootRunId: parent.id,
            chatId: undefined,
            role: 'executor',
            origin: 'native',
        });
        const target = chat('chat-open-parent', parent.id);
        const root = rootWith([target], [parent, child]);
        await root.load();
        expect(root.selectedProjectId).toBe(FIXTURE_PROJECT_ID);
        root.ui.openSettings();
        root.activity.open(projectId, target.id, child.id);
        expect([
            root.selectedProjectId,
            root.ui.settingsOpen,
            root.ui.forProject(projectId).chatId,
            root.ui.forProject(projectId).runId,
        ]).toEqual([projectId, false, target.id, child.id]);
        root.dispose();
    });

    it('syncs completion and intermediate-reply read state across two clients via the daemon', async () => {
        notificationPreferences.setIntermediateReply(true);
        notificationPreferences.setScope('chats');
        try {
            const doneRun = run('sync-done', 'succeeded', { finishedAt: 200 });
            const replyRun = run('sync-reply', 'waiting_background');
            const childRun = run('sync-child', 'running');
            const doneChat: Chat = {
                ...chat('chat-sync-done', doneRun.id),
                completion: { id: 'gen-done-1', at: 200, runId: doneRun.id },
            };
            const replyChat: Chat = {
                ...chat('chat-sync-reply', replyRun.id),
                intermediateReply: { id: 'gen-reply-1', at: 210, runId: replyRun.id },
            };
            const childChat = chat('chat-sync-child', childRun.id, replyChat.id);
            const data = createFixtureData();
            data.chats = [doneChat, replyChat, childChat];
            data.runs = [doneRun, replyRun, childRun];

            const sharedTransport = new FixtureTransport({
                data,
                chatCompletions: true,
                readStates: { [projectId]: { since: 100, seen: {} } },
            });
            const desktop = new RootStore(sharedTransport, { storage: memoryStorage() });
            const web = new RootStore(overrideTransport(sharedTransport, { isLocal: false }), {
                storage: memoryStorage(),
            });
            await desktop.load();
            await web.load();

            expect([activityOf(desktop).unread, activityOf(web).unread]).toEqual([true, true]);

            desktop.activity.markSeen(projectId, doneRun.id, 200, 'gen-done-1');
            await vi.waitFor(() =>
                expect(web.ui.forProject(projectId).hasUnreadChatCompletion(doneChat, doneRun, true)).toBe(false)
            );
            expect(activityOf(web).unread).toBe(true);

            web.activity.markSeen(projectId, replyRun.id, 210, 'gen-reply-1');
            await vi.waitFor(() =>
                expect([activityOf(desktop).unread, activityOf(web).unread]).toEqual([false, false])
            );

            desktop.dispose();
            web.dispose();
        } finally {
            notificationPreferences.setIntermediateReply(false);
        }
    });

    it('hydrates and syncs read state for an enrolled peer in cloudOnly mode and reports per-daemon chatCompletions', async () => {
        const peerProjectId = 'prj_remote_sync';
        const peerRun = run('peer-done', 'succeeded', { finishedAt: 500, projectId: peerProjectId });
        const peerChat: Chat = {
            ...chat('chat-peer-done', peerRun.id),
            projectId: peerProjectId,
            completion: { id: 'gen-peer-1', at: 500, runId: peerRun.id },
        };
        const peerData = createFixtureData();
        peerData.projects = [{ ...peerData.projects[0]!, id: peerProjectId, name: 'Remote Space', personal: false }];
        peerData.chats = [peerChat];
        peerData.runs = [peerRun];

        const peerBase = new FixtureTransport({
            data: peerData,
            chatCompletions: true,
            readStates: { [peerProjectId]: { since: 100, seen: {} } },
        });
        const updateSpy = vi.spyOn(peerBase, 'updateChatReadState');
        const peerTransport = overrideTransport(peerBase, {
            isLocal: false,
            getRootSnapshot: async () => ({
                ...(await peerBase.getRootSnapshot()),
                spaceLinks: [{ projectId: peerProjectId, backendId: 'b1', spaceId: 's1' }],
            }),
        });

        const legacyData = createFixtureData();
        legacyData.projects = [{ ...legacyData.projects[0]!, id: 'prj_legacy', name: 'Legacy', personal: false }];
        legacyData.chats = [];
        legacyData.runs = [];
        const legacyTransport = overrideTransport(new FixtureTransport({ data: legacyData }), { isLocal: false });

        const root = new RootStore(createUnavailableTransport('cloud only', false), {
            cloudOnly: true,
            storage: memoryStorage(),
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'https://cloud.clowdy.app',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: ({ daemonId }) => (daemonId.endsWith(':m1') ? peerTransport : legacyTransport),
        });

        await root.load();
        const peer = await root.openEnrolledDaemon({ connectionId: 'c1', machineId: 'm1', backendId: 'b1' });
        const legacyPeer = await root.openEnrolledDaemon({ connectionId: 'c1', machineId: 'm2', backendId: 'b1' });

        expect([
            root.activity.chatCompletionsForDaemon(peer.daemonId),
            root.activity.chatCompletionsForDaemon(legacyPeer.daemonId),
            root.activity.readSyncSupportedForDaemon(peer.daemonId),
            root.activity.readSyncSupportedForDaemon(legacyPeer.daemonId),
        ]).toEqual([true, false, true, false]);

        expect(root.projectUi(peerProjectId).hasUnreadChatCompletion(peerChat, peerRun, true)).toBe(true);
        root.projectUi(peerProjectId).markChatCompletionSeen(peerChat, peerRun, true);
        await vi.waitFor(() =>
            expect(updateSpy).toHaveBeenCalledWith(peerProjectId, { seen: { [peerChat.id]: 'gen-peer-1' } })
        );
        expect(root.projectUi(peerProjectId).hasUnreadChatCompletion(peerChat, peerRun, true)).toBe(false);

        root.dispose();
    });

    it.each(['failure', 'question'] as const)(
        'sends a %s read only to the device that takes it, and by itself',
        async kind => {
            const peerOf = (id: string, failureReads: boolean) => {
                const projectId = `prj_${id}`;
                const failed = run(`request-${id}`, kind === 'failure' ? 'failed' : 'waiting_user', {
                    finishedAt: 5,
                    attentionSeq: 5,
                    projectId,
                });
                const target: Chat = { ...chat(`chat-${id}`, failed.id), projectId };
                const data = createFixtureData();
                data.projects = [{ ...data.projects[0]!, id: projectId, name: id, personal: false }];
                data.chats = [target];
                data.runs = [failed];
                const base = new FixtureTransport({
                    data,
                    chatCompletions: true,
                    readStates: { [projectId]: { since: 100, seen: {} } },
                });
                const update = vi.spyOn(base, 'updateChatReadState');
                const transport = overrideTransport(base, {
                    isLocal: false,
                    getRootSnapshot: async () => {
                        const snapshot = await base.getRootSnapshot();
                        if (kind === 'failure') {
                            if (!failureReads) delete snapshot.activity!.failureReads;
                        } else snapshot.activity!.questionReads = failureReads ? true : undefined;
                        return { ...snapshot, spaceLinks: [{ projectId, backendId: 'b1', spaceId: `s-${id}` }] };
                    },
                });
                return { projectId, failed, target, update, transport };
            };
            const current = peerOf('m1', true);
            const older = peerOf('m2', false);
            const root = new RootStore(createUnavailableTransport('cloud only', false), {
                cloudOnly: true,
                storage: memoryStorage(),
                ensureWorkspace: async ({ connectionId, machineId }) => ({
                    daemonId: `enrolled:${connectionId}:${machineId}`,
                    url: 'https://cloud.clowdy.app',
                    token: 'tok',
                    status: 'connected',
                }),
                createEnrolledTransport: ({ daemonId }) => (daemonId.endsWith(':m1') ? current : older).transport,
            });
            await root.load();
            const first = await root.openEnrolledDaemon({ connectionId: 'c1', machineId: 'm1', backendId: 'b1' });
            const second = await root.openEnrolledDaemon({ connectionId: 'c1', machineId: 'm2', backendId: 'b1' });
            expect(
                [first, second].map(({ daemonId }) =>
                    kind === 'failure'
                        ? root.activity.failureReadsForDaemon(daemonId)
                        : root.activity.questionReadsForDaemon(daemonId)
                )
            ).toEqual([true, false]);

            current.update.mockClear();
            older.update.mockClear();
            // A server between them that is older refuses the key.
            current.update.mockRejectedValueOnce(new TransportError('Invalid', 400));
            const see = ({ projectId, target, failed }: typeof current, completion?: string) =>
                root
                    .projectUi(projectId)
                    .markChatCompletionSeen(
                        { ...target, ...(completion && { completion: { id: completion, at: 200, runId: failed.id } }) },
                        failed,
                        true
                    );
            see(current);
            await vi.waitFor(() => expect(current.update).toHaveBeenCalledTimes(1));
            await new Promise(resolve => setTimeout(resolve));
            see(current, 'gen-1');
            see(older, 'gen-1');
            await vi.waitFor(() => expect(current.update).toHaveBeenCalledTimes(3));
            const failure = { seen: { [`${kind}:${current.target.id}`]: `${current.failed.id}:5` } };
            expect(current.update.mock.calls.map(([, update]) => update)).toEqual([
                failure,
                { seen: { [current.target.id]: 'gen-1' } },
                failure,
            ]);
            expect(older.update.mock.calls.map(([, update]) => update)).toEqual([
                { seen: { [older.target.id]: 'gen-1' } },
            ]);
            root.dispose();
        }
    );

    it('keeps local read state working on older daemons and retries failed read pushes after reconnect', async () => {
        const doneRun = run('retry-read', 'succeeded', { finishedAt: 200 });
        const target: Chat = {
            ...chat('chat-retry-read', doneRun.id),
            completion: { id: 'gen-retry-1', at: 200, runId: doneRun.id },
        };
        const data = createFixtureData();
        data.chats = [target];
        data.runs = [doneRun];

        // Older daemon without `readStates`: marking seen never calls `updateChatReadState`.
        const legacyBase = new FixtureTransport({ data, chatCompletions: true });
        const legacySpy = vi.spyOn(legacyBase, 'updateChatReadState');
        const legacyRoot = new RootStore(legacyBase, { storage: memoryStorage() });
        await legacyRoot.load();
        legacyRoot.activity.markSeen(projectId, doneRun.id, 200, 'gen-retry-1');
        expect([activityOf(legacyRoot).unread, legacySpy.mock.calls.length]).toEqual([false, 0]);
        legacyRoot.dispose();

        // Sync-capable daemon where the first push fails transiently: local UI clears immediately, ignores stale remote state while queued, and reconnect retries.
        const syncBase = new FixtureTransport({
            data,
            chatCompletions: true,
            readStates: { [projectId]: { since: 100, seen: { [target.id]: 'gen-retry-0' } } },
        });
        let failOnce = false;
        const seenCalls: Array<[string, unknown]> = [];
        const flakyTransport = overrideTransport(syncBase, {
            updateChatReadState: async (id, update) => {
                if (id === projectId && update.seen) {
                    seenCalls.push([id, update]);
                    if (failOnce) {
                        failOnce = false;
                        throw new TransportError('Offline', 503);
                    }
                }
                return syncBase.updateChatReadState(id, update);
            },
        });
        const root = new RootStore(flakyTransport, { storage: memoryStorage() });
        await root.load();
        await vi.waitFor(() => expect(root.ui.forProject(projectId).hasMigratedReadState(projectId)).toBe(true));
        expect(activityOf(root).unread).toBe(true);

        failOnce = true;
        root.activity.markSeen(projectId, doneRun.id, 200, 'gen-retry-1');
        expect(activityOf(root).unread).toBe(false);
        await vi.waitFor(() => expect(seenCalls).toHaveLength(1));

        // Stale remote read state arriving before reconnect retry must not revert the queued mark to unread.
        root.handleEvent({
            cursor: 99,
            projectId,
            at: 210,
            data: { type: 'chatRead.upserted', readState: { since: 100, seen: { [target.id]: 'gen-retry-0' } } },
        });
        expect(activityOf(root).unread).toBe(false);

        // Reconnect triggers snapshot reconciliation, which keeps the chat read and pushes the queued mark to the daemon.
        root.handleFeedStatus('reconnecting');
        root.handleFeedStatus('connected');
        expect(activityOf(root).unread).toBe(false);
        await vi.waitFor(() => expect(seenCalls).toHaveLength(2));
        expect(seenCalls[1]).toEqual([projectId, { seen: { [target.id]: 'gen-retry-1' } }]);
        root.dispose();
    });

    it('hides paused peer activity and resumes its objects, read state, and feed cursor', async () => {
        const root = rootWith([], []);
        await root.load();
        const daemonId = 'enrolled:c1:m1';
        const active = run('paused-peer', 'succeeded', { finishedAt: 500 });
        const target: Chat = {
            ...chat('chat-paused-peer', active.id),
            completion: { id: 'paused-generation', at: 500, runId: active.id },
        };
        root.activity.applySnapshot(
            {
                chats: [target],
                runs: [active],
                chatCompletions: true,
                readStates: { [projectId]: { since: 100, seen: {} } },
                drafts: [{ key: 'paused-draft', projectId, chatId: target.id, updatedAt: 5 }],
                newDrafts: [{ id: 'paused-new', projectId, title: 'Draft', hasContent: true, updatedAt: 6 }],
            },
            root.projects,
            10,
            daemonId
        );
        const saved = {
            chat: root.activity.chats.get(target.id),
            run: root.activity.runs.get(active.id),
            composer: root.activity.remoteComposerDrafts.get('paused-draft'),
            draft: root.activity.remoteNewChatDrafts.get('paused-new'),
        };
        root.activity.pausePeer(daemonId);
        root.activity.pausePeer(daemonId);
        expect([
            root.activity.chats.has(target.id),
            root.activity.runs.has(active.id),
            root.activity.remoteComposerDrafts.has('paused-draft'),
            root.activity.remoteNewChatDrafts.has('paused-new'),
            root.activity.peerAcceptsEvent(daemonId, 11),
        ]).toEqual([false, false, false, false, false]);
        root.activity.recordPeerReadState(daemonId, projectId, {
            since: 100,
            seen: { [target.id]: 'paused-generation' },
        });

        expect(root.activity.resumePeer(daemonId)).toBe(true);
        root.activity.rehydratePeerReadStates();
        expect(root.activity.chats.get(target.id)).toBe(saved.chat);
        expect(root.activity.runs.get(active.id)).toBe(saved.run);
        expect(root.activity.remoteComposerDrafts.get('paused-draft')).toBe(saved.composer);
        expect(root.activity.remoteNewChatDrafts.get('paused-new')).toBe(saved.draft);
        expect([
            root.activity.peerAcceptsEvent(daemonId, 10),
            root.activity.peerAcceptsEvent(daemonId, 11),
            root.projectUi(projectId).hasUnreadChatCompletion(target, active, true),
            root.activity.resumePeer(daemonId),
        ]).toEqual([false, true, false, false]);
        root.dispose();
    });

    it('cannot restore revoked peer activity from a paused view', async () => {
        const root = rootWith([], []);
        await root.load();
        const daemonId = 'enrolled:revoked:peer';
        const active = run('revoked-peer', 'running');
        const target = chat('chat-revoked-peer', active.id);
        root.activity.applySnapshot({ chats: [target], runs: [active] }, root.projects, 10, daemonId);
        root.activity.pausePeer(daemonId);
        root.activity.dropPeer(daemonId);

        expect([
            root.activity.resumePeer(daemonId),
            root.activity.chats.has(target.id),
            root.activity.runs.has(active.id),
            root.activity.peerAcceptsEvent(daemonId, 11),
        ]).toEqual([false, false, false, false]);
        root.dispose();
    });

    it('does not restore drafts deleted while peer activity is paused', async () => {
        const root = rootWith([], []);
        await root.load();
        const daemonId = 'enrolled:drafts:peer';
        root.activity.applySnapshot(
            {
                chats: [],
                runs: [],
                drafts: [{ key: 'removed-composer', projectId, chatId: 'c1', updatedAt: 5 }],
                newDrafts: [{ id: 'removed-new', projectId, title: 'Draft', hasContent: true, updatedAt: 6 }],
            },
            root.projects,
            10,
            daemonId
        );
        root.activity.pausePeer(daemonId);
        root.activity.clearRemoteComposerDraft('removed-composer');
        root.activity.clearRemoteNewChatDraft('removed-new');
        root.activity.resumePeer(daemonId);

        expect([
            root.activity.remoteComposerDrafts.has('removed-composer'),
            root.activity.remoteNewChatDrafts.has('removed-new'),
        ]).toEqual([false, false]);
        root.dispose();
    });

    it('reflects remote composer, ask_user, and new-chat drafts in ActivityStore before ProjectSnapshot loads and updates live', async () => {
        const finished = run('remote-draft-run', 'succeeded', { finishedAt: 10 });
        const target = chat('chat-remote-draft', finished.id);
        const questionChat = chat('chat-question-draft', 'q-run');
        const data = createFixtureData();
        data.chats = [target, questionChat];
        data.runs = [finished];

        const sharedTransport = new FixtureTransport({
            data,
            draftSync: true,
            composerDrafts: [
                {
                    key: `question:${questionChat.id}:q1`,
                    projectId,
                    chatId: questionChat.id,
                    doc: plainTextToDoc('Pending answer') as import('@clowdy/protocol').SyncedComposerDoc,
                    files: [],
                    revision: 1,
                    updatedAt: 50,
                },
            ],
            newChatDrafts: [
                {
                    id: 'remote-new-1',
                    projectId,
                    folderId: null,
                    workspace: null,
                    doc: plainTextToDoc('Draft from Desktop') as import('@clowdy/protocol').SyncedComposerDoc,
                    files: [],
                    attachments: [],
                    revision: 1,
                    updatedAt: 60,
                },
            ],
        });

        const web = new RootStore(overrideTransport(sharedTransport, { isLocal: false }), {
            storage: memoryStorage(),
        });
        await web.load();

        // Space is not opened yet, but ActivityStore reflects the unread chat, the remote ask_user draft, and the remote new-chat draft.
        expect(web.projectState(projectId)).toBeUndefined();
        expect(activityOf(web).unread).toBe(true);
        expect(activityOf(web).entries.map(e => [e.chatId, e.newDraftId, e.title, e.draft])).toEqual([
            [target.id, undefined, target.title, undefined],
            [questionChat.id, undefined, questionChat.title, true],
            ['', 'remote-new-1', 'Draft from Desktop', true],
        ]);
        expect(web.activity.draftTotal).toBe(2);

        // Live composerDraft.upserted from another client shows up immediately and suppresses unread.
        await sharedTransport.upsertComposerDraft(projectId, target.id, {
            chatId: target.id,
            doc: plainTextToDoc('Typing on desktop') as import('@clowdy/protocol').SyncedComposerDoc,
            files: [],
        });
        await vi.waitFor(() => expect(web.activity.draftTotal).toBe(3));
        expect(activityOf(web).unread).toBe(false);

        // Live delete clears the draft and restores unread.
        await sharedTransport.deleteComposerDraft(projectId, target.id);
        await sharedTransport.deleteNewChatDraft(projectId, 'remote-new-1');
        await vi.waitFor(() => expect(web.activity.draftTotal).toBe(1));
        expect(activityOf(web).unread).toBe(true);

        // Opening the space hydrates the remote ask_user draft into ProjectState / local store.
        web.selectProject(projectId, { instant: true });
        await vi.waitFor(() => expect(web.projectState(projectId)?.status).toBe('ready'));
        expect(web.activity.draftTotal).toBe(1);

        // Clean up singleton question draft for subsequent tests.
        dropDraft(`question:${questionChat.id}:q1`);
        web.dispose();
    });

    it('syncs new-chat drafts across Desktop and Web via the daemon and stays local on older daemons', async () => {
        const data = createFixtureData();
        const sharedTransport = new FixtureTransport({ data, draftSync: true });
        const desktop = new RootStore(sharedTransport, { storage: memoryStorage() });
        const web = new RootStore(overrideTransport(sharedTransport, { isLocal: false }), {
            storage: memoryStorage(),
        });
        await desktop.load();
        await web.load();

        desktop.selectProject(projectId, { instant: true });
        web.selectProject(projectId, { instant: true });
        await vi.waitFor(() => expect(desktop.projectState(projectId)?.status).toBe('ready'));
        await vi.waitFor(() => expect(web.projectState(projectId)?.status).toBe('ready'));

        const created = desktop.ui
            .forProject(projectId)
            .newChatDrafts.createWithDoc(null, null, plainTextToDoc('Synced new chat'));
        await vi.waitFor(() =>
            expect(web.ui.forProject(projectId).newChatDrafts.get(created.id)?.doc).toEqual(
                plainTextToDoc('Synced new chat')
            )
        );

        desktop.ui.forProject(projectId).newChatDrafts.remove(created.id);
        await vi.waitFor(() => expect(web.ui.forProject(projectId).newChatDrafts.get(created.id)).toBeUndefined());

        desktop.dispose();
        web.dispose();

        // Older daemon without draft sync fields never calls draft endpoints.
        const legacyTransport = new FixtureTransport({ data });
        const upsertSpy = vi.spyOn(legacyTransport, 'upsertNewChatDraft');
        const legacyRoot = new RootStore(legacyTransport, { storage: memoryStorage() });
        await legacyRoot.load();
        legacyRoot.selectProject(projectId, { instant: true });
        await vi.waitFor(() => expect(legacyRoot.projectState(projectId)?.status).toBe('ready'));
        legacyRoot.ui.forProject(projectId).newChatDrafts.createWithDoc(null, null, plainTextToDoc('Local only'));
        expect(upsertSpy).not.toHaveBeenCalled();
        legacyRoot.dispose();
    });

    it('keeps space.working true while a chat has workPending after sub-threads finish', async () => {
        const parentRun = run('r-parent', 'succeeded');
        const parent = chat('c-parent', parentRun.id);
        const root = rootWith([{ ...parent, workPending: true }], [parentRun]);
        await root.load();

        expect(activityOf(root).working).toBe(true);

        root.handleEvent(event({ type: 'chat.upserted', chat: { ...parent, workPending: undefined } }));
        expect(activityOf(root).working).toBe(false);
        root.dispose();
    });

    it('opens a chat that arrives after a warm resume when the project is already ready', async () => {
        const existing = chat('c-existing', 'r-existing');
        const root = rootWith([existing], [run('r-existing', 'succeeded')]);
        await root.load();
        root.selectProject(projectId, { instant: true });
        await vi.waitFor(() => expect(root.projectState(projectId)?.status).toBe('ready'));

        root.ui.forProject(projectId).openChat(existing.id);
        root.ui.setChatListOpen(true);

        const arriving = chat('c-arriving', 'r-arriving');
        root.activity.open(projectId, arriving.id);
        expect(root.ui.forProject(projectId).chatId).toBe(existing.id);

        root.handleEvent(event({ type: 'chat.upserted', chat: arriving }));
        expect(root.ui.forProject(projectId).chatId).toBe(arriving.id);
        expect(root.ui.chatListOpen).toBe(false);
        root.dispose();
    });

    it('cancels a pending warm-resume open when the user selects another chat first', async () => {
        const existing = chat('c-existing', 'r-existing');
        const other = chat('c-other', 'r-other');
        const root = rootWith([existing, other], [run('r-existing', 'succeeded'), run('r-other', 'succeeded')]);
        await root.load();
        root.selectProject(projectId, { instant: true });
        await vi.waitFor(() => expect(root.projectState(projectId)?.status).toBe('ready'));

        root.ui.forProject(projectId).openChat(existing.id);
        const arriving = chat('c-arriving', 'r-arriving');
        root.activity.open(projectId, arriving.id);

        root.ui.forProject(projectId).openChat(other.id);
        root.handleEvent(event({ type: 'chat.upserted', chat: arriving }));
        expect(root.ui.forProject(projectId).chatId).toBe(other.id);
        root.dispose();
    });

    it('hides working, unread, and attention activity from a disconnected peer while another daemon stays connected', async () => {
        const peerTransport = (id: string, spaceId: string, projectName: string, extra = false) => {
            const pId = `prj_${id}`;
            const activeRun = run(`run-${id}`, 'running', { projectId: pId });
            const activeChat: Chat = { ...chat(`chat-${id}`, activeRun.id), projectId: pId };
            const doneRun = run(`run-done-${id}`, 'succeeded', { projectId: pId, finishedAt: 500 });
            const doneChat: Chat = {
                ...chat(`chat-done-${id}`, doneRun.id),
                projectId: pId,
                completion: { id: `gen-${id}`, at: 500, runId: doneRun.id },
            };
            const askRun = run(`run-ask-${id}`, 'waiting_user', { projectId: pId });
            const askChat: Chat = { ...chat(`chat-ask-${id}`, askRun.id), projectId: pId };
            const data = createFixtureData();
            data.projects = [{ ...data.projects[0]!, id: pId, name: projectName, personal: false }];
            data.chats = extra ? [activeChat, doneChat, askChat] : [activeChat];
            data.runs = extra ? [activeRun, doneRun, askRun] : [activeRun];
            const base = new FixtureTransport({
                data,
                ...(extra && { chatCompletions: true, readStates: { [pId]: { since: 100, seen: {} } } }),
            });
            const feeds: Array<(status: 'connected' | 'reconnecting' | 'resync') => void> = [];
            const transport = overrideTransport(base, {
                isLocal: false,
                getRootSnapshot: async () => ({
                    ...(await base.getRootSnapshot()),
                    spaceLinks: [{ projectId: pId, backendId: TEAM_BACKEND.backendId!, spaceId }],
                }),
                subscribe: (cursor, onEvent, onStatus) => {
                    feeds.push(onStatus);
                    return base.subscribe(cursor, onEvent, onStatus);
                },
            });
            return { projectId: pId, spaceId, transport, feeds };
        };

        const laptop = peerTransport('mac', 'spc_crypto', 'Crypto', true);
        const server = peerTransport('srv', 'spc_clowdy', 'clowdy');
        const backends = new Backends();
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces': ok([
                { id: 'spc_crypto', name: 'Crypto', teamId: 'team_1', createdAt: 1, folders: [] },
                { id: 'spc_clowdy', name: 'clowdy', teamId: 'team_1', createdAt: 2, folders: [] },
            ]),
            'GET /v1/organizations': ok([{ id: 'team_1', name: 'Personal', shortId: 'personal', personal: true }]),
            'GET /v1/invitations/mine': ok([]),
            'GET /v1/machines': ok([
                {
                    id: 'mac',
                    name: 'Macbook Pro',
                    platform: 'darwin',
                    ownerUserId: 'usr_1',
                    online: true,
                    createdAt: 1,
                    workspace: { access: 'owner' },
                },
                {
                    id: 'srv',
                    name: 'Server',
                    platform: 'linux',
                    ownerUserId: 'usr_1',
                    online: true,
                    createdAt: 2,
                    workspace: { access: 'owner' },
                },
            ]),
            'GET /v1/teams': ok([]),
        });
        await backends.start(bridge, undefined).loaded;
        await backends.refresh();

        const root = new RootStore(createUnavailableTransport('cloud only', false), {
            cloudOnly: true,
            backends,
            storage: memoryStorage(),
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'https://cloud.clowdy.app',
                token: 'tok',
                status: 'connected',
                backendTunnel: true,
            }),
            createEnrolledTransport: ({ daemonId }) =>
                daemonId.endsWith(':mac') ? laptop.transport : server.transport,
        });

        try {
            await root.load();
            await root.refreshSharedSpaces(true);
            const macPeer = await root.openEnrolledDaemon({
                connectionId: TEAM_BACKEND.id,
                machineId: 'mac',
                backendId: TEAM_BACKEND.backendId!,
            });
            const srvPeer = await root.openEnrolledDaemon({
                connectionId: TEAM_BACKEND.id,
                machineId: 'srv',
                backendId: TEAM_BACKEND.backendId!,
            });
            const cryptoUiId = root.uiProjectIdFor(laptop.projectId);
            const clowdyUiId = root.uiProjectIdFor(server.projectId);
            await vi.waitFor(() => expect(root.activity.status).toBe('ready'));

            expect(root.activity.spaces.find(space => space.projectId === cryptoUiId)).toMatchObject({
                working: true,
                unread: true,
                attention: true,
            });
            expect(root.activity.spaces.find(space => space.projectId === clowdyUiId)?.working).toBe(true);
            expect(root.hasWorkingChatsOnDevice(macPeer.daemonId)).toBe(true);

            // Laptop loses its feed while the server remains online: only the laptop's Space activity clears.
            laptop.feeds.at(-1)!('reconnecting');
            expect(root.activity.status).toBe('ready');
            expect(root.activity.spaces.find(space => space.projectId === cryptoUiId)).toMatchObject({
                working: false,
                unread: false,
                attention: false,
                entries: [],
            });
            expect(root.hasWorkingChatsOnDevice(macPeer.daemonId)).toBe(false);
            expect(root.activity.spaces.find(space => space.projectId === clowdyUiId)?.working).toBe(true);
            expect(root.hasWorkingChatsOnDevice(srvPeer.daemonId)).toBe(true);

            // Reconnecting the laptop's feed restores its Space activity.
            laptop.feeds.at(-1)!('connected');
            await vi.waitFor(() =>
                expect(root.activity.spaces.find(space => space.projectId === cryptoUiId)).toMatchObject({
                    working: true,
                    unread: true,
                    attention: true,
                })
            );
            expect(root.hasWorkingChatsOnDevice(macPeer.daemonId)).toBe(true);
        } finally {
            root.dispose();
        }
    });
});
