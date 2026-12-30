// @vitest-environment happy-dom
import { toast } from '@clowdy/components/Toast';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID, withFixtureWorkspace } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { ProjectProvider, RootStore, RootStoreProvider } from '../../stores';
import { BranchPullRequestList } from '../changes/BranchPullRequestList';
import { gitFactsOf } from '../changes/gitFacts';
import { registerComposer } from '../chats/composerBridge';
import { openEffects } from '../openWith';
import { checkBars } from './ciRun';
import { pullRequestCiOf } from './pullRequestCi';
import { CI_POLL_MS } from './usePullRequestCi';

vi.mock('@clowdy/components/Toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PLACE = { projectId: FIXTURE_PROJECT_ID, folderId: 'fld_car_rental', workspaceId: 'wks_ab12cd34' };
const CLOSED = { closed: 'Try a three-step booking form' };

describe('the checks of a pull request in its row', () => {
    let container: HTMLDivElement;
    let reactRoot: Root;
    let root: RootStore;
    let transport: FixtureTransport;
    let stop: () => void;
    let release: (() => void) | undefined;

    const Rows = observer(function Rows() {
        const pr = gitFactsOf(transport).of(PLACE).pr;

        // Open, since the list folds away the closed ones, whose checks are the fixture's failed ones.
        return (
            <BranchPullRequestList
                projectId={FIXTURE_PROJECT_ID}
                rows={pr ? [{ ...pr, state: 'open', stale: false }] : []}
            />
        );
    });
    const settle = () => act(async () => new Promise(resolve => setTimeout(resolve, 0)));
    const draw = async (worktree: 'open' | 'draft' | 'closed' | 'merged') => {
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
                        <Rows />
                    </ProjectProvider>
                </RootStoreProvider>
            )
        );
        await settle();
    };
    const counter = () => container.querySelector<HTMLElement>('button[aria-haspopup="dialog"]')!;
    const bars = () => [...counter().querySelectorAll<HTMLElement>('[data-state]')].map(bar => bar.dataset.state);
    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
    const prUrl = () => gitFactsOf(transport).of(PLACE).pr!.url;
    const button = (name: string) =>
        [...(dialog()?.querySelectorAll('button') ?? [])].find(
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

    it('reads the jobs only when the bars are pressed, and leaves the row to open the site', async () => {
        const open = vi.spyOn(openEffects, 'openUrl').mockImplementation(() => undefined as never);
        await draw('open');
        const read = vi.spyOn(transport, 'getPullRequestCi');

        expect(bars()).toEqual(['passed', 'passed', 'passed', 'failed', 'running', 'running', 'skipped']);
        expect(read).not.toHaveBeenCalled();

        await press(counter());
        expect(open).not.toHaveBeenCalled();
        expect(read).toHaveBeenCalledTimes(1);
        expect(dialog()?.textContent).toContain('5 of 7 done');
        expect(dialog()?.querySelectorAll('[role="row"]')).toHaveLength(7);

        await press(button('Open Charge a weekend surcharge'));
        expect(open).toHaveBeenCalledWith('https://github.com/acme/car-rental/pull/128');
    });

    it('puts what failed into the message box of the chat and does not send it', async () => {
        const appended: string[] = [];
        release = registerComposer(vi.fn(), undefined, text => {
            appended.push(text);
            return true;
        });
        await draw('closed');
        const command = vi.spyOn(root, 'command');
        const showChat = vi.spyOn(root.ui.forProject(FIXTURE_PROJECT_ID), 'showChat');

        await press(counter());
        await press(button('Fix with the agent'));

        expect(appended).toHaveLength(1);
        expect(appended[0]).toContain(CLOSED.closed);
        expect(appended[0]).toContain('expected 120 to be 132');
        expect(command).not.toHaveBeenCalled();
        expect(showChat).toHaveBeenCalledTimes(1);
        expect(dialog()).toBeNull();
    });

    it('offers no fix where there is no message box', async () => {
        await draw('closed');
        await press(counter());

        expect(button('Re-run failed')).toBeDefined();
        expect(button('Fix with the agent')).toBeUndefined();
    });

    it('changes the row and the popover together when the failed jobs start again', async () => {
        await draw('closed');
        const rows = vi.spyOn(transport, 'getGitPullRequest');
        await press(counter());
        expect(bars()).toContain('failed');

        await press(button('Re-run failed'));

        expect(bars()).toEqual(['running']);
        expect(dialog()?.textContent).toContain('0 of 1 done');
        // The row heard it from the device and did not read on its own.
        expect(rows).not.toHaveBeenCalled();
        expect(toast.error).not.toHaveBeenCalled();
    });

    it('says so when the jobs did not start', async () => {
        await draw('closed');
        vi.spyOn(transport, 'rerunPullRequestCi').mockRejectedValue(new Error('No rights'));
        await press(counter());
        await press(button('Re-run failed'));

        expect(toast.error).toHaveBeenCalledTimes(1);
        expect(bars()).toContain('failed');
    });

    it('reads again while CI goes on, and stops when it is closed', async () => {
        await draw('draft');
        const read = vi.spyOn(transport, 'getPullRequestCi');
        await press(counter());
        await act(async () => reactRoot.render(null));
        read.mockClear();
        await act(async () =>
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <ProjectProvider value={root.selectedProject!}>
                        <Rows />
                    </ProjectProvider>
                </RootStoreProvider>
            )
        );

        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
        await act(async () => counter().click());
        expect(read).toHaveBeenCalledTimes(1);
        await act(async () => vi.advanceTimersByTimeAsync(CI_POLL_MS));
        expect(read).toHaveBeenCalledTimes(2);

        await act(async () => reactRoot.render(null));
        await act(async () => vi.advanceTimersByTimeAsync(CI_POLL_MS * 3));
        expect(read).toHaveBeenCalledTimes(2);
    });

    it('says that the runs are of the merge, and reads again while others may start', async () => {
        await draw('merged');
        const { ci } = await transport.getPullRequestCi(FIXTURE_PROJECT_ID, prUrl());
        const read = vi
            .spyOn(transport, 'getPullRequestCi')
            .mockResolvedValueOnce({ ci: { ...ci!, settling: true } })
            .mockResolvedValue({ ci });
        vi.useFakeTimers();
        await act(async () => counter().click());
        await act(async () => vi.advanceTimersByTimeAsync(0));
        expect(dialog()?.textContent).toContain('After merge to main');

        await act(async () => vi.advanceTimersByTimeAsync(CI_POLL_MS));
        expect(read).toHaveBeenCalledTimes(2);
        await act(async () => vi.advanceTimersByTimeAsync(3 * CI_POLL_MS));
        expect(read).toHaveBeenCalledTimes(2);
    });

    it('closes when a push takes the checks away, and does not open again when they are back', async () => {
        await draw('closed');
        const url = 'https://github.com/acme/car-rental/pull/19';
        const none = { state: 'none' as const, passing: 0, failing: 0, pending: 0, skipped: 0 };
        await press(counter());
        expect(dialog()).not.toBeNull();

        await act(async () => pullRequestCiOf(transport).note(url, none));
        await settle();
        expect(counter()).toBeNull();
        expect(dialog()).toBeNull();

        await act(async () => pullRequestCiOf(transport).note(url, { ...none, state: 'pending', pending: 1 }));
        await settle();
        expect(bars()).toEqual(['running']);
        expect(dialog()).toBeNull();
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

    it('is reached from the row with the arrow keys', async () => {
        const open = vi.spyOn(openEffects, 'openUrl').mockImplementation(() => undefined as never);
        await draw('open');
        const row = container.querySelector<HTMLElement>('[role="row"]')!;
        await act(async () => row.focus());
        await act(async () => row.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
        expect(document.activeElement).toBe(counter());

        for (const type of ['keydown', 'keyup'])
            await act(async () => counter().dispatchEvent(new KeyboardEvent(type, { key: 'Enter', bubbles: true })));
        await settle();
        expect(dialog()).not.toBeNull();
        expect(open).not.toHaveBeenCalled();
    });

    it('keeps the link when the device cannot say more', async () => {
        await draw('merged');
        vi.spyOn(transport, 'getPullRequestCi').mockRejectedValue(new Error('404'));
        await press(counter());

        expect(dialog()?.textContent).toContain("Couldn't read the checks");
        expect(button('Open Release the booking form')).toBeDefined();
    });
});
