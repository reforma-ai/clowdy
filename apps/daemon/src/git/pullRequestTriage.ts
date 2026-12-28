import { gitAnswer } from '../domain/git';
import { LOGIN, REPOSITORY_NAME } from '../github/api';
import { parseRemote } from './githubRemote';
import { asObject, asString } from './pullRequestRollup';

import type { ChatPullRequestLink, GitHubRepo, GitPullRequestState, GitReviewDecision } from '@clowdy/protocol';
import type { Place } from '../domain/places';

export interface PullRequestTriageComment {
    id: string;
    author: string;
    isBot: boolean;
    body: string;
    path?: string;
    line?: number;
    url?: string;
    updatedAt: number;
    unresolved?: boolean;
}

export interface PullRequestTriageDetails {
    /** Login of the PR author / authenticated viewer when available, for auto-reply loop prevention. */
    prAuthor?: string;
    viewerLogin?: string;
    url: string;
    number: number;
    state: GitPullRequestState;
    base: string;
    head: string;
    headCommit?: string;
    mergeable: 'mergeable' | 'conflicting' | 'unknown';
    mergeStateStatus?: string;
    failingChecks: string[];
    pendingChecks: number;
    reviewDecision?: GitReviewDecision;
    comments: PullRequestTriageComment[];
}

export const GITHUB_TRIAGE_QUERY = [
    'query($owner: String!, $name: String!, $number: Int!) {',
    'viewer { login }',
    'repository(owner: $owner, name: $name) {',
    'pullRequest(number: $number) {',
    'number url state isDraft baseRefName headRefName headRefOid mergeable mergeStateStatus reviewDecision',
    'author { login }',
    'commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 50) {',
    'nodes { __typename ... on CheckRun { name status conclusion } ... on StatusContext { context state } }',
    '} } } } }',
    'comments(last: 20) { nodes { id url body updatedAt author { login __typename } } }',
    'reviewThreads(last: 20) { nodes { id isResolved comments(last: 5) {',
    'nodes { id url body path line updatedAt author { login __typename } }',
    '} } }',
    '} } }',
].join(' ');

/** What tells a pull request without the branch it is from: its address, its repository, its number and the kind of site. */
export type PullRequestAddress = Pick<ChatPullRequestLink, 'url' | 'repo' | 'number' | 'provider'>;

export const GITHUB_TITLE_QUERY = [
    'query($owner: String!, $name: String!, $number: Int!) {',
    'repository(owner: $owner, name: $name) { pullRequest(number: $number) { title } } }',
].join(' ');

const BOT_LOGIN =
    /\[bot\]$|^(?:dependabot|renovate|github-actions|codecov|coderabbit|copilot|vercel|netlify|linear|sonarcloud|sentry)(?:[-_]|$)|(?:^|[-_])bot$/i;

const GITLAB_OWNER_PATH = /^[A-Za-z0-9._/-]{1,200}$/;

const REVIEWS: Record<string, GitReviewDecision | undefined> = {
    APPROVED: 'approved',
    CHANGES_REQUESTED: 'changes_requested',
    REVIEW_REQUIRED: 'review_required',
};

const FAILED_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'ACTION_REQUIRED', 'CANCELLED', 'STARTUP_FAILURE']);

const PENDING_STATUSES = new Set(['QUEUED', 'IN_PROGRESS', 'WAITING', 'PENDING', 'REQUESTED']);

const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const prStateOf = (state: string, isDraft: boolean): GitPullRequestState =>
    state === 'MERGED' ? 'merged' : state === 'CLOSED' ? 'closed' : isDraft ? 'draft' : 'open';

export function isBotAuthor(login: string | undefined, typename?: string): boolean {
    if (typename === 'Bot') return true;
    return login ? BOT_LOGIN.test(login) : false;
}

function timestampMs(iso: unknown): number {
    if (typeof iso !== 'string') return 0;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : 0;
}

