// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type RootStore, RootStoreProvider } from '../../stores';
import { useProjectsInfo } from '../settings/projects/useProjectsInfo';
import { projectsInfoOf } from './projectsInfoStore';
import { refreshFolderGit, useFolderGit } from './useFolderGit';

import type { ProjectInfo } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const info = (folders: Record<string, string>): ProjectInfo[] => [
    {
        projectId: 'p-1',
        folders: Object.entries(folders).map(([folderId, branch]) => ({ folderId, exists: true, branch, chats: 0 })),
        chats: 0,
        tasks: 0,
        activeRuns: 0,
    },
];

/** The reads the hook has made, each one answered when the test says so. */
function transport() {
    const reads: Array<(answer: ProjectInfo[]) => void> = [];
    const getProjectsInfo = vi.fn(() => new Promise<ProjectInfo[]>(resolve => void reads.push(resolve)));

    return { getProjectsInfo, answer: (read: number, answer: ProjectInfo[]) => act(async () => reads[read]!(answer)) };
}

let container: HTMLDivElement;
let root: Root;

const Branch = ({ folderId }: { folderId: string }) => <span>{useFolderGit('p-1', folderId)?.branch ?? 'none'}</span>;
const draw = (store: RootStore, folderId: string) =>
    act(() =>
        root.render(
            <RootStoreProvider value={store}>
                <Branch folderId={folderId} />
            </RootStoreProvider>
        )
    );
