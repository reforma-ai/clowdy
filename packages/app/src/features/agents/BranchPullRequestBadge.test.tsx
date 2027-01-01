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

import type { GitPullRequestState } from '@clowdy/protocol';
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
        expect(badge().textContent).toBe('');
        expect(card()?.textContent).toContain('Charge a weekend surcharge');
        expect(card()?.textContent).toContain('PR #128');
        expect(card()?.querySelector('[data-pr-branches]')?.textContent).toBe('clowdy/ab12cd34 → main');
        const commits = card()?.querySelector<HTMLElement>('[data-pr-commits]');
        const status = card()?.querySelector<HTMLElement>('[data-state="open"]');
        expect(commits?.textContent).toBe('2');
        expect(commits?.getAttribute('role')).toBe('img');
        expect(commits?.getAttribute('aria-label')).toBe('2 commits');
        expect(commits!.compareDocumentPosition(status!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(card()?.textContent).toContain('5 of 7 done');
        expect(card()?.querySelectorAll('[data-job]')).toHaveLength(7);
        expect(badge().getAttribute('aria-describedby')).toBe(card()!.id);
    });

    describe('for a chat with a pull request of its own', () => {
        const LINKED = 'https://github.com/acme/car-rental/pull/926';
        const drawLinked = async (over: { branchKey?: boolean; header?: boolean } = {}) => {
            const key = { projectId: FIXTURE_PROJECT_ID, folderId: 'fld_car_rental', branch: 'clowdy/ab12cd34' };
            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ProjectProvider value={root.selectedProject!}>
                            <PlaceTransportProvider value={transport}>
                                <div role="row">
                                    <Badge
                                        branchKey={over.branchKey ? key : undefined}
                                        linked={{
                                            chat: { id: 'c-1', projectId: FIXTURE_PROJECT_ID },
                                            headerKey: over.header ? key : undefined,
                                        }}
                                        visible
                                        crossWorktree={false}
                                    />
                                </div>
                            </PlaceTransportProvider>
                        </ProjectProvider>
                    </RootStoreProvider>
                )
            );
            await wait(50);
        };
        const link = (url: string, state: GitPullRequestState = 'merged', stale?: true) =>
            vi.spyOn(transport, 'getChatPullRequests').mockResolvedValue({
                items: [
                    {
                        link: { id: 'l', projectId: FIXTURE_PROJECT_ID, chatId: 'c-1', number: 1, url, createdAt: 1 },
                        pr: {
                            number: 926,
                            title: 'Polish',
                            url,
                            state,
                            base: stale ? '' : 'main',
                            head: 'x',
                            updatedAt: 1,
                        },
                        ...(stale && { stale }),
                    },
                ],
            });

        it('shows it when the branch has none to show', async () => {
            link(LINKED);
            await drawLinked();
            expect(badge().getAttribute('aria-label')).toBe('Merged PR #926');
        });

        it('shows the one of the branch first', async () => {
            link(LINKED);
            await drawLinked({ branchKey: true });
            expect(badge().getAttribute('aria-label')).toBe('Open PR #128');
        });

        it('asks for it only once the branch is known, and not again for a row that comes back', async () => {
            const read = link(LINKED);
            let answer = () => {};
            const known = transport.getGitBranchPullRequests.bind(transport);
            const branches = vi.spyOn(transport, 'getGitBranchPullRequests').mockImplementation(async (...args) => {
                await new Promise<void>(resolve => {
                    answer = resolve;
                });
                return { ...(await known(...args)), pullRequests: [] };
            });
            await drawLinked({ branchKey: true });
            expect(branches).toHaveBeenCalledTimes(1);
            expect(read).not.toHaveBeenCalled();
            expect(badge()).toBeNull();

            answer();
            await wait(50);
            expect(badge().getAttribute('aria-label')).toBe('Merged PR #926');

            await act(async () => reactRoot.render(null));
            await drawLinked();
            expect(badge().getAttribute('aria-label')).toBe('Merged PR #926');
            expect(read).toHaveBeenCalledTimes(1);
        });

        it('leaves out the one that the header over it shows, one that was closed and one nobody could read', async () => {
            link('https://github.com/acme/car-rental/pull/128', 'open');
            await drawLinked({ header: true });
            expect(badge()).toBeNull();

            transport = new FixtureTransport({ data: createFixtureData() });
            link(LINKED, 'closed');
            await drawLinked();
            expect(badge()).toBeNull();

            transport = new FixtureTransport({ data: createFixtureData() });
            link(LINKED, 'open', true);
            await drawLinked();
            expect(badge()).toBeNull();
        });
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

    it('shows only the unpushed pill until origin has the commits', async () => {
        const project = root.selectedProject!;
        const folder = project.project.folders.find(candidate => candidate.id === 'fld_car_rental')!;
        const workspace = [...project.chats.values()].find(chat => chat.workspace)?.workspace;
        const open = vi.spyOn(openEffects, 'openUrl').mockImplementation(() => undefined as never);
        const render = (upstreamAhead: number) =>
            act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ProjectProvider value={project}>
                            <PlaceTransportProvider value={transport}>
                                <div role="row">
                                    <Badge
                                        branchKey={{
                                            projectId: FIXTURE_PROJECT_ID,
                                            folderId: 'fld_car_rental',
                                            branch: 'clowdy/ab12cd34',
                                        }}
                                        worktree={{
                                            branch: 'clowdy/ab12cd34',
                                            comparisonAhead: { base: 'origin/main', count: 12 },
                                            upstreamAhead,
                                        }}
                                        aheadMenu={{
                                            projectId: FIXTURE_PROJECT_ID,
                                            folder,
                                            transport,
                                            workspace,
                                        }}
                                        visible
                                        crossWorktree={false}
                                    />
                                </div>
                            </PlaceTransportProvider>
                        </ProjectProvider>
                    </RootStoreProvider>
                )
            );
        await render(1);
        const unpushed = () => container.querySelector<HTMLButtonElement>('button[data-upstream-ahead]')!;
        await vi.waitFor(() => expect(unpushed()).not.toBeNull());

        expect(unpushed().getAttribute('aria-label')).toBe('1 commit not pushed to origin');
        expect(unpushed().querySelector('[data-commit-count="up"]')?.textContent).toBe('1');
        expect(unpushed().querySelector('[data-tone="warning"]')).not.toBeNull();
        expect(container.querySelector('[data-comparison-ahead]')).toBeNull();
        expect(badge()).toBeNull();

        await act(async () => unpushed().click());
        const github = () => document.querySelector<HTMLElement>('[role="menuitem"][data-key="github"]')!;
        await vi.waitFor(() => expect(github()).not.toBeNull());
        await act(async () => {
            github().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        });
        const openRequest = () =>
            document.querySelector<HTMLElement>('[role="menuitem"][data-key="open-pull-request"]')!;
        await vi.waitFor(() => expect(openRequest()?.textContent).toBe('Open PR #128'));
        await act(async () => openRequest().click());
        expect(open).toHaveBeenCalledWith('https://github.com/acme/car-rental/pull/128');

        await render(0);
        expect(unpushed()).toBeNull();
        expect(badge().getAttribute('aria-label')).toBe('Open PR #128');
    });

    it('omits the unpushed commit pill when the branch PR is already merged', async () => {
        const data = withFixtureWorkspace(createFixtureData());
        for (const path of Object.keys(data.git)) data.pullRequests[path] = { worktree: 'merged' };
        const mergedTransport = new FixtureTransport({ data });
        await act(async () =>
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <ProjectProvider value={root.selectedProject!}>
                        <PlaceTransportProvider value={mergedTransport}>
                            <div role="row">
                                <Badge
                                    branchKey={{
                                        projectId: FIXTURE_PROJECT_ID,
                                        folderId: 'fld_car_rental',
                                        branch: 'clowdy/ab12cd34',
                                    }}
                                    worktree={{
                                        branch: 'clowdy/ab12cd34',
                                        upstreamAhead: 2,
                                    }}
                                    visible
                                    crossWorktree={false}
                                />
                            </div>
                        </PlaceTransportProvider>
                    </ProjectProvider>
                </RootStoreProvider>
            )
        );
        await vi.waitFor(() => expect(badge()).not.toBeNull());
        expect(badge().getAttribute('data-pr-state')).toBe('merged');
        expect(container.querySelector('[data-upstream-ahead]')).toBeNull();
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

    it('opens the PR card popover on tap when hover is unavailable and opens the PR from its header', async () => {
        const original = window.matchMedia.bind(window);
        vi.spyOn(window, 'matchMedia').mockImplementation(query =>
            query === '(hover: none)'
                ? ({
                      matches: true,
                      media: query,
                      onchange: null,
                      addEventListener() {},
                      removeEventListener() {},
                      addListener() {},
                      removeListener() {},
                      dispatchEvent: () => false,
                  } as MediaQueryList)
                : original(query)
        );
        const read = vi.spyOn(transport, 'getPullRequestCi');
        const open = vi.spyOn(openEffects, 'openUrl').mockImplementation(() => undefined as never);
        const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');

        await draw();
        expect(badge().getAttribute('aria-haspopup')).toBe('dialog');
        expect(badge().getAttribute('aria-expanded')).toBe('false');
        expect(read).not.toHaveBeenCalled();

        await act(async () => badge().click());
        await wait();

        expect(open).not.toHaveBeenCalled();
        expect(read).toHaveBeenCalledTimes(1);
        expect(badge().getAttribute('aria-expanded')).toBe('true');
        expect(dialog()).not.toBeNull();
        expect(dialog()!.querySelectorAll('[data-job]')).toHaveLength(7);

        // Tapping a job does not open the PR.
        await act(async () => dialog()!.querySelector<HTMLElement>('[data-job]')!.click());
        expect(open).not.toHaveBeenCalled();

        // Tapping the badge again dismisses the popover without opening the PR.
        const touch = {
            bubbles: true,
            cancelable: true,
            pointerId: 1,
            pointerType: 'touch',
            isPrimary: true,
            width: 20,
            height: 20,
            pressure: 0.5,
        };
        await act(async () => {
            badge().dispatchEvent(new PointerEvent('pointerdown', touch));
            badge().dispatchEvent(new PointerEvent('pointerup', touch));
            badge().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
        });
        expect(dialog()).toBeNull();
        expect(open).not.toHaveBeenCalled();

        // Reopen and tap the clickable PR header to open the URL and close the popover.
        await act(async () => badge().click());
        await wait();
        const headerButton = dialog()!.querySelector<HTMLButtonElement>('button')!;
        expect(headerButton).not.toBeNull();
        await act(async () => headerButton.click());

        expect(open).toHaveBeenCalledWith('https://github.com/acme/car-rental/pull/128');
        expect(dialog()).toBeNull();
    });

    it('opens the PR card popover on a touch press even when a hover pointer is present', async () => {
        const open = vi.spyOn(openEffects, 'openUrl').mockImplementation(() => undefined as never);
        const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
        const touch = {
            bubbles: true,
            cancelable: true,
            pointerId: 1,
            pointerType: 'touch',
            isPrimary: true,
            width: 20,
            height: 20,
            pressure: 0.5,
        };

        await draw();
        await act(async () => {
            badge().dispatchEvent(new PointerEvent('pointerdown', touch));
            badge().dispatchEvent(new PointerEvent('pointerup', touch));
            badge().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
        });
        await wait();

        expect(open).not.toHaveBeenCalled();
        expect(dialog()).not.toBeNull();

        await act(async () => dialog()!.querySelector<HTMLButtonElement>('button')!.click());
        expect(open).toHaveBeenCalledWith('https://github.com/acme/car-rental/pull/128');
        expect(dialog()).toBeNull();
    });

    it('notifies aheadMenu.onOpenChange, closes on Escape, and stops contextmenu bubbling from the preview', async () => {
        const onOpenChange = vi.fn();
        const rowContextMenu = vi.fn();
        const project = root.selectedProject!;
        const folder = project.project.folders.find(candidate => candidate.id === 'fld_car_rental')!;
        const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
        const touch = {
            bubbles: true,
            cancelable: true,
            pointerId: 1,
            pointerType: 'touch',
            isPrimary: true,
            width: 20,
            height: 20,
            pressure: 0.5,
        };

        await act(async () =>
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <ProjectProvider value={project}>
                        <PlaceTransportProvider value={transport}>
                            <div role="row" onContextMenu={rowContextMenu}>
                                <Badge
                                    branchKey={{
                                        projectId: FIXTURE_PROJECT_ID,
                                        folderId: 'fld_car_rental',
                                        branch: 'clowdy/ab12cd34',
                                    }}
                                    aheadMenu={{
                                        projectId: FIXTURE_PROJECT_ID,
                                        folder,
                                        transport,
                                        onOpenChange,
                                    }}
                                    visible
                                    crossWorktree={false}
                                />
                            </div>
                        </PlaceTransportProvider>
                    </ProjectProvider>
                </RootStoreProvider>
            )
        );
        await vi.waitFor(() => expect(badge()).not.toBeNull());

        await act(async () => {
            badge().dispatchEvent(new PointerEvent('pointerdown', touch));
            badge().dispatchEvent(new PointerEvent('pointerup', touch));
            badge().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
        });
        await wait();

        expect(dialog()).not.toBeNull();
        expect(onOpenChange).toHaveBeenLastCalledWith(true);

        // Long press inside the preview popover must not bubble contextmenu to the enclosing row.
        await act(async () => {
            dialog()!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
        });
        expect(rowContextMenu).not.toHaveBeenCalled();

        // Escape closes the popover and notifies onOpenChange(false).
        await act(async () => {
            dialog()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        expect(dialog()).toBeNull();
        expect(onOpenChange).toHaveBeenLastCalledWith(false);
    });
});
