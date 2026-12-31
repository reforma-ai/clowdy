// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';

import { type BranchPullRequestKey, BranchPullRequests, partitionPullRequests } from './branchPullRequests';

import type { GitBranchPullRequests } from '@clowdy/protocol';

const key: BranchPullRequestKey = { projectId: 'project', folderId: 'folder', branch: 'feature/a' };
const history = (branch = key.branch, archived = false): GitBranchPullRequests => ({
    branch,
    access: 'ready',
    repo: { host: 'github.com', owner: 'acme', name: 'app' },
    pullRequests: [
        {
            number: 44,
            title: 'Change the form',
            state: 'merged',
            url: 'https://github.com/acme/app/pull/44',
            base: 'main',
            head: branch,
            updatedAt: 1,
            ...(archived && { archived: true as const }),
        },
    ],
});

it('shares a pending read, coalesces immediate refreshes, and preserves data when the next read fails', async () => {
    const pending = Promise.withResolvers<GitBranchPullRequests>();
    const read = vi.fn().mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('Offline'));
    const store = new BranchPullRequests({ getGitBranchPullRequests: read });
    const stop1 = store.observe(key);
    const stop2 = store.observe({ ...key });
    const fact = store.of(key);
    try {
        expect(store.of({ ...key })).toBe(fact);
        expect(fact.loading).toBe(true);
        const request = fact.refresh();
        expect(read).toHaveBeenCalledTimes(1);
        expect(read).toHaveBeenCalledWith(key.projectId, key.folderId, key.branch, 'history');
        pending.resolve(history());
        await request;
        expect(fact.value).toEqual(history());
        expect(fact.loading).toBe(false);
        await fact.refresh();
        expect(read).toHaveBeenCalledTimes(1);
        await fact.refresh(true);
        expect(fact.value).toEqual(history());
        expect(fact.stale).toBe(true);
        expect(fact.error).toBe('Offline');
    } finally {
        stop1();
        stop2();
    }
});

it('automatically groups open and draft PRs, then falls back to the newest merged PR', () => {
    const merged = { number: 44, state: 'merged' as const, archived: true };
    const older = { number: 42, state: 'merged' as const };
    const closed = { number: 47, state: 'closed' as const };
    const open = { number: 45, state: 'open' as const };
    const draft = { number: 46, state: 'draft' as const };

    expect(partitionPullRequests([older, open, closed, draft, merged])).toEqual({
        visible: [draft, open],
        archived: [closed, merged, older],
    });
    expect(partitionPullRequests([older, closed, merged])).toEqual({
        visible: [merged],
        archived: [closed, older],
    });
    expect(partitionPullRequests([closed])).toEqual({ visible: [], archived: [closed] });
    expect(partitionPullRequests([])).toEqual({ visible: [], archived: [] });
});

it('shows no merged PR once the branch has moved past the newest one, and does not fall back to an older one', () => {
    const newest = { number: 46, state: 'merged' as const, movedPast: true as const };
    const older = { number: 42, state: 'merged' as const };
    const open = { number: 47, state: 'open' as const };

    expect(partitionPullRequests([older, newest])).toEqual({ visible: [], archived: [newest, older] });
    // A pull request that is live is shown as before, and the merged one is history.
    expect(partitionPullRequests([newest, open])).toEqual({ visible: [open], archived: [newest] });
    // The mark only means something on the newest merged pull request.
    expect(partitionPullRequests([{ number: 46, state: 'merged' as const }])).toEqual({
        visible: [{ number: 46, state: 'merged' }],
        archived: [],
    });
});

it('keeps an ended PR whose CI the chat follows below the live ones', () => {
    const open = { number: 45, state: 'open' as const };
    const merged = { number: 46, state: 'merged' as const, movedPast: true as const };
    const older = { number: 42, state: 'merged' as const };
    const isFollowed = ({ number }: { number: number }) => number === 46;

    expect(partitionPullRequests([older, merged, open], isFollowed)).toEqual({
        visible: [open, merged],
        archived: [older],
    });
    expect(partitionPullRequests([older, merged], isFollowed)).toEqual({ visible: [merged], archived: [older] });
});

