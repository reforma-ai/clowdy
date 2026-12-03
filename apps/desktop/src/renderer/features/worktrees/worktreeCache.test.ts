import { describe, expect, it, vi } from 'vitest';

import { WorktreeCache } from './worktreeCache';

import type { FolderGit, FolderWorktrees, ProjectSnapshot } from '@clowdy/protocol';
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
});
