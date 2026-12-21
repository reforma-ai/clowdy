// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { RunningAgents } from './RunningAgents';
import { summaryWork } from './runningAgentRows';
import { ComposerBannerVariantContext } from './summaryContext';

import type { BackgroundItem, Chat, Run } from '@clowdy/protocol';
import type { KeyValueStorage } from '../../stores/storage';

vi.mock('@clowdy/components/Toast', () => ({
    toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn(), show: vi.fn() },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/*
 * The strip above the message box of c-1, whose orchestrator r-orch-1 has the native sub-agents r-na-03 (a general-purpose one, writing) and r-na-02
 * (Explore, searching) at work, and of c-5, whose orchestrator r-orch-5 waits for two commands it started in the background. The test build has no
 * MobX observer plugin, so the view is drawn again by hand after a change.
 */

const memoryStorage = (): KeyValueStorage => {
    const data: Record<string, string> = {};

    return { getItem: key => data[key] ?? null, setItem: (key, value) => void (data[key] = value) };
};

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;
let data: ReturnType<typeof createFixtureData>;

beforeEach(async () => {
    data = createFixtureData();
    store = new RootStore(new FixtureTransport({ data }), {
        storage: memoryStorage(),
        initialUi: { agentsFolded: false },
    });
    await store.load();
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
});

const ui = () => store.ui.forProject(FIXTURE_PROJECT_ID);
const lines = () =>
    [...container.querySelectorAll('[aria-label="Work in progress"] > div')].flatMap(line => {
        if (line.className.includes('agentRows') || !line.className) {
            return [...line.querySelectorAll('[class*="status"]')].filter(row => !row.closest('[inert]'));
        }
        return line.textContent?.match(/^(Background commands|Background work)\d+ running$/) ? [] : [line];
    });
/** The line over the agents' rows, when there is one. */
const header = () => lines().find(line => line.querySelector('button[aria-expanded]'));
const toggle = () => header()!.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
/** The rows of the strip: every line but the header. */
const rows = () => lines().filter(line => line !== header());
/** The buttons of a line by their words or accessible name. */
const buttons = (line: Element | undefined) =>
    [...(line?.querySelectorAll('button') ?? [])].map(
        button => button.textContent || button.getAttribute('aria-label')
    );
const runs = () => store.selectedProject!.runs;
/** Sets a run in the demo daemon and in what the app shows of it, so a command finds the run the strip draws. */
function put(run: Run) {
    const index = data.runs.findIndex(candidate => candidate.id === run.id);

    if (index >= 0) data.runs[index] = structuredClone(run);
    else data.runs.push(structuredClone(run));

    runs().set(run.id, run);
}
const background = (...titles: string[]) =>
    titles.map((title, index) => ({ id: `bg-${index + 1}`, kind: 'command' as const, title }));
const render = (chatId: string) =>
    act(async () =>
        reactRoot.render(
            <RootStoreProvider value={store}>
                <RunningAgents chat={store.selectedProject!.chats.get(chatId)!} />
            </RootStoreProvider>
        )
    );

/** Draws the strip, then again once the streams of the agents at work have been fetched. */
async function draw(chatId = 'c-1') {
    await render(chatId);
    await render(chatId);
    const commands = [...container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find(button =>
        /^(Background commands|Background work)\d+ running$/.test(button.textContent ?? '')
    );
    if (commands?.getAttribute('aria-expanded') === 'false') await act(async () => commands.click());
}

describe('RunningAgents', () => {
    it('shows names and progress with individual Stop controls', async () => {
        await draw();

        expect(
            rows().map(row => [
                row.querySelector('button')?.textContent,
                [...row.querySelectorAll('button')].at(1)?.textContent,
            ])
        ).toEqual([
            [expect.stringMatching(/^Update the booking form.*5 calls$/), 'Stop'],
            [expect.stringMatching(/^Find where the price is computed.*1 call$/), 'Stop'],
        ]);
    });

    it('updates native progress and omits counts until its stream is ready', async () => {
        vi.useFakeTimers();
        const now = Date.now();
        put({ ...runs().get('r-na-02')!, startedAt: now - 5000 });
        await draw();
        const stream = store.streams.of('r-na-02');
        const row = rows()[1];
        expect(row.textContent).toContain('5s');
        expect(row.textContent).toContain('1 call');

        stream.status = 'loading';
        await render('c-1');
        expect(rows()[1].textContent).not.toContain('call');
        stream.status = 'failed';
        await render('c-1');
        expect(rows()[1].textContent).not.toContain('call');
        stream.status = 'ready';
        const tool = stream.items.find(item => item.body.kind === 'tool')!;
        stream.upsert({ ...tool, id: 'new-tool', seq: tool.seq + 100 });
        await render('c-1');
        expect(rows()[1].textContent).toContain('2 calls');

        vi.setSystemTime(now + 3000);
        await act(async () => vi.advanceTimersByTime(1000));
        expect(rows()[1].textContent).toContain('9s');
        vi.useRealTimers();
    });

    it('opens the run a row stands for, and Stop cancels that run alone', async () => {
        await draw();

        const command = vi.spyOn(store, 'command');
        const [general, explore] = rows();

        await act(async () => explore.querySelector('button')!.click());
        expect(ui().runId).toBe('r-na-02');

        await act(async () => [...general.querySelectorAll('button')][1].click());
        expect(command).toHaveBeenCalledWith({ type: 'run.cancel', runId: 'r-na-03' });
        await vi.waitFor(() => expect(runs().get('r-na-03')?.status).toBe('cancelled'));
        // Nothing else stopped, the orchestrator included.
        expect([runs().get('r-orch-1')?.status, runs().get('r-na-02')?.status]).toEqual(['running', 'running']);
    });

    it("stops a sub-agent of the session alone from its row, with the orchestrator's turn running", async () => {
        await draw();

        const command = vi.spyOn(store, 'command');

        await act(async () => [...rows()[1].querySelectorAll('button')][1].click());
        expect(command).toHaveBeenCalledWith({ type: 'run.cancel', runId: 'r-na-02' });
        await vi.waitFor(() => expect(runs().get('r-na-02')?.status).toBe('cancelled'));
        expect([runs().get('r-orch-1')?.status, runs().get('r-na-03')?.status]).toEqual(['running', 'running']);
    });

    it('has no Stop on a sub-agent whose session cannot end it alone: the composer stops the run', async () => {
        put({ ...runs().get('r-na-02')!, canStopAlone: undefined });
        await draw();

        expect(rows().map(row => buttons(row).slice(1))).toEqual([['Stop'], []]);
    });

    it('draws nothing while no agent of the chat works', async () => {
        await draw('c-2');

        expect(container.innerHTML).toBe('');
    });
});

describe('RunningAgents, the header', () => {
    it('shows the running count without Stop all', async () => {
        await draw();

        expect(lines().map(line => line.textContent)).toEqual([
            'Agents2 running',
            expect.stringContaining('Update the booking form'),
            expect.stringContaining('Find where the price is computed'),
        ]);
        expect(lines()[0]).toBe(header());
    });

    it('has no Stop all with one agent that can stop alone', async () => {
        put({ ...runs().get('r-na-03')!, status: 'succeeded' });
        await draw();

        expect(lines().map(line => line.textContent)).toEqual([
            'Agents1 running',
            expect.stringContaining('Find where the price is computed'),
        ]);
        expect(buttons(header())).toEqual([toggle().textContent]);
        expect(buttons(rows()[0]).slice(1)).toEqual(['Stop']);
    });

    it('counts agents that cannot stop alone', async () => {
        put({ ...runs().get('r-na-02')!, canStopAlone: undefined });
        await draw();

        expect(lines().map(line => line.textContent)).toEqual([
            'Agents2 running',
            expect.stringContaining('Update the booking form'),
            expect.stringContaining('Find where the price is computed'),
        ]);
        expect(buttons(header())).toEqual([toggle().textContent]);
    });

    it('keeps all eight agents reachable', async () => {
        for (const id of ['r-na-03', 'r-na-02']) runs().set(id, { ...runs().get(id)!, status: 'succeeded' });

        for (let index = 1; index <= 8; index++) {
            put({
                ...runs().get('r-na-03')!,
                id: `r-many-${index}`,
                name: 'Explore',
                status: 'running',
                createdAt: 100 + index,
            });
        }

        await draw();

        expect(toggle().textContent).toBe('Agents8 running');
        expect(lines()).toHaveLength(9);
        expect(lines()[0]).toBe(header());
        expect(buttons(header())).toEqual([toggle().textContent]);
        expect(rows()).toHaveLength(8);
        expect(rows().every(row => buttons(row).at(-1) === 'Stop')).toBe(true);
        expect(buttons(rows().at(-1)).at(-1)).toBe('Stop');
    });

    it("is not drawn when the strip has only background rows: that row's Stop ends the run, and a command row is no agent", async () => {
        await draw('c-5');

        expect(header()).toBeUndefined();
        expect(lines().map(line => line.textContent)).toEqual([
            'Command: bun run testStop',
            'Command: bun run typecheck',
        ]);
    });
});

/**
 * c-5 waits for background work with a sub-agent among it: the orchestrator's Agent call `tc-agent-5` started the native child r-na-05, which works
 * (its item in the list is named by that call), besides the command bg-1 that has no run of its own.
 */
function waitWithSubagent(
    items = [
        { id: 'bg-1', kind: 'command' as const, title: 'bun run test' },
        { id: 'tc-agent-5', kind: 'subagent' as const, title: 'Explore' },
    ],
    canStopAlone = true
) {
    put({ ...runs().get('r-orch-5')!, background: items });
    put({
        id: 'r-na-05',
        projectId: FIXTURE_PROJECT_ID,
        rootRunId: 'r-orch-5',
        parentRunId: 'r-orch-5',
        role: 'executor',
        origin: 'native',
        parentToolCallId: 'tc-agent-5',
        ...(canStopAlone && { canStopAlone }),
        name: 'Explore',
        summary: 'Find where the price is computed',
        status: 'running',
        engine: 'claude',
        createdAt: 1,
    });
}

describe('RunningAgents, folding the rows', () => {
    it('folds from the title and keeps the running count before the chevron', async () => {
        await draw();

        expect(toggle().getAttribute('aria-expanded')).toBe('true');
        expect(toggle().textContent).toBe('Agents2 running');

        const title = [...toggle().querySelectorAll('span')].find(element => element.textContent === 'Agents')!;
        await act(async () => title.click());
        await draw();

        expect(ui().agentsFolded('c-1')).toBe(true);
        expect(lines()).toEqual([header()]);
        expect(header()!.textContent).toBe('Agents2 running');
        expect(toggle().getAttribute('aria-expanded')).toBe('false');
        expect(toggle().textContent).toBe('Agents2 running');
    });

    it('shows the rows again from the chevron, and keeps the fold for that chat alone', async () => {
        await draw();
        await act(async () => toggle().click());
        await draw('c-6');

        expect(toggle().getAttribute('aria-expanded')).toBe('true');
        await act(async () => toggle().click());
        await draw('c-6');
        expect(lines()).toEqual([header()]);
        expect(header()!.textContent).toBe('Agents2 running');

        await act(async () =>
            toggle()
                .querySelector('svg')!
                .dispatchEvent(new MouseEvent('click', { bubbles: true }))
        );
        await draw('c-6');

        expect(ui().agentsFolded('c-6')).toBe(false);
        expect(
            rows().map(
                row =>
                    row
                        .querySelector('button[aria-label]')
                        ?.getAttribute('aria-label')
                        ?.replace(/^Open /, '')
                        .split('.')[0] ?? row.textContent?.split(', ')[0]
            )
        ).toEqual(['Fix the price rounding', 'Load test the checkout']);

        await draw('c-1');
        expect(toggle().getAttribute('aria-expanded')).toBe('false');
        expect(lines()).toEqual([header()]);
    });

    it('starts another chat folded, and restores an expanded chat when returning to it', async () => {
        store.dispose();
        store = new RootStore(new FixtureTransport({ data }), { storage: memoryStorage() });
        await store.load();
        await draw('c-1');
        expect(toggle().getAttribute('aria-expanded')).toBe('false');
        expect(rows()).toEqual([]);

        await act(async () => toggle().click());
        await draw('c-1');
        expect(toggle().getAttribute('aria-expanded')).toBe('true');
        expect(rows()).toHaveLength(2);

        await draw('c-6');
        expect(toggle().getAttribute('aria-expanded')).toBe('false');
        expect(rows()).toEqual([]);

        await draw('c-1');
        expect(toggle().getAttribute('aria-expanded')).toBe('true');
        expect(rows()).toHaveLength(2);
    });

    it('keeps background work visible when agents are folded, including tasks that cannot stop alone', async () => {
        put({
            ...runs().get('r-orch-1')!,
            background: [{ id: 'bg-task', kind: 'task', title: 'Monitor: Build' }],
        });
        ui().toggleAgentsFolded('c-1');
        await render('c-1');

        const disclosure = [...container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find(
            button => button.textContent === 'Background work1 running'
        )!;
        expect(disclosure.getAttribute('aria-expanded')).toBe('false');
        await act(async () => disclosure.click());
        expect(rows().map(row => row.textContent)).toEqual(['Monitor: Build']);
        await act(async () => disclosure.click());
        expect(rows()).toEqual([]);
    });

    it('groups a background sub-agent without an agent row', async () => {
        put({
            ...runs().get('r-orch-5')!,
            background: [{ id: 'bg-child', kind: 'subagent', title: 'Explore' }],
        });
        await render('c-5');
        const disclosure = container.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
        expect(disclosure.textContent).toBe('Background work1 running');
        await act(async () => disclosure.click());
        expect(rows().map(row => row.textContent)).toEqual(['Sub-agent: Explore']);
    });

    it('keeps the commands section independent of the agents fold', async () => {
        put({
            ...runs().get('r-orch-1')!,
            background: [{ id: 'bg-1', kind: 'command', title: 'command 1', canStopAlone: true }],
        });
        ui().toggleAgentsFolded('c-1');
        await draw();
        expect(rows().map(row => row.textContent)).toEqual(['Command: command 1Stop']);

        await draw('c-5');
        expect(header()).toBeUndefined();
        expect(rows().map(row => row.textContent)).toEqual(['Command: bun run testStop', 'Command: bun run typecheck']);
    });
});

describe('RunningAgents, a sub-agent of a session that waits', () => {
    it('is one row of its own, which the background row does not count again', async () => {
        waitWithSubagent();
        await draw('c-5');

        expect(rows().map(row => row.textContent)).toEqual([
            'Find where the price is computedStop',
            'Command: bun run test',
        ]);
        // One agent: its own Stop is enough, so there is no Stop all.
        expect(toggle().textContent).toBe('Agents1 running');
    });

    it("leaves no background row when every open item has a run, and the sub-agent's row has a Stop that stops it alone, not the run", async () => {
        waitWithSubagent([{ id: 'tc-agent-5', kind: 'subagent', title: 'Explore' }]);
        await draw('c-5');

        expect(rows().map(row => buttons(row))).toEqual([['Find where the price is computed', 'Stop']]);

        const command = vi.spyOn(store, 'command');

        await act(async () => [...rows()[0].querySelectorAll('button')][1].click());
        expect(command).toHaveBeenCalledWith({ type: 'run.cancel', runId: 'r-na-05' });
        await vi.waitFor(() => expect(runs().get('r-na-05')?.status).toBe('cancelled'));
        // The run waits on, and the sub-agent has left its list of open work.
        expect(runs().get('r-orch-5')?.status).toBe('waiting_background');
        expect(runs().get('r-orch-5')?.background).toEqual([]);
    });

    it("opens the sub-agent's run from its row", async () => {
        waitWithSubagent([{ id: 'tc-agent-5', kind: 'subagent', title: 'Explore' }]);
        await draw('c-5');
        await act(async () => rows()[0].querySelector('button')!.click());
        expect(ui().runId).toBe('r-na-05');
    });

    it('counts the sub-agent again when its run is not at work, so nothing open goes unlisted', async () => {
        waitWithSubagent();
        put({ ...runs().get('r-na-05')!, status: 'succeeded' });
        await draw('c-5');

        expect(rows().map(row => row.textContent)).toEqual(['Command: bun run test', 'Sub-agent: Explore']);
        expect(header()).toBeUndefined();
    });

    it("has Stop on the row while the orchestrator's own turn runs too", async () => {
        waitWithSubagent([{ id: 'tc-agent-5', kind: 'subagent', title: 'Explore' }]);
        put({ ...runs().get('r-orch-5')!, status: 'running' });
        await draw('c-5');

        expect(rows().map(row => buttons(row))).toEqual([['Find where the price is computed', 'Stop']]);
    });

    it('has no Stop on a sub-agent whose session cannot end it alone, however the orchestrator waits', async () => {
        waitWithSubagent([{ id: 'tc-agent-5', kind: 'subagent', title: 'Explore' }], false);
        await draw('c-5');

        expect(rows().map(row => buttons(row))).toEqual([['Find where the price is computed']]);
        expect(buttons(header())).toEqual([toggle().textContent]);
    });

    it('has no Stop all label anywhere in the strip', async () => {
        waitWithSubagent([{ id: 'tc-agent-5', kind: 'subagent', title: 'Explore' }], false);
        await draw('c-5');

        expect(container.textContent).not.toContain('Stop all');
    });
});

describe('RunningAgents, the background row', () => {
    /** c-5's two commands, neither of which the agent lets the person stop alone: both are counted. */
    const unstoppable = () =>
        put({
            ...runs().get('r-orch-5')!,
            background: [
                { id: 'bg-1', kind: 'command', title: 'bun run test' },
                { id: 'bg-2', kind: 'command', title: 'bun run typecheck' },
            ],
        });

    it('counts what the orchestrator has open in the background that cannot be stopped alone', async () => {
        unstoppable();
        await draw('c-5');

        expect(rows().map(row => row.textContent)).toEqual(['Command: bun run test', 'Command: bun run typecheck']);
    });

    it('counts the rest after the commands that have a row of their own', async () => {
        await draw('c-5');

        expect(rows().map(row => row.textContent)).toEqual(['Command: bun run testStop', 'Command: bun run typecheck']);
    });

    it('shows one background item', async () => {
        put({ ...runs().get('r-orch-5')!, background: background('bun run test') });
        await draw('c-5');

        expect(rows().map(row => row.textContent)).toEqual(['Command: bun run test']);
    });

    it('comes after the agents at work', async () => {
        put({ ...runs().get('r-orch-1')!, background: background('bun run test') });
        await draw();

        expect(rows().map(row => row.textContent)).toEqual([
            expect.stringContaining('Update the booking form'),
            expect.stringContaining('Find where the price is computed'),
            'Command: bun run test',
        ]);
    });

    it('is drawn while the session works on a message too, not only while it waits', async () => {
        unstoppable();
        put({ ...runs().get('r-orch-5')!, status: 'running' });
        await draw('c-5');

        expect(rows().map(row => row.textContent)).toEqual(['Command: bun run test', 'Command: bun run typecheck']);
    });

    it('is not drawn with nothing open, whether the list is empty or absent', async () => {
        const bare = { ...runs().get('r-orch-5')! };

        delete bare.background;
        put({ ...bare, background: [] });
        await draw('c-5');
        expect(container.innerHTML).toBe('');

        put(bare);
        await draw('c-5');
        expect(container.innerHTML).toBe('');
    });

    it('is not drawn for a chat at rest, whatever a stale list says', async () => {
        put({ ...runs().get('r-orch-5')!, status: 'succeeded' });
        await draw('c-5');

        expect(container.innerHTML).toBe('');
    });
});

/**
 * c-6 (Ship the checkout) rests while its threads work: c-6a (Fix the price rounding) runs `bun test src/checkout` and holds a queued notice, c-6e
 * (Load test the checkout) waits for its background work. Its other threads are over, and c-6a1, the thread of c-6a, belongs to c-6a's strip.
 */
describe('RunningAgents, threads', () => {
    /** Sets a chat in the demo daemon and in what the app shows of it. */
    function putChat(chat: Chat) {
        const index = data.chats.findIndex(candidate => candidate.id === chat.id);

        if (index >= 0) data.chats[index] = structuredClone(chat);
        else data.chats.push(structuredClone(chat));

        store.selectedProject!.chats.set(chat.id, chat);
    }

    it('shows each thread name and its individual Stop', async () => {
        await draw('c-6');

        expect(rows().map(row => buttons(row))).toEqual([
            [expect.stringMatching(/^Fix the price rounding\d+m \d+s, 4 calls total$/), 'Stop'],
            [
                expect.stringMatching(/^Load test the checkoutWaiting for background work\d+m \d+s, 2 calls total$/),
                'Stop',
            ],
        ]);
        expect(buttons(header())).toEqual([toggle().textContent]);
    });

    it('marks each thread with the provider of its own chat, as the chat list does, not with the mark of a worktree', async () => {
        await draw('c-6');

        // c-6a runs on Claude Code, c-6e on Codex.
        expect(rows().map(row => row.querySelector('[data-provider]')?.getAttribute('data-provider'))).toEqual([
            'claude',
            'codex',
        ]);
    });

    it('times the current period of work instead of the age of a resumed thread, including hours', async () => {
        vi.useFakeTimers();

        try {
            const now = Date.now();
            const run = runs().get('r-orch-6a')!;
            put({
                ...run,
                startedAt: now - 72 * 60 * 60 * 1000,
                activeSince: now - (20 * 60 + 5) * 60 * 1000,
            });
            await draw('c-6');
            expect(rows()[0].textContent).toContain('20h 05m, 4 calls total');
            await act(async () => vi.advanceTimersByTime(60_000));
            expect(rows()[0].textContent).toContain('20h 06m, 4 calls total');

            put({ ...run, activeSince: undefined });
            await render('c-6');
            expect(buttons(rows()[0])).toEqual(['Fix the price rounding4 calls total', 'Stop']);
        } finally {
            vi.useRealTimers();
        }
    });

    it('shows a live session total across turns only when the full stream is ready', async () => {
        await draw('c-6');
        const stream = store.streams.of('r-orch-6a');
        const tool = stream.items.find(item => item.body.kind === 'tool')!;
        const user = stream.items.find(item => item.body.kind === 'user')!;
        expect(rows()[0].textContent).toContain('4 calls total');

        stream.upsert({ ...user, id: 'new-turn', seq: 100 });
        stream.upsert({ ...tool, id: 'new-call', seq: 101 });
        await render('c-6');
        expect(rows()[0].textContent).toContain('5 calls total');
        expect(rows()[0].querySelector('button')?.getAttribute('aria-label')).toContain('5 calls total');

        stream.status = 'loading';
        await render('c-6');
        expect(rows()[0].textContent).not.toContain('calls total');
        stream.status = 'failed';
        await render('c-6');
        expect(rows()[0].textContent).not.toContain('calls total');
        stream.status = 'ready';
        stream.truncate(1);
        await render('c-6');
        expect(rows()[0].textContent).toContain('0 calls total');
    });

    it('shows queued and blocked states with the reason in the accessible name', async () => {
        const thread = runs().get('r-orch-6a')!;
        put({ ...thread, status: 'queued' });
        await draw('c-6');
        expect(rows()[0].textContent).toContain('Waiting for a free slot');
        expect(rows()[0].querySelector('button')?.getAttribute('aria-label')).toContain('Waiting for a free slot');

        put({ ...thread, status: 'blocked', statusReason: 'Usage limit until 14:00' });
        await draw('c-6');
        expect(rows()[0].textContent).toContain('Blocked: Usage limit until 14:00');
        expect(rows()[0].querySelector('button')?.getAttribute('aria-label')).toContain(
            'Blocked: Usage limit until 14:00'
        );

        put({ ...thread, status: 'blocked', statusReason: undefined });
        await draw('c-6');
        expect(rows()[0].querySelector('button')?.getAttribute('aria-label')).toContain('. Blocked.');
    });

    it('puts a thread that waits for the person first, also when it rests for its background work and its card is the only sign', async () => {
        put({ ...runs().get('r-orch-6e')!, awaitingUser: true });
        await draw('c-6');

        expect(rows().map(row => buttons(row))).toEqual([
            [expect.stringMatching(/^Load test the checkoutWaiting for you\d+m \d+s, 2 calls total$/), 'Stop'],
            [expect.stringMatching(/^Fix the price rounding\d+m \d+s, 4 calls total$/), 'Stop'],
        ]);
    });

    it('keeps a thread that waits for the person on the folded line, and folds the thread that works away', async () => {
        put({ ...runs().get('r-orch-6e')!, awaitingUser: true });
        ui().toggleAgentsFolded('c-6');
        await draw('c-6');

        expect(rows().map(row => buttons(row))).toEqual([
            [expect.stringMatching(/^Load test the checkoutWaiting for you\d+m \d+s, 2 calls total$/), 'Stop'],
        ]);
        expect(header()!.textContent).toBe('Agents2 running');

        // Once it is decided nothing is left to show on the folded line.
        put({ ...runs().get('r-orch-6e')!, awaitingUser: undefined });
        await draw('c-6');
        expect(lines()).toEqual([header()]);
    });

    it("opens the thread's chat from its row", async () => {
        await draw('c-6');
        await act(async () => rows()[1].querySelector('button')!.click());

        await vi.waitFor(() => expect(ui().chatId).toBe('c-6e'));
    });

    it('stops one thread alone from its row: its run is cancelled and its queue held, the parent and the other thread go on', async () => {
        await draw('c-6');

        const command = vi.spyOn(store, 'command');

        await act(async () => [...rows()[0].querySelectorAll('button')][1].click());
        expect(command).toHaveBeenCalledWith({ type: 'run.cancel', runId: 'r-orch-6a' });
        await vi.waitFor(() => expect(runs().get('r-orch-6a')?.status).toBe('cancelled'));
        await vi.waitFor(() => expect(store.selectedProject!.chats.get('c-6a')?.queuePaused).toBe('stopped'));
        expect([runs().get('r-orch-6')?.status, runs().get('r-orch-6e')?.status]).toEqual([
            'succeeded',
            'waiting_background',
        ]);
    });

    it('has no Stop all with an agent and a thread', async () => {
        put({ ...runs().get('r-na-03')!, status: 'succeeded' });
        putChat({ ...store.selectedProject!.chats.get('c-6e')!, parentChatId: 'c-1' });
        await draw();

        expect(buttons(header())).toEqual([toggle().textContent]);
    });

    it("lists only the chat's own threads", async () => {
        put({ ...runs().get('r-orch-6a1')!, status: 'running', finishedAt: undefined });
        await draw('c-6');
        expect(container.textContent).not.toContain('Check the currency table');
        await draw('c-6a');
        expect(rows().map(row => buttons(row))).toEqual([['Check the currency table1 call total', 'Stop']]);
    });

    it('keeps a long thread name and waiting status accessible at narrow widths', async () => {
        const chat = store.selectedProject!.chats.get('c-6e')!;
        const title = 'A very long thread name '.repeat(12);
        putChat({ ...chat, title });
        put({ ...runs().get('r-orch-6e')!, awaitingUser: true });
        container.style.width = '240px';
        await draw('c-6');
        const button = rows()[0].querySelector('button')!;
        expect(button.getAttribute('aria-label')).toContain(`Open ${title}. Waiting for you. `);
        expect(button.getAttribute('aria-label')).toMatch(/\d+m \d+s, 2 calls total$/);
        expect(button.textContent).toContain('Waiting for you');
    });

    it('keeps all threads reachable alongside agents', async () => {
        for (let index = 1; index <= 4; index++) {
            putChat({
                ...store.selectedProject!.chats.get('c-6e')!,
                id: `c-many-${index}`,
                title: `Thread ${index}`,
                parentChatId: 'c-1',
                orchestratorRunId: `r-many-${index}`,
                createdAt: Date.now() + index,
            });
            put({
                ...runs().get('r-orch-6e')!,
                id: `r-many-${index}`,
                rootRunId: `r-many-${index}`,
                chatId: `c-many-${index}`,
            });
        }

        await draw();

        expect(rows()).toHaveLength(6);
        expect(
            rows()
                .slice(0, 5)
                .map(
                    row =>
                        row
                            .querySelector('button[aria-label]')
                            ?.getAttribute('aria-label')
                            ?.replace(/^Open /, '')
                            .split('.')[0] ?? row.textContent?.split(', ')[0]
                )
        ).toEqual(['Update the booking form', 'Find where the price is computed', 'Thread 1', 'Thread 2', 'Thread 3']);
        expect(buttons(rows().at(-1)).at(-1)).toBe('Stop');
    });
});

describe('RunningAgents, a command that can be stopped alone', () => {
    const command = (n: number, over: Partial<BackgroundItem> = {}): BackgroundItem => ({
        id: `bg-${n}`,
        kind: 'command',
        title: `command ${n}`,
        canStopAlone: true,
        ...over,
    });

    it('starts with a collapsed commands section and opens its rows', async () => {
        put({ ...runs().get('r-orch-5')!, background: [command(1), command(2)] });
        await render('c-5');
        const disclosure = [...container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find(
            button => button.textContent === 'Background work2 running'
        )!;
        expect(disclosure.getAttribute('aria-expanded')).toBe('false');
        expect(container.textContent).not.toContain('Command: command 1');
        await act(async () => disclosure.click());
        expect(disclosure.getAttribute('aria-expanded')).toBe('true');
        expect(container.textContent).toContain('Command: command 1');
        expect(container.textContent).toContain('Command: command 2');
    });

    it('lists stoppable and non-stoppable commands with clear stop actions', async () => {
        put({
            ...runs().get('r-orch-5')!,
            background: [command(1), command(2, { canStopAlone: false })],
        });
        await render('c-5');
        const disclosure = [...container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find(
            button => button.textContent === 'Background work2 running'
        )!;
        expect(disclosure.getAttribute('aria-expanded')).toBe('false');
        expect(container.textContent).not.toContain("Some work can't be stopped separately");
        await act(async () => disclosure.click());
        expect(rows().map(row => row.textContent)).toEqual(['Command: command 1Stop', 'Command: command 2']);
        expect(rows()[0].querySelector('button')?.getAttribute('aria-label')).toBe('Stop command: command 1');
        expect(rows()[1].querySelector('button')).toBeNull();
        expect(container.textContent).not.toContain("Some work can't be stopped separately");
    });

    it('has a row of its own with the command as its title and a Stop that stops that command only', async () => {
        await draw('c-5');

        expect(rows().map(row => row.textContent)).toEqual(['Command: bun run testStop', 'Command: bun run typecheck']);
        expect(rows()[0].querySelector('svg')).not.toBeNull();

        const spy = vi.spyOn(store, 'command');

        await act(async () => rows()[0].querySelector('button')!.click());
        expect(spy).toHaveBeenCalledWith({ type: 'run.stopBackground', runId: 'r-orch-5', itemId: 'bg-1' });
        expect(spy).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'run.cancel' }));

        // The daemon takes the command out of the list; the run and its other work are untouched.
        await vi.waitFor(() =>
            expect(
                runs()
                    .get('r-orch-5')
                    ?.background?.map(item => item.id)
            ).toEqual(['bg-2'])
        );
        await draw('c-5');
        expect(rows().map(row => row.textContent)).toEqual(['Command: bun run typecheck']);
        expect(runs().get('r-orch-5')?.status).toBe('waiting_background');
    });

    it('does not count a background command as an agent', async () => {
        put({ ...runs().get('r-orch-5')!, background: [command(1), command(2)] });
        await draw('c-5');

        expect(header()).toBeUndefined();
        expect(rows().map(row => row.textContent)).toEqual(['Command: command 1Stop', 'Command: command 2Stop']);
        expect(container.textContent).not.toContain('Stop all');

        // Beside agents, it comes after them and keeps its own Stop.
        put({ ...runs().get('r-orch-1')!, background: [command(1)] });
        await draw();
        expect(header()).toBeDefined();
        expect(
            rows().map(
                row =>
                    row
                        .querySelector('button[aria-label]')
                        ?.getAttribute('aria-label')
                        ?.replace(/^Open /, '')
                        .split('.')[0] ?? row.textContent?.split(', ')[0]
            )
        ).toEqual(['Update the booking form', 'Find where the price is computed', 'Stop command: command 1']);
        expect(buttons(header())).toEqual([toggle().textContent]);
    });

    it('keeps every stoppable command available and counts only the rest', async () => {
        put({
            ...runs().get('r-orch-5')!,
            background: [
                ...Array.from({ length: 7 }, (_, index) => command(index + 1)),
                { id: 'plain', kind: 'command', title: 'plain' },
            ],
        });
        await draw('c-5');

        expect(rows().map(row => row.textContent)).toEqual([
            ...Array.from({ length: 7 }, (_, index) => `Command: command ${index + 1}Stop`),
            'Command: plain',
        ]);
    });

    it('is a task when the agent lets a task be stopped alone, and is not drawn once the run is over', async () => {
        put({
            ...runs().get('r-orch-5')!,
            background: [
                { id: 'wf-1', kind: 'task', title: 'Workflow: verify', canStopAlone: true },
                { id: 'monitor-1', kind: 'task', title: 'Monitor · Build', canStopAlone: true },
            ],
        });
        await draw('c-5');
        expect(rows().map(row => row.textContent)).toEqual(['Task: Workflow: verifyStop', 'Monitor: BuildStop']);
        expect(rows()[1].querySelector('button')?.getAttribute('aria-label')).toBe('Stop monitor: Build');

        put({ ...runs().get('r-orch-5')!, status: 'cancelled' });
        await draw('c-5');
        expect(container.innerHTML).toBe('');
    });
});

describe('the summary agents', () => {
    const renderSummary = (chatId: string) =>
        act(async () => {
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <ComposerBannerVariantContext value="popover">
                        <RunningAgents chat={store.selectedProject!.chats.get(chatId)!} />
                    </ComposerBannerVariantContext>
                </RootStoreProvider>
            );
        });

    it('summarizes agent states, including mixed and finished work', async () => {
        put({ ...runs().get('r-na-03')!, status: 'succeeded' });
        put({ ...runs().get('r-na-02')!, status: 'running' });
        await renderSummary('c-1');
        const summary = () => container.querySelector('[aria-label="Agents"] [title]')?.getAttribute('title');
        expect(summary()).toBe('1 working, 1 in background, 2 finished, 1 failed');

        for (const { run } of summaryWork(store.selectedProject!, store.selectedProject!.chats.get('c-1')!).rows) {
            if (run) put({ ...run, status: 'succeeded', awaitingUser: false });
        }
        await renderSummary('c-1');
        expect(summary()).toBe('5 finished');

        put({ ...runs().get('r-na-02')!, status: 'failed' });
        await renderSummary('c-1');
        expect(summary()).toBe('4 finished, 1 failed');
    });

    it('shows statuses without Stop and opens an active agent', async () => {
        const now = Date.now();
        put({ ...runs().get('r-na-03')!, status: 'succeeded', startedAt: now - 10000, finishedAt: now - 5000 });
        put({ ...runs().get('r-na-02')!, status: 'failed', canStopAlone: true });
        await renderSummary('c-1');
        expect(container.textContent).toContain('Done');
        expect(container.textContent).toContain('Failed');
        const finished = () =>
            container.querySelector<HTMLElement>('[role="row"][aria-label^="Open Update the booking form"]')!;
        expect(finished().querySelector('[data-tone="success"]')?.textContent).toBe('Done');
        expect(finished().getAttribute('aria-label')).toContain('Done');
        vi.useFakeTimers();
        vi.setSystemTime(now + 60000);
        await renderSummary('c-1');
        expect(finished().getAttribute('aria-label')).toContain('Done');
        vi.useRealTimers();
        expect([...container.querySelectorAll('button')].filter(button => button.textContent === 'Stop')).toHaveLength(
            0
        );
        await act(async () =>
            container.querySelector<HTMLElement>('[role="row"][aria-label^="Open Update the booking form"]')!.click()
        );
        expect(ui().runId).toBe('r-na-03');
        put({ ...runs().get('r-na-02')!, status: 'running' });
        await renderSummary('c-1');
        const active = container.querySelector<HTMLElement>('[role="row"][aria-label^="Open Find where the price"]')!;
        expect(active.querySelector('[data-tone="accent"]')).not.toBeNull();
        expect(active.textContent).not.toContain('Working');
        expect(active.getAttribute('aria-label')).toContain('Working');
        expect(active.querySelectorAll('button')).toHaveLength(0);
        await act(async () => active.click());
        expect(ui().runId).toBe('r-na-02');
    });

    it('shows the newest agents first in the summary', async () => {
        put({ ...runs().get('r-na-03')!, createdAt: 0 });
        put({ ...runs().get('r-na-02')!, createdAt: Date.now() + 86400000 });
        await renderSummary('c-1');
        const labels = [...container.querySelectorAll('[aria-label="Agents"] [role="row"][aria-label^="Open"]')].map(
            row => row.getAttribute('aria-label')
        );
        expect(labels[0]).toContain('Find where the price is computed');
        expect(labels.at(-1)).toContain('Update the booking form');
    });

    it('shows five recent history rows and every working agent, and can reveal and collapse the full list', async () => {
        const project = store.selectedProject!;
        const chat = project.chats.get('c-1')!;
        const template = runs().get('r-na-03')!;
        for (const { run } of summaryWork(project, chat).rows) {
            if (run) put({ ...run, status: 'succeeded', createdAt: 0 });
        }
        for (let index = 1; index <= 7; index++) {
            put({
                ...template,
                id: `r-history-${index}`,
                summary: `History ${index}`,
                createdAt: 100 + index,
                status: 'succeeded',
            });
            put({
                ...template,
                id: `r-working-${index}`,
                summary: `Working ${index}`,
                createdAt: index,
                status: index === 7 ? 'waiting_background' : 'running',
                awaitingUser: index === 1,
            });
        }
        await renderSummary('c-1');

        const list = container.querySelector('[role="grid"][aria-label="Agents"]')!;
        const agentNames = () =>
            [...list.querySelectorAll('[role="row"][aria-label^="Open"]:not([aria-hidden="true"])')].map(
                row => row.getAttribute('aria-label')?.split('.')[0]
            );
        const toggleAll = () => list.querySelector<HTMLElement>('[data-key="show-all-agents"]')!;
        const visible = [
            ...[7, 6, 5, 4, 3].map(index => `Open History ${index}`),
            ...[7, 6, 5, 4, 3, 2, 1].map(index => `Open Working ${index}`),
        ];
        expect(agentNames()).toEqual(visible);
        expect(toggleAll().textContent).toBe(`Show all ${summaryWork(project, chat).rows.length} agents`);

        await act(async () => toggleAll().click());
        expect(agentNames()).toHaveLength(summaryWork(project, chat).rows.length);
        expect(toggleAll().textContent).toBe('Show fewer agents');

        await act(async () => toggleAll().click());
        expect(agentNames()).toEqual(visible);
    });

    it('opens a running thread without offering Stop in the summary', async () => {
        await renderSummary('c-6');
        const row = container.querySelector<HTMLElement>('[role="row"][aria-label^="Open Fix the price rounding"]')!;
        expect(row.querySelectorAll('button')).toHaveLength(0);
        await act(async () => row.click());
        await vi.waitFor(() => expect(ui().chatId).toBe('c-6a'));
    });

    it('shows completed native activity on focus and badge hover while retaining navigation', async () => {
        const finished = new Date(2026, 10, 17, 12, 42).getTime();
        put({ ...runs().get('r-na-03')!, status: 'succeeded', startedAt: finished - 5000, finishedAt: finished });
        await renderSummary('c-1');
        await renderSummary('c-1');
        const row = container.querySelector<HTMLElement>('[role="row"][aria-label^="Open Update the booking form"]')!;
        const badge = row.querySelector('[data-tone="success"]')!;
        expect(row.textContent).not.toContain('5 calls');
        await act(async () => row.focus());
        expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
            'Worked 5s, Finished at 12:42, 5 tool calls'
        );
        await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
        expect(document.querySelector('[role="tooltip"]')).toBeNull();
        await act(async () => row.blur());
        await act(async () => {
            document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }));
            row.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
            await new Promise(resolve => setTimeout(resolve, 600));
        });
        expect(document.querySelector('[role="tooltip"]')).toBeNull();
        await act(async () => {
            badge.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
            await new Promise(resolve => setTimeout(resolve, 600));
        });
        await vi.waitFor(() =>
            expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
                'Worked 5s, Finished at 12:42, 5 tool calls'
            )
        );
        const tooltip = document.querySelector('[role="tooltip"]')!;
        await act(async () => {
            badge.dispatchEvent(
                new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: tooltip })
            );
            tooltip.dispatchEvent(
                new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', relatedTarget: badge })
            );
            await new Promise(resolve => setTimeout(resolve, 200));
        });
        expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
        await act(async () => row.click());
        expect(ui().runId).toBe('r-na-03');
    });

    it('omits unavailable completed metrics and reports a loaded zero', async () => {
        put({ ...runs().get('r-na-03')!, status: 'succeeded', startedAt: undefined, finishedAt: undefined });
        await renderSummary('c-1');
        const stream = store.streams.of('r-na-03');
        stream.status = 'loading';
        await renderSummary('c-1');
        const row = container.querySelector<HTMLElement>('[role="row"][aria-label^="Open Update the booking form"]')!;
        await act(async () => row.focus());
        expect(document.querySelector('[role="tooltip"]')).toBeNull();
        stream.status = 'failed';
        await renderSummary('c-1');
        expect(document.querySelector('[role="tooltip"]')).toBeNull();
        stream.status = 'ready';
        stream.truncate(0);
        await renderSummary('c-1');
        expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('0 tool calls');
    });

    it('omits an invalid finish timestamp and duration', async () => {
        put({ ...runs().get('r-na-03')!, status: 'succeeded', startedAt: 1000, finishedAt: Infinity });
        await renderSummary('c-1');
        await renderSummary('c-1');
        const row = container.querySelector<HTMLElement>('[role="row"][aria-label^="Open Update the booking form"]')!;
        await act(async () => row.focus());
        expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('5 tool calls');
    });

    it('labels working thread counts without total in the summary', async () => {
        await renderSummary('c-6');
        await renderSummary('c-6');
        const row = container.querySelector<HTMLElement>('[role="row"][aria-label^="Open Fix the price rounding"]')!;
        expect(row.textContent).toContain('4 tool calls');
        expect(row.textContent).not.toContain('total');
    });

    it('reports the last thread period with the same format as an agent', async () => {
        const run = runs().get('r-orch-6a')!;
        put({
            ...run,
            status: 'succeeded',
            startedAt: Date.now() - 500000,
            activeSince: new Date(2026, 10, 17, 12, 39).getTime(),
            finishedAt: new Date(2026, 10, 17, 12, 42).getTime(),
        });
        await renderSummary('c-6');
        await renderSummary('c-6');
        const row = container.querySelector<HTMLElement>('[role="row"][aria-label^="Open Fix the price rounding"]')!;
        await act(async () => row.focus());
        expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(
            'Worked 3m 00s, Finished at 12:42, 4 tool calls'
        );
        await act(async () => row.click());
        await vi.waitFor(() => expect(ui().chatId).toBe('c-6a'));
    });

    it('omits duration for an older completed thread without a known period start', async () => {
        const run = runs().get('r-orch-6a')!;
        put({
            ...run,
            status: 'succeeded',
            startedAt: Date.now() - 500000,
            activeSince: undefined,
            finishedAt: new Date(2026, 10, 17, 12, 42).getTime(),
        });
        await renderSummary('c-6');
        await renderSummary('c-6');
        const row = container.querySelector<HTMLElement>('[role="row"][aria-label^="Open Fix the price rounding"]')!;
        await act(async () => row.focus());
        expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Finished at 12:42, 4 tool calls');
    });

    it.each(['succeeded', 'failed', 'cancelled'] as const)('keeps a %s thread navigable without Stop', async status => {
        put({ ...runs().get('r-orch-6a')!, status });
        await renderSummary('c-6');
        const row = container.querySelector<HTMLElement>('[role="row"][aria-label^="Open Fix the price rounding"]')!;
        expect(row.querySelectorAll('button')).toHaveLength(0);
        await act(async () => row.click());
        await vi.waitFor(() => expect(ui().chatId).toBe('c-6a'));
    });

    it('shows idle direct threads, excludes archived branches and leaves the composer active-only', async () => {
        const project = store.selectedProject!;
        const thread = project.chats.get('c-6a')!;
        project.chats.set('idle-thread', {
            ...thread,
            id: 'idle-thread',
            title: 'Idle thread',
            parentChatId: 'c-1',
            orchestratorRunId: undefined,
        });
        project.chats.set('archived-thread', {
            ...thread,
            id: 'archived-thread',
            title: 'Archived thread',
            parentChatId: 'c-1',
            archivedAt: Date.now(),
        });
        put({ ...runs().get('r-na-03')!, archivedAt: Date.now() });
        put({ ...runs().get('r-na-02')!, parentRunId: 'r-na-03' });
        await renderSummary('c-1');
        expect(container.textContent).toContain('Idle thread');
        expect(container.textContent).toContain('Idle');
        expect(container.textContent).not.toContain('Archived thread');
        expect(container.textContent).not.toContain('Find where the price is computed');
        await act(async () =>
            container.querySelector<HTMLElement>('[role="row"][aria-label^="Open Idle thread"]')!.click()
        );
        await vi.waitFor(() => expect(ui().chatId).toBe('idle-thread'));
        await draw('c-1');
        expect(container.textContent).not.toContain('Idle thread');
    });
});
