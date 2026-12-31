// @vitest-environment happy-dom
import { observable } from 'mobx';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { registerMobilePlatformHooks } from '../../platform/mobileHooks';
import * as projectIconPng from '../native-activity/projectIconPng';
import { sideChatsOf } from '../sideChats/sideChatsStore';
import { notificationPreferences } from './notificationPreferences';
import { showNotificationToast } from './notificationToast';
import { notifyActivity } from './notifyActivity';
import { playSound } from './sounds';

import type { Chat, ClowdyEvent, Run } from '@clowdy/protocol';
import type { NativeActivityNotification } from '../../bridge/nativeActivity';
import type { RootStore } from '../../stores/RootStore';

vi.mock('./notificationToast', () => ({ showNotificationToast: vi.fn() }));
vi.mock('./sounds', () => ({ playSound: vi.fn() }));

const oldRun = { id: 'r1', chatId: 'c1', status: 'running' } as Run;
const chat = { id: 'c1', title: 'A chat', projectId: 'p1' } as Chat;
const completion = (id = 'generation-1', thread = false) =>
    event({
        type: 'chat.upserted',
        chat: { ...chat, parentChatId: thread ? 'parent' : undefined, completion: { id, at: 100, runId: 'r1' } },
    });
const event = (data: ClowdyEvent['data']): ClowdyEvent => ({ projectId: 'p1', cursor: 1, at: 100, data });

function root(thread = false): RootStore {
    const claimed = new Set<string>();
    return {
        resolveDaemonId: () => 'test-device',
        uiProjectIdFor: (id: string) => id,
        projectState: () => undefined,
        projectById: () => ({ name: 'A Space' }),
        activePlaceBinding: () => undefined,
        projectBindings: () => [],
        activity: {
            readStateForDaemon: () => undefined,
            chatCompletions: true,
            chatCompletionsForDaemon() {
                return this.chatCompletions;
            },
            claimCompletion: (id: string) => {
                if (claimed.has(id)) return false;
                claimed.add(id);
                return true;
            },
            chats: new Map([['c1', { ...chat, parentChatId: thread ? 'parent' : undefined }]]),
            runs: new Map([['r1', oldRun]]),
        },
        selectedProjectId: 'other',
    } as unknown as RootStore;
}

