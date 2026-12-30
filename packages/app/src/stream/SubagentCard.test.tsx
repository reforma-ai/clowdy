// @vitest-environment happy-dom
import { STOPPED_TOOL } from '@clowdy/protocol';
import { runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../daemon/fixtureData';
import { FixtureTransport } from '../daemon/fixtureTransport';
import { TransportError } from '../daemon/transport';
import { openRun } from '../features/chats/archiveChat';
import { RootStore, RootStoreProvider } from '../stores';
import { CHILD_RESULTS_RETRY_MS } from '../stores/ProjectState';
import { StreamView } from './StreamView';

import type { StreamItem, StreamItemBody, ThreadNotice } from '@clowdy/protocol';
import type { KeyValueStorage } from '../stores/storage';
import type { StreamLinks } from './StreamLinks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/*
 * The agent cards in a stream, on the fixture project: the orchestrator r-orch-1 has a finished `Agent` call (tc-agent-1, native child r-na-01), two running
 * ones (tc-agent-2, native child r-na-02, which is searching, and tc-agent-3) and a failed one (tc-agent-4, r-na-04).
 */

const memoryStorage = (): KeyValueStorage => {
    const data: Record<string, string> = {};

    return { getItem: key => data[key] ?? null, setItem: (key, value) => void (data[key] = value) };
};

type ToolBody = Extract<StreamItemBody, { kind: 'tool' }>;

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;
let fixtureCall: (toolCallId: string) => ToolBody;
/** What the clamp of a card measures: the height of its content, and the height it is allowed. */
let layout = { scrollHeight: 0, clientHeight: 0 };

beforeEach(async () => {
    layout = { scrollHeight: 0, clientHeight: 0 };
    vi.stubGlobal(
        'ResizeObserver',
        class {
            observe = () => undefined;
            disconnect = () => undefined;
            unobserve = () => undefined;
        }
    );
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
        configurable: true,
        get: () => layout.scrollHeight,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        get: () => layout.clientHeight,
    });

    const data = createFixtureData();

    fixtureCall = toolCallId =>
        data.items['r-orch-1']
            .map(entry => entry.body)
            .find((body): body is ToolBody => body.kind === 'tool' && body.toolCallId === toolCallId)!;
    store = new RootStore(new FixtureTransport({ data }), { storage: memoryStorage() });
    await store.load();
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight');
    Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight');
});

const ui = () => store.ui.forProject(FIXTURE_PROJECT_ID);
const cards = () => [...container.querySelectorAll<HTMLElement>('[data-slot="agent-card"]')];
const card = () => cards()[0]!;
const opener = (scope: HTMLElement = card()) =>
    scope.querySelector<HTMLButtonElement>('button[class*="noticeTitleButton"]');
/** What the title's button is described by: the live line, which a screen reader reads once, after the name. */
const described = (scope: HTMLElement = card()) =>
    document.getElementById(opener(scope)?.getAttribute('aria-describedby') ?? '')?.textContent;
const toggle = (scope: HTMLElement = card()) =>
    [...scope.querySelectorAll('button')].find(button => {
        const label = button.getAttribute('aria-label') ?? button.textContent ?? '';

        return label.startsWith('Show') || label.startsWith('Hide');
    });
const expand = async (scope: HTMLElement = card()) => {
    const button = toggle(scope);

    if (button) await act(async () => button.click());
};

/** The card's words, excluding decorative SVG content. */
function text(scope: HTMLElement = card()): string | null {
    const copy = scope.cloneNode(true) as HTMLElement;

    copy.querySelectorAll('svg').forEach(svg => svg.remove());

    return copy.textContent;
}

/** Draws the calls as a stream of r-orch-1, then again once the streams the cards read have been fetched. A card opens its sub-agent as the app's links do (`useStreamLinks`). */
async function draw(calls: StreamItemBody[], active = true, given: StreamLinks = {}) {
    const links: StreamLinks = {
        onOpenRun: runId => void openRun(store, store.selectedProject!, ui(), runId),
        ...given,
    };
    const items: StreamItem[] = calls.map((body, index) => ({
        id: `i-${index}`,
        runId: 'r-orch-1',
        seq: index + 1,
        at: index,
        body,
    }));
    const render = () =>
        act(async () =>
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <StreamView items={items} active={active} links={links} />
                </RootStoreProvider>
            )
        );

    await render();
    await render();
}

