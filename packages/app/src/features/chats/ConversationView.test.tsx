// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { runInAction } from 'mobx';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { ConversationHeader } from './ConversationHeader';
import { ConversationView } from './ConversationView';

import type { Run } from '@clowdy/protocol';
import type { RunStream } from '../../stores';
import type { KeyValueStorage } from '../../stores/storage';
import type { ConversationLinks } from './useStreamLinks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/*
 * The page a chat, a thread and a sub-agent share, on the fixture project: the orchestrator r-orch-1 of the chat "Simplify booking", whose stream has messages.
 * What differs between the pages (the line over the stream, the banners, the box) is given to it, and is drawn in its place.
 */

const memoryStorage = (): KeyValueStorage => {
    const data: Record<string, string> = {};

    return { getItem: key => data[key] ?? null, setItem: (key, value) => void (data[key] = value) };
};

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;

const runOf = (id: string): Run => store.selectedProject!.runs.get(id)!;
const streamOf = async (id: string): Promise<RunStream> => {
    const stream = store.streams.of(id);

    await stream.load();

    return stream;
};
const draw = (props: { run?: Run; stream?: RunStream; backgroundLine?: string; emptyState?: ReactNode }) =>
    act(async () =>
        reactRoot.render(
            <RootStoreProvider value={store}>
                <ConversationView
                    run={props.run}
                    stream={props.stream}
                    links={links}
                    backgroundLine={props.backgroundLine}
                    emptyState={props.emptyState}
                    top={<div data-testid="top">Over the stream</div>}
                    banners={<div data-testid="banners">Above the box</div>}
                    bottom={<div data-testid="bottom">The box</div>}
                />
            </RootStoreProvider>
        )
    );
const text = () => container.textContent ?? '';
const links: ConversationLinks = { attachmentBlob: async () => new Blob(), onOpenChat: () => {} };

beforeEach(async () => {
    store = new RootStore(new FixtureTransport({ data: createFixtureData() }), { storage: memoryStorage() });
    await store.load();
    await store.refreshAgents();
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    store.dispose();
});

