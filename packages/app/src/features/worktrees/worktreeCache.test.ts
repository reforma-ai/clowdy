import { describe, expect, it, vi } from 'vitest';

import { GitFacts } from '../changes/gitFacts';
import { WorktreeCache } from './worktreeCache';

import type {
    FolderGit,
    FolderWorktrees,
    GitChanges,
    GitPullRequestInfo,
    GitStatus,
    ProjectSnapshot,
} from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => {
        resolve = done;
    });
    return { promise, resolve };
}

const tree = (path: string, missing = false) => ({ path, head: '1234567', main: false, missing, changes: 0 });
const groups = (paths: ReturnType<typeof tree>[]) =>
    [{ folderId: 'f', name: 'Folder', isRepository: true, worktrees: paths }] as FolderWorktrees[];
const git = (path: string): FolderGit => ({
    isRepository: true,
    branch: 'main',
    defaultBranch: 'main',
    branches: [],
    worktrees: [{ path, head: '1234567', main: false, dirty: false }],
});
const repoKey = JSON.stringify(['p', 'f']);

describe('worktree cache', () => {
    it('uses the full list in the picker, excluding missing worktrees, before the folder Git read finishes', async () => {
        const folderRead = deferred<FolderGit>();
        const daemon = {
            getFolderGit: vi.fn(() => folderRead.promise),
            getProjectWorktrees: vi.fn(async () => groups([tree('/present'), tree('/gone', true)])),
            getProjectSnapshot: vi.fn(async () => ({}) as ProjectSnapshot),
        } as unknown as Transport;
        const cache = new WorktreeCache(daemon);
        const pending = cache.repository('p', 'f');
        await cache.project('p');
        expect(cache.repositories.entry(repoKey).value).toMatchObject({
            status: 'loading',
            worktrees: [{ path: '/present' }],
        });
        folderRead.resolve(git('/old'));
        await pending;
        expect(cache.repositories.entry(repoKey).value).toMatchObject({
            status: 'ready',
            git: { worktrees: [{ path: '/present' }] },
        });
    });

    it('does not let an older project read overwrite a newer folder list', async () => {
        const projectRead = deferred<FolderWorktrees[]>();
        const daemon = {
            getFolderGit: vi.fn(async () => git('/new')),
            getProjectWorktrees: vi.fn(() => projectRead.promise),
            getProjectSnapshot: vi.fn(async () => ({}) as ProjectSnapshot),
        } as unknown as Transport;
        const cache = new WorktreeCache(daemon);
        const pending = cache.project('p');
        await Promise.resolve();
        await cache.repository('p', 'f');
        projectRead.resolve(groups([tree('/old')]));
        await pending;
        expect(cache.repositories.entry(repoKey).value).toMatchObject({
            status: 'ready',
            git: { worktrees: [{ path: '/new' }] },
        });
    });

    it('keeps the folders, the snapshot and the repository when a read finds the same listing in new objects', async () => {
        const daemon = {
            getFolderGit: vi.fn(
                async (): Promise<FolderGit> => ({
                    isRepository: true,
                    branch: 'main',
                    defaultBranch: 'main',
                    branches: [],
                    worktrees: ['/wt', '/other'].map(path => ({ path, head: '1234567', main: false, dirty: false })),
                })
            ),
            getProjectWorktrees: vi.fn(async () => groups([tree('/wt'), tree('/other')])),
            getProjectSnapshot: vi.fn(async () => ({ cursor: 1 }) as unknown as ProjectSnapshot),
        } as unknown as Transport;
        const cache = new WorktreeCache(daemon);
        const folders = vi.fn();
        const repositories = vi.fn();

        cache.wantSnapshot('p');
        await cache.repository('p', 'f');
        await cache.project('p');
        cache.projects.subscribe('p', () => void folders(cache.projects.entry('p').value.folders));
        cache.repositories.subscribe(repoKey, repositories);
        const known = cache.projects.entry('p').value;
        const repository = cache.repositories.entry(repoKey).value;

        await cache.project('p');
        await cache.repository('p', 'f');

        const now = cache.projects.entry('p').value;

        expect(now.folders).toBe(known.folders);
        expect(now.snapshot).toBeDefined();
        expect(now.snapshot).toBe(known.snapshot);
        expect(now.refreshing).toBe(false);
        expect(cache.repositories.entry(repoKey).value).toBe(repository);
        expect(repositories).not.toHaveBeenCalled();
        // The project subscribers hear of the read starting and ending, and see the very folders both times.
        expect(new Set(folders.mock.calls.map(([value]) => value))).toEqual(new Set([known.folders]));
    });

    it('reads the snapshot only while a view uses it, and drops the one kept when no view does', async () => {
        const daemon = {
            getFolderGit: vi.fn(async () => git('/wt')),
            getProjectWorktrees: vi.fn(async () => groups([tree('/wt')])),
            getProjectSnapshot: vi.fn(async () => ({ cursor: 1 }) as unknown as ProjectSnapshot),
        } as unknown as Transport;
        const cache = new WorktreeCache(daemon);

        // The sidebar asks at every focus and uses only the folders.
        await cache.project('p');
        expect(daemon.getProjectSnapshot).not.toHaveBeenCalled();
        expect(cache.projects.entry('p').value).toMatchObject({ failed: false, snapshot: undefined });

        // Manage worktrees is shown: its chats come with the listing.
        const release = cache.wantSnapshot('p');
        const second = cache.wantSnapshot('p');
        await cache.project('p');
        expect(daemon.getProjectSnapshot).toHaveBeenCalledTimes(1);
        expect(cache.projects.entry('p').value.snapshot).toEqual({ cursor: 1 });

        release();
        await cache.project('p');
        expect(daemon.getProjectSnapshot).toHaveBeenCalledTimes(2);

        second();
        await cache.project('p');
        expect(daemon.getProjectSnapshot).toHaveBeenCalledTimes(2);
        expect(cache.projects.entry('p').value.snapshot).toBeUndefined();
    });

    it('tells the views of a worktree that came', async () => {
        const answers = [groups([tree('/wt')]), groups([tree('/wt'), tree('/new')])];
        const daemon = {
            getProjectWorktrees: vi.fn(async () => answers.shift()!),
            getProjectSnapshot: vi.fn(async () => ({}) as ProjectSnapshot),
        } as unknown as Transport;
        const cache = new WorktreeCache(daemon);

        await cache.project('p');
        const [first] = cache.projects.entry('p').value.folders!;
        await cache.project('p');
        const [second] = cache.projects.entry('p').value.folders!;

        expect(second!.worktrees.map(row => row.path)).toEqual(['/wt', '/new']);
        expect(second!.worktrees[0]).toBe(first!.worktrees[0]);
    });

    it('coalesces reads triggered together without suppressing a later refresh', async () => {
        const projectRead = deferred<FolderWorktrees[]>();
        const getProjectWorktrees = vi.fn(() => projectRead.promise);
        const daemon = {
            getProjectWorktrees,
            getProjectSnapshot: vi.fn(async () => ({}) as ProjectSnapshot),
        } as unknown as Transport;
        const cache = new WorktreeCache(daemon);
        const first = cache.project('p');
        const same = cache.project('p');
        await Promise.resolve();
        expect(getProjectWorktrees).toHaveBeenCalledTimes(1);
        const later = cache.project('p');
        await Promise.resolve();
        expect(getProjectWorktrees).toHaveBeenCalledTimes(2);
        projectRead.resolve(groups([]));
        await Promise.all([first, same, later]);
        expect(cache.projects.entry('p').value.refreshing).toBe(false);
    });

    it('resolves superseded reads only after the latest read completes and reports failure', async () => {
        const firstRead = deferred<FolderWorktrees[]>();
        const secondRead = deferred<FolderWorktrees[]>();
        const getProjectWorktrees = vi
            .fn<Transport['getProjectWorktrees']>()
            .mockImplementationOnce(() => firstRead.promise)
            .mockImplementationOnce(() => secondRead.promise)
            .mockRejectedValueOnce(new Error('offline'));
        const daemon = {
            getProjectWorktrees,
            getProjectSnapshot: vi.fn(async () => ({}) as ProjectSnapshot),
        } as unknown as Transport;
        const cache = new WorktreeCache(daemon);

        const first = cache.project('p');
        await Promise.resolve();
        const second = cache.project('p');
        await Promise.resolve();

        firstRead.resolve(groups([tree('/stale')]));
        let firstDone = false;
        void first.then(() => {
            firstDone = true;
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(firstDone).toBe(false);

        secondRead.resolve(groups([tree('/fresh')]));
        expect(await Promise.all([first, second])).toEqual([true, true]);
        expect(cache.projects.entry('p').value.folders?.[0]?.worktrees.map(row => row.path)).toEqual(['/fresh']);
        expect(await cache.project('p')).toBe(false);
    });

    it('resolves an older superseded read with the newer read result even when the newer read finishes first', async () => {
        const olderRead = deferred<FolderWorktrees[]>();
        const newerRead = deferred<FolderWorktrees[]>();
        const getProjectWorktrees = vi
            .fn<Transport['getProjectWorktrees']>()
            .mockImplementationOnce(() => olderRead.promise)
            .mockImplementationOnce(() => newerRead.promise);
        const daemon = {
            getProjectWorktrees,
            getProjectSnapshot: vi.fn(async () => ({}) as ProjectSnapshot),
        } as unknown as Transport;
        const cache = new WorktreeCache(daemon);

        const older = cache.project('p');
        await Promise.resolve();
        const newer = cache.project('p');
        await Promise.resolve();

        newerRead.resolve(groups([tree('/newer')]));
        expect(await newer).toBe(true);

        olderRead.resolve(groups([tree('/older')]));
        expect(await older).toBe(true);
        expect(cache.projects.entry('p').value.folders?.[0]?.worktrees.map(row => row.path)).toEqual(['/newer']);
    });

    it('tracks worktreesSeq monotonically with GitFacts without breaking folders identity or regressing on failure', async () => {
        const getProjectWorktrees = vi
            .fn<Transport['getProjectWorktrees']>()
            .mockResolvedValueOnce(groups([tree('/wt')]))
            .mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValueOnce(groups([tree('/wt')]));
        const daemon = {
            getProjectWorktrees,
            getProjectSnapshot: vi.fn(async () => ({}) as ProjectSnapshot),
            getGitStatus: vi.fn(async (): Promise<GitStatus> => ({ isRepository: false })),
            getGitChanges: vi.fn(async (): Promise<GitChanges> => ({ isRepository: false })),
            getGitPullRequest: vi.fn(async (): Promise<GitPullRequestInfo> => ({ isRepository: false })),
        } as unknown as Transport;
        const cache = new WorktreeCache(daemon);
        const facts = new GitFacts(daemon);

        expect(cache.projectSeq('p')).toBe(0);
        expect(cache.projects.entry('p').value.worktreesSeq).toBe(0);

        await cache.project('p');
        const firstFolders = cache.projects.entry('p').value.folders;
        const seq1 = cache.projectSeq('p');
        expect(seq1).toBeGreaterThan(0);
        expect(cache.projects.entry('p').value.worktreesSeq).toBe(seq1);

        // A failed worktree read keeps the previous sequence.
        expect(await cache.project('p')).toBe(false);
        expect(cache.projectSeq('p')).toBe(seq1);
        expect(cache.projects.entry('p').value.worktreesSeq).toBe(seq1);

        // A GitFacts status read advances past the worktree sequence on the shared counter.
        await facts.refreshStatus({ projectId: 'p', folderId: 'f', workspaceId: 'w' });
        const statusSeq = facts.of({ projectId: 'p', folderId: 'f', workspaceId: 'w' }).statusSeq;
        expect(statusSeq).toBeGreaterThan(seq1);

        // A subsequent identical worktree read keeps the folders reference while advancing worktreesSeq past statusSeq.
        expect(await cache.project('p')).toBe(true);
        const seq2 = cache.projectSeq('p');
        expect(seq2).toBeGreaterThan(statusSeq);
        expect(cache.projects.entry('p').value.worktreesSeq).toBe(seq2);
        expect(cache.projects.entry('p').value.folders).toBe(firstFolders);

        facts.dispose();
    });
});
