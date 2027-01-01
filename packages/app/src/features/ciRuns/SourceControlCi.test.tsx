// @vitest-environment happy-dom
import { toast } from '@clowdy/components/Toast';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_LAST_RUN_CHAT_ID,
    FIXTURE_PROJECT_ID,
    fixtureCiRuns,
    fixtureReleaseWorkflows,
    withFixtureWorkspace,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { ProjectProvider, RootStore, RootStoreProvider } from '../../stores';
import { BranchPullRequestList } from '../changes/BranchPullRequestList';
import { gitFactsOf } from '../changes/gitFacts';
import { registerComposer } from '../chats/composerBridge';
import { openEffects } from '../openWith';
import { checkBars } from './ciRun';
import { pullRequestCiOf } from './pullRequestCi';
import { CI_POLL_MS } from './usePullRequestCi';

import type { ChatCiRun } from '@clowdy/protocol';

vi.mock('@clowdy/components/Toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PLACE = { projectId: FIXTURE_PROJECT_ID, folderId: 'fld_car_rental', workspaceId: 'wks_ab12cd34' };
const CLOSED = { closed: 'Try a three-step booking form' };

describe('inline CI checks in Source Control cards', () => {
    let container: HTMLDivElement;
    let reactRoot: Root;
    let root: RootStore;
    let transport: FixtureTransport;
    let stop: () => void;
    let release: (() => void) | undefined;

    const Rows = observer(function Rows({ ciRuns }: { ciRuns?: readonly ChatCiRun[] }) {
        const pr = gitFactsOf(transport).of(PLACE).pr;

        // Open, since the list folds away the closed ones, whose checks are the fixture's failed ones.
        return (
            <BranchPullRequestList
                projectId={FIXTURE_PROJECT_ID}
                chatId={FIXTURE_LAST_RUN_CHAT_ID}
                rows={pr ? [{ ...pr, state: 'open', stale: false }] : []}
                ciRuns={ciRuns}
            />
        );
    });
    const settle = () => act(async () => new Promise(resolve => setTimeout(resolve, 0)));
    const draw = async (worktree: 'open' | 'draft' | 'closed' | 'merged', ciRuns?: readonly ChatCiRun[]) => {
        const data = withFixtureWorkspace(createFixtureData());
        for (const path of Object.keys(data.git)) data.pullRequests[path] = { worktree };
        transport = new FixtureTransport({ data });
        root = new RootStore(transport);
        await root.load();
        root.selectProject(FIXTURE_PROJECT_ID);
        await settle();
        stop = gitFactsOf(transport).observe(PLACE);
        await act(async () =>
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <ProjectProvider value={root.selectedProject!}>
                        <Rows ciRuns={ciRuns} />
                    </ProjectProvider>
                </RootStoreProvider>
            )
        );
        await settle();
    };
    const prCard = () => container.querySelector<HTMLElement>('[data-pull-request-card]')!;
    const footer = () => prCard().querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    const bars = () => [...footer().querySelectorAll<HTMLElement>('[data-state]')].map(bar => bar.dataset.state);
    const details = () => prCard().querySelector<HTMLElement>('[role="region"]');
    const prUrl = () => gitFactsOf(transport).of(PLACE).pr!.url;
    const button = (name: string) =>
        [...(details()?.querySelectorAll('button') ?? [])].find(
            item => item.getAttribute('aria-label') === name || item.textContent === name
        );
    const press = async (item: HTMLElement | undefined) => {
        await act(async () => item!.click());
        await settle();
    };

    beforeEach(() => {
        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        vi.mocked(toast.error).mockClear();
    });

    afterEach(() => {
        act(() => reactRoot.unmount());
        stop();
        release?.();
        release = undefined;
        root.dispose();
        container.remove();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it('reads the jobs only when the footer is pressed, expands inline, and leaves the header to open the site', async () => {
        const open = vi.spyOn(openEffects, 'openUrl').mockImplementation(() => undefined as never);
        await draw('open');
        const read = vi.spyOn(transport, 'getPullRequestCi');

        expect(bars()).toEqual(['passed', 'passed', 'passed', 'failed', 'running', 'running', 'skipped']);
        expect(footer().textContent).toContain('1 of 7 failed');
        expect(read).not.toHaveBeenCalled();

        await press(footer());
        expect(open).not.toHaveBeenCalled();
        expect(read).toHaveBeenCalledTimes(1);
        expect(footer().getAttribute('aria-expanded')).toBe('true');
        expect(footer().textContent).toContain('5 of 7 done');
        expect(details()?.querySelectorAll('[role="row"]')).toHaveLength(7);

        const header = prCard().querySelector<HTMLElement>('[role="row"][aria-label^="Open PR"]')!;
        await press(header);
        expect(open).toHaveBeenCalledWith('https://github.com/acme/car-rental/pull/128');
    });

    it('puts what failed into the message box of the chat, collapses the drawer, and does not send it', async () => {
        const appended: string[] = [];
        release = registerComposer(vi.fn(), undefined, text => {
            appended.push(text);
            return true;
        });
        await draw('closed');
        const command = vi.spyOn(root, 'command');
        const showChat = vi.spyOn(root.ui.forProject(FIXTURE_PROJECT_ID), 'showChat');

        await press(footer());
        await press(button('Fix with the agent'));

        expect(appended).toHaveLength(1);
        expect(appended[0]).toContain(CLOSED.closed);
        expect(appended[0]).toContain('expected 120 to be 132');
        expect(command).not.toHaveBeenCalled();
        expect(showChat).toHaveBeenCalledTimes(1);
        expect(details()).toBeNull();
    });

    it('offers no fix where there is no message box', async () => {
        await draw('closed');
        await press(footer());

        expect(button('Re-run failed')).toBeDefined();
        expect(button('Fix with the agent')).toBeUndefined();
    });

    it('updates the footer bars and summary together when the failed jobs start again', async () => {
        await draw('closed');
        const rows = vi.spyOn(transport, 'getGitPullRequest');
        await press(footer());
        expect(bars()).toContain('failed');

        await press(button('Re-run failed'));

        expect(bars()).toEqual(['waiting']);
        expect(footer().textContent).toContain('0 of 1 done');
        // The card heard it from the device and did not read on its own.
        expect(rows).not.toHaveBeenCalled();
        expect(toast.error).not.toHaveBeenCalled();
    });

    it('says so when the jobs did not start', async () => {
        await draw('closed');
        vi.spyOn(transport, 'rerunPullRequestCi').mockRejectedValue(new Error('No rights'));
        await press(footer());
        await press(button('Re-run failed'));

        expect(toast.error).toHaveBeenCalledTimes(1);
        expect(bars()).toContain('failed');
    });

    it('reads again while CI goes on, and stops when collapsed or unmounted', async () => {
        await draw('draft');
        const read = vi.spyOn(transport, 'getPullRequestCi');
        await press(footer());
        await press(footer());
        read.mockClear();

        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
        await act(async () => footer().click());
        expect(read).toHaveBeenCalledTimes(1);
        await act(async () => vi.advanceTimersByTimeAsync(CI_POLL_MS));
        expect(read).toHaveBeenCalledTimes(2);

        await act(async () => footer().click());
        await act(async () => vi.advanceTimersByTimeAsync(CI_POLL_MS * 3));
        expect(read).toHaveBeenCalledTimes(2);
    });

    it('reads again while merge workflows may still start and omits the trigger label', async () => {
        await draw('merged');
        const { ci } = await transport.getPullRequestCi(FIXTURE_PROJECT_ID, prUrl());
        const read = vi
            .spyOn(transport, 'getPullRequestCi')
            .mockResolvedValueOnce({ ci: { ...ci!, settling: true } })
            .mockResolvedValue({ ci });
        vi.useFakeTimers();
        await act(async () => footer().click());
        await act(async () => vi.advanceTimersByTimeAsync(0));
        expect(details()).not.toBeNull();
        expect(details()?.textContent).not.toContain('After merge to main');

        await act(async () => vi.advanceTimersByTimeAsync(CI_POLL_MS));
        expect(read).toHaveBeenCalledTimes(2);
        await act(async () => vi.advanceTimersByTimeAsync(3 * CI_POLL_MS));
        expect(read).toHaveBeenCalledTimes(2);
    });

    it('shows two bars for two loaded workflows, including after collapsing the card', async () => {
        await draw('merged');
        const { ci } = await transport.getPullRequestCi(FIXTURE_PROJECT_ID, prUrl());
        const release = fixtureReleaseWorkflows(Date.now());
        const workflows = release.workflows!.slice(1);
        const jobIds = new Set(workflows.flatMap(workflow => workflow.jobIds));
        const jobs = release.jobs.filter(job => jobIds.has(job.id));
        const count = (state: ChatCiRun['jobs'][number]['state']) => jobs.filter(job => job.state === state).length;
        const checks = {
            state: 'pending' as const,
            passing: count('passed'),
            failing: count('failed'),
            pending: count('running') + count('waiting'),
            waiting: count('waiting'),
            skipped: count('skipped'),
        };
        await act(async () => pullRequestCiOf(transport).note(prUrl(), checks));
        vi.spyOn(transport, 'getPullRequestCi').mockResolvedValue({
            ci: { ...ci!, state: 'running', workflows, jobs },
        });

        await press(footer());
        expect(bars()).toEqual(workflows.map(workflow => workflow.state));

        await press(footer());
        expect(bars()).toEqual(workflows.map(workflow => workflow.state));

        const restarted = { state: 'pending' as const, passing: 0, failing: 0, pending: 1, skipped: 0 };
        await act(async () => pullRequestCiOf(transport).note(prUrl(), restarted));
        await settle();
        expect(bars()).toEqual(['running']);
    });

    it('closes when a push takes the checks away, and does not open again when they are back', async () => {
        await draw('closed');
        const url = 'https://github.com/acme/car-rental/pull/19';
        const none = { state: 'none' as const, passing: 0, failing: 0, pending: 0, skipped: 0 };
        await press(footer());
        expect(details()).not.toBeNull();

        await act(async () => pullRequestCiOf(transport).note(url, none));
        await settle();
        expect(footer()).toBeNull();
        expect(details()).toBeNull();

        await act(async () => pullRequestCiOf(transport).note(url, { ...none, state: 'pending', pending: 1 }));
        await settle();
        expect(bars()).toEqual(['running']);
        expect(details()).toBeNull();
    });

    it('tells the checks that wait from those that run, and shows what the counts lack', () => {
        const none = { passing: 0, failing: 0, pending: 0, skipped: 0 };
        const states = (checks: Parameters<typeof checkBars>[0]) => checkBars(checks).map(({ state }) => state);

        expect(states({ ...none, state: 'pending', passing: 1, pending: 3, waiting: 2 })).toEqual([
            'passed',
            'running',
            'waiting',
            'waiting',
        ]);
        expect(states({ ...none, state: 'pending' })).toEqual(['waiting']);
        expect(states({ ...none, state: 'failing', passing: 1 })).toEqual(['passed', 'failed']);
    });

    it('keeps what the device said when a read does not know the checks', () => {
        const ci = pullRequestCiOf({});
        const checks = { state: 'passing' as const, passing: 1, failing: 0, pending: 0, skipped: 0 };
        ci.note('https://github.com/acme/app/pull/1', checks);

        expect(ci.latest('https://github.com/Acme/app/pull/1', undefined, ci.next())).toEqual(checks);
    });

    it('shows an error note inside the expanded drawer when the device cannot read the checks', async () => {
        await draw('merged');
        vi.spyOn(transport, 'getPullRequestCi').mockRejectedValue(new Error('404'));
        await press(footer());

        expect(details()?.textContent).toContain("Couldn't read the checks");
    });

    it('renders standalone non-PR CI runs under the PR cards and expands their jobs inline', async () => {
        const open = vi.spyOn(openEffects, 'openUrl').mockImplementation(() => undefined as never);
        const [releaseRun, prCheckRun, pushRun] = fixtureCiRuns(Date.now());
        await draw('open', [releaseRun!, { ...prCheckRun!, afterMerge: true, mergedInto: 'main' }, pushRun!]);

        const ciCards = [...container.querySelectorAll<HTMLElement>('[data-ci-run-card]')];
        expect(ciCards).toHaveLength(3);
        expect(ciCards[0]!.textContent).toContain('Release 1.4.0');
        expect(ciCards[0]!.textContent).toContain('Workflow run');
        expect(ciCards[0]!.textContent).toContain('4 of 6 done');
        expect(ciCards[1]!.textContent).toContain('#42 Round prices once');
        expect(ciCards[1]!.textContent).toContain('PR #42');
        expect(ciCards[1]!.textContent).not.toContain('After merge');
        expect(ciCards[1]!.textContent).not.toContain('Workflow run');
        expect(ciCards[2]!.textContent).toContain('CI, Deploy preview');
        expect(ciCards[2]!.textContent).toContain('After push to feature/weekend-prices');

        const releaseFooter = ciCards[0]!.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
        expect(releaseFooter.getAttribute('aria-label')).toContain('4 of 6 done');
        await press(releaseFooter);
        expect(releaseFooter.getAttribute('aria-expanded')).toBe('true');
        expect(ciCards[0]!.querySelectorAll('[role="region"] [role="row"]')).toHaveLength(6);

        const releaseHeader = ciCards[0]!.querySelector<HTMLElement>('[role="row"]')!;
        expect(releaseHeader.getAttribute('aria-label')).toContain('Workflow run, 4 of 6 done');
        await press(releaseHeader);
        expect(open).toHaveBeenCalledWith(releaseRun!.url);
    });

    it('uses after-merge ciRun for both bars and summary instead of pre-merge PR checks', async () => {
        const [, failedRun] = fixtureCiRuns(Date.now());
        await draw('merged');
        const pr = gitFactsOf(transport).of(PLACE).pr!;
        const afterMergeRun: ChatCiRun = {
            ...failedRun!,
            url: pr.url,
            afterMerge: true,
            mergedInto: 'main',
        };
        await act(async () =>
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <ProjectProvider value={root.selectedProject!}>
                        <BranchPullRequestList
                            projectId={FIXTURE_PROJECT_ID}
                            chatId={FIXTURE_LAST_RUN_CHAT_ID}
                            rows={[{ ...pr, state: 'merged', stale: false, ciRun: afterMergeRun }]}
                        />
                    </ProjectProvider>
                </RootStoreProvider>
            )
        );
        await settle();

        expect(bars()).toEqual(['passed', 'failed', 'passed', 'skipped']);
        expect(footer().textContent).toContain('1 of 4 failed');
        expect(footer().getAttribute('aria-label')).toContain('1 of 4 failed');
    });
});