describe('ConversationView, its parts', () => {
    it('draws the line over the stream first, then the stream, and over its bottom the banners and the box, in that order', async () => {
        await draw({ run: runOf('r-orch-1'), stream: await streamOf('r-orch-1') });
        await draw({ run: runOf('r-orch-1'), stream: await streamOf('r-orch-1') });

        const top = container.querySelector('[data-testid="top"]')!;
        const banners = container.querySelector('[data-testid="banners"]')!;
        const bottom = container.querySelector('[data-testid="bottom"]')!;

        expect(top.compareDocumentPosition(banners) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(banners.compareDocumentPosition(bottom) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(banners.parentElement?.parentElement).toBe(bottom.parentElement);
        expect(container.querySelector('[data-turn]')).not.toBeNull();
    });

    it('shows a marked first message with an entrance only on its first display', async () => {
        const stream = await streamOf('r-orch-1');
        const first = stream.items.find(item => item.body.kind === 'user')!;
        stream.markFirstEntrance();

        await draw({ run: runOf('r-orch-1'), stream });
        expect(container.querySelector(`[data-turn="${first.id}"]`)?.hasAttribute('data-entering')).toBe(true);
        expect(stream.entranceIds).toEqual([]);
        await act(async () => reactRoot.render(null));
        await draw({ run: runOf('r-orch-1'), stream });
        expect(container.querySelector(`[data-turn="${first.id}"]`)?.hasAttribute('data-entering')).toBe(false);
    });

    it('draws the stream of a chat that has no run yet, with its empty state', async () => {
        await draw({ emptyState: <span>Nothing here yet</span> });

        expect(text()).toContain('Nothing here yet');
        expect(container.querySelector('[data-testid="bottom"]')).not.toBeNull();
    });
});

describe('ConversationView, the states of the stream', () => {
    it('says the messages are loading while they are, and draws no stream', async () => {
        const stream = await streamOf('r-orch-1');

        runInAction(() => {
            stream.truncate(0);
            stream.status = 'loading';
        });
        await draw({ run: runOf('r-orch-1'), stream });

        expect(text()).toContain('Loading messages…');
        expect(container.querySelector('[data-turn]')).toBeNull();
        expect(container.querySelector('[data-testid="bottom"]')).not.toBeNull();
    });

    it('keeps the stream on the page while it is read again, so the reading place is not lost', async () => {
        const stream = await streamOf('r-orch-1');

        runInAction(() => {
            stream.status = 'loading';
        });
        await draw({ run: runOf('r-orch-1'), stream });
        await draw({ run: runOf('r-orch-1'), stream });

        expect(text()).not.toContain('Loading messages…');
        expect(container.querySelector('[data-turn]')).not.toBeNull();
    });

    it('says why the messages could not be loaded and loads them again from Retry', async () => {
        const stream = await streamOf('r-orch-1');

        runInAction(() => {
            stream.status = 'failed';
            stream.error = 'The daemon is not answering';
        });

        const reload = vi.spyOn(stream, 'reload').mockResolvedValue();

        await draw({ run: runOf('r-orch-1'), stream });

        expect(text()).toContain('The messages could not be loaded. The daemon is not answering');

        await act(async () =>
            [...container.querySelectorAll('button')].find(button => button.textContent === 'Retry')!.click()
        );

        expect(reload).toHaveBeenCalledOnce();
    });

    it('reconnects an enrolled daemon before reloading a failed stream from Retry', async () => {
        const stream = await streamOf('r-orch-1');
        runInAction(() => {
            stream.status = 'failed';
            stream.error = "Couldn't reach the daemon";
        });

        const wake = vi.spyOn(store, 'wake');
        vi.spyOn(store, 'resolveDaemonId').mockReturnValue('enrolled:cloud:mach_mac');
        const retryDaemon = vi.spyOn(store, 'retryEnrolledDaemon').mockResolvedValue();
        const reload = vi.spyOn(stream, 'reload').mockResolvedValue();

        await draw({ run: runOf('r-orch-1'), stream });
        await act(async () => {
            [...container.querySelectorAll('button')].find(button => button.textContent === 'Retry')!.click();
        });

        expect(wake).toHaveBeenCalledOnce();
        expect(retryDaemon).toHaveBeenCalledWith('enrolled:cloud:mach_mac', runOf('r-orch-1').projectId);
        expect(reload).toHaveBeenCalledOnce();
    });

    it('skips reloading the disposed old stream when Retry replaces the enrolled peer transport', async () => {
        const stream = await streamOf('r-orch-1');
        runInAction(() => {
            stream.status = 'failed';
            stream.error = "Couldn't reach the daemon";
        });

        let currentTransport = store.transportFor({ runId: 'r-orch-1' });
        const freshTransport = new FixtureTransport();
        vi.spyOn(store, 'resolveDaemonId').mockReturnValue('enrolled:cloud:mach_mac');
        vi.spyOn(store, 'transportFor').mockImplementation(() => currentTransport);
        const retryDaemon = vi.spyOn(store, 'retryEnrolledDaemon').mockImplementation(async () => {
            currentTransport = freshTransport;
        });
        const reload = vi.spyOn(stream, 'reload').mockResolvedValue();

        await draw({ run: runOf('r-orch-1'), stream });
        await act(async () => {
            [...container.querySelectorAll('button')].find(button => button.textContent === 'Retry')!.click();
        });

        expect(retryDaemon).toHaveBeenCalledOnce();
        expect(reload).not.toHaveBeenCalled();
    });

    it('shows the empty state of a run that has written nothing', async () => {
        const stream = await streamOf('r-na-02');

        runInAction(() => stream.truncate(0));
        await draw({ run: runOf('r-na-02'), stream, emptyState: <span>Nothing written</span> });

        expect(text()).toContain('Nothing written');
    });
});

describe('ConversationView, the live line', () => {
    const resting = (): Run => ({ ...runOf('r-na-02'), status: 'waiting_background' });
    const line = 'Waiting for background work…';

    it('keeps the live working line visible alongside a live checklist', async () => {
        const run = runOf('r-orch-1');
        const stream = await streamOf(run.id);
        runInAction(() => stream.truncate(0));
        const group = () =>
            container.querySelector(`[role="group"][aria-label="${m.desktop_conversation_work_progress()}"]`);
        const working = () =>
            container.querySelector(`[role="status"][aria-label="${m.desktop_conversation_working()}"]`);
        const first = { title: 'Implement the change', status: 'in_progress' } as const;
        const second = { title: 'Verify the change', status: 'pending' } as const;

        await draw({ run, stream });
        expect(working()).not.toBeNull();

        await draw({ run: { ...run, workPlan: { steps: [first, second] } }, stream });
        const checklist = group();
        const banners = container.querySelector('[data-testid="banners"]');
        const composer = container.querySelector('[data-testid="bottom"]');
        expect(banners?.nextElementSibling).toBe(checklist);
        expect(composer && checklist?.compareDocumentPosition(composer)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
        const toggle = checklist?.querySelector<HTMLButtonElement>('button[aria-expanded]');
        expect(toggle?.getAttribute('aria-expanded')).toBe('false');
        expect(toggle?.textContent).toContain(first.title);
        expect(working()).not.toBeNull();
        await act(async () => toggle?.click());
        expect(group()?.querySelector('[role="grid"]')?.textContent).toContain(second.title);

        await draw({
            run: {
                ...run,
                workPlan: {
                    steps: [
                        { ...first, status: 'completed' },
                        { ...second, status: 'in_progress' },
                    ],
                },
            },
            stream,
        });
        expect(toggle?.getAttribute('aria-expanded')).toBe('true');
        expect(group()?.querySelector('[aria-current="step"]')?.textContent).toContain(second.title);
        expect(working()).not.toBeNull();

        await draw({ run: { ...run, workPlan: { steps: [] } }, stream });
        expect(group()).toBeNull();
        expect(working()).not.toBeNull();
    });

    it('shows activeTitle in the collapsed header plus explanation, priority, and description when expanded', async () => {
        const run = runOf('r-orch-1');
        const stream = await streamOf(run.id);
        runInAction(() => stream.truncate(0));
        const group = () =>
            container.querySelector(`[role="group"][aria-label="${m.desktop_conversation_work_progress()}"]`);

        await draw({
            run: {
                ...run,
                workPlan: {
                    explanation: 'Validating provider checklists',
                    steps: [
                        {
                            id: 's-1',
                            title: 'Run tests',
                            activeTitle: 'Running tests',
                            status: 'in_progress',
                            priority: 'high',
                            description: 'Check mapper and UI specs',
                        },
                        {
                            id: 's-1',
                            title: 'Verify build',
                            status: 'pending',
                        },
                    ],
                },
            },
            stream,
        });

        const toggle = group()?.querySelector<HTMLButtonElement>('button[aria-expanded]');
        expect(toggle?.textContent).toContain('Running tests');

        await act(async () => toggle?.click());
        expect(group()?.textContent).toContain('Validating provider checklists');
        expect(group()?.textContent).toContain('Run tests');
        expect(group()?.textContent).toContain('Verify build');
        expect(group()?.textContent).toContain('Check mapper and UI specs');
        expect(group()?.querySelector('[role="grid"] [slot="label"] [role="img"][aria-label]')).not.toBeNull();
        expect(group()?.querySelector('[role="grid"] [slot="endAffix"] [role="img"][aria-label]')).toBeNull();
        expect(group()?.querySelector('[role="grid"]')?.hasAttribute('data-interactive')).toBe(false);
        const expandedPills = [...(group()?.querySelectorAll<HTMLElement>('[role="grid"] [data-shape="pill"]') ?? [])];
        expect(expandedPills.map(pill => pill.dataset.tone)).toEqual(['accent', 'neutral']);
        expect(expandedPills.every(pill => pill.querySelector('svg') === null)).toBe(true);
    });

    it('keeps the checklist visible after the run finishes without duplicating child-agent status', async () => {
        const plan = {
            steps: [
                {
                    title: 'Run the integration checks',
                    activeTitle: 'Running the integration checks',
                    status: 'in_progress' as const,
                },
                { title: 'Report results', status: 'pending' as const },
            ],
        };
        const run: Run = { ...runOf('r-orch-1'), workPlan: plan };
        const stream = await streamOf(run.id);
        const review = {
            ...runOf('r-na-02'),
            summary: 'Review the integration changes',
            activeSince: Date.now(),
        };
        const group = () =>
            container.querySelector(`[role="group"][aria-label="${m.desktop_conversation_work_progress()}"]`);
        await act(async () => runInAction(() => store.selectedProject!.runs.set(review.id, review)));

        await draw({ run, stream });
        expect(group()?.textContent).not.toContain(review.summary);
        expect(group()?.querySelector('button[aria-expanded]')?.textContent).toContain(
            'Running the integration checks'
        );

        await draw({
            run: {
                ...run,
                status: 'succeeded',
                finishedAt: Date.now(),
                workPlan: {
                    steps: [
                        { title: 'Run the integration checks', status: 'completed' },
                        { title: 'Report results', status: 'completed' },
                    ],
                },
            },
            stream,
        });
        expect(group()?.querySelector('button[aria-expanded]')?.textContent).toContain(
            m.desktop_conversation_work_progress_all_set()
        );
        expect(group()?.querySelector('button[aria-expanded]')?.textContent).not.toContain(
            m.desktop_conversation_work_progress_completed({ completed: 2, total: 2 })
        );
        const pill = group()?.querySelector<HTMLElement>('[role="img"]:has([data-work-progress])');
        expect(pill?.querySelector('[data-work-progress]')?.textContent).toBe('2/2');
        expect(pill?.querySelector('[data-work-progress]')?.getAttribute('data-tone')).toBe('success');
        expect(pill?.getAttribute('aria-label')).toBe(
            `${m.desktop_conversation_done()}, ${m.desktop_conversation_work_progress_completed({ completed: 2, total: 2 })}`
        );

        await act(async () => {
            document.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }));
            pill?.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
        });
        await vi.waitFor(() => {
            const tip = document.querySelector('[role="tooltip"]');
            expect(tip?.textContent).toContain('Run the integration checks');
            const tipPills = [...(tip?.querySelectorAll<HTMLElement>('[data-shape="pill"]') ?? [])];
            expect(tipPills[0]?.textContent).toBe(m.desktop_conversation_done());
            expect(tipPills[0]?.dataset.tone).toBe('success');
        });

        await act(async () => pill?.click());
        expect(group()?.querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('true');
        const pills = [...(group()?.querySelectorAll<HTMLElement>('[role="grid"] [data-shape="pill"]') ?? [])];
        expect(pills.map(item => item.dataset.tone)).toEqual(['success', 'success']);

        await draw({
            run: { ...run, status: 'queued', statusReason: 'Waiting for a free slot' },
            stream,
        });
        expect(group()?.querySelector('button[aria-expanded]')?.textContent).toContain(
            m.desktop_conversation_work_progress()
        );
        expect(text()).toContain('Waiting for a free slot');

        await draw({ run: { ...run, status: 'queued', workPlan: undefined }, stream });
        expect(group()).toBeNull();
    });

    it('says that a run rests for its background work when the page was given the words, and does not when it was not', async () => {
        await draw({ run: resting(), stream: await streamOf('r-na-02'), backgroundLine: line });
        await draw({ run: resting(), stream: await streamOf('r-na-02'), backgroundLine: line });

        expect(text()).toContain(line);

        await draw({ run: resting(), stream: await streamOf('r-na-02') });

        expect(text()).not.toContain(line);
    });

    it('says that a run waits for a free slot, and says nothing of a run that is over', async () => {
        await draw({ run: { ...runOf('r-na-02'), status: 'queued' }, stream: await streamOf('r-na-02') });
        await draw({ run: { ...runOf('r-na-02'), status: 'queued' }, stream: await streamOf('r-na-02') });

        expect(text()).toContain('Waiting for a free slot…');

        await draw({ run: { ...runOf('r-na-02'), status: 'cancelled' }, stream: await streamOf('r-na-02') });

        expect(text()).not.toContain('Waiting for a free slot…');
    });

    it('shows the reason and reset time when a queued run waits for a usage limit', async () => {
        const reason = 'Claude is at its usage limit; retrying at 14:00';

        await draw({
            run: { ...runOf('r-na-02'), status: 'queued', statusReason: reason },
            stream: await streamOf('r-na-02'),
        });

        const message = "I've hit the Claude usage limit.\nI'll try again at 14:00";

        expect(text()).toContain(message);
        expect(text()).not.toContain('Waiting for a free slot');
        expect(container.querySelector('[role="status"][data-color="warning"]')?.textContent).toContain(message);
        expect(container.querySelector('[role="status"][data-color="warning"] svg')).toBeNull();
    });

    it('shows when a paused run will continue', async () => {
        const reason = 'Claude is at its usage limit; retrying at 14:00';

        await draw({
            run: { ...runOf('r-na-02'), status: 'blocked', statusReason: reason },
            stream: await streamOf('r-na-02'),
        });

        const message = "I've hit the Claude usage limit.\nI'll try again at 14:00";

        expect(text()).toContain(message);
        expect(container.querySelector('[role="status"][data-color="warning"]')?.textContent).toContain(message);

        await draw({ run: { ...runOf('r-na-02'), status: 'running' }, stream: await streamOf('r-na-02') });

        expect(container.querySelector('[role="status"][data-color="warning"]')).toBeNull();
    });
    it('counts down from the exact deadline and stops promising a time after it passes', async () => {
        const stream = await streamOf('r-na-02');
        const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
        const run = {
            ...runOf('r-na-02'),
            status: 'queued' as const,
            statusReason: 'Claude is at its usage limit; retrying at 14:00',
            usageLimitUntil: 1_323_000,
        };

        try {
            await draw({ run, stream });
            expect(text()).toContain('Retry in 6m');
            clock.mockReturnValue(1_322_000);
            await act(async () => {
                await new Promise(resolve => setTimeout(resolve, 1100));
            });
            expect(text()).toContain('Retry in 1m');
            clock.mockReturnValue(1_324_000);
            await act(async () => {
                await new Promise(resolve => setTimeout(resolve, 1100));
            });
            expect(text()).toContain('Usage limit reached, waiting to continue');
            expect(text()).not.toContain('Continue in');
            await draw({ run: { ...run, status: 'running' }, stream });
            expect(text()).not.toContain('Usage limit reached, waiting to continue');
        } finally {
            clock.mockRestore();
        }
    });
    it('shows long pauses in whole minutes', async () => {
        const stream = await streamOf('r-na-02');
        const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);

        try {
            await draw({
                run: {
                    ...runOf('r-na-02'),
                    status: 'blocked',
                    statusReason: 'Claude is at its usage limit; retrying at 30 Nov, 14:00',
                    usageLimitUntil: 1_000_000 + (2 * 86400 + 3 * 3600 + 4 * 60 + 5) * 1000,
                },
                stream,
            });
            expect(text()).toContain('Retry in 3,065m');
        } finally {
            clock.mockRestore();
        }
    });
});

