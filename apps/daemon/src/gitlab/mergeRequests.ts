import { MAX_GIT_CHECKS } from '@clowdy/protocol';

import { unavailable } from '../errors';
import { readRecentBranchPullRequests, summarizeHistory } from '../git/branchPullRequestHistory';
import { forgeBranchOf, PROTECTION_TIMEOUT_MS } from '../git/comparisonBranch';
import { asObject, asString, choosePullRequest, readPullRequest } from '../git/pullRequestRollup';
import { failureWords, GITLAB_WORDS } from './glab';
import { hostnameOf } from './hosts';

import type { GitBranchPullRequestView, GitHubAccess, GitHubRepo, GitPullRequestSummary } from '@clowdy/protocol';
import type { Json } from '../git/pullRequestRollup';
import type { ApiAnswer, Glab } from './glab';
import type { GitLabHosts } from './hosts';

/** How many merge requests of one branch are read for its status: the newest count. */
const MERGE_REQUESTS_READ = 20;
/** A page of a branch's history. */
const HISTORY_PAGE = 100;
/** A history longer than this many pages is not read to its end: the read fails rather than run on. */
const MAX_HISTORY_PAGES = 50;

/** What a read of a branch's merge requests found, in the shape the pull request reads take: nodes `readPullRequest` reads. */
export type Found = { signedIn: false } | { signedIn: true; defaultBranch?: string; pullRequests: unknown[] };

/** The project id GitLab's REST API takes: the full path, nested groups included, encoded as one segment. */
export function projectId(repo: GitHubRepo): string {
    return encodeURIComponent(`${repo.owner}/${repo.name}`);
}

const STATES: Record<string, string> = { opened: 'OPEN', merged: 'MERGED', closed: 'CLOSED', locked: 'CLOSED' };

/** `detailed_merge_status` in GitHub's words: a conflict, a rule in the way, or mergeable; nothing while GitLab works it out. */
function mergeFields(status: string | undefined): Json {
    if (status === undefined || ['checking', 'unchecked', 'preparing', 'approvals_syncing'].includes(status)) return {};
    if (status === 'mergeable') return { mergeable: 'MERGEABLE' };
    if (status === 'conflict' || status === 'need_rebase') return { mergeable: 'CONFLICTING' };

    return { mergeStateStatus: 'BLOCKED' };
}

/** A job as a GitHub check run: finished ones with their ending, the rest in progress. A failure the pipeline allows does not count against the merge request. */
function checkRunOf(job: unknown): Json | undefined {
    const object = asObject(job);
    const name = asString(object?.name);
    const status = asString(object?.status);

    if (!object || name === undefined || status === undefined) return undefined;

    const startedAt = asString(object.started_at) ?? asString(object.created_at);
    const conclusion: Record<string, string> = {
        success: 'SUCCESS',
        failed: object.allow_failure === true ? 'NEUTRAL' : 'FAILURE',
        canceled: 'CANCELLED',
        skipped: 'SKIPPED',
        manual: 'SKIPPED',
    };

    return {
        __typename: 'CheckRun',
        name,
        status: conclusion[status] ? 'COMPLETED' : status === 'running' ? 'IN_PROGRESS' : 'QUEUED',
        ...(conclusion[status] && { conclusion: conclusion[status] }),
        ...(startedAt && { startedAt }),
        ...(asString(object.finished_at) && { completedAt: asString(object.finished_at) }),
        ...(asString(object.web_url) && { detailsUrl: asString(object.web_url) }),
        ...(typeof object.id === 'number' && { databaseId: object.id }),
    };
}

/** A pipeline's status as GitHub's total of a commit's checks. */
function rollupStateOf(status: string | undefined): string | undefined {
    if (status === 'success') return 'SUCCESS';
    if (status === 'failed' || status === 'canceled') return 'FAILURE';
    if (status === undefined || status === 'skipped' || status === 'manual') return undefined;

    return 'PENDING';
}

/** Who has to approve, from GitLab's approval state: nothing when no rule asks for an approval and nobody gave one. */
function reviewOf(approvals: unknown): string | undefined {
    const object = asObject(approvals);

    if (!object) return undefined;
    if (typeof object.approvals_left === 'number' && object.approvals_left > 0) return 'REVIEW_REQUIRED';

    return Array.isArray(object.approved_by) && object.approved_by.length > 0 ? 'APPROVED' : undefined;
}

/**
 * A merge request of GitLab's REST answer as a node of GitHub's pull request query, so the reads that choose, keep and show pull requests take it as they are: `iid` is the
 * number, the source and target branches are the head and the base, and a merge request from another project (a fork) is cross-repository. Nothing when it is not one.
 */