function parseMergeable(
    state: GitPullRequestState,
    mergeable: string | undefined,
    mergeStateStatus: string | undefined
): PullRequestTriageDetails['mergeable'] {
    if (state !== 'open' && state !== 'draft') return 'unknown';
    if (mergeable === 'CONFLICTING' || mergeStateStatus === 'DIRTY') return 'conflicting';
    if (mergeable === 'MERGEABLE' || mergeStateStatus === 'CLEAN' || mergeStateStatus === 'HAS_HOOKS') {
        return 'mergeable';
    }
    return 'unknown';
}

function isValidRepoSlug(repo: GitHubRepo, isGitLab: boolean): boolean {
    if (!REPOSITORY_NAME.test(repo.name)) return false;
    return isGitLab ? GITLAB_OWNER_PATH.test(repo.owner) : LOGIN.test(repo.owner);
}

/**
 * Resolves and validates repository coordinates for PR triage from a linked PR URL (or local `origin`).
 * Only `github.com`, the checkout's own `origin` host, or a known GitLab host are accepted so arbitrary
 * hosts from manually linked URLs are never forwarded to CLI subprocesses.
 */
export async function resolveTriageRepo(
    place: Place | undefined,
    link: PullRequestAddress,
    isKnownGitLabHost?: (repo: GitHubRepo) => boolean
): Promise<GitHubRepo | undefined> {
    const originAddress = place ? await gitAnswer(place.path, ['remote', 'get-url', 'origin']) : undefined;
    const originRepo = originAddress === undefined ? undefined : parseRemote(originAddress);

    if (link.repo) {
        try {
            const parsedUrl = new URL(link.url);
            const slash = link.repo.lastIndexOf('/');
            if (slash > 0 && (parsedUrl.protocol === 'https:' || parsedUrl.protocol === 'http:')) {
                const candidate: GitHubRepo = {
                    host: parsedUrl.host.toLowerCase(),
                    owner: link.repo.slice(0, slash),
                    name: link.repo.slice(slash + 1),
                };
                const knownGitLab = link.provider === 'gitlab' || Boolean(isKnownGitLabHost?.(candidate));
                const hostAllowed =
                    candidate.host === 'github.com' ||
                    (originRepo !== undefined && candidate.host === originRepo.host.toLowerCase()) ||
                    Boolean(isKnownGitLabHost?.(candidate));
                if (hostAllowed && isValidRepoSlug(candidate, knownGitLab)) {
                    return candidate;
                }
                return undefined;
            }
        } catch {
            return undefined;
        }
    }

    return originRepo;
}