it('shows up to ten newest archived requests alongside the active branch status', () => {
    const closed = Array.from({ length: 15 }, (_, index) => ({ number: index + 2, state: 'closed' as const }));
    const merged = { number: 1, state: 'merged' as const };

    const { visible, archived } = partitionPullRequests([...closed, merged]);
    expect({ visible, archived: archived.map(pr => pr.number) }).toEqual({
        visible: [merged],
        archived: [16, 15, 14, 13, 12, 11, 10, 9, 8, 7],
    });
});

it('remembers the most recent worktree branch across store instances without reviving a detached head', () => {
    const transport = { getGitBranchPullRequests: vi.fn() };
    const values = new Map<string, string>();
    const storage = {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
    };
    const workspace = { id: 'workspace', branch: 'feature/original', ready: true };
    const first = new BranchPullRequests(transport, storage);
    expect(first.workspaceHistoryBranch(key.projectId, workspace, { gone: true })).toBe('feature/original');
    first.rememberWorkspaceBranch(key.projectId, workspace.id, 'feature/switched');
    const restarted = new BranchPullRequests(transport, storage);
    expect(restarted.workspaceHistoryBranch(key.projectId, workspace, { gone: true })).toBe('feature/switched');
    expect(restarted.workspaceHistoryBranch(key.projectId, workspace, { branch: 'feature/now' })).toBe('feature/now');
    expect(
        restarted.workspaceHistoryBranch(key.projectId, workspace, { branch: 'hash', detached: true })
    ).toBeUndefined();
    restarted.rememberWorkspaceBranch(key.projectId, workspace.id, null);
    expect(
        new BranchPullRequests(transport, storage).workspaceHistoryBranch(key.projectId, workspace, { gone: true })
    ).toBeUndefined();
});

it('reserves a read for the latest badge while history waits and skips branches that left the screen', async () => {
    const requests = new Map<string, ReturnType<typeof Promise.withResolvers<GitBranchPullRequests>>>();
    const read = vi.fn((_projectId: string, _folderId: string, branch: string) => {
        const pending = Promise.withResolvers<GitBranchPullRequests>();
        requests.set(branch, pending);
        return pending.promise;
    });
    const store = new BranchPullRequests({ getGitBranchPullRequests: read });
    const keys = Array.from({ length: 6 }, (_, i) => ({ ...key, branch: `feature/${i}` }));
    const stops = keys.map(key => store.observe(key));
    const badge = { ...key, branch: 'badge' };
    const stopBadge = store.observe(badge, 'badge');
    const nextBadge = { ...key, branch: 'next-badge' };
    const stopNextBadge = store.observe(nextBadge, 'badge');
    try {
        expect(read).toHaveBeenCalledTimes(3);
        expect(read).toHaveBeenLastCalledWith(badge.projectId, badge.folderId, badge.branch, 'badge');
        expect(requests.has(keys[2]!.branch)).toBe(false);
        const waiting = store.of(keys[2]!).refresh();
        stops[2]!();
        requests.get(keys[0]!.branch)!.resolve(history(keys[0]!.branch));
        await vi.waitFor(() =>
            expect(read).toHaveBeenLastCalledWith(nextBadge.projectId, nextBadge.folderId, nextBadge.branch, 'badge')
        );
        expect(requests.has(keys[3]!.branch)).toBe(false);
        requests.get(badge.branch)!.resolve(history(badge.branch));
        await waiting;
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(5));
        expect(requests.has(keys[2]!.branch)).toBe(false);
        expect(requests.has(keys[3]!.branch)).toBe(true);
    } finally {
        stopBadge();
        stopNextBadge();
        for (const stop of stops) stop();
        for (const [branch, request] of requests) request.resolve(history(branch));
    }
});

