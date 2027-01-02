// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { automationPushData } from '@clowdy/protocol';
import { observable, runInAction } from 'mobx';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { registerMobilePlatformHooks } from '../../platform/mobileHooks';
import { WaitingButton } from '../../shell/mobile/WaitingButton';
import { RootStore, RootStoreProvider } from '../../stores';
import { dropQuestionDraft, questionDraftOf, saveQuestionDraft } from '../../stream/questionDrafts';
import { BackendRequestError, Backends } from '../backends/backendsStore';
import { fixtureBackends } from '../backends/fixtureBackends';
import { AutomationsStore } from './AutomationsStore';
import { answerForCloud, answerRun, keepWhatWasTyped, questionBodyOf } from './answers';
import { openNotification } from './openNotification';
import { waitingRunsOf } from './runNotifications';
import { runLine, shownState } from './text';
import { WaitingRuns } from './waitingRuns';

import type {
    AutomationAnswerCopy,
    AutomationQuestionCopy,
    AutomationRunDetail,
    AutomationWaitingItem,
} from '@clowdy/protocol';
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
        return { state, news, waiting: new WaitingRuns(backends, ({ run }) => news.push(run.id)) };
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
});