export function nodeOf(
    mr: unknown,
    detail?: { pipeline?: unknown; jobs?: unknown[]; approvals?: unknown }
): Json | undefined {
    const object = asObject(mr);
    const state = STATES[asString(object?.state) ?? ''];

    if (!object || state === undefined || typeof object.iid !== 'number') return undefined;

    const source = object.source_project_id;
    const target = object.target_project_id;
    const pipeline = asObject(detail?.pipeline);
    const jobs = detail?.jobs?.flatMap(job => checkRunOf(job) ?? []) ?? [];
    const rollupState = rollupStateOf(asString(pipeline?.status));
    const review = detail ? reviewOf(detail.approvals) : undefined;

    return {
        number: object.iid,
        title: asString(object.title) ?? '',
        url: asString(object.web_url),
        state,
        isDraft: object.draft === true || object.work_in_progress === true,
        baseRefName: asString(object.target_branch),
        headRefName: asString(object.source_branch),
        headRefOid: asString(object.sha),
        updatedAt: asString(object.updated_at),
        isCrossRepository: source !== undefined && target !== undefined && source !== target,
        ...mergeFields(asString(object.detailed_merge_status)),
        ...(review && { reviewDecision: review }),
        commits: {
            nodes: [
                {
                    commit: {
                        statusCheckRollup:
                            pipeline || jobs.length > 0
                                ? {
                                      ...(rollupState && { state: rollupState }),
                                      contexts: {
                                          nodes: jobs,
                                          pageInfo: { hasNextPage: (detail?.jobs?.length ?? 0) >= MAX_GIT_CHECKS },
                                      },
                                  }
                                : null,
                    },
                },
            ],
        },
    };
}

/**
 * The merge requests of a GitLab project's branch, read with `glab api` on the project's host (GitLab.com or a self-managed host the user added: nothing else is asked). The
 * answers are in the shape of GitHub's pull request query (`nodeOf`), so the pull request reads choose, keep and show them as they do pull requests. `glab` holds the login.
 */
export class GitLabMergeRequests {
    constructor(
        private readonly glab: Glab,
        private readonly hosts: Pick<GitLabHosts, 'holds'> & Partial<Pick<GitLabHosts, 'refresh' | 'isRegistered'>>
    ) {}

    /** Whether the repository's host is GitLab.com or explicitly added in Settings, without `glab` discovery. */
    isRegistered(repo: GitHubRepo): boolean {
        return this.hosts.isRegistered?.(repo) ?? false;
    }

    /** Checks a repository's host independently unless it is GitHub.com or already registered with Clowdy. */
    async refreshFor(repo?: GitHubRepo): Promise<void> {
        if (repo && (repo.host === 'github.com' || this.isRegistered(repo))) return;
        await this.hosts.refresh?.(repo ? hostnameOf(repo).toLowerCase() : undefined);
    }

    /** Whether `origin`'s repository is on a GitLab host: then it is read here and never through `gh`. */
    holds(repo: GitHubRepo): boolean {
        return this.hosts.holds(repo);
    }

    /** Whether `glab` is there and signed in on the repository's host. */
    async access(repo: GitHubRepo): Promise<Extract<GitHubAccess, 'ready' | 'no_gh' | 'not_signed_in'>> {
        const login = await this.glab.login(hostnameOf(repo));

        if (!login) return 'no_gh';

        return login.signedIn ? 'ready' : 'not_signed_in';
    }

    /** Forgets that `glab` was signed in on the repository's host: a read found the login no good. */
    forgetLogin(repo: GitHubRepo): void {
        this.glab.forget(hostnameOf(repo));
    }

    /** The protection of a particular target through the same glab account as merge requests. */
    async forgeBranch(repo: GitHubRepo, branch: string) {
        const path = `projects/${projectId(repo)}/repository/branches/${encodeURIComponent(branch)}`;
        const answer = await this.glab.api(hostnameOf(repo), [path], PROTECTION_TIMEOUT_MS);
        return forgeBranchOf(branch, answer.ok ? 200 : answer.status, answer.body);
    }