export function parseGitHubPullRequestTriageNode(
    raw: unknown,
    viewerLogin?: string
): PullRequestTriageDetails | undefined {
    const node = asObject(raw);
    if (!node) return undefined;

    const url = asString(node.url);
    const number = typeof node.number === 'number' ? node.number : undefined;
    const rawState = asString(node.state);
    if (!url || !number || !rawState) return undefined;

    const state = prStateOf(rawState, Boolean(node.isDraft));
    const base = asString(node.baseRefName) ?? '';
    const head = asString(node.headRefName) ?? '';
    const headCommit = asString(node.headRefOid);
    const mergeStateStatus = asString(node.mergeStateStatus);
    const reviewDecision = asString(node.reviewDecision);
    const mappedReview = reviewDecision ? REVIEWS[reviewDecision] : undefined;
    const prAuthor = asString(asObject(node.author)?.login);

    const failingChecks: string[] = [];
    let pendingChecks = 0;

    const latestCommit = asObject(asArray(asObject(node.commits)?.nodes)[0]);
    const contexts = asArray(asObject(asObject(asObject(latestCommit?.commit)?.statusCheckRollup)?.contexts)?.nodes);

    for (const item of contexts) {
        const ctx = asObject(item);
        if (!ctx) continue;
        if (ctx.__typename === 'CheckRun' || typeof ctx.status === 'string') {
            const name = asString(ctx.name) ?? 'Check';
            const status = asString(ctx.status) ?? '';
            const conclusion = asString(ctx.conclusion) ?? '';
            if (status !== 'COMPLETED' || PENDING_STATUSES.has(status)) {
                pendingChecks++;
            } else if (FAILED_CONCLUSIONS.has(conclusion)) {
                failingChecks.push(name);
            }
        } else {
            const name = asString(ctx.context) ?? 'Status';
            const ctxState = asString(ctx.state) ?? '';
            if (ctxState === 'PENDING' || ctxState === 'EXPECTED') {
                pendingChecks++;
            } else if (ctxState === 'FAILURE' || ctxState === 'ERROR') {
                failingChecks.push(name);
            }
        }
    }

    const comments: PullRequestTriageComment[] = [];

    for (const item of asArray(asObject(node.comments)?.nodes)) {
        const entry = asObject(item);
        const id = asString(entry?.id);
        const body = asString(entry?.body)?.trim();
        if (!id || !body) continue;
        const authorObj = asObject(entry?.author);
        const author = asString(authorObj?.login) ?? 'unknown';
        comments.push({
            id,
            author,
            isBot: isBotAuthor(author, asString(authorObj?.__typename)),
            body,
            ...(asString(entry?.url) && { url: asString(entry?.url) }),
            updatedAt: timestampMs(entry?.updatedAt),
        });
    }

    for (const item of asArray(asObject(node.reviewThreads)?.nodes)) {
        const thread = asObject(item);
        if (!thread || thread.isResolved === true) continue;
        for (const commentItem of asArray(asObject(thread.comments)?.nodes)) {
            const entry = asObject(commentItem);
            const id = asString(entry?.id);
            const body = asString(entry?.body)?.trim();
            if (!id || !body) continue;
            const authorObj = asObject(entry?.author);
            const author = asString(authorObj?.login) ?? 'unknown';
            comments.push({
                id,
                author,
                isBot: isBotAuthor(author, asString(authorObj?.__typename)),
                body,
                ...(asString(entry?.path) && { path: asString(entry?.path) }),
                ...(typeof entry?.line === 'number' && { line: entry.line }),
                ...(asString(entry?.url) && { url: asString(entry?.url) }),
                updatedAt: timestampMs(entry?.updatedAt),
                unresolved: true,
            });
        }
    }

    return {
        ...(prAuthor && { prAuthor }),
        ...(viewerLogin && { viewerLogin }),
        url,
        number,
        state,
        base,
        head,
        ...(headCommit && { headCommit }),
        mergeable: parseMergeable(state, asString(node.mergeable), mergeStateStatus),
        ...(mergeStateStatus && { mergeStateStatus }),
        failingChecks,
        pendingChecks,
        ...(mappedReview && { reviewDecision: mappedReview }),
        comments,
    };
}

export function parseGitLabMergeRequestTriage(
    detailNode: unknown,
    rawNotes: unknown
): PullRequestTriageDetails | undefined {
    const parsed = parseGitHubPullRequestTriageNode(detailNode);
    if (!parsed) return undefined;

    const comments: PullRequestTriageComment[] = [];
    for (const item of asArray(rawNotes)) {
        const note = asObject(item);
        if (!note || note.system === true) continue;
        const id = note.id !== undefined ? String(note.id) : undefined;
        const body = asString(note.body)?.trim();
        if (!id || !body) continue;
        const authorObj = asObject(note.author);
        const author = asString(authorObj?.username) ?? asString(authorObj?.name) ?? 'unknown';
        const botFlag = authorObj?.bot === true || isBotAuthor(author);
        const unresolved = note.resolvable === true && note.resolved !== true;
        comments.push({
            id,
            author,
            isBot: botFlag,
            body,
            updatedAt: timestampMs(note.updated_at ?? note.created_at),
            ...(unresolved && { unresolved: true }),
        });
    }

    return {
        ...parsed,
        comments,
    };
}