describe('ConversationView, the idle line', () => {
    const MINUTE = 60_000;
    const idle = () => container.querySelector<HTMLElement>('[data-slot="idle-notice"]');

    beforeEach(async () => {
        const data = createFixtureData();
        // The default fixture ends with compaction, which deliberately suppresses the idle notice.
        data.items['r-orch-2'] = data.items['r-orch-2'].slice(0, 6);
        store.dispose();
        store = new RootStore(new FixtureTransport({ data }), { storage: memoryStorage() });
        await store.load();
        await store.refreshAgents();
    });

    afterEach(() => vi.useRealTimers());

    it("is drawn once the chat has rested as long as its agent's provider keeps the prompt cache: an hour for Claude, half an hour for Codex", async () => {
        const stream = await streamOf('r-orch-2');
        const lastAt = stream.items.at(-1)!.at;
        const orchestrator = runOf('r-orch-2');

        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(lastAt + 45 * MINUTE);

        await draw({ run: orchestrator, stream });
        expect(idle()).toBeNull();

        await draw({ run: { ...orchestrator, engine: 'codex' }, stream });
        expect(idle()?.textContent).toBe('Prompt cache likely expired (idle 45m)');

        vi.setSystemTime(lastAt + 61 * MINUTE);
        await draw({ run: orchestrator, stream });
        expect(idle()?.textContent).toBe('Prompt cache likely expired (idle 1h 1m)');
    });

    it('is left out for an agent whose provider does not say, and for a native sub-agent, which lives in its parent’s session', async () => {
        const stream = await streamOf('r-orch-2');
        const orchestrator = runOf('r-orch-2');

        await draw({ run: orchestrator, stream });
        expect(idle()).not.toBeNull();

        await draw({ run: { ...orchestrator, engine: 'cursor' }, stream });
        expect(idle()).toBeNull();

        await draw({ run: runOf('r-na-01'), stream: await streamOf('r-na-01') });
        expect(idle()).toBeNull();
    });

    it('is left out while the run is going', async () => {
        await draw({ run: runOf('r-orch-1'), stream: await streamOf('r-orch-1') });

        expect(idle()).toBeNull();
    });
});

