// @vitest-environment happy-dom
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { automationPushData } from '@clowdy/protocol';
import { observable, runInAction } from 'mobx';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { registerMobilePlatformHooks } from '../../platform/mobileHooks';
import { WaitingButton } from '../../shell/mobile/WaitingButton';
import { RootStore, RootStoreProvider } from '../../stores';
import { dropQuestionDraft, questionDraftOf, saveQuestionDraft } from '../../stream/questionDrafts';
import { BackendRequestError, Backends } from '../backends/backendsStore';
import { fixtureBackends } from '../backends/fixtureBackends';
import { notificationPreferences } from '../notifications/notificationPreferences';
import * as sounds from '../notifications/sounds';
import { useTypedAnswers } from './AnswerParts';
import { AutomationsStore } from './AutomationsStore';
import { answerForCloud, answerRun, keepWhatWasTyped, questionBodyOf } from './answers';
import { AutomationsContext } from './context';
import { openNotification } from './openNotification';
import { notifyWaitingRuns, waitingRunsOf } from './runNotifications';
import { runLine, shownState } from './text';
import { type WaitingRun, WaitingRuns } from './waitingRuns';

import type {
    AutomationAnswerCopy,
    AutomationQuestionCopy,
    AutomationRunDetail,
    AutomationWaitingItem,
} from '@clowdy/protocol';
import type { DesktopNotification } from '../../bridge/bridge';
import type { QuestionBody } from '../../stream/questionModel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const QUESTION: AutomationQuestionCopy = {
    questionId: 'card',
    title: 'Publish?',
    questions: [
        { id: 'q1', prompt: 'Publish?', options: ['Now', 'Later'] },
        { id: 'q2', prompt: 'Who hears?', options: ['All', 'Nobody'], multiSelect: true },
    ],
};
const ANNA: AutomationAnswerCopy = {
    questionId: 'card',
    by: { userId: 'anna', name: 'Anna' },
    source: 'app',
    at: 1,
    state: 'delivered',
};
const MINE: AutomationAnswerCopy = { ...ANNA, by: { userId: 'me', name: 'Max' } };
const run = (more: Partial<AutomationRunDetail> = {}) =>
    ({
        id: 'r1',
        spaceId: 's',
        revision: 1,
        state: 'waiting_user',
        automation: { id: 'a', name: 'Release' },
        device: { machineId: 'mac', name: 'Mac', online: false },
        wait: { for: 'person', since: 1, question: QUESTION },
        answers: [],
        currentSteps: [],
        ...more,
    }) as unknown as AutomationRunDetail;
const answer = { questionId: 'card', answers: { q1: 'My own words', q2: 'All' } };
const type = (text: string) =>
    saveQuestionDraft('card', { selectedByQuestion: {}, customByQuestion: { q1: text }, noteByQuestion: {} });

function setUp(request: (...args: unknown[]) => Promise<unknown> = async () => ({})) {
    const user = { id: 'me', name: 'Max' };
    const connections = [{ id: 'c', backendId: 'b', status: 'connected', user }];
    const backends = { directories: new Map(), connections, connected: connections, request } as unknown as Backends;
    return { backends, store: new AutomationsStore(backends, 'c', 's', () => undefined) };
}
const refused = (reason: string, more = {}) =>
    new BackendRequestError('no', 409, { error: 'conflict', reason, ...more });

afterEach(() => {
    dropQuestionDraft('card');
    vi.restoreAllMocks();
});

