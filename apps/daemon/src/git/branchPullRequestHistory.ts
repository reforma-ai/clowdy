import { BRANCH_PR_ARCHIVE_LIMIT, latestBranchPullRequest } from '@clowdy/protocol';

import { repositoryKey, withPullRequestArchives } from '../db/pullRequests';
import { unavailable } from '../errors';
import { UNREADABLE } from '../github/api';
import { asObject, asString, assemblePullRequest, readPullRequest } from './pullRequestRollup';

import type { Database } from 'bun:sqlite';
import type {
    GitBranchPullRequests,
    GitBranchPullRequestView,
    GitHubRepo,
    GitPullRequestSummary,
} from '@clowdy/protocol';
import type { Loaded, TtlCache } from '../lib/cache';

type HistoryState = 'all' | 'open' | 'merged';
interface HistoryPage {
    rows: GitPullRequestSummary[];
    next?: string;
}

/** Read one extra ended row in case the newest merge is shown alongside the archive. */
const ENDED_LIMIT = BRANCH_PR_ARCHIVE_LIMIT + 1;
const isLive = (pr: GitPullRequestSummary) => pr.state === 'open' || pr.state === 'draft';

export const branchPullRequestKey = (repo: GitHubRepo, branch: string, view: GitBranchPullRequestView = 'history') =>
    JSON.stringify([repositoryKey(repo), branch, view]);

/** How long a ready branch PR history stays servable while one shared background refresh runs. */
export const HISTORY_STALE_MS = 10 * 60_000;

/** A ready history can answer a badge, and kept ready results answer immediately while one shared refresh runs. */
export async function cachedBranchPullRequests(
    cache: TtlCache<GitBranchPullRequests>,
    repo: GitHubRepo,
    branch: string,
    view: GitBranchPullRequestView,
    load: () => Promise<Loaded<GitBranchPullRequests>>,
    staleMs = HISTORY_STALE_MS
): Promise<GitBranchPullRequests> {
    const key = branchPullRequestKey(repo, branch, view);
    if (view === 'badge') {
        const badge = cache.peek(key);
        if (badge && !badge.stale) return badge;
        const history = cache.peek(branchPullRequestKey(repo, branch));
        if (history && !history.stale) return history;
    }
    if (staleMs > 0) {
        return cache.getStaleWhileRevalidate(
            key,
            async () => {
                const loaded = await load();
                // Failed/stale fallbacks expire after their short keepMs instead of being served stale for 10 minutes.
                return loaded.value.stale ? { ...loaded, staleMs: 0 } : loaded;
            },
            { staleMs, retryDelayMs: 10_000 }
        );
    }
    return cache.get(key, load);
}

function recentBranchPullRequests(
    requests: readonly GitPullRequestSummary[],
    view: GitBranchPullRequestView = 'history'
): GitPullRequestSummary[] {
    if (view === 'badge') {
        const latest = latestBranchPullRequest(requests);
        return latest ? [latest] : [];
    }
    const newest = [...requests].sort((a, b) => b.number - a.number);
    // The newest merge can still be the branch's badge even if many PRs closed after it.
    const merged = newest.some(isLive) ? undefined : newest.find(pr => pr.state === 'merged');
    let ended = 0;
    return newest.filter(pr => {
        if (isLive(pr) || pr === merged) return true;
        ended += 1;
        return ended <= BRANCH_PR_ARCHIVE_LIMIT;
    });
}

export function branchPullRequestsForView(
    db: Database,
    repository: string,
    requests: readonly GitPullRequestSummary[],
    view: GitBranchPullRequestView
): GitPullRequestSummary[] {
    const recent = recentBranchPullRequests(requests, view);
    return view === 'history' ? withPullRequestArchives(db, repository, recent) : recent;
}

/**
 * Most branches need just one history page. Once we have enough ended requests, check
 * provider-filtered pages for older open requests and, if needed, the newest merge.
 */