describe("the card of an agent's own sub-agent", () => {
    it('promotes a linked tool into a card when its child arrives, including in finished work', async () => {
        const project = store.selectedProject!;
        const child = project.runs.get('r-na-01')!;
        const call: ToolBody = {
            ...fixtureCall('tc-agent-1'),
            name: 'Task: read hello.txt',
            input: { _toolName: 'task', prompt: 'Read hello.txt' },
        };
        const items: StreamItem[] = [
            { id: 'question', runId: 'r-orch-1', seq: 0, at: 0, body: { kind: 'user', text: 'Read it' } },
            {
                id: 'other',
                runId: 'r-orch-1',
                seq: 1,
                at: 1,
                body: { ...call, toolCallId: 'other', name: 'Task: unrelated' },
            },
            { id: 'call', runId: 'r-orch-1', seq: 2, at: 2, body: call },
            { id: 'answer', runId: 'r-orch-1', seq: 3, at: 3, body: { kind: 'assistant', text: 'Done', done: true } },
        ];
        runInAction(() => project.runs.delete(child.id));
        const opened = vi.fn();
        await act(async () =>
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <StreamView items={items} links={{ onOpenRun: opened }} />
                </RootStoreProvider>
            )
        );
        const worked = [...container.querySelectorAll('button')].find(button =>
            button.textContent?.startsWith('Worked')
        )!;
        await act(async () => worked.click());
        const groupButton = () =>
            [...container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find(
                button => !button.textContent?.startsWith('Worked')
            )!;
        expect(groupButton().textContent).toContain('Used 2 tools');
        expect(cards()).toHaveLength(0);

        await act(async () => {
            runInAction(() => project.runs.set(child.id, child));
        });
        expect(groupButton().textContent).toContain('Used 1 tool, ran 1 subagent');
        await act(async () => groupButton().click());
        expect(cards()).toHaveLength(1);
        expect(card().getAttribute('data-outcome')).toBe('finished');
        // The snapshot said only that there is a report: the card read it.
        expect(child.result).toBeUndefined();
        const report = createFixtureData().runs.find(run => run.id === child.id)!.result!;
        expect(text()).not.toContain(report);
        await expand();
        expect(text()).toContain(report);
        await act(async () => opener()!.click());
        expect(opened).toHaveBeenCalledWith(child.id);
        expect(container.textContent).toContain('Task: unrelated');
    });

    it('asks for the report again when the connection was lost under the first read, and not when it was refused', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            const reports = vi.spyOn(FixtureTransport.prototype, 'getChildResults');
            reports.mockRejectedValueOnce(new TransportError('Lost the connection', 503));
            await draw([{ ...fixtureCall('tc-agent-1'), output: undefined }]);
            await expand();
            const report = createFixtureData().runs.find(run => run.id === 'r-na-01')!.result!;
            expect(text()).not.toContain(report);
            await act(() => vi.advanceTimersByTimeAsync(CHILD_RESULTS_RETRY_MS));
            await expand();
            expect(text()).toContain(report);
            expect(reports).toHaveBeenCalledTimes(2);

            reports.mockRejectedValueOnce(new TransportError('No such run', 404));
            await act(async () => void (await store.selectedProject!.load()));
            await act(() => vi.advanceTimersByTimeAsync(CHILD_RESULTS_RETRY_MS * 3));
            expect(reports).toHaveBeenCalledTimes(3);
        } finally {
            vi.useRealTimers();
            vi.restoreAllMocks();
        }
    });

    it('keeps the sub-agent card and its link when an image result cannot be displayed', async () => {
        await draw([{ ...fixtureCall('tc-agent-1'), imageError: 'Image unavailable' }]);

        expect(card().getAttribute('data-outcome')).toBe('finished');
        expect(container.querySelector('[role="status"]')?.textContent).toBe('Image unavailable');
        await act(async () => opener()!.click());
        expect(ui().runId).toBe('r-na-01');
    });

    it('reads what the sub-agent was asked to do and that it finished, reveals its report on Show message, and opens the native child the call started', async () => {
        await draw([fixtureCall('tc-agent-1')]);

        expect(text()).toBe('Map the booking flowFinished');
        expect(toggle()?.getAttribute('aria-label')).toBe('Show message');
        expect(card().getAttribute('data-outcome')).toBe('finished');
        expect(card().getAttribute('aria-busy')).toBeNull();

        await expand();
        expect(text()).toContain(
            'Three step components in src/booking/steps.tsx share one context; the price is computed only on the last step.'
        );

        await act(async () => opener()!.click());

        expect(ui().runId).toBe('r-na-01');
    });

    it('brings its child back from the archive before it opens it, since the archived one has no row and the card is how it is found', async () => {
        await store.command({ type: 'run.setArchived', runId: 'r-na-01', archived: true });
        await vi.waitFor(() => expect(store.selectedProject!.runs.get('r-na-01')?.archivedAt).toBeDefined());
        await draw([fixtureCall('tc-agent-1')]);

        // The card still finds the archived child: it says how the sub-agent ended and has a title to press.
        expect(card().getAttribute('data-outcome')).toBe('finished');

        await act(async () => opener()!.click());
        await vi.waitFor(() => expect(store.selectedProject!.runs.get('r-na-01')?.archivedAt).toBeUndefined());

        expect(ui().runId).toBe('r-na-01');
    });

    it('shimmers what the sub-agent was asked to do while the call runs, with what the child does now as its one live line', async () => {
        const runs = store.selectedProject!.runs;
        const child = runs.get('r-na-02')!;
        // Another parent reused the call id; it must not supply this card's status, activity or navigation.
        runInAction(() => {
            runs.set(child.id, { ...child, engine: 'codex' });
            runs.set('other-child', {
                ...child,
                id: 'other-child',
                parentRunId: 'other-parent',
                status: 'succeeded',
                summary: 'Other task',
                createdAt: child.createdAt + 1,
            });
        });
        await draw([fixtureCall('tc-agent-2')]);

        expect(text()).toBe('Find where the price is computedSearching useBookingPrice');
        expect(card().getAttribute('data-outcome')).toBeNull();
        expect(card().getAttribute('aria-busy')).toBe('true');
        expect(card().querySelector('svg[data-provider="codex"]')).not.toBeNull();
        expect(described()).toBe('Searching useBookingPrice');

        await act(async () => opener()!.click());

        expect(ui().runId).toBe('r-na-02');
    });

    it('shimmers its verb instead when the child was given no purpose, and names it by its type after', async () => {
        const runs = store.selectedProject!.runs;

        runInAction(() => runs.set('r-na-02', { ...runs.get('r-na-02')!, summary: '' }));
        await draw([fixtureCall('tc-agent-2')]);

        expect(text()).toBe('ExploringSearching useBookingPrice');
        expect(described()).toBe('Searching useBookingPrice');

        runInAction(() => runs.set('r-na-02', { ...runs.get('r-na-02')!, status: 'succeeded', result: 'Found it.' }));
        await draw([{ ...fixtureCall('tc-agent-2'), state: 'done', output: 'Found it.' }]);

        expect(text()).toBe('Explore agentFinished');
        expect(toggle()?.getAttribute('aria-label')).toBe('Show message');
        await expand();
        expect(text()).toContain('Found it.');
    });

    it("says a failed sub-agent failed, reveals its run's error on Show message, and opens it", async () => {
        await draw([fixtureCall('tc-agent-4')]);

        expect(text()).toBe('Weekend pricing rulesFailed');
        expect(toggle()?.getAttribute('aria-label')).toBe('Show message');
        expect(card().getAttribute('data-outcome')).toBe('failed');

        await expand();
        expect(text()).toContain('Typecheck failed in 3 files and the run could not repair them.');

        await act(async () => opener()!.click());

        expect(ui().runId).toBe('r-na-04');
    });

    it("says the agent was interrupted when the stream's run is over and the call never ended", async () => {
        runInAction(() => store.selectedProject!.runs.delete('r-na-02'));
        await draw([fixtureCall('tc-agent-2')], false);

        expect(text()).toBe('Explore agentInterrupted');
        expect(card().getAttribute('data-outcome')).toBe('interrupted');
        expect(card().getAttribute('aria-busy')).toBeNull();
    });

    it('says the agent was interrupted when its child ended with the turn while the call never did, though the run works again', async () => {
        const runs = store.selectedProject!.runs;

        // The turn was stopped mid-call and the person wrote again: the run is going, the old call is still `running`, its child was cancelled.
        runInAction(() =>
            runs.set('r-na-02', {
                ...runs.get('r-na-02')!,
                status: 'cancelled',
                statusReason: 'The parent run ended its turn',
            })
        );
        await draw([fixtureCall('tc-agent-2')]);

        expect(text()).toBe('Find where the price is computedInterrupted');
        expect(card().getAttribute('aria-busy')).toBeNull();
    });

    it('is finished the moment its child is, though its call has not returned yet, not interrupted in between', async () => {
        const runs = store.selectedProject!.runs;

        runInAction(() => runs.set('r-na-02', { ...runs.get('r-na-02')!, status: 'succeeded', result: 'Found it.' }));
        await draw([fixtureCall('tc-agent-2')]);

        expect(text()).toBe('Find where the price is computedFinished');
        expect(toggle()?.getAttribute('aria-label')).toBe('Show message');
        expect(card().getAttribute('data-outcome')).toBe('finished');
        expect(card().getAttribute('aria-busy')).toBeNull();
        await expand();
        expect(text()).toContain('Found it.');
    });

    it('keeps working while its child does after its call returned, as a background sub-agent does', async () => {
        await draw([{ ...fixtureCall('tc-agent-2'), state: 'done', output: 'Started in the background' }]);

        expect(text()).toBe('Find where the price is computedSearching useBookingPrice');
        expect(card().getAttribute('aria-busy')).toBe('true');
    });

    it('keeps a child waiting for background work live when the parent and its call have ended', async () => {
        const runs = store.selectedProject!.runs;
        runInAction(() => runs.set('r-na-02', { ...runs.get('r-na-02')!, status: 'waiting_background' }));
        await draw([{ ...fixtureCall('tc-agent-2'), state: 'done' }], false);

        expect(card().getAttribute('data-outcome')).toBeNull();
        expect(card().getAttribute('aria-busy')).toBe('true');
        expect(described()).toBe('Waiting for background work');
        await act(async () => runInAction(() => runs.set('r-na-02', { ...runs.get('r-na-02')!, awaitingUser: true })));
        expect(described()).toBe('Waiting for you');
        await act(async () => opener()!.click());
        expect(ui().runId).toBe('r-na-02');
    });

    it('says what its child says when the call returned: stopped alone is interrupted, failed is failed with its reason', async () => {
        const runs = store.selectedProject!.runs;
        const done = { ...fixtureCall('tc-agent-2'), state: 'done' as const, output: 'Done' };

        runInAction(() => runs.set('r-na-02', { ...runs.get('r-na-02')!, status: 'cancelled' }));
        await draw([done]);

        expect(text()).toBe('Find where the price is computedInterrupted');

        runInAction(() =>
            runs.set('r-na-02', { ...runs.get('r-na-02')!, status: 'failed', error: 'The session ended unexpectedly' })
        );
        await draw([done]);

        expect(text()).toBe('Find where the price is computedFailed');
        expect(toggle()?.getAttribute('aria-label')).toBe('Show message');
        await expand();
        expect(text()).toContain('The session ended unexpectedly');
    });

    it('keeps the error of the call when its child has none to give', async () => {
        const runs = store.selectedProject!.runs;

        runInAction(() => runs.set('r-na-04', { ...runs.get('r-na-04')!, error: '' }));
        await draw([fixtureCall('tc-agent-4')]);

        await expand();
        expect(text()).toContain('Typecheck failed in 3 files and the run could not repair them.');
    });

    it('says the agent was interrupted when it was stopped, not that it failed, and adds no report of its own', async () => {
        await draw([{ ...fixtureCall('tc-agent-2'), state: 'error', error: STOPPED_TOOL }]);

        expect(text()).toBe('Find where the price is computedInterrupted');
        expect(card().getAttribute('data-outcome')).toBe('interrupted');
    });

    it("reveals a failed call's error on Show message, and has no title button when the agent reported no child", async () => {
        await draw([
            {
                kind: 'tool',
                toolCallId: 'tc-lonely',
                name: 'Task',
                input: { subagent_type: 'Plan' },
                state: 'error',
                error: 'The sub-agent stopped',
            },
        ]);

        expect(text()).toBe('Plan agentFailed');
        expect(toggle()?.getAttribute('aria-label')).toBe('Show message');
        await expand();
        expect(text()).toContain('The sub-agent stopped');
        expect(opener()).toBeNull();
    });

    it('stays a plain compact row, starting, for a running call of an agent that reports nothing about it', async () => {
        await draw([
            {
                kind: 'tool',
                toolCallId: 'tc-codex',
                name: 'spawnAgent',
                input: { prompt: 'Look around' },
                state: 'running',
            },
        ]);

        expect(text()).toBe('Running agentStarting…');
        expect(opener()).toBeNull();
    });

    it('is named by the call alone, not by the placeholder name the daemon gives a child the call does not name', async () => {
        const runs = store.selectedProject!.runs;

        runInAction(() =>
            runs.set('r-na-x', {
                ...runs.get('r-na-01')!,
                id: 'r-na-x',
                name: 'Sub-agent',
                summary: '',
                result: undefined,
                parentToolCallId: 'tc-unnamed',
            })
        );
        await draw([
            {
                kind: 'tool',
                toolCallId: 'tc-unnamed',
                name: 'Agent',
                input: { description: 'Look around', prompt: 'Look around' },
                state: 'done',
                output: 'Done',
            },
        ]);

        expect(text()).toBe('AgentFinished');
        expect(opener()).not.toBeNull();
    });

    it('draws an Antigravity invoke_subagent call as a compact sub-agent row instead of raw tool JSON', async () => {
        await draw([
            {
                kind: 'tool',
                toolCallId: 'tc-agy',
                name: 'invoke_subagent',
                input: { Role: 'Test Subagent', TypeName: 'research', Prompt: 'Read package.json', Model: 'flash' },
                state: 'running',
            },
        ]);

        expect(text()).toBe('Running Test SubagentStarting…');
        expect(opener()).toBeNull();

        await draw([
            {
                kind: 'tool',
                toolCallId: 'tc-agy',
                name: 'invoke_subagent',
                input: { Role: 'Test Subagent', TypeName: 'research', Prompt: 'Read package.json', Model: 'flash' },
                state: 'done',
                output: 'Confirmed: ran as a sub-agent',
            },
        ]);

        expect(text()).toBe('Test SubagentFinished');
        expect(toggle()?.getAttribute('aria-label')).toBe('Show message');
        expect(card().getAttribute('data-outcome')).toBe('finished');
        expect(opener()).toBeNull();
        await expand();
        expect(text()).toContain('Confirmed: ran as a sub-agent');
        await expand();

        await draw([
            {
                kind: 'tool',
                toolCallId: 'tc-agy-err',
                name: 'invoke_subagent',
                input: { TypeName: 'research', Prompt: 'Read package.json' },
                state: 'error',
                error: 'Subagent failed',
            },
        ]);

        expect(text()).toBe('Research agentFailed');
        expect(toggle()?.getAttribute('aria-label')).toBe('Show message');
        expect(card().getAttribute('data-outcome')).toBe('failed');
        expect(opener()).toBeNull();
        await expand();
        expect(text()).toContain('Subagent failed');
    });

    it('previews a running linked child run by its summary in WorkingLine when folded into a live ToolGroup', async () => {
        const linkedCall: ToolBody = {
            ...fixtureCall('tc-agent-2'),
            name: 'Task: custom tool',
            input: { prompt: 'Check price' },
            state: 'running',
        };
        const items: StreamItem[] = [
            {
                id: 'i-read',
                runId: 'r-orch-1',
                seq: 1,
                at: 1,
                body: {
                    kind: 'tool',
                    toolCallId: 'tc-read',
                    name: 'Read',
                    input: { file_path: 'a.ts' },
                    state: 'done',
                },
            },
            { id: 'i-sub', runId: 'r-orch-1', seq: 2, at: 2, body: linkedCall },
        ];

        await act(async () =>
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <StreamView items={items} active working />
                </RootStoreProvider>
            )
        );

        expect(container.querySelector('[role="status"]')?.textContent).toBe('Find where the price is computed');
    });
});