describe('the answer of a card', () => {
    it('should name the questions of a chat by their place and carry every note', () => {
        const body: QuestionBody = {
            ...questionBodyOf(QUESTION),
            questions: questionBodyOf(QUESTION).questions!.map((entry, index) => ({ ...entry, id: `agent-${index}` })),
        };

        const sent = answerForCloud(
            body,
            QUESTION,
            { 'agent-0': { answer: 'Now', note: { text: 'After lunch' } }, 'agent-1': { answer: 'All, and Bob' } },
            { text: 'Thanks' }
        );

        expect(sent).toEqual({
            questionId: 'card',
            answers: { q1: 'Now', q2: 'All, and Bob' },
            note: 'Thanks\n\nPublish?\nAfter lunch',
        });
    });

    it('should leave an answer with files to the device', () => {
        const given = { q1: { answer: 'This', attachmentIds: ['file'] }, q2: { answer: 'All' } };
        expect(answerForCloud(questionBodyOf(QUESTION), QUESTION, given)).toBeUndefined();
    });

    it('should keep the form and the key when no answer came', async () => {
        const keys: unknown[] = [];
        const { store } = setUp(async (_c, _m, _path, body) => {
            keys.push((body as { idempotencyKey: string }).idempotencyKey);
            throw new BackendRequestError('away', 0);
        });
        type('My own words');

        expect([await answerRun(store, run(), answer), await answerRun(store, run(), answer)]).toEqual([false, false]);

        expect(questionDraftOf('card')?.customByQuestion.q1).toBe('My own words');
        expect([new Set(keys).size, store.unusedAnswers.size]).toEqual([1, 0]);
    });

    it.each([
        ['answered', { answer: ANNA }, ANNA],
        ['question_closed', {}, undefined],
    ])('should keep the typed words when Cloud says %s', async (reason, more, first) => {
        const { store } = setUp(async () => {
            throw refused(reason, more);
        });
        type('My own words');

        await answerRun(store, run(), answer);

        expect(store.unusedAnswers.get('r1')).toEqual({ questionId: 'card', text: 'My own words', first });
    });

    it('should keep the words when somebody else answers while the person types', () => {
        const { store } = setUp();
        type('Half a thou');

        keepWhatWasTyped(store, run({ wait: undefined, answers: [ANNA] }), 'card');

        expect(store.unusedAnswers.get('r1')).toEqual({ questionId: 'card', text: 'Half a thou', first: ANNA });
    });

    it('should keep the words of an answer that the device did not take, and say nothing about one it took', async () => {
        const { store } = setUp(async () => run());
        type('My own words');
        await answerRun(store, run(), answer);

        keepWhatWasTyped(store, run({ wait: undefined, answers: [MINE] }), 'card');
        expect(store.unusedAnswers.size).toBe(0);

        const late = { ...MINE, state: 'not_taken' as const };
        keepWhatWasTyped(store, run({ wait: undefined, answers: [ANNA, late] }), undefined);
        expect(store.unusedAnswers.get('r1')).toEqual({ questionId: 'card', text: 'My own words', first: ANNA });
    });

    it('should not say that an answer was lost when only its reply was', async () => {
        const { store } = setUp(async () => {
            throw new BackendRequestError('away', 0);
        });
        type('My own words');
        await answerRun(store, run(), answer);

        keepWhatWasTyped(store, run({ wait: undefined, answers: [MINE] }), 'card');

        expect([store.unusedAnswers.size, questionDraftOf('card')]).toEqual([0, undefined]);
    });

    it('should keep the words when the answer never came and somebody else was first', async () => {
        const { store } = setUp(async () => {
            throw new BackendRequestError('away', 0);
        });
        type('My own words');
        await answerRun(store, run(), answer);

        keepWhatWasTyped(store, run({ wait: undefined, answers: [ANNA] }), 'card');

        expect(store.unusedAnswers.get('r1')).toEqual({ questionId: 'card', text: 'My own words', first: ANNA });
    });

    it.each([
        ['somebody answered it', [ANNA], ANNA],
        ['it was closed', [], undefined],
    ])('should keep the words of a question left on another page when %s', async (_why, answers, first) => {
        const { store } = setUp();
        const Page = ({ of }: { of: AutomationRunDetail }) => {
            useTypedAnswers(of);
            return null;
        };
        const show = async (of: AutomationRunDetail) => {
            const page = createRoot(document.createElement('div'));
            await act(async () =>
                page.render(
                    <AutomationsContext value={{ store } as never}>
                        <Page of={of} />
                    </AutomationsContext>
                )
            );
            act(() => page.unmount());
        };
        await show(run());
        type('Half a thou');

        await show(run({ wait: undefined, answers }));

        expect(store.unusedAnswers.get('r1')).toEqual({ questionId: 'card', text: 'Half a thou', first });
    });

    it('should say who answered, and wait for the device only while it is away', () => {
        const answered = run({ state: 'waiting_device', wait: { for: 'answer', since: 1, answer: ANNA } });
        const online = { ...answered, device: { ...answered.device, online: true } };

        expect([shownState(answered), shownState(online)]).toEqual(['waiting_device', 'running']);
        expect(runLine(answered)).toBe(m.automation_answered_by({ name: 'Anna' }));
    });
});