it('shares a newly discovered current PR until history catches up without duplicating it', () => {
    const store = new BranchPullRequests({ getGitBranchPullRequests: vi.fn() });
    const fact = store.of(key);
    const before = history();
    const open = {
        ...before.pullRequests[0]!,
        number: 45,
        state: 'open' as const,
        url: 'https://github.com/acme/app/pull/45',
        updatedAt: 2,
    };
    fact.accept(before);
    fact.noteCurrent(before.repo!, open);
    expect(fact.pullRequests).toEqual([before.pullRequests[0], open]);
    expect(fact.visiblePullRequests).toEqual([open]);
    fact.accept(before);
    expect(fact.pullRequests).toEqual([before.pullRequests[0], open]);
    fact.noteCurrent(before.repo!, { ...open, updatedAt: 1, state: 'closed' });
    expect(fact.pullRequests).toEqual([before.pullRequests[0], open]);
    fact.accept({ ...before, pullRequests: [open, ...before.pullRequests] });
    expect(fact.current).toBeUndefined();
    expect(fact.pullRequests).toEqual([open, before.pullRequests[0]]);
});

it('retains commitCount from a current PR when cached history has the same updatedAt without one', () => {
    const store = new BranchPullRequests({ getGitBranchPullRequests: vi.fn() });
    const fact = store.of(key);
    const before = history();
    const cachedOpen = {
        ...before.pullRequests[0]!,
        number: 45,
        state: 'open' as const,
        url: 'https://github.com/acme/app/pull/45',
        updatedAt: 2,
    };
    const withCommits = { ...cachedOpen, commitCount: 13 };
    fact.accept({ ...before, pullRequests: [cachedOpen] });
    fact.noteCurrent(before.repo!, withCommits);
    expect(fact.pullRequests[0]?.commitCount).toBe(13);

    fact.accept({ ...before, pullRequests: [withCommits] });
    expect(fact.current).toBeUndefined();
    expect(fact.pullRequests[0]?.commitCount).toBe(13);

    // A strictly newer answer without commitCount still wins over an older current PR that has one.
    const newerMerged = { ...cachedOpen, state: 'merged' as const, updatedAt: 5 };
    fact.accept({ ...before, pullRequests: [newerMerged] });
    fact.noteCurrent(before.repo!, withCommits);
    expect(fact.current).toBeUndefined();
    expect(fact.pullRequests[0]).toEqual(newerMerged);

    fact.accept({ ...before, pullRequests: [cachedOpen] });
    fact.noteCurrent(before.repo!, withCommits);
    fact.accept({ ...before, pullRequests: [newerMerged] });
    expect(fact.current).toBeUndefined();
    expect(fact.pullRequests[0]).toEqual(newerMerged);
});

it('keeps archive marks and separates current PRs from a different branch or origin', () => {
    const store = new BranchPullRequests({ getGitBranchPullRequests: vi.fn() });
    const fact = store.of(key);
    const before = history(key.branch, true);
    const merged = { ...before.pullRequests[0]!, updatedAt: 2, archived: undefined };
    fact.accept(before);
    fact.noteCurrent(before.repo!, merged);
    expect(fact.pullRequests[0]?.archived).toBe(true);
    expect(fact.visiblePullRequests[0]?.number).toBe(44);
    fact.noteCurrent(before.repo!, { ...merged, head: 'feature/other' });
    expect(fact.pullRequests[0]?.head).toBe(key.branch);
    const otherRepo = { ...before.repo!, name: 'other' };
    fact.accept({ ...before, repo: otherRepo, pullRequests: [] });
    expect(fact.pullRequests).toEqual([]);
    fact.noteCurrent(before.repo!, merged);
    expect(fact.pullRequests).toEqual([]);
});