const threadNotices = () => [...container.querySelectorAll<HTMLElement>('[data-slot="thread-notice"]')];
const phaseTrigger = () => container.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
const expandPhase = async () => {
    await act(async () => phaseTrigger().click());
};

describe('the card family', () => {
    const notices: ThreadNotice[] = [
        { chatId: 'c-6b', title: 'Write the refund tests', outcome: 'finished', text: '14 cases, all passing.' },
        { chatId: 'c-6c', title: 'Migrate the payments table', outcome: 'failed', text: 'The column already exists' },
        { chatId: 'c-6d', title: 'Fix login', outcome: 'interrupted' },
    ];
    const notice: StreamItemBody = { kind: 'user', text: '', from: { kind: 'threadNotice', threads: notices } };

    /** A stream of r-orch-1: a notice of threads that stopped, then a finished, a failed, an interrupted and a running sub-agent. */
    const mixed = (): StreamItemBody[] => [
        notice,
        fixtureCall('tc-agent-1'),
        fixtureCall('tc-agent-4'),
        { ...fixtureCall('tc-agent-3'), state: 'error', error: STOPPED_TOOL },
        fixtureCall('tc-agent-2'),
    ];

    it('folds sub-agents and stopped threads into one phase and renders them with the same compact row when expanded', async () => {
        await draw(mixed());

        expect(phaseTrigger().textContent).toContain('3 threads finished, ran 4 subagents');
        expect(threadNotices()).toHaveLength(0);
        expect(cards()).toHaveLength(0);

        await expandPhase();

        expect(threadNotices().map(found => text(found))).toEqual([
            'Write the refund testsFinished',
            'Migrate the payments tableFailed',
            'Fix loginInterrupted',
        ]);
        expect(cards().map(found => text(found))).toEqual([
            'Map the booking flowFinished',
            'Weekend pricing rulesFailed',
            'Update the booking formInterrupted',
            'Find where the price is computedSearching useBookingPrice',
        ]);
        expect(cards().map(found => found.getAttribute('data-outcome'))).toEqual([
            'finished',
            'failed',
            'interrupted',
            null,
        ]);
        const head = (found: HTMLElement) => found.firstElementChild as HTMLElement;

        expect(
            [...threadNotices(), ...cards()].every(
                found => head(found).querySelector('svg') && head(found).querySelector('[class*="noticeTitle"]')
            )
        ).toBe(true);
    });

    it('opens the page of a sub-agent and the chat of a thread from a press on the title', async () => {
        const onOpenChat = vi.fn();

        await draw(mixed(), true, { onOpenChat, hasChat: () => true });
        await expandPhase();

        await act(async () => opener(threadNotices()[1])!.click());

        expect(onOpenChat).toHaveBeenCalledWith('c-6c');

        await act(async () => opener(cards()[0])!.click());

        expect(ui().runId).toBe('r-na-01');
    });

    it('has no title button on a thread the project no longer has', async () => {
        await draw(mixed(), true, { onOpenChat: vi.fn(), hasChat: chatId => chatId !== 'c-6b' });
        await expandPhase();

        expect(opener(threadNotices()[0])).toBeNull();
        expect(opener(threadNotices()[1])).not.toBeNull();
    });

    it('keeps both sub-agent reports and thread notices collapsed until Show message is pressed', async () => {
        const runs = store.selectedProject!.runs;
        const long = Array.from({ length: 30 }, (_, line) => `Line ${line + 1} of the report`).join('\n\n');

        runInAction(() => runs.set('r-na-01', { ...runs.get('r-na-01')!, result: long }));
        await draw([notice, fixtureCall('tc-agent-1')]);
        await expandPhase();

        const subagent = cards()[0];
        const refunds = threadNotices()[0];

        expect(toggle(subagent)?.getAttribute('aria-label')).toBe('Show message');
        expect(toggle(subagent)?.getAttribute('aria-expanded')).toBe('false');
        expect(subagent.textContent).not.toContain('Line 1 of the report');
        expect(refunds.textContent).not.toContain('14 cases, all passing.');

        await expand(subagent);

        expect(toggle(subagent)?.getAttribute('aria-label')).toBe('Hide message');
        expect(toggle(subagent)?.getAttribute('aria-expanded')).toBe('true');
        expect(subagent.textContent).toContain('Line 30 of the report');
        // The toggle belongs to the report: it does not open the sub-agent.
        expect(ui().runId).not.toBe('r-na-01');

        await expand(refunds);

        expect(refunds.textContent).toContain('14 cases, all passing.');
    });

    it('has no toggle when a sub-agent has no report', async () => {
        await draw([{ ...fixtureCall('tc-agent-1'), state: 'done', output: '' }]);
        runInAction(() => {
            const run = store.selectedProject!.runs.get('r-na-01')!;
            store.selectedProject!.runs.set('r-na-01', { ...run, result: '' });
        });
        await draw([{ ...fixtureCall('tc-agent-1'), state: 'done', output: '' }]);

        expect(toggle()).toBeUndefined();
    });
});