describe('chat notifications', () => {
    const show = vi.fn().mockResolvedValue(undefined);
    beforeEach(() => {
        Object.defineProperty(window, 'desktop', {
            value: { showNotification: show, notificationFailureDetails: true },
            configurable: true,
        });
        show.mockReset().mockResolvedValue(undefined);
        vi.mocked(playSound).mockClear();
        vi.mocked(showNotificationToast).mockClear();
        notificationPreferences.setIntermediateReply(false);
        notificationPreferences.setScope('chats');
        notificationPreferences.setDelivery('system');
        notificationPreferences.setOpenChat('off');
    });
    it.each([true, false])('uses Ask focus for notifications in its native child (focused: %s)', focused => {
        const state = root();
        Object.assign(state, {
            selectedProjectId: 'p1',
            showsProjectScreen: true,
            selectedProjectUi: {},
            selectedProject: { chats: new Map([['c1', { ...chat, sideChat: true }]]), runs: new Map() },
        });
        const side = sideChatsOf('p1');
        side.add('c1');
        side.docked = false;
        side.setFocused(focused);
        const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
        notifyActivity(completion(), state);
        expect([show.mock.calls.length, vi.mocked(playSound).mock.calls.length]).toEqual(focused ? [0, 0] : [1, 1]);
        focus.mockRestore();
        side.setFocused(false);
    });

    it('announces a question in a chat that began out of sight', () => {
        const state = root();
        state.activity.chats.clear();
        state.activity.runs.clear();
        const asks = event({
            type: 'run.upserted',
            run: { id: 'r2', rootRunId: 'r2', chatId: 'c1', projectId: 'p1', status: 'waiting_user' } as Run,
        });
        notifyActivity(asks, state);
        expect(show).not.toHaveBeenCalled();
        notifyActivity(asks, state, undefined, chat);
        expect(show).toHaveBeenCalledTimes(1);
    });

    it('announces enabled intermediate replies once and leaves final completion separate', () => {
        const state = root();
        const reply = event({
            type: 'chat.upserted',
            chat: { ...chat, intermediateReply: { id: 'reply-1', at: 1, runId: 'r1' } },
        });
        notifyActivity(reply, state);
        expect([show.mock.calls.length, vi.mocked(playSound).mock.calls.length]).toEqual([0, 0]);
        notificationPreferences.setIntermediateReply(true);
        const next = event({
            type: 'chat.upserted',
            chat: { ...chat, intermediateReply: { id: 'reply-2', at: 2, runId: 'r1' } },
        });
        notifyActivity(next, state);
        notifyActivity(next, state);
        notifyActivity(completion('final'), state);
        expect(show.mock.calls.map(call => call[0].body)).toEqual(['Chat replied', 'Chat finished']);
        expect(playSound).toHaveBeenCalledTimes(2);
    });
    it('does not sound for an intermediate reply outside notification scope', () => {
        notificationPreferences.setIntermediateReply(true);
        notificationPreferences.setScope('attention');
        notifyActivity(
            event({ type: 'chat.upserted', chat: { ...chat, intermediateReply: { id: 'reply', at: 1, runId: 'r1' } } }),
            root()
        );
        expect([show.mock.calls.length, vi.mocked(playSound).mock.calls.length]).toEqual([0, 0]);
    });
    it('does not play or notify for a historical generation restored on the feed', () => {
        const state = root();
        state.activity.chatCompletions = true;
        notifyActivity(
            event({
                type: 'chat.upserted',
                chat: {
                    ...chat,
                    mode: 'default',
                    createdAt: 0,
                    updatedAt: 0,
                    completion: { id: 'old', at: 100, runId: 'r1', legacyFinishedAt: 1 },
                },
            }),
            state
        );
        expect(show).not.toHaveBeenCalled();
        expect(playSound).not.toHaveBeenCalled();
    });
    it('does not announce a restored archived chat with an existing completion', () => {
        const state = root();
        state.activity.chats.set('c1', { ...chat, archivedAt: 10 });
        notifyActivity(completion(), state);
        expect(show).not.toHaveBeenCalled();
        expect(playSound).not.toHaveBeenCalled();
    });
    it('does not announce a known completion when an archived chat enters the feed after restart', () => {
        const state = root();
        state.activity.chats.clear();
        notifyActivity(completion(), state);
        expect(show).not.toHaveBeenCalled();
        expect(playSound).not.toHaveBeenCalled();
    });
    it('keeps a restored generation silent on later saves but announces a new one', () => {
        const state = root();
        state.activity.chats.clear();
        const restored = { ...chat, completion: { id: 'old', at: 100, runId: 'r1' } };
        notifyActivity(event({ type: 'chat.upserted', chat: restored }), state);
        state.activity.chats.set('c1', restored);
        notifyActivity(event({ type: 'chat.upserted', chat: { ...restored, title: 'Renamed' } }), state);
        expect(show).not.toHaveBeenCalled();
        expect(playSound).not.toHaveBeenCalled();
        notifyActivity(completion('new'), state);
        expect(show).toHaveBeenCalledOnce();
        expect(playSound).toHaveBeenCalledWith('notification-3');
    });
    it('announces completion after background work on an older daemon', () => {
        const state = root();
        state.activity.chatCompletions = false;
        state.activity.runs.set('r1', { ...oldRun, status: 'waiting_background' });
        notifyActivity(event({ type: 'run.upserted', run: { ...oldRun, status: 'succeeded' } }), state);
        expect(show).toHaveBeenCalledOnce();
        expect(playSound).toHaveBeenCalledWith('notification-3');
    });
    it('announces a completed chat with its chosen sound', () => {
        notifyActivity(completion(), root());
        expect(show).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'c1', projectId: 'p1' }));
        expect(playSound).toHaveBeenCalledWith('notification-3');
    });
    it('supports completion events from an older daemon', () => {
        const state = root();
        state.activity.chatCompletions = false;
        notifyActivity(event({ type: 'run.upserted', run: { ...oldRun, status: 'succeeded' } }), state);
        expect(playSound).toHaveBeenCalledWith('notification-3');
    });
    it('does not repeat a completed turn when its run succeeds', () => {
        const state = root();
        state.activity.chatCompletions = true;
        notifyActivity(completion(), state);
        notifyActivity(event({ type: 'run.upserted', run: { ...oldRun, status: 'succeeded' } }), state);
        expect(show).toHaveBeenCalledOnce();
        expect(playSound).toHaveBeenCalledOnce();
    });
    it('announces each generation once when an event is replayed', () => {
        const state = root();
        notifyActivity(completion(), state);
        notifyActivity(completion(), state);
        notifyActivity(completion('generation-2'), state);
        expect(show).toHaveBeenCalledTimes(2);
        expect(playSound).toHaveBeenCalledTimes(2);
    });
    it('does not infer completion from run status on a daemon that supplies completion generations', () => {
        const state = root();
        state.activity.chatCompletions = true;
        notifyActivity(event({ type: 'run.upserted', run: { ...oldRun, status: 'succeeded' } }), state);
        expect(show).not.toHaveBeenCalled();
        expect(playSound).not.toHaveBeenCalled();
    });
    it.each([
        ['chats', false],
        ['chats-and-threads', true],
    ] as const)('filters thread completion alerts with scope %s', (scope, alerts) => {
        notificationPreferences.setScope(scope);
        notificationPreferences.setDelivery('toast');
        notifyActivity(completion('generation-1', true), root(true));
        expect([vi.mocked(showNotificationToast).mock.calls.length, vi.mocked(playSound).mock.calls.length]).toEqual(
            alerts ? [1, 1] : [0, 0]
        );
    });
    it.each([
        ['chats', false],
        ['chats-and-threads', true],
        ['attention', true],
        ['none', false],
    ] as const)('filters thread attention alerts with scope %s', (scope, alerts) => {
        notificationPreferences.setScope(scope);
        notifyActivity(event({ type: 'run.upserted', run: { ...oldRun, awaitingUser: true } }), root(true));
        expect([show.mock.calls.length, vi.mocked(playSound).mock.calls.length]).toEqual(alerts ? [1, 1] : [0, 0]);
    });
    it('announces a newly opened question with the attention sound', () => {
        notifyActivity(event({ type: 'run.upserted', run: { ...oldRun, awaitingUser: true } }), root());
        expect(show).toHaveBeenCalledWith(
            expect.objectContaining({ kind: 'attention', body: 'Chat needs your attention' })
        );
        expect(playSound).toHaveBeenCalledWith('notification-6');
    });
    it('uses the attention sound when a chat fails', () => {
        notifyActivity(event({ type: 'run.upserted', run: { ...oldRun, status: 'failed' } }), root());
        expect(show).toHaveBeenCalledWith(expect.objectContaining({ body: 'Chat failed' }));
        expect(playSound).toHaveBeenCalledWith('notification-6');
    });
    it('does not repeat an already open question', () => {
        const state = root();
        state.activity.runs.set('r1', { ...oldRun, awaitingUser: true });
        notifyActivity(event({ type: 'run.upserted', run: { ...oldRun, awaitingUser: true } }), state);
        expect(show).not.toHaveBeenCalled();
        expect(playSound).not.toHaveBeenCalled();
    });
    it.each([
        ['sound-and-notification', true, true],
        ['sound', false, true],
        ['notification', true, false],
        ['off', false, false],
    ] as const)('in the open chat with %s: notification %s, sound %s', (setting, notifies, sounds) => {
        const state = root();
        Object.assign(state, {
            selectedProjectId: 'p1',
            showsProjectScreen: true,
            selectedProjectUi: { chatId: 'c1', runId: null, chatOrder: [], draft: false, sidePanelCoversChat: false },
            selectedProject: { chats: new Map([['c1', chat]]), runs: new Map() },
        });
        vi.spyOn(document, 'hasFocus').mockReturnValue(true);
        notificationPreferences.setOpenChat(setting);
        notifyActivity(completion(), state);
        expect(show.mock.calls.length > 0).toBe(notifies);
        expect(vi.mocked(playSound).mock.calls.length > 0).toBe(sounds);
        if (sounds) expect(playSound).toHaveBeenCalledWith('notification-3');
        vi.restoreAllMocks();
    });
    it('suppresses completion sounds and notifications in attention-only mode', () => {
        notificationPreferences.setScope('attention');
        notifyActivity(completion(), root());
        expect(show).not.toHaveBeenCalled();
        expect(playSound).not.toHaveBeenCalled();
    });
    it('shows an in-app notification instead of calling the system', () => {
        notificationPreferences.setDelivery('toast');
        notifyActivity(completion(), root());
        expect(show).not.toHaveBeenCalled();
        expect(showNotificationToast).toHaveBeenCalledWith(
            expect.objectContaining({ chatId: 'c1' }),
            expect.anything()
        );
    });
    it('uses an in-app notification with an older shell that cannot report the failed event', () => {
        Object.defineProperty(window, 'desktop', { value: { showNotification: show }, configurable: true });
        notifyActivity(completion(), root());
        expect(show).not.toHaveBeenCalled();
        expect(showNotificationToast).toHaveBeenCalledWith(
            expect.objectContaining({ chatId: 'c1' }),
            expect.anything()
        );
    });
    it('falls back to an in-app notification when the system call fails', async () => {
        show.mockRejectedValueOnce(new Error('unavailable'));
        notifyActivity(completion(), root());
        await Promise.resolve();
        expect(showNotificationToast).toHaveBeenCalledWith(
            expect.objectContaining({ chatId: 'c1' }),
            expect.anything()
        );
    });
    it('does not show a toast when notifications are disabled', () => {
        notificationPreferences.setDelivery('toast');
        notificationPreferences.setScope('none');
        notifyActivity(completion(), root());
        expect(showNotificationToast).not.toHaveBeenCalled();
    });
    it('suppresses sounds when notifications are disabled', () => {
        notificationPreferences.setScope('none');
        notifyActivity(completion(), root());
        expect(show).not.toHaveBeenCalled();
        expect(playSound).not.toHaveBeenCalled();
    });

    it('uses the source peer chatCompletions capability instead of primary root.activity.chatCompletions', () => {
        // Primary supports chatCompletions, but peer does not -> peer run.upserted succeeded must still notify.
        const state = root();
        state.activity.chatCompletions = true;
        (state.activity as unknown as { chatCompletionsForDaemon: (id?: string) => boolean }).chatCompletionsForDaemon =
            daemonId => daemonId !== 'enrolled:team:m_old';
        notifyActivity(
            event({ type: 'run.upserted', run: { ...oldRun, status: 'succeeded' } }),
            state,
            'enrolled:team:m_old'
        );
        expect(show).toHaveBeenCalledWith(
            expect.objectContaining({ kind: 'completion', chatId: 'c1', daemonId: 'enrolled:team:m_old' })
        );

        // Primary does not support chatCompletions, but peer does -> peer chat.upserted completion must notify.
        show.mockClear();
        state.activity.chatCompletions = false;
        (state.activity as unknown as { chatCompletionsForDaemon: (id?: string) => boolean }).chatCompletionsForDaemon =
            daemonId => daemonId === 'enrolled:team:m_new';
        notifyActivity(completion('peer-gen-1'), state, 'enrolled:team:m_new');
        expect(show).toHaveBeenCalledWith(
            expect.objectContaining({ kind: 'completion', chatId: 'c1', daemonId: 'enrolled:team:m_new' })
        );
    });

    it('does not suppress notification for a remote peer first chat when ui.chatId is open on a local chat in the same Space', () => {
        const localChat = {
            id: 'c_local',
            projectId: 'p_local',
            title: 'Local',
            mode: 'default',
            createdAt: 1,
            updatedAt: 1,
        };
        const remoteChat = {
            id: 'c_remote_0',
            projectId: 'p_remote',
            title: 'Remote work',
            mode: 'default',
            createdAt: 1,
            updatedAt: 1,
        };
        const localState = { chats: new Map([['c_local', localChat]]), runs: new Map() };
        const remoteState = { chats: new Map([['c_remote_0', remoteChat]]), runs: new Map() };
        const state = root();
        state.activity.chats.set('c_remote_0', remoteChat as never);
        Object.assign(state, {
            selectedProjectId: 'p_local',
            showsProjectScreen: true,
            selectedProjectUi: {
                chatId: 'c_local',
                runId: null,
                chatOrder: [],
                draft: false,
                sidePanelCoversChat: false,
            },
            selectedProject: localState,
            uiProjectIdFor: (id: string) => (id === 'p_remote' ? 'p_local' : id),
            projectState: (id: string) => (id === 'p_remote' ? remoteState : localState),
            activePlaceBinding: () => ({ daemonId: 'local', state: localState }),
            projectBindings: () => [
                { daemonId: 'local', state: localState },
                { daemonId: 'enrolled:team:m1', state: remoteState },
            ],
        });
        vi.spyOn(document, 'hasFocus').mockReturnValue(true);

        notifyActivity(
            {
                cursor: 12,
                projectId: 'p_remote',
                at: 100,
                data: {
                    type: 'chat.upserted',
                    chat: {
                        ...remoteChat,
                        mode: 'default',
                        completion: { id: 'remote-gen-1', runId: 'r_rem', at: 100 },
                    },
                },
            } as unknown as ClowdyEvent,
            state,
            'enrolled:team:m1'
        );

        expect(show).toHaveBeenCalledWith(
            expect.objectContaining({
                kind: 'completion',
                chatId: 'c_remote_0',
                projectId: 'p_remote',
                daemonId: 'enrolled:team:m1',
            })
        );
        vi.restoreAllMocks();
    });

    it('shows the source Space of a background completion on the island and falls back to a toast', async () => {
        const notify = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        Object.defineProperty(window, 'desktop', {
            value: {
                platform: 'darwin',
                showNotification: show,
                notificationFailureDetails: true,
                nativeActivity: { notify },
            },
            configurable: true,
        });
        notificationPreferences.setCapabilities({ tray: true, notch: true, dynamicIsland: false });
        notificationPreferences.setIndicator('notch');
        notificationPreferences.setDelivery('island');

        const state = root();
        Object.assign(state, {
            selectedProject: { project: { id: 'other', name: 'Current Space' }, chats: new Map() },
            uiProjectIdFor: () => 'flexbe-space',
            projectById: (id: string) => (id === 'flexbe-space' ? { id, name: 'Flexbe', personal: false } : undefined),
            sharedSpaces: [],
            projectIcons: { src: () => 'data:image/png;base64,AAAA' },
        });
        notifyActivity(completion('gen-1'), state);
        expect(notify).toHaveBeenCalledWith(
            expect.objectContaining({
                kind: 'completion',
                title: 'A chat',
                body: 'Chat finished',
                projectName: 'Flexbe',
                projectIcon: { hue: expect.any(Number) },
                projectIconDataUrl: 'data:image/png;base64,AAAA',
                projectId: 'p1',
                chatId: 'c1',
            })
        );
        await Promise.resolve();
        expect(showNotificationToast).not.toHaveBeenCalled();

        notifyActivity(completion('gen-2'), state);
        await vi.waitFor(() =>
            expect(showNotificationToast).toHaveBeenCalledWith(
                expect.objectContaining({ title: 'A chat', body: 'Chat finished' }),
                state
            )
        );
        notificationPreferences.setIndicator('header');
        notificationPreferences.setCapabilities({ tray: false, notch: false, dynamicIsland: false });
    });

    it('delivers the current question countdown after loading its Space icon', async () => {
        let delivered: NativeActivityNotification | undefined;
        const notify = async (packet: NativeActivityNotification) => {
            delivered = structuredClone(packet);
            return true;
        };
        Object.defineProperty(window, 'desktop', {
            value: { platform: 'darwin', nativeActivity: { notify } },
            configurable: true,
        });
        notificationPreferences.setCapabilities({ tray: true, notch: true, dynamicIsland: false });
        notificationPreferences.setIndicator('notch');
        notificationPreferences.setDelivery('island');

        const state = root();
        const iconDataUrl = 'data:image/png;base64,AAAA';
        Object.assign(state, {
            projectById: () => ({ id: 'p1', name: 'Other Space' }),
            projectIcons: { src: () => 'blob:pending-icon' },
            sharedSpaces: [],
        });
        const rasterize = vi.spyOn(projectIconPng, 'rasterizeProjectIcon').mockResolvedValue(iconDataUrl);
        const waiting: Run = { ...oldRun, status: 'waiting_user', awaitingUser: true };
        const autoAnswer = { from: 100, at: 60_100 };
        try {
            notifyActivity(event({ type: 'run.upserted', run: waiting }), state);
            state.activity.runs.set(waiting.id, observable({ ...waiting, autoAnswer }));

            await vi.waitFor(() =>
                expect(delivered).toMatchObject({
                    kind: 'attention',
                    runId: waiting.id,
                    projectIconDataUrl: iconDataUrl,
                    autoAnswer,
                })
            );
        } finally {
            rasterize.mockRestore();
            notificationPreferences.setDelivery('system');
            notificationPreferences.setIndicator('header');
            notificationPreferences.setCapabilities({ tray: false, notch: false, dynamicIsland: false });
        }
    });
});