export async function readRecentBranchPullRequests(
    view: GitBranchPullRequestView,
    read: (state: HistoryState, cursor?: string) => Promise<HistoryPage | undefined>
): Promise<GitPullRequestSummary[] | undefined> {
    const entries = new Map<number, GitPullRequestSummary>();
    async function collect(
        state: HistoryState,
        enough?: (rows: readonly GitPullRequestSummary[]) => boolean
    ): Promise<'complete' | 'limited' | 'signed-out'> {
        const seen = new Set<string>();
        let cursor: string | undefined;
        for (;;) {
            const page = await read(state, cursor);
            if (!page) return 'signed-out';
            for (const pr of page.rows) entries.set(pr.number, pr);
            cursor = page.next;
            if (!cursor) return 'complete';
            if (seen.has(cursor)) throw unavailable(UNREADABLE);
            if (enough?.([...entries.values()])) return 'limited';
            seen.add(cursor);
        }
    }

    const hasMerged = (rows: readonly GitPullRequestSummary[]) => rows.some(pr => pr.state === 'merged');
    if (view === 'badge') {
        const open = await collect('open', rows => rows.some(isLive));
        if (open === 'signed-out') return undefined;
        if (entries.size === 0 && (await collect('merged', hasMerged)) === 'signed-out') return undefined;
        return recentBranchPullRequests([...entries.values()], view);
    }

    const all = await collect('all', rows => rows.filter(pr => !isLive(pr)).length >= ENDED_LIMIT);
    if (all === 'signed-out') return undefined;
    if (all === 'limited') {
        if ((await collect('open')) === 'signed-out') return undefined;
        const rows = [...entries.values()];
        if (!hasMerged(rows) && !rows.some(isLive)) {
            if ((await collect('merged', hasMerged)) === 'signed-out') return undefined;
        }
    }
    return recentBranchPullRequests([...entries.values()]);
}

export function githubHistoryQuery(state: HistoryState, view: GitBranchPullRequestView): string {
    const filter = state === 'all' ? '' : state === 'open' ? 'states: [OPEN], ' : 'states: [MERGED], ';
    return [
        'query($owner: String!, $name: String!, $head: String!, $cursor: String) { repository(owner: $owner, name: $name) {',
        `pullRequests(headRefName: $head, ${filter}first: ${view === 'badge' ? 1 : 100}, after: $cursor, orderBy: { field: CREATED_AT, direction: DESC }) {`,
        'nodes { number title state url isDraft baseRefName headRefName headRefOid updatedAt isCrossRepository headRepositoryOwner { login } }',
        'pageInfo { hasNextPage endCursor } } } }',
    ].join(' ');
}

export function summarizeHistory(nodes: readonly unknown[], repo: GitHubRepo, branch: string): GitPullRequestSummary[] {
    return nodes.flatMap(node => {
        const raw = readPullRequest(node, repo.owner);
        if (!raw || !Number.isSafeInteger(raw.number) || raw.number <= 0) throw unavailable(UNREADABLE);
        if (raw.fork || raw.head !== branch) return [];

        const link = URL.parse(raw.url);
        if (!link || link.username || link.password) throw unavailable(UNREADABLE);

        const { number, title, url, state, base, head, updatedAt } = assemblePullRequest(raw);
        return [
            {
                number,
                title,
                url,
                state,
                base,
                head,
                updatedAt,
                ...(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(raw.headCommit) && { headCommit: raw.headCommit }),
            },
        ];
    });
}

export function githubHistoryPage(repository: Record<string, unknown>, repo: GitHubRepo, branch: string): HistoryPage {
    const connection = asObject(repository.pullRequests);
    const nodes = connection?.nodes;
    const page = asObject(connection?.pageInfo);
    if (!Array.isArray(nodes) || typeof page?.hasNextPage !== 'boolean') throw unavailable(UNREADABLE);

    const next = page.hasNextPage ? asString(page.endCursor) : undefined;
    if (page.hasNextPage && !next) throw unavailable(UNREADABLE);
    return { rows: summarizeHistory(nodes, repo, branch), next };
}