it('shares current and accepted PR updates across badge and history views and coalesces same-turn forced refreshes', async () => {
    const read = vi.fn(async () => history());
    const store = new BranchPullRequests({ getGitBranchPullRequests: read });
    const stopBadge = store.observe(key, 'badge');
    const stopHistory = store.observe(key, 'history');
    try {
        const badgeFact = store.of(key, 'badge');
        const historyFact = store.of(key, 'history');
        const before = history();
        const open = {
            ...before.pullRequests[0]!,
            number: 45,
            state: 'open' as const,
            url: 'https://github.com/acme/app/pull/45',
            updatedAt: 2,
        };

        store.noteCurrent(key, before.repo!, open);
        expect(badgeFact.visiblePullRequests.map(pr => pr.number)).toEqual([45]);
        expect(historyFact.visiblePullRequests.map(pr => pr.number)).toEqual([45]);

        historyFact.accept({ ...before, pullRequests: [open, ...before.pullRequests] });
        expect(badgeFact.value?.pullRequests.map(pr => pr.number)).toEqual([45]);
        expect(badgeFact.visiblePullRequests.map(pr => pr.number)).toEqual([45]);

        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
        read.mockClear();
        store.refreshBranch(key, true);
        store.refreshFolder(key.projectId, key.folderId);
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
        // Only one read per view (`badge` and `history`), no follow-up duplicate.
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(read).toHaveBeenCalledTimes(2);
    } finally {
        stopBadge();
        stopHistory();
    }
});

it('clears an open current PR and refreshes observed history when a fresh badge read finds no visible PR', async () => {
    const before = history();
    const open = {
        ...before.pullRequests[0]!,
        number: 45,
        state: 'open' as const,
        url: 'https://github.com/acme/app/pull/45',
        updatedAt: 2,
    };
    const emptyBadge: GitBranchPullRequests = {
        branch: key.branch,
        access: 'ready',
        repo: before.repo,
        pullRequests: [],
    };
    const read = vi.fn(async (_projectId: string, _folderId: string, _branch: string, view?: 'badge' | 'history') =>
        view === 'badge' ? emptyBadge : before
    );
    const store = new BranchPullRequests({ getGitBranchPullRequests: read });
    const stopHistory = store.observe(key, 'history');
    const stopBadge = store.observe(key, 'badge');
    try {
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
        store.noteCurrent(key, before.repo!, open);
        expect(store.of(key, 'history').visiblePullRequests.map(pr => pr.number)).toEqual([45]);

        read.mockClear();
        await store.of(key, 'badge').refresh(true);
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
        expect(store.of(key, 'history').visiblePullRequests.map(pr => pr.number)).toEqual([44]);
    } finally {
        stopBadge();
        stopHistory();
    }
});

it('does not let an older history read discard a newer in-flight badge read', async () => {
    const before = history();
    const open = {
        ...before.pullRequests[0]!,
        number: 45,
        state: 'open' as const,
        url: 'https://github.com/acme/app/pull/45',
        updatedAt: 2,
    };
    const historyPending = Promise.withResolvers<GitBranchPullRequests>();
    const badgePending = Promise.withResolvers<GitBranchPullRequests>();
    const read = vi.fn((_projectId: string, _folderId: string, _branch: string, view?: 'badge' | 'history') =>
        view === 'badge' ? badgePending.promise : historyPending.promise
    );
    const store = new BranchPullRequests({ getGitBranchPullRequests: read });
    const stopHistory = store.observe(key, 'history');
    const stopBadge = store.observe(key, 'badge');
    try {
        historyPending.resolve(before);
        await vi.waitFor(() => expect(store.of(key, 'badge').value?.pullRequests.map(pr => pr.number)).toEqual([44]));

        badgePending.resolve({ ...before, pullRequests: [open] });
        await vi.waitFor(() => expect(store.of(key, 'badge').visiblePullRequests.map(pr => pr.number)).toEqual([45]));
        expect(store.of(key, 'history').visiblePullRequests.map(pr => pr.number)).toEqual([45]);
    } finally {
        stopBadge();
        stopHistory();
    }
});