describe('what waits for the person', () => {
    const item = (id: string, more: Partial<AutomationWaitingItem> = {}): AutomationWaitingItem => ({
        kind: 'question',
        spaceName: 'Website',
        since: 1,
        run: run({ id }),
        ...more,
    });

    /** Cloud with a list that the test changes. */
    function cloud(items: AutomationWaitingItem[]) {
        const state = { items, revision: '1', isAway: false, calls: [] as string[] };
        const { backends } = setUp(async (_connection, method, path) => {
            state.calls.push(`${method} ${path}`);
            if (state.isAway) throw new BackendRequestError('away', 0);
            const numbers = { revision: state.revision, count: state.items.length };
            return String(path).endsWith('/waiting') ? { ...numbers, items: state.items } : numbers;
        });
        const news: string[] = [];
        return { state, news, waiting: new WaitingRuns(backends, runs => news.push(...runs.map(({ run }) => run.id))) };
    }

    it('should read the list only when its revision moves, and tell about the new rows alone', async () => {
        const { state, news, waiting } = cloud([item('r1')]);
        await waiting.ask();
        await waiting.ask();
        expect([state.calls.length, news]).toEqual([2, []]);

        Object.assign(state, { items: [item('r1'), item('r2')], revision: '2' });
        await waiting.ask();

        expect([waiting.count, news]).toEqual([2, ['r2']]);
    });

    it('should keep the rows while Cloud is away', async () => {
        const { state, waiting } = cloud([item('r1')]);
        await waiting.ask();
        state.isAway = true;
        await waiting.ask();
        expect(waiting.items.map(({ run }) => run.id)).toEqual(['r1']);
    });

    it('should not bring a dismissed row back with an older answer', async () => {
        const { state, waiting } = cloud([item('r1', { kind: 'failed' })]);
        await waiting.ask();
        state.revision = '2';
        const late = waiting.ask();
        const dismissed = waiting.dismiss(waiting.items[0]!);
        state.items = [];
        await Promise.all([late, dismissed]);
        expect(waiting.items).toEqual([]);
    });

    it('should take the notification away when its run leaves the list', async () => {
        const remove = vi.fn(async () => {});
        const stop = registerMobilePlatformHooks({ notifications: { remove } as never });
        const { state, waiting } = cloud([item('r1')]);
        await waiting.ask();
        Object.assign(state, { items: [], revision: '2' });
        await waiting.ask();
        stop();
        expect(remove).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'r1' }));
    });
});