describe('ConversationView, jump to last prompt header integration', () => {
    const box = (top: number, height: number): DOMRect => ({
        top,
        bottom: top + height,
        left: 0,
        right: 0,
        width: 0,
        height,
        x: 0,
        y: top,
        toJSON: () => ({}),
    });

    it('shows the header button when the user prompt scrolls above the stream and scrolls to it on press', async () => {
        const stream = await streamOf('r-orch-1');
        const chat = store.selectedProject!.chats.get('c-1')!;
        const lastHumanPrompt = stream.items.findLast(
            candidate => candidate.body.kind === 'user' && !candidate.body.from
        )!;

        await act(async () =>
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <ConversationView
                        run={runOf('r-orch-1')}
                        stream={stream}
                        links={links}
                        top={<ConversationHeader chat={chat} />}
                        bottom={<div data-testid="bottom">The box</div>}
                    />
                </RootStoreProvider>
            )
        );

        const scroll = container.querySelector<HTMLElement>('[data-stick-at-bottom]')!;
        const prompt = container.querySelector<HTMLElement>(`[data-turn="${lastHumanPrompt.id}"]`)!;
        let promptTop = 20;
        scroll.getBoundingClientRect = () => box(100, 400);
        prompt.getBoundingClientRect = () => box(promptTop, 40);

        const jumpButton = () =>
            [...container.querySelectorAll('button')].find(button => button.textContent === 'Jump to last prompt') ??
            null;

        expect(jumpButton()).toBeNull();

        await act(async () => void scroll.dispatchEvent(new Event('scroll')));

        const button = jumpButton();
        expect(button).not.toBeNull();

        scroll.scrollTop = 200;
        const scrolled = vi.spyOn(scroll, 'scrollTo');
        await act(async () => button!.click());
        expect(scrolled).toHaveBeenLastCalledWith({ top: 104, behavior: 'auto' });

        promptTop = 116;
        await act(async () => void scroll.dispatchEvent(new Event('scroll')));
        expect(jumpButton()).toBeNull();

        // When the stream unmounts (e.g. switching to a loading state), the header button resets to hidden.
        promptTop = 20;
        await act(async () => void scroll.dispatchEvent(new Event('scroll')));
        expect(jumpButton()).not.toBeNull();

        await act(async () => {
            runInAction(() => {
                stream.truncate(0);
                stream.status = 'loading';
            });
        });
        await act(async () =>
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <ConversationView
                        run={runOf('r-orch-1')}
                        stream={stream}
                        links={links}
                        top={<ConversationHeader chat={chat} />}
                        bottom={<div data-testid="bottom">The box</div>}
                    />
                </RootStoreProvider>
            )
        );
        expect(jumpButton()).toBeNull();
    });
});