describe('notifications of a mobile shell', () => {
    it('removes a completion newly covered by an increased read baseline', () => {
        const state = root();
        state.activity.chats.set('c1', { ...chat, completion: { id: 'current', at: 150, runId: 'r1' } });
        Object.assign(state.activity, { readStateForDaemon: () => ({ since: 100, seen: {} }) });
        const remove = vi.fn(async () => undefined);
        const unregister = registerMobilePlatformHooks({
            notifications: {
                getPermission: async () => 'granted',
                requestPermission: async () => 'granted',
                show: async () => undefined,
                remove,
            },
        });
        try {
            notifyActivity(event({ type: 'chatRead.upserted', readState: { since: 200, seen: {} } }), state);
            expect(remove).toHaveBeenCalledExactlyOnceWith({ chatId: 'c1', daemonId: 'test-device' });
        } finally {
            unregister();
        }
    });
    it('removes only newly read generations from a full historical read document', () => {
        const state = root();
        state.activity.chats.set('c1', { ...chat, completion: { id: 'current', at: 50, runId: 'r1' } });
        Object.assign(state.activity, { readStateForDaemon: () => ({ seen: { c1: 'current' } }) });
        const remove = vi.fn(async () => undefined);
        const unregister = registerMobilePlatformHooks({
            notifications: {
                getPermission: async () => 'granted',
                requestPermission: async () => 'granted',
                show: async () => undefined,
                remove,
            },
        });
        try {
            notifyActivity(
                event({ type: 'chatRead.upserted', readState: { seen: { c1: 'current', unrelated: 'new' } } }),
                state
            );
            expect(remove).not.toHaveBeenCalled();
        } finally {
            unregister();
        }
    });
    it('skips a seen question replay and preserves attention transition behavior', () => {
        Object.defineProperty(window, 'desktop', { value: undefined, configurable: true });
        notificationPreferences.setScope('chats');
        const state = root();
        Object.assign(state, {
            projectUi: () => ({ hasSeenSystemNotification: (_key: string, id: string) => id === 'r1:18' }),
        });
        const show = vi.fn(async () => undefined);
        const unregister = registerMobilePlatformHooks({
            notifications: { getPermission: async () => 'granted', requestPermission: async () => 'granted', show },
        });
        try {
            notifyActivity(
                event({ type: 'run.upserted', run: { ...oldRun, status: 'waiting_user', attentionSeq: 18 } }),
                state
            );
            expect(show).not.toHaveBeenCalled();
            state.activity.runs.set('r1', { ...oldRun, status: 'waiting_user', attentionSeq: 18 });
            notifyActivity(
                event({ type: 'run.upserted', run: { ...oldRun, status: 'waiting_user', attentionSeq: 19 } }),
                state
            );
            expect(show).not.toHaveBeenCalled();
            state.activity.runs.set('r1', oldRun);
            notifyActivity(
                event({ type: 'run.upserted', run: { ...oldRun, status: 'waiting_user', attentionSeq: 19 } }),
                state
            );
            expect(show).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ chatId: 'c1', status: 'attention' }),
                expect.any(Boolean)
            );
        } finally {
            unregister();
        }
    });

    it('clears a seen question while keeping a later question in the same run', () => {
        const state = root();
        state.activity.chats.set('c1', { ...chat, orchestratorRunId: 'r1' });
        state.activity.runs.set('r1', { ...oldRun, status: 'waiting_user', attentionSeq: 18 });
        const remove = vi.fn(async () => undefined);
        const unregister = registerMobilePlatformHooks({
            notifications: {
                getPermission: async () => 'granted',
                requestPermission: async () => 'granted',
                show: async () => undefined,
                remove,
            },
        });
        try {
            notifyActivity(
                event({ type: 'chatRead.upserted', readState: { seen: { 'question:c1': 'r1:17' } } }),
                state
            );
            expect(remove).not.toHaveBeenCalled();
            notifyActivity(
                event({ type: 'chatRead.upserted', readState: { seen: { 'question:c1': 'r1:18' } } }),
                state
            );
            expect(remove).toHaveBeenCalledExactlyOnceWith({ chatId: 'c1', daemonId: 'test-device' });
        } finally {
            unregister();
        }
    });

    it('removes only the completion generation that was read on another device', async () => {
        const state = root();
        state.activity.chats.set('c1', { ...chat, completion: { id: 'current', at: 50, runId: 'r1' } });
        const remove = vi.fn(async () => undefined);
        const unregister = registerMobilePlatformHooks({
            notifications: {
                getPermission: async () => 'granted',
                requestPermission: async () => 'granted',
                show: async () => undefined,
                remove,
            },
        });
        try {
            notifyActivity(event({ type: 'chatRead.upserted', readState: { seen: { c1: 'previous' } } }), state);
            expect(remove).not.toHaveBeenCalled();
            notifyActivity(event({ type: 'chatRead.upserted', readState: { seen: { c1: 'current' } } }), state);
            expect(remove).toHaveBeenCalledExactlyOnceWith({ chatId: 'c1', daemonId: 'test-device' });
        } finally {
            unregister();
        }
    });

    it('keeps a current question when an earlier answer was read', () => {
        const state = root();
        state.activity.chats.set('c1', {
            ...chat,
            orchestratorRunId: 'r1',
            completion: { id: 'answer', at: 50, runId: 'r1' },
        });
        state.activity.runs.set('r1', { ...oldRun, status: 'waiting_user' });
        const remove = vi.fn(async () => undefined);
        const unregister = registerMobilePlatformHooks({
            notifications: {
                getPermission: async () => 'granted',
                requestPermission: async () => 'granted',
                show: async () => undefined,
                remove,
            },
        });
        try {
            notifyActivity(event({ type: 'chatRead.upserted', readState: { seen: { c1: 'answer' } } }), state);
            expect(remove).not.toHaveBeenCalled();
        } finally {
            unregister();
        }
    });

    it('removes a local question once its run works again', () => {
        const state = root();
        state.activity.runs.set('r1', { ...oldRun, status: 'waiting_user' });
        const remove = vi.fn(async () => undefined);
        const unregister = registerMobilePlatformHooks({
            notifications: {
                getPermission: async () => 'granted',
                requestPermission: async () => 'granted',
                show: async () => undefined,
                remove,
            },
        });
        try {
            notifyActivity(event({ type: 'run.upserted', run: { ...oldRun, status: 'running' } }), state);
            expect(remove).toHaveBeenCalledExactlyOnceWith({ chatId: 'c1', daemonId: 'test-device' });
        } finally {
            unregister();
        }
    });

    it.each([
        ['shown', async (): Promise<void> => undefined, 'notification-3', true],
        ['silent', async (): Promise<void> => undefined, 'none', false],
        ['unavailable', () => Promise.reject(new Error('Not allowed')), 'notification-3', true],
    ] as const)('uses only the system when the notification is %s', async (_name, answer, sound, audible) => {
        Object.defineProperty(window, 'desktop', { value: undefined, configurable: true });
        notificationPreferences.setScope('chats');
        notificationPreferences.setDelivery('toast');
        notificationPreferences.setCompletionSound(sound);
        vi.mocked(showNotificationToast).mockClear();
        vi.mocked(playSound).mockClear();
        const show = vi.fn(answer);
        const unregister = registerMobilePlatformHooks({
            notifications: { getPermission: async () => 'granted', requestPermission: async () => 'granted', show },
        });
        try {
            notifyActivity(completion(), root());
            await Promise.resolve();
            expect(show).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ chatId: 'c1', title: 'A chat', status: 'completion', spaceName: 'A Space' }),
                audible
            );
            expect(showNotificationToast).not.toHaveBeenCalled();
            expect(playSound).not.toHaveBeenCalled();
        } finally {
            unregister();
            notificationPreferences.setCompletionSound('notification-3');
        }
    });
});