describe('the news of the runs', () => {
    const row = (id: string, more: Partial<WaitingRun> = {}): WaitingRun => ({
        kind: 'question',
        spaceName: 'Website',
        since: 1,
        connectionId: 'c',
        run: run({ id, automation: { id: 'a', name: id } as never }),
        ...more,
    });
    const showNotification = vi.fn(async (_shown: DesktopNotification) => {});
    const notify = vi.fn(async () => true);
    const previous = window.desktop;
    let sound: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        localStorage.clear();
        vi.spyOn(document, 'hasFocus').mockReturnValue(true);
        sound = vi.spyOn(sounds, 'playSound').mockImplementation(() => {});
        showNotification.mockClear();
        notify.mockClear();
        Object.defineProperty(window, 'desktop', {
            value: { showNotification, notificationFailureDetails: true, nativeActivity: { notify } },
            configurable: true,
        });
        notificationPreferences.setDelivery('system');
    });
    afterEach(() => {
        Object.defineProperty(window, 'desktop', { value: previous, configurable: true });
        notificationPreferences.setDelivery('system');
        notificationPreferences.setIndicator('header');
        notificationPreferences.setCapabilities({ tray: false, notch: false, dynamicIsland: false });
    });

    /** A window of the app that has read these rows. */
    async function appWindow(rows: WaitingRun[]): Promise<RootStore> {
        const { backends } = setUp(async () => ({ items: rows, count: rows.length, revision: '1' }));
        const root = {
            backends,
            uiProjectIdOfSpace: () => 'project',
            projectById: () => ({ id: 'project', name: 'Website' }),
            sharedSpaces: [],
        } as unknown as RootStore;
        await waitingRunsOf(root)!.ask();
        return root;
    }

    it('should be told once in all windows', async () => {
        const rows = [row('r1')];
        await notifyWaitingRuns(await appWindow(rows), rows);
        await notifyWaitingRuns(await appWindow(rows), rows);
        expect([showNotification.mock.calls.length, sound.mock.calls.length]).toEqual([1, 1]);

        const again = [row('r1', { since: 2 })];
        await notifyWaitingRuns(await appWindow(again), again);
        expect(showNotification).toHaveBeenCalledTimes(2);
    });

    it('should be one summary when several came together', async () => {
        const rows = [row('Nightly', { kind: 'failed' }), row('Release', { since: 2 })];
        await notifyWaitingRuns(await appWindow(rows), rows);

        expect(sound).toHaveBeenCalledOnce();
        expect(showNotification.mock.calls.map(([shown]) => shown)).toEqual([
            expect.objectContaining({
                kind: 'attention',
                title: m.automation_notice_several({ count: 2 }),
                body: 'Nightly, Release',
                chatId: 'Release',
            }),
        ]);
    });

    it('should come on the island when the person has it there', async () => {
        notificationPreferences.setCapabilities({ tray: true, notch: true, dynamicIsland: false });
        notificationPreferences.setIndicator('notch');
        notificationPreferences.setDelivery('island');
        const rows = [row('r1', { kind: 'failed' })];
        await notifyWaitingRuns(await appWindow(rows), rows);

        expect(notify).toHaveBeenCalledWith(
            expect.objectContaining({ kind: 'failure', title: 'r1', projectName: 'Website', chatId: 'r1' })
        );
        expect(showNotification).not.toHaveBeenCalled();
    });
});

describe('a press on a notification', () => {
    function root() {
        const openAutomations = vi.fn();
        const open = vi.fn();
        return {
            openAutomations,
            open,
            root: {
                phase: 'ready',
                backends: { connections: [{ backendId: 'other' }, { backendId: 'b' }] },
                uiProjectIdOfSpace: ({ backendId, spaceId }: { backendId: string; spaceId: string }) =>
                    backendId === 'b' && spaceId === 's' ? 'project' : undefined,
                spaceForUiProject: () => undefined,
                selectProject: (_id: string, { after }: { after: () => void }) => after(),
                ui: { closeSettings: vi.fn(), forProject: () => ({ openAutomations }) },
                activity: { open },
            } as unknown as RootStore,
        };
    }

    it('should open the run in its Space', () => {
        const at = root();
        openNotification(at.root, automationPushData({ id: 'r1', spaceId: 's', machineId: 'mac' }));
        expect(at.openAutomations).toHaveBeenCalledWith({ page: 'run', runId: 'r1' });
        expect(at.open).not.toHaveBeenCalled();
    });

    it('should wait for the Spaces of an app that the press has started', () => {
        const at = root();
        const state = observable({ phase: 'loading', isRead: false });
        const starting = Object.create(at.root, {
            phase: { get: () => state.phase },
            uiProjectIdOfSpace: { value: () => (state.isRead ? 'project' : undefined) },
        }) as RootStore;

        openNotification(starting, automationPushData({ id: 'r1', spaceId: 's', machineId: 'mac' }));
        runInAction(() => (state.phase = 'ready'));
        expect(at.openAutomations).not.toHaveBeenCalled();

        runInAction(() => (state.isRead = true));
        expect(at.openAutomations).toHaveBeenCalledOnce();
    });

    describe('about a Space that is not listed', () => {
        const push = automationPushData({ id: 'r1', spaceId: 'gone', machineId: 'mac' });
        function account(status: string) {
            const at = root();
            const connection = observable({ id: 'c', backendId: 'b', status, user: { id: 'me' } });
            const directories = observable.map<string, object>({}, { deep: false });
            const refreshDirectory = vi.fn(async () => {});
            const backends = { connections: [connection], connected: [connection], directories, refreshDirectory };
            const info = vi.spyOn(toast, 'info').mockImplementation(() => '' as never);
            return { at, connection, directories, refreshDirectory, info, root: { ...at.root, backends } as never };
        }

        it('should say so only once the person is signed in and the Spaces are read', async () => {
            vi.useFakeTimers();
            const { connection, directories, info, root } = account('signedOut');
            openNotification(root, push);
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            runInAction(() => (connection.status = 'connected'));
            runInAction(() => directories.set('c', { cached: true }));
            await vi.advanceTimersByTimeAsync(0);
            expect(info).not.toHaveBeenCalled();

            runInAction(() => directories.set('c', {}));
            await vi.advanceTimersByTimeAsync(0);
            vi.useRealTimers();
            expect(info).toHaveBeenCalledWith({ title: m.automation_run_space_gone() });
        });

        it('should read the Spaces again first, as it may be a new one', async () => {
            const { at, directories, refreshDirectory, info, root } = account('connected');
            runInAction(() => directories.set('c', {}));
            refreshDirectory.mockImplementation(async () => {
                (root as { uiProjectIdOfSpace: unknown }).uiProjectIdOfSpace = () => 'project';
            });
            openNotification(root, push);
            await vi.waitFor(() => expect(at.openAutomations).toHaveBeenCalledOnce());
            expect(info).not.toHaveBeenCalled();
        });
    });

    it('should open a chat as before', () => {
        const at = root();
        openNotification(at.root, { projectId: 'p', chatId: 'chat' });
        expect(at.open).toHaveBeenCalledWith('p', 'chat');
    });
});