const shown = () => container.textContent;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe('useFolderGit', () => {
    it('is not drawn again for a read that answers with the same branch in new objects', async () => {
        const daemon = {
            getGitHead: vi.fn(async () => ({ branch: 'next' })),
            getProjectsInfo: vi.fn(async () => info({ 'f-a': 'next' })),
        };
        const store = { transport: daemon } as unknown as RootStore;
        const renders = vi.fn();
        const Counted = () => {
            renders();

            return <span>{useFolderGit('p-1', 'f-a')?.branch ?? 'none'}</span>;
        };

        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <Counted />
                </RootStoreProvider>
            )
        );
        expect(shown()).toBe('next');
        renders.mockClear();

        await act(async () => void window.dispatchEvent(new Event('focus')));
        await act(async () => void window.dispatchEvent(new Event('focus')));

        expect(daemon.getProjectsInfo).toHaveBeenCalledTimes(3);
        expect(renders).not.toHaveBeenCalled();
    });

    it('shows the quick head before the project and its worktrees finish loading, then reuses it on remount', async () => {
        const reads: Array<(head: { branch?: string }) => void> = [];
        const daemon = {
            getGitHead: vi.fn(() => new Promise<{ branch?: string }>(resolve => reads.push(resolve))),
            getProjectsInfo: vi.fn(() => new Promise<ProjectInfo[]>(() => undefined)),
        };
        const store = { transport: daemon } as unknown as RootStore;
        draw(store, 'f-a');
        expect(shown()).toBe('none');
        await act(async () => reads[0]!({ branch: 'next' }));
        expect(shown()).toBe('next');
        act(() => root.render(null));
        draw(store, 'f-a');
        expect(shown()).toBe('next');
        expect(daemon.getGitHead).toHaveBeenCalledTimes(2);
        expect(daemon.getGitHead).toHaveBeenLastCalledWith('p-1', { folderId: 'f-a' });
    });

    it('uses a fresh project answer when the quick head fails, instead of keeping an older quick answer', async () => {
        const slow: Array<(value: ProjectInfo[]) => void> = [];
        const daemon = {
            getGitHead: vi.fn().mockResolvedValueOnce({ branch: 'old' }).mockRejectedValueOnce(new Error('offline')),
            getProjectsInfo: vi.fn(() => new Promise<ProjectInfo[]>(resolve => slow.push(resolve))),
        };
        const store = { transport: daemon } as unknown as RootStore;
        draw(store, 'f-a');
        await act(async () => undefined);
        expect(shown()).toBe('old');
        act(() => void window.dispatchEvent(new Event('focus')));
        await act(async () => slow[1]!(info({ 'f-a': 'new' })));
        expect(shown()).toBe('new');
        await act(async () => slow[0]!(info({ 'f-a': 'older' })));
        expect(shown()).toBe('new');
    });

    it('clears a stale detached flag when the fast read finds a branch', async () => {
        let answer: (head: { branch: string }) => void = () => undefined;
        const daemon = {
            getGitHead: vi.fn(() => new Promise<{ branch: string }>(resolve => (answer = resolve))),
            getProjectsInfo: vi.fn(async () => [
                {
                    ...info({ 'f-a': 'deadbee' })[0]!,
                    folders: [{ folderId: 'f-a', exists: true, branch: 'deadbee', detached: true, chats: 0 }],
                },
            ]),
        };
        const store = { transport: daemon } as unknown as RootStore;
        const Head = () => {
            const git = useFolderGit('p-1', 'f-a');
            return (
                <span>
                    {git?.branch} {String(git?.detached)}
                </span>
            );
        };
        act(() =>
            root.render(
                <RootStoreProvider value={store}>
                    <Head />
                </RootStoreProvider>
            )
        );
        await act(async () => undefined);
        expect(shown()).toBe('deadbee true');
        await act(async () => answer({ branch: 'main' }));
        expect(shown()).toBe('main false');
    });

    it('does not read or return a cached branch when disabled', async () => {
        const daemon = transport();
        const store = { transport: daemon } as unknown as RootStore;
        const BranchIfEnabled = ({ enabled }: { enabled: boolean }) => (
            <span>{useFolderGit('p-1', 'f-a', undefined, enabled)?.branch ?? 'none'}</span>
        );
        const render = (enabled: boolean) =>
            act(() =>
                root.render(
                    <RootStoreProvider value={store}>
                        <BranchIfEnabled enabled={enabled} />
                    </RootStoreProvider>
                )
            );
        render(true);
        await daemon.answer(0, info({ 'f-a': 'main' }));
        render(false);
        expect(shown()).toBe('none');
        act(() => void window.dispatchEvent(new Event('focus')));
        expect(daemon.getProjectsInfo).toHaveBeenCalledTimes(1);
        render(true);
        expect(shown()).toBe('main');
    });

    it('reads the branch of one project when drawn, and again each time the window gets focus', async () => {
        const daemon = transport();
        const store = { transport: daemon } as unknown as RootStore;

        draw(store, 'f-a');
        expect(shown()).toBe('none');
        expect(daemon.getProjectsInfo).toHaveBeenCalledExactlyOnceWith('p-1');

        await daemon.answer(0, info({ 'f-a': 'main' }));
        expect(shown()).toBe('main');

        act(() => void window.dispatchEvent(new Event('focus')));
        expect(daemon.getProjectsInfo).toHaveBeenCalledTimes(2);

        await daemon.answer(1, info({ 'f-a': 'feature/menu' }));
        expect(shown()).toBe('feature/menu');
    });

    it("reads again at once when something that changed the folder's branch says so, for that folder alone", async () => {
        const daemon = transport();
        const store = { transport: daemon } as unknown as RootStore;

        draw(store, 'f-a');
        await daemon.answer(0, info({ 'f-a': 'main' }));

        act(() => refreshFolderGit('p-1', 'f-b'));
        act(() => refreshFolderGit('p-2', 'f-a'));
        expect(daemon.getProjectsInfo).toHaveBeenCalledTimes(1);

        act(() => refreshFolderGit('p-1', 'f-a'));
        expect(daemon.getProjectsInfo).toHaveBeenCalledTimes(2);

        await daemon.answer(1, info({ 'f-a': 'feature/menu' }));
        expect(shown()).toBe('feature/menu');

        act(() => root.unmount());
        root = createRoot(container);
        act(() => refreshFolderGit('p-1', 'f-a'));
        expect(daemon.getProjectsInfo).toHaveBeenCalledTimes(2);
    });

    it('shows nothing of the folder it had, while the answer for the folder it has now is on its way', async () => {
        const daemon = transport();
        const store = { transport: daemon } as unknown as RootStore;

        draw(store, 'f-a');
        await daemon.answer(0, info({ 'f-a': 'main' }));
        expect(shown()).toBe('main');

        draw(store, 'f-b');
        expect(shown()).toBe('none');

        await daemon.answer(1, info({ 'f-a': 'main', 'f-b': 'next' }));
        expect(shown()).toBe('next');
    });

    it('reuses cached folder info from the shared project store when switching folders', async () => {
        const daemon = transport();
        const store = { transport: daemon } as unknown as RootStore;

        draw(store, 'f-a');
        await daemon.answer(0, info({ 'f-a': 'main', 'f-b': 'next' }));
        expect(shown()).toBe('main');

        draw(store, 'f-b');
        expect(shown()).toBe('next');
    });

    it('drops an answer that comes after the folder changed, and one that comes after a newer read', async () => {
        const daemon = transport();
        const store = { transport: daemon } as unknown as RootStore;

        draw(store, 'f-a');
        draw(store, 'f-b');
        await daemon.answer(0, info({ 'f-a': 'old', 'f-b': 'old' }));
        expect(shown()).toBe('none');

        act(() => void window.dispatchEvent(new Event('focus')));
        await daemon.answer(2, info({ 'f-b': 'new' }));
        await daemon.answer(1, info({ 'f-b': 'older' }));
        expect(shown()).toBe('new');
    });

    describe('for the worktree of a chat', () => {
        const worktreeInfo = (workspaces: ProjectInfo['workspaces']): ProjectInfo[] => [
            { ...info({ 'f-a': 'main' })[0]!, workspaces },
        ];
        const Head = ({ workspace }: { workspace: { id: string; branch?: string; ready: boolean } }) => (
            <span>{useFolderGit('p-1', 'f-a', workspace)?.branch ?? 'none'}</span>
        );
        const drawHead = (store: RootStore, workspace: { id: string; branch?: string; ready: boolean }) =>
            act(() =>
                root.render(
                    <RootStoreProvider value={store}>
                        <Head workspace={workspace} />
                    </RootStoreProvider>
                )
            );

        it('reads the worktree head independently of the project listing and forgets it when the worktree goes missing', async () => {
            const reads: Array<(value: ProjectInfo[]) => void> = [];
            const daemon = {
                getGitHead: vi.fn().mockResolvedValue({ branch: 'feature/fast' }),
                getProjectsInfo: vi.fn(() => new Promise<ProjectInfo[]>(resolve => reads.push(resolve))),
            };
            const store = { transport: daemon } as unknown as RootStore;
            drawHead(store, { id: 'wks_1', ready: true });
            await act(async () => undefined);
            expect(shown()).toBe('feature/fast');
            expect(daemon.getGitHead).toHaveBeenCalledWith('p-1', { folderId: 'f-a', workspaceId: 'wks_1' });
            await act(async () => reads[0]!(worktreeInfo([{ workspaceId: 'wks_1', exists: false }])));
            expect(shown()).toBe('none');
        });

        it("answers the branch the worktree has now, read like the folder's, and again when the window gets focus", async () => {
            const daemon = transport();
            const store = { transport: daemon } as unknown as RootStore;

            drawHead(store, { id: 'wks_1', branch: 'clowdy/ab12cd34', ready: true });
            // The branch the chat was made with is not shown in the read's place.
            expect(shown()).toBe('none');
            expect(daemon.getProjectsInfo).toHaveBeenCalledExactlyOnceWith('p-1');

            await daemon.answer(0, worktreeInfo([{ workspaceId: 'wks_1', exists: true, branch: 'feature/menu' }]));
            expect(shown()).toBe('feature/menu');

            act(() => void window.dispatchEvent(new Event('focus')));
            await daemon.answer(1, worktreeInfo([{ workspaceId: 'wks_1', exists: true, branch: 'feature/other' }]));
            expect(shown()).toBe('feature/other');
        });

        it('shows the branch it will be made on while it is not made, and reads again once it is', async () => {
            const daemon = transport();
            const store = { transport: daemon } as unknown as RootStore;

            drawHead(store, { id: 'wks_1', branch: 'clowdy/ab12cd34', ready: false });
            expect(shown()).toBe('clowdy/ab12cd34');

            drawHead(store, { id: 'wks_1', branch: 'clowdy/ab12cd34', ready: true });
            expect(daemon.getProjectsInfo).toHaveBeenCalledTimes(2);
            expect(shown()).toBe('none');

            await daemon.answer(1, worktreeInfo([{ workspaceId: 'wks_1', exists: true, branch: 'feature/menu' }]));
            expect(shown()).toBe('feature/menu');
        });

        it('shows nothing of the worktree it had when the answer for another comes, and for one the answer does not know', async () => {
            const daemon = transport();
            const store = { transport: daemon } as unknown as RootStore;

            drawHead(store, { id: 'wks_1', ready: true });
            await daemon.answer(0, worktreeInfo([{ workspaceId: 'wks_1', exists: true, branch: 'feature/menu' }]));
            expect(shown()).toBe('feature/menu');

            drawHead(store, { id: 'wks_2', ready: true });
            expect(shown()).toBe('none');

            await daemon.answer(1, worktreeInfo([{ workspaceId: 'wks_1', exists: true, branch: 'feature/menu' }]));
            expect(shown()).toBe('none');
        });
    });

    it('keeps what it knew when a read fails, and shows nothing for a folder the answer does not have', async () => {
        const daemon = {
            getProjectsInfo: vi
                .fn()
                .mockResolvedValueOnce(info({ 'f-a': 'main' }))
                .mockRejectedValueOnce(new Error('offline'))
                .mockResolvedValueOnce(info({})),
        };
        const store = { transport: daemon } as unknown as RootStore;

        draw(store, 'f-a');
        await act(async () => undefined);
        expect(shown()).toBe('main');

        act(() => void window.dispatchEvent(new Event('focus')));
        await act(async () => undefined);
        expect(shown()).toBe('main');

        act(() => void window.dispatchEvent(new Event('focus')));
        await act(async () => undefined);
        expect(shown()).toBe('none');
    });
    it('reopens with the last answer and replaces a removed origin on successful refresh', async () => {
        const reads: Array<(value: ProjectInfo[]) => void> = [];
        const daemon = { getProjectsInfo: () => new Promise<ProjectInfo[]>(resolve => reads.push(resolve)) };
        const store = { transport: daemon } as unknown as RootStore;
        const Git = () => {
            const git = useFolderGit('p-1', 'f-a');
            return <span>{git ? `${git.branch ?? '-'} ${git.remoteUrl ?? '-'}` : 'none'}</span>;
        };
        const render = () =>
            act(() =>
                root.render(
                    <RootStoreProvider value={store}>
                        <Git />
                    </RootStoreProvider>
                )
            );
        render();
        await act(async () =>
            reads[0]!([
                {
                    ...info({ 'f-a': 'main' })[0]!,
                    folders: [
                        {
                            folderId: 'f-a',
                            exists: true,
                            branch: 'main',
                            remoteUrl: 'https://github.com/a/b',
                            chats: 0,
                        },
                    ],
                },
            ])
        );
        act(() => root.render(null));
        render();
        expect(shown()).toBe('main https://github.com/a/b');
        await act(async () => reads[1]!(info({ 'f-a': 'next' })));
        expect(shown()).toBe('next -');
    });

    it('isolates transports and rejects older responses across remounts and concurrent readers', async () => {
        const daemon = transport();
        const other = transport();
        const store = { transport: daemon } as unknown as RootStore;
        const otherStore = { transport: other } as unknown as RootStore;
        draw(store, 'f-a');
        act(() => root.render(null));
        draw(store, 'f-a');
        await daemon.answer(1, info({ 'f-a': 'new' }));
        await daemon.answer(0, info({ 'f-a': 'old' }));
        expect(shown()).toBe('new');
        draw(otherStore, 'f-a');
        expect(shown()).toBe('none');
        await other.answer(0, info({ 'f-a': 'other' }));
        expect(shown()).toBe('other');
        act(() =>
            root.render(
                <RootStoreProvider value={store}>
                    <Branch folderId="f-a" />
                    <Branch folderId="f-a" />
                </RootStoreProvider>
            )
        );
        expect(shown()).toBe('newnew');
        await daemon.answer(3, info({ 'f-a': 'latest' }));
        await daemon.answer(2, info({ 'f-a': 'older' }));
        expect(shown()).toBe('latestlatest');
    });

    it('forgets a previous ready worktree when it is being created again', async () => {
        const daemon = transport();
        const store = { transport: daemon } as unknown as RootStore;
        const Head = ({ ready }: { ready: boolean }) => (
            <span>{useFolderGit('p-1', 'f-a', { id: 'w', ready })?.branch ?? 'none'}</span>
        );
        const render = (ready: boolean) =>
            act(() =>
                root.render(
                    <RootStoreProvider value={store}>
                        <Head ready={ready} />
                    </RootStoreProvider>
                )
            );
        render(true);
        await daemon.answer(0, [
            { ...info({ 'f-a': 'main' })[0]!, workspaces: [{ workspaceId: 'w', exists: true, branch: 'old' }] },
        ]);
        expect(shown()).toBe('old');
        render(false);
        render(true);
        expect(shown()).toBe('none');
        await daemon.answer(2, [{ ...info({ 'f-a': 'main' })[0]!, workspaces: [{ workspaceId: 'w', exists: false }] }]);
        expect(shown()).toBe('none');
    });
    it('keeps an active answer when other idle places fill the cache', async () => {
        const daemon = transport();
        const store = { transport: daemon } as unknown as RootStore;
        const ProjectBranch = ({ projectId, folderId }: { projectId: string; folderId: string }) => (
            <span>{useFolderGit(projectId, folderId)?.branch ?? 'none'}</span>
        );
        const render = (idleIndex?: number) =>
            act(() =>
                root.render(
                    <RootStoreProvider value={store}>
                        <Branch folderId="active" />
                        {idleIndex !== undefined && (
                            <ProjectBranch projectId={`p-idle-${idleIndex}`} folderId={`idle-${idleIndex}`} />
                        )}
                    </RootStoreProvider>
                )
            );
        const visitIdlePlaces = async () => {
            for (let i = 0; i < 8; i++) {
                render(i);
                await daemon.answer(i + 1, [
                    {
                        projectId: `p-idle-${i}`,
                        folders: [{ folderId: `idle-${i}`, exists: true, branch: 'idle', chats: 0 }],
                        chats: 0,
                        tasks: 0,
                        activeRuns: 0,
                    },
                ]);
            }
            render();
        };
        render();
        await visitIdlePlaces();
        await daemon.answer(0, info({ active: 'main' }));
        expect(shown()).toBe('main');
    });

    it('shares ProjectInfo updates with useProjectsInfo, coalesces same-turn refreshes, and skips no-op re-renders', async () => {
        let currentBranch = 'main';
        const daemon = {
            getGitHead: vi.fn(async () => ({ branch: currentBranch })),
            getProjectsInfo: vi.fn(async () => info({ 'f-a': currentBranch })),
        };
        const store = {
            transport: daemon,
            transportFor: () => daemon,
            projects: [{ id: 'p-1', folders: [{ id: 'f-a', path: '/a' }] }],
        } as unknown as RootStore;

        const folderRenders = vi.fn();
        const projectsInfoRenders = vi.fn();
        let observedInfo: ReadonlyMap<string, ProjectInfo> = new Map();

        const FolderProbe = () => {
            folderRenders();
            return <span data-folder-branch>{useFolderGit('p-1', 'f-a')?.branch ?? 'none'}</span>;
        };
        const ProjectsProbe = () => {
            projectsInfoRenders();
            const { info: map } = useProjectsInfo({
                poll: false,
                refreshOnFocus: true,
                only: { transport: store.transport, projectId: 'p-1' },
            });
            observedInfo = map;
            return <span data-info-branch>{map.get('p-1')?.folders[0]?.branch ?? 'none'}</span>;
        };

        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <FolderProbe />
                    <ProjectsProbe />
                </RootStoreProvider>
            )
        );
        expect(container.querySelector('[data-folder-branch]')?.textContent).toBe('main');
        expect(container.querySelector('[data-info-branch]')?.textContent).toBe('main');

        // Both useFolderGit and useProjectsInfo react to refreshFolderGit in the same turn -> coalesced into 1 RPC.
        daemon.getProjectsInfo.mockClear();
        currentBranch = 'feature/shared';
        await act(async () => {
            refreshFolderGit('p-1', 'f-a');
        });
        expect(daemon.getProjectsInfo).toHaveBeenCalledTimes(1);
        expect(daemon.getProjectsInfo).toHaveBeenCalledWith('p-1');
        expect(container.querySelector('[data-folder-branch]')?.textContent).toBe('feature/shared');
        expect(container.querySelector('[data-info-branch]')?.textContent).toBe('feature/shared');

        // External refreshAll via the shared store updates useFolderGit even when a previous getGitHead overlay existed.
        currentBranch = 'release';
        await act(async () => {
            await projectsInfoOf(daemon as never).refreshAll();
        });
        expect(container.querySelector('[data-folder-branch]')?.textContent).toBe('release');
        expect(container.querySelector('[data-info-branch]')?.textContent).toBe('release');

        // Focus returning identical data in new objects keeps identity and triggers zero re-renders.
        const mapBeforeFocus = observedInfo;
        folderRenders.mockClear();
        projectsInfoRenders.mockClear();
        await act(async () => void window.dispatchEvent(new Event('focus')));
        expect(observedInfo).toBe(mapBeforeFocus);
        expect(folderRenders).not.toHaveBeenCalled();
        expect(projectsInfoRenders).not.toHaveBeenCalled();
    });
});