    /** The newest merge requests of the branch and the project's default branch; for the one that is the branch's own and open, its approvals, mergeability and pipeline jobs. */
    async find(repo: GitHubRepo, branch: string): Promise<Found> {
        const id = projectId(repo);
        const [list, project] = await Promise.all([
            this.#api(repo, [
                `projects/${id}/merge_requests?source_branch=${encodeURIComponent(branch)}&state=all&order_by=created_at&sort=desc&per_page=${MERGE_REQUESTS_READ}`,
            ]),
            this.#api(repo, [`projects/${id}`]),
        ]);

        if (list === undefined || project === undefined) return { signedIn: false };
        if (!Array.isArray(list)) throw unavailable(GITLAB_WORDS.unreadable);

        const defaultBranch = asString(asObject(project)?.default_branch);
        const nodes = list.flatMap((mr): Json[] => {
            const node = nodeOf(mr);

            return node ? [node] : [];
        });
        const chosen = choosePullRequest(
            nodes.flatMap(node => readPullRequest(node, repo.owner) ?? []),
            { branch, ...(defaultBranch && { defaultBranch }) }
        );

        if (chosen?.state !== 'OPEN')
            return { signedIn: true, ...(defaultBranch && { defaultBranch }), pullRequests: nodes };

        const mr = list.find(entry => asObject(entry)?.iid === chosen.number);
        const detailed = await this.#detail(repo, chosen.number, mr);

        if (detailed === undefined) return { signedIn: false };

        return {
            signedIn: true,
            ...(defaultBranch && { defaultBranch }),
            pullRequests: nodes.map(node => (node.number === chosen.number ? detailed : node)),
        };
    }

    /** Recent ended and all open merge requests of the branch; nothing when the login is no good. */
    history(
        repo: GitHubRepo,
        branch: string,
        view: GitBranchPullRequestView
    ): Promise<GitPullRequestSummary[] | undefined> {
        const id = projectId(repo);
        const pageSize = view === 'badge' ? 1 : HISTORY_PAGE;

        return readRecentBranchPullRequests(view, async (state, cursor) => {
            const page = cursor === undefined ? 1 : Number(cursor);
            if (page > MAX_HISTORY_PAGES) throw unavailable(GITLAB_WORDS.unreadable);

            const gitlabState = state === 'open' ? 'opened' : state;
            const answer = await this.#api(repo, [
                `projects/${id}/merge_requests?source_branch=${encodeURIComponent(branch)}&state=${gitlabState}&order_by=created_at&sort=desc&per_page=${pageSize}&page=${page}`,
            ]);

            if (answer === undefined) return undefined;
            if (!Array.isArray(answer)) throw unavailable(GITLAB_WORDS.unreadable);

            const nodes = answer.map(mr => {
                const node = nodeOf(mr);

                if (!node) throw unavailable(GITLAB_WORDS.unreadable);
                return node;
            });

            return {
                rows: summarizeHistory(nodes, repo, branch),
                next: answer.length < pageSize ? undefined : String(page + 1),
            };
        });
    }

    /** The merge request with its mergeability, approvals and the jobs of its head pipeline. Approvals a server does not give (an old or a restricted one) are left out. */
    async #detail(repo: GitHubRepo, iid: number, listed: unknown): Promise<Json | undefined> {
        const id = projectId(repo);
        const [mr, approvals] = await Promise.all([
            this.#api(repo, [`projects/${id}/merge_requests/${iid}`]),
            this.#api(repo, [`projects/${id}/merge_requests/${iid}/approvals`], { optional: true }),
        ]);

        if (mr === undefined) return undefined;

        const pipeline = asObject(asObject(mr)?.head_pipeline);
        const pipelineId = pipeline?.id;
        const jobs =
            typeof pipelineId === 'number'
                ? await this.#api(repo, [`projects/${id}/pipelines/${pipelineId}/jobs?per_page=${MAX_GIT_CHECKS}`])
                : [];

        if (jobs === undefined) return undefined;

        const node = nodeOf(asObject(mr) ? mr : listed, {
            ...(pipeline && { pipeline }),
            jobs: Array.isArray(jobs) ? jobs : [],
            ...(approvals !== null && { approvals }),
        });

        if (!node) throw unavailable(GITLAB_WORDS.unreadable);

        return node;
    }

    /** Reads merge request triage details (checks, mergeability, approvals, and user notes). */
    async triageDetail(repo: GitHubRepo, iid: number): Promise<{ detail: Json; notes: unknown } | undefined> {
        const id = projectId(repo);
        const detail = await this.#detail(repo, iid, {});
        if (!detail) return undefined;
        const notes = await this.#api(repo, [`projects/${id}/merge_requests/${iid}/notes?per_page=20`], {
            optional: true,
        });
        return { detail, notes: notes ?? [] };
    }

    /** A merge request with the jobs of its head pipeline, or nothing when the login is no good. */
    node(repo: GitHubRepo, iid: number): Promise<Json | undefined> {
        return this.#detail(repo, iid, {});
    }

    /** The title of a merge request by its number. */
    async title(repo: GitHubRepo, iid: number): Promise<string | undefined> {
        return asString(asObject(await this.#api(repo, [`projects/${projectId(repo)}/merge_requests/${iid}`]))?.title);
    }

    /**
     * One `glab api` call on the repository's host: GitLab's JSON answer, `undefined` when the login is no good, and for an `optional` read `null` when GitLab refused it for any
     * other reason. Any other failure is `unavailable` with words of our own.
     */
    async #api(repo: GitHubRepo, args: string[], options: { optional?: boolean } = {}): Promise<unknown> {
        const answer: ApiAnswer = await this.glab.api(hostnameOf(repo), args);

        if (answer.ok) return answer.body;
        if (answer.status === 401) {
            this.forgetLogin(repo);

            return undefined;
        }
        if (options.optional && answer.status !== undefined && answer.status < 500) return null;

        throw unavailable(failureWords(answer, "Couldn't read the merge request") ?? GITLAB_WORDS.noAnswer);
    }
}