describe('the button of a phone', () => {
    it('should count what waits with every device away, and open a run from its list', async () => {
        const transport = new FixtureTransport({ data: createFixtureData() });
        const backends = new Backends();
        const root = new RootStore(transport, { backends });
        await root.load();
        await backends.start(fixtureBackends('?automations=full'), transport).loaded;
        await transport.linkProjectToBackend(FIXTURE_PROJECT_ID, { backendId: 'backend_team', spaceId: 'space_site' });
        await backends.refreshWorker();
        const waiting = waitingRunsOf(root)!;
        await waiting.ask();
        // No device has told anything yet.
        root.activity.dropPeer(root.activity.primaryId);
        const openAutomations = vi.spyOn(root.projectUi(FIXTURE_PROJECT_ID), 'openAutomations');
        const container = document.body.appendChild(document.createElement('div'));
        const page = createRoot(container);
        await act(async () =>
            page.render(
                <RootStoreProvider value={root}>
                    <WaitingButton kind="bar" />
                </RootStoreProvider>
            )
        );

        const button = container.querySelector('button')!;
        expect([button.textContent, button.getAttribute('aria-label')]).toEqual([
            String(waiting.count),
            m.desktop_settings_activity_waiting_count({ count: waiting.count }),
        ]);
        await act(async () => button.click());
        const rows = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
        expect(rows.length).toBe(waiting.items.length);
        await act(async () => rows.find(row => row.textContent?.includes('Release notes'))!.click());

        expect(openAutomations).toHaveBeenCalledWith({ page: 'run', runId: 'run_away' });
        await act(async () => page.unmount());
        root.dispose();
    });

    it('should go on from the next row when one is dismissed with the keyboard', async () => {
        const transport = new FixtureTransport({ data: createFixtureData() });
        const backends = new Backends();
        const root = new RootStore(transport, { backends });
        await root.load();
        await backends.start(fixtureBackends('?automations=full'), transport).loaded;
        await waitingRunsOf(root)!.ask();
        const container = document.body.appendChild(document.createElement('div'));
        const page = createRoot(container);
        await act(async () =>
            page.render(
                <RootStoreProvider value={root}>
                    <WaitingButton kind="bar" />
                </RootStoreProvider>
            )
        );
        await act(async () => container.querySelector('button')!.click());
        const rows = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
        const place = rows().findIndex(row => row.querySelector('button'));
        const names = rows().map(row => row.textContent);
        const dismiss = rows()[place]!.querySelector('button')!;
        await act(async () => rows()[place]!.focus());
        await act(async () => dismiss.focus());

        await act(async () => {
            dismiss.click();
            await new Promise(resolve => setTimeout(resolve, 100));
        });

        expect(rows().map(row => row.textContent)).toEqual(names.toSpliced(place, 1));
        expect(document.activeElement).toBe(rows()[place] ?? rows()[place - 1]);
        await act(async () => page.unmount());
        root.dispose();
    });
});
