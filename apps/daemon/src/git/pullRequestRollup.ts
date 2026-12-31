import type {
    GitChecks,
    GitMergeability,
    GitPullRequest,
    GitPullRequestState,
    GitReviewDecision,
} from '@clowdy/protocol';

/** A JSON object of GitHub's answer, whose members are not trusted to be what they should. */
export type Json = Record<string, unknown>;

export const asObject = (value: unknown): Json | undefined =>
    typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
export const asString = (value: unknown): string | undefined =>
    typeof value === 'string' && value !== '' ? value : undefined;
/** Accept only web addresses for the pull request link. */
const asLink = (value: unknown): string | undefined => {
    const text = asString(value);

    return text !== undefined && /^https?:\/\//i.test(text) ? text : undefined;
};
const asTime = (value: unknown): number | undefined => {
    const time = typeof value === 'string' ? Date.parse(value) : Number.NaN;

    return Number.isNaN(time) ? undefined : time;
};

/** What a pull request says of its checks until `PullRequestCi` fills them in, the one place that reads them. */
const UNREAD_CHECKS: GitChecks = { state: 'none', passing: 0, failing: 0, pending: 0, skipped: 0 };

/** One pull request of GitHub's answer, with the parts the app uses. */
export interface RawPullRequest {
    number: number;
    title: string;
    url: string;
    state: 'OPEN' | 'MERGED' | 'CLOSED';
    isDraft: boolean;
    base: string;
    head: string;
    headCommit: string;
    updatedAt: number;
    commitCount?: number;
    /** The branch comes from another repository (a fork), or from one whose owner is not the base repository's. */
    fork: boolean;
    reviewDecision?: string;
    mergeStateStatus?: string;
    mergeable?: string;
}

/** A pull request as GitHub answers it, or nothing when it lacks what the app cannot do without (its number, address and state). */
export function readPullRequest(node: unknown, owner: string): RawPullRequest | undefined {
    const object = asObject(node);
    const state = asString(object?.state);
    const number = object?.number;
    const url = asLink(object?.url);

    if (
        !object ||
        typeof number !== 'number' ||
        url === undefined ||
        (state !== 'OPEN' && state !== 'MERGED' && state !== 'CLOSED')
    )
        return undefined;

    const headOwner = asString(asObject(object.headRepositoryOwner)?.login);
    const reviewDecision = asString(object.reviewDecision);
    const mergeStateStatus = asString(object.mergeStateStatus);
    const mergeable = asString(object.mergeable);
    const rawCommitCount = asObject(object.commits)?.totalCount;
    const commitCount =
        typeof rawCommitCount === 'number' && Number.isSafeInteger(rawCommitCount) && rawCommitCount >= 0
            ? rawCommitCount
            : undefined;

    return {
        number,
        title: asString(object.title) ?? '',
        url,
        state,
        isDraft: object.isDraft === true,
        base: asString(object.baseRefName) ?? '',
        head: asString(object.headRefName) ?? '',
        headCommit: asString(object.headRefOid) ?? '',
        updatedAt: asTime(object.updatedAt) ?? 0,
        ...(commitCount !== undefined && { commitCount }),
        fork:
            object.isCrossRepository === true ||
            (headOwner !== undefined && headOwner.toLowerCase() !== owner.toLowerCase()),
        ...(reviewDecision && { reviewDecision }),
        ...(mergeStateStatus && { mergeStateStatus }),
        ...(mergeable && { mergeable }),
    };
}

/**
 * Which of a branch's pull requests is its own: of those from this repository (a fork's pull request from a branch of the same name is not), an open one first (the
 * newest), else the newest. On the repository's default branch only an open one counts: a branch that every other branch is merged into has a history of closed pull
 * requests that say nothing of what is checked out.
 */
export function choosePullRequest(
    candidates: readonly RawPullRequest[],
    { branch, defaultBranch }: { branch: string; defaultBranch?: string }
): RawPullRequest | undefined {
    const own = candidates
        .filter(pr => !pr.fork && (pr.state === 'OPEN' || branch !== defaultBranch))
        .sort((a, b) => b.number - a.number);

    return own.find(pr => pr.state === 'OPEN') ?? own[0];
}

const REVIEWS: Record<string, GitReviewDecision> = {
    APPROVED: 'approved',
    CHANGES_REQUESTED: 'changes_requested',
    REVIEW_REQUIRED: 'review_required',
};

/** Whether an open pull request can be merged as it stands, from what GitHub says (a merged or closed one, and one that GitHub has not yet worked out, say nothing). */
function mergeabilityOf(
    state: GitPullRequestState,
    mergeable: string | undefined,
    status: string | undefined
): GitMergeability | undefined {
    if (state === 'merged' || state === 'closed') return undefined;

    if (mergeable === 'CONFLICTING' || status === 'DIRTY') return 'conflicts';

    if (state === 'draft') return undefined;

    if (status === 'BLOCKED' || status === 'BEHIND') return 'blocked';

    return mergeable === 'MERGEABLE' || status === 'CLEAN' || status === 'HAS_HOOKS' || status === 'UNSTABLE'
        ? 'mergeable'
        : undefined;
}

/** A chosen pull request as the app has it, without its checks. */
export function assemblePullRequest(raw: RawPullRequest): GitPullRequest {
    const state: GitPullRequestState =
        raw.state === 'MERGED' ? 'merged' : raw.state === 'CLOSED' ? 'closed' : raw.isDraft ? 'draft' : 'open';
    const reviewDecision = raw.reviewDecision === undefined ? undefined : REVIEWS[raw.reviewDecision];
    const mergeability = mergeabilityOf(state, raw.mergeable, raw.mergeStateStatus);

    return {
        number: raw.number,
        title: raw.title,
        url: raw.url,
        state,
        base: raw.base,
        head: raw.head,
        headCommit: raw.headCommit,
        updatedAt: raw.updatedAt,
        ...(raw.commitCount !== undefined && { commitCount: raw.commitCount }),
        ...(reviewDecision && { reviewDecision }),
        ...(mergeability && { mergeability }),
        checks: UNREAD_CHECKS,
    };
}
