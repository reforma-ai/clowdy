// @vitest-environment happy-dom
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID, withFixtureWorkspace } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { ProjectProvider, RootStore, RootStoreProvider } from '../../stores';
import { openEffects } from '../openWith';
import { BranchPullRequestBadge } from './BranchPullRequestBadge';

import type { Transport } from '../../daemon/transport';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const Badge = observer(BranchPullRequestBadge);

describe('the pull request of a branch in the chat list', () => {
    let container: HTMLDivElement;
    let reactRoot: Root;
    let root: RootStore;
    let transport: FixtureTransport;

    const wait = (ms = 0) => act(async () => new Promise(resolve => setTimeout(resolve, ms)));
    const badge = () => container.querySelector<HTMLElement>('button[data-pr-state]')!;
    const card = () => document.querySelector<HTMLElement>('[role="tooltip"]');
    const hover = async () => {
        await act(async () => void badge().dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' })));
        await wait(520);
    };
    const draw = async (crossWorktree = false, device: Transport = transport) => {
        await act(async () =>
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <ProjectProvider value={root.selectedProject!}>
                        <PlaceTransportProvider value={device}>
                            <div role="row">
                                <Badge
                                    branchKey={{
                                        projectId: FIXTURE_PROJECT_ID,
                                        folderId: 'fld_car_rental',
                                        branch: 'clowdy/ab12cd34',
                                    }}
                                    visible
                                    crossWorktree={crossWorktree}
                                />
                            </div>
                        </PlaceTransportProvider>
                    </ProjectProvider>
                </RootStoreProvider>
            )
        );
        await vi.waitFor(() => expect(badge()).not.toBeNull());
    };

    beforeEach(async () => {
        // The one of the test page never answers, and without one everything is in view.
        vi.stubGlobal('IntersectionObserver', undefined);
        const data = withFixtureWorkspace(createFixtureData());
        for (const path of Object.keys(data.git)) data.pullRequests[path] = { worktree: 'open' };
        transport = new FixtureTransport({ data });
        root = new RootStore(transport);
        await root.load();
        root.selectProject(FIXTURE_PROJECT_ID);
        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
    });

    afterEach(() => {
        act(() => reactRoot.unmount());
        root.dispose();
        container.remove();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('shows the pull request and its jobs on hover, and reads them only then', async () => {
        const read = vi.spyOn(transport, 'getPullRequestCi');
        await draw();
        expect(badge().getAttribute('aria-label')).toBe('Open PR #128');
        expect(read).not.toHaveBeenCalled();

        await hover();
        await wait();

        expect(read).toHaveBeenCalledTimes(1);
        expect(card()?.textContent).toContain('Charge a weekend surcharge');
        expect(card()?.textContent).toContain('PR #128');
        expect(card()?.textContent).toContain('5 of 7 done');
        expect(card()?.querySelectorAll('[data-job]')).toHaveLength(7);
        expect(badge().getAttribute('aria-describedby')).toBe(card()!.id);
    });

    it('opens the site from the icon and not from the card', async () => {
        const open = vi.spyOn(openEffects, 'openUrl').mockImplementation(() => undefined as never);
        await draw();
        await hover();
        await wait();

        await act(async () => card()!.querySelector<HTMLElement>('[data-job]')!.click());
        expect(open).not.toHaveBeenCalled();

        await act(async () => badge().click());
        expect(card()).toBeNull();
        expect(open).toHaveBeenCalledWith('https://github.com/acme/car-rental/pull/128');
    });

    it('says in the card that the chat works in another worktree, and that there are no checks', async () => {
        const known = transport.getPullRequestCi.bind(transport);
        vi.spyOn(transport, 'getPullRequestCi').mockImplementation(async (projectId, url) => {
            const { ci } = await known(projectId, url);
            return { ci: { ...ci!, state: 'waiting', jobs: [] } };
        });
        await draw(true);
        await hover();
        await wait();

        expect(card()?.textContent).toContain('Thread works in a different worktree');
        expect(card()?.textContent).toContain('No checks');
        expect(card()?.textContent).not.toContain('Waiting');
    });

    it('keeps the pull request when its checks cannot be read', async () => {
        vi.spyOn(transport, 'getPullRequestCi').mockRejectedValue(new Error('404'));
        await draw();
        await hover();
        await wait();

        expect(card()?.textContent).toContain('Charge a weekend surcharge');
        expect(card()?.textContent).toContain("Couldn't read the checks");
    });

    it('says that what it shows is old when a later read fails', async () => {
        vi.spyOn(openEffects, 'openUrl').mockImplementation(() => undefined as never);
        await draw();
        await hover();
        await wait();
        expect(card()?.textContent).not.toContain('Last known status');

        await act(async () => badge().click());
        vi.spyOn(transport, 'getPullRequestCi').mockRejectedValue(new Error('503'));
        await hover();
        await wait();

        expect(card()?.textContent).toContain('5 of 7 done');
        expect(card()?.textContent).toContain('Last known status');
    });

    it('asks the device the branch is on', async () => {
        const other = new FixtureTransport({ data: withFixtureWorkspace(createFixtureData()) });
        const here = vi.spyOn(transport, 'getPullRequestCi');
        const there = vi.spyOn(other, 'getPullRequestCi');
        const branches = vi.spyOn(transport, 'getGitBranchPullRequests');
        await draw(false, other);
        await hover();
        await wait();

        expect(there).toHaveBeenCalledTimes(1);
        expect(here).not.toHaveBeenCalled();
        expect(branches).not.toHaveBeenCalled();
    });
});
