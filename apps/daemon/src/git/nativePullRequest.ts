import { statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitSiteOf } from '@clowdy/protocol';

import {
    canArchivePullRequest,
    readPullRequestHistory,
    repositoryKey,
    setPullRequestArchive,
    withPullRequestArchives,
    writePullRequestHistory,
} from '../db/pullRequests';
import { cachedGitRead, gitAnswer, gitLine, gitRead } from '../domain/git';
import { CommandError, conflict, invalid, unavailable } from '../errors';
import { TtlCache } from '../lib/cache';
import { Slots } from '../lib/slots';
import { runProgram } from '../process/run';
import {
    branchPullRequestKey,
    branchPullRequestsForView,
    cachedBranchPullRequests,
    githubHistoryPage,
    githubHistoryQuery,
    readRecentBranchPullRequests,
} from './branchPullRequestHistory';
import {
    branchRulesPath,
    ForgeBranchReads,
    gitHubBranchOf,
    PROTECTION_TIMEOUT_MS,
    withBranchInfo,
} from './comparisonBranch';
import { isGitHubComRemote, parseRemote, remoteAccess } from './githubRemote';
import { readHeadFast } from './privateIndex';
import { asObject, asString, assemblePullRequest, choosePullRequest, readPullRequest } from './pullRequestRollup';
import {
    GITHUB_TITLE_QUERY,
    GITHUB_TRIAGE_QUERY,
    type PullRequestAddress,
    type PullRequestTriageDetails,
    parseGitHubPullRequestTriageNode,
    parseGitLabMergeRequestTriage,
    resolveTriageRepo,
} from './pullRequestTriage';
import { workingTreeRoot } from './state';
import { commitAt } from './status';

import type {
    ChatPullRequestLink,
    GitBranchPullRequests,
    GitBranchPullRequestView,
    GitHubAccess,
    GitHubRepo,
    GitPullRequest,
    GitPullRequestInfo,
    GitPullRequestSummary,
} from '@clowdy/protocol';
import type { Place } from '../domain/places';
import type { GitLabMergeRequests } from '../gitlab/mergeRequests';
import type { GitLabPipelines } from '../gitlab/pipelines';
import type { RunResult } from '../process/run';
import type { Store } from '../store';
import type { CiForges, GitHubActionsApi } from './ciRuns';
import type { Json } from './pullRequestRollup';

type Env = Record<string, string | undefined>;

/** How long one answer about a branch is kept: windows that ask within it share it, and a check that finishes shows within it. */
const ANSWER_TTL_MS = 15_000;

/** How long `gh` being there, and signed in for a host, is kept. What was found missing is kept briefly, since the person installs it or signs in and comes back. */
const ACCESS_TTL_MS = 60_000;
const ACCESS_MISS_TTL_MS = 5000;

/** How long the base branch of a place's pull request is offered to the git reads that do not ask GitHub (`PullRequests.baseHint`). */
const HINT_TTL_MS = 10 * 60_000;

/** How many answers, places and hosts are kept; the oldest go first. */
const MAX_KEPT = 200;

/** What `gh` is given to do: ask whether it is installed, whether a host knows it, and one read of GitHub. */
const VERSION_TIMEOUT_MS = 10_000;
const LOGIN_TIMEOUT_MS = 15_000;
const READ_TIMEOUT_MS = 30_000;

/** The most `gh` prints of a read: past it the answer is cut and cannot be read (20 pull requests with their titles and refs are far below it). */
const READ_MAX_CHARS = 2 * 1024 * 1024;

/** The most of a job's log that is read. */
const NOT_GITLAB_MS = 60_000;
const LOG_MAX_CHARS = 16 * 1024 * 1024;

/** How many pull requests of one branch are read: a branch name that was used again and again has more, and the newest are what counts. */
const PULL_REQUESTS_READ = 20;

/** History reads are much cheaper than the current PR's check rollup; limit the concurrent branch reads across windows. */
const HISTORY_READ_CONCURRENCY = 4;
/** The pull request of a branch with its checks is read with `gh` for every place a window shows: a few at a time, so a window with many places does not start a crowd of `gh`. */
const FIND_CONCURRENCY = 4;
const HISTORY_TTL_MS = 30_000;

/** The fields of a pull request that an older GitHub Enterprise may not have: a server that says it has none of one is asked again without it, and remembered. */
const OPTIONAL_FIELDS = ['reviewDecision', 'mergeStateStatus', 'mergeable'];

// ---------------------------------------------------------------------------------------------------------------------
// gh
// ---------------------------------------------------------------------------------------------------------------------

/** What `gh` is run to read: the branch's pull requests of a repository and the repository's own default branch. The `$`-names are variables, so no value is part of the text. */
function queryOf(omitted: ReadonlySet<string>): string {
    const optional = OPTIONAL_FIELDS.filter(field => !omitted.has(field)).join(' ');

    return [
        'query($owner: String!, $name: String!, $head: String!) { repository(owner: $owner, name: $name) { defaultBranchRef { name }',
        `pullRequests(headRefName: $head, first: ${PULL_REQUESTS_READ}, orderBy: { field: CREATED_AT, direction: DESC }) { nodes {`,
        `number title state url isDraft baseRefName headRefName headRefOid updatedAt isCrossRepository headRepositoryOwner { login } commits(first: 1) { totalCount } ${optional}`,
        '} } } }',
    ].join(' ');
}

/** What the app shows when GitHub cannot be read, in our own words. */
const RATE_LIMIT = "GitHub's rate limit is reached";
const NOT_VISIBLE = "GitHub doesn't show this repository to the signed-in account";
const UNREADABLE = "GitHub's answer couldn't be read";

export const RATE_LIMITED = /rate limit|abuse detection|secondary rate|HTTP 429/i;
const NOT_SIGNED_IN =
    /gh auth login|not logged in|authentication required|HTTP 401|bad credentials|requires authentication/i;
const NOT_FOUND = /HTTP 404|could not resolve to a repository/i;
const NO_ANSWER =
    /HTTP 5\d\d|time(?:d )?out|connection|no such host|dial tcp|\bEOF\b|network|unreachable|reset by peer/i;

/** What a failed `gh` run came to: that its login is no good, or why the pull request could not be read. */
type Failure = { signedIn: false } | { signedIn: true; message: string };

/** Why `gh` failed, from its exit code and what it said, in words of our own: its text is not passed on. `fallback` is what it comes to when it said nothing that is known. */
export function failureOf(result: Pick<RunResult, 'code' | 'stderr'>, fallback = "Couldn't read the PR"): Failure {
    const said = result.stderr;

    if (RATE_LIMITED.test(said)) return { signedIn: true, message: RATE_LIMIT };

    if (result.code === 4 || NOT_SIGNED_IN.test(said)) return { signedIn: false };

    if (NOT_FOUND.test(said)) return { signedIn: true, message: NOT_VISIBLE };

    if (NO_ANSWER.test(said)) return { signedIn: true, message: "GitHub didn't answer" };

    if (/HTTP 403/i.test(said)) return { signedIn: true, message: 'GitHub refused the request' };

    return { signedIn: true, message: fallback };
}

/** `gh`'s answer to the read as the JSON GitHub sent, which it prints also when it exits with a failure for the errors in it. */
function bodyOf(stdout: string): Json | undefined {
    if (!stdout.trimStart().startsWith('{')) return undefined;

    try {
        return asObject(JSON.parse(stdout));
    } catch {
        return undefined;
    }
}

/** The optional field a GraphQL error says the server does not have, nothing for any other error. */
function missingField(error: unknown): string | undefined {
    const object = asObject(error);
    const named =
        asString(asObject(object?.extensions)?.fieldName) ??
        /Field '(\w+)' doesn't exist on type/.exec(asString(object?.message) ?? '')?.[1];

    return named !== undefined && OPTIONAL_FIELDS.includes(named) ? named : undefined;
}

/** What a read of one branch's pull requests found. */
type Found = { signedIn: false } | { signedIn: true; defaultBranch?: string; pullRequests: unknown[] };

// ---------------------------------------------------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------------------------------------------------

/** What is known about reaching a host: `gh` and its path, or why not. */
export type Access =
    /** `account` is a digest that tells the signed-in account from another. */
    { kind: 'ready'; gh: string; account: string } | { kind: Exclude<GitHubAccess, 'ready' | 'no_remote'> };

export interface PullRequestsOptions {
    /** The environment `gh` runs in, and the `PATH` it is looked for on: the daemon's own, which already has the login shell's `PATH`. Read at each call. */
    env?: () => Env;
    /** Where `gh` is looked for after the `PATH`: the usual places of the platform. */
    fallbackPaths?: readonly string[];
    /** The clock, in milliseconds. */
    now?: () => number;
    /** How many answers (and as many places and hosts) are kept, the oldest going first: `MAX_KEPT`. */
    keep?: number;
    /** The merge requests of a repository on a GitLab host, read through `glab`: such a repository is never asked of `gh`. */
    gitlab?: GitLabMergeRequests;
}

/** The places the person's `gh` is usually installed, which a `PATH` of an app started from the dock may not have. */
function usualPaths(env: Env): string[] {
    return process.platform === 'win32'
        ? [join(env.ProgramFiles ?? 'C:\\Program Files', 'GitHub CLI', 'gh.exe')]
        : ['/opt/homebrew/bin/gh', '/usr/local/bin/gh'];
}

/** Whether a file is at the path. */
function isFile(path: string): boolean {
    try {
        return statSync(path).isFile();
    } catch {
        return false;
    }
}

/** Why a run of `gh` gave nothing to go on, when it did not: it did not answer in time, the daemon was stopping, or it could not be started. */
export function unanswered(run: RunResult, subject: string): CommandError | undefined {
    if (run.timedOut) return unavailable(`${subject} didn't answer in time`);

    if (run.error === 'stopped') return unavailable('The daemon is stopping');

    return run.error === undefined ? undefined : unavailable("Couldn't run gh");
}

/** What an answer about a branch is kept by: the repository, the branch and the commit the place is at (a new commit asks again). */
const answerKey = (repo: GitHubRepo, branch: string, commit: string): string =>
    `${repo.host}/${repo.owner}/${repo.name}#${branch}@${commit}`;

const SAFE_BRANCH_CHARS = /^[A-Za-z0-9._/-]+$/;

function isFastValidBranch(branch: string): boolean {
    if (!SAFE_BRANCH_CHARS.test(branch)) return false;
    if (
        branch.startsWith('/') ||
        branch.endsWith('/') ||
        branch.endsWith('.') ||
        branch.includes('//') ||
        branch.includes('..')
    )
        return false;
    for (const part of branch.split('/')) {
        if (!part || part.startsWith('.') || part.endsWith('.lock')) return false;
    }
    return true;
}

/** A branch history does not need its ref or checkout to still exist. Only the name must be a valid local branch name. */
async function checkHistoryBranch(branch: string): Promise<void> {
    if (
        !branch ||
        branch.length > 250 ||
        branch === '@' ||
        branch === 'HEAD' ||
        branch.startsWith('-') ||
        branch.includes('\0')
    )
        throw invalid('Choose a branch');

    if (isFastValidBranch(branch)) return;

    const read = await gitRead(tmpdir(), ['check-ref-format', `refs/heads/${branch}`]);

    if (!read.ok) {
        if (read.reason === 'unavailable') throw unavailable('git did not answer');

        throw invalid('Choose a branch');
    }
}

/** A full commit hash: 40 hexadecimal digits, or 64 in a repository that uses SHA-256. */
const COMMIT_HASH = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

/** Whether the repository has `ref` as a commit (`commitAt`); nothing when git did not answer, which the judgements below take for "the pull request stays". */
async function hasCommit(cwd: string, ref: string): Promise<boolean | undefined> {
    try {
        return (await commitAt(cwd, ref)) !== undefined;
    } catch (error) {
        if (error instanceof CommandError) return undefined;

        throw error;
    }
}

/**
 * Whether the local branch has commits of its own since a pull request's branch was at `headCommit`: commits that are on neither that branch nor the pull request's base (as
 * `origin` has it, or as the local branch of that name has it), merges left out. So a squash or rebase merge (the branch's own commits are still on the branch's side), a base that
 * moved on, and a merge of the base into the branch, which is what Update from main does, are no new work. A commit the repository does not have (never fetched), a branch it does
 * not have and a git that cannot say count as "no", so the pull request stays.
 */
async function branchMovedPast(cwd: string, branch: string, headCommit: string, base: string): Promise<boolean> {
    if (!COMMIT_HASH.test(headCommit)) return false;

    // Only a base the repository has is left out of the count, since git refuses a revision it does not know. For the commit and the branch git's refusal is the answer: no count is "no".
    const refs = [`refs/remotes/origin/${base}`, `refs/heads/${base}`];
    const has = await Promise.all(refs.map(ref => hasCommit(cwd, ref)));

    // A base git could not say it has would be counted as the branch's own work.
    if (has.includes(undefined)) return false;

    const count = await gitLine(cwd, [
        'rev-list',
        '--count',
        '--no-merges',
        `refs/heads/${branch}`,
        '--not',
        headCommit,
        ...refs.filter((_, index) => has[index]),
    ]);

    return count !== undefined && Number(count) > 0;
}

/**
 * Whether the place's HEAD has commits that the pull request's branch lacks, so the pull request is about work the branch has left behind. A commit the repository does
 * not have (the person has not fetched it), a git that cannot say, and a hash that is not one count as "not moved past", so the pull request stays.
 */
async function movedPast(cwd: string, headCommit: string): Promise<boolean> {
    if (!COMMIT_HASH.test(headCommit) || !(await hasCommit(cwd, headCommit))) return false;

    const read = await gitRead(cwd, ['merge-base', '--is-ancestor', 'HEAD', headCommit]);

    return !read.ok && read.reason === 'failed';
}

/**
 * The pull request of a place's branch, read through the person's own `gh`: the one door to GitHub, with no token kept, read or asked for (`gh` holds the login, and its
 * environment is the daemon's own with nothing added). Three things are kept for a time, each asked for once at a time however many windows ask: that `gh` is there, that it
 * is signed in for a host (a minute; a no is kept for a few seconds), and the answer for a branch (a few seconds, by host, repository, branch and the commit the place is
 * at). The address of `origin` is read to get the host, the owner and the name, and goes no further.
 */
export class PullRequests implements CiForges {
    readonly #env: () => Env;
    readonly #fallbackPaths?: readonly string[];
    readonly #presence: TtlCache<string | undefined>;
    readonly #logins: TtlCache<string | undefined>;
    readonly #answers: TtlCache<GitPullRequestInfo>;
    readonly #forgeBranches: ForgeBranchReads;
    readonly #historyAnswers: TtlCache<GitBranchPullRequests>;
    readonly #historySlots = new Slots(HISTORY_READ_CONCURRENCY);
    readonly #badgeSlots = new Slots(HISTORY_READ_CONCURRENCY);
    readonly #findSlots = new Slots(FIND_CONCURRENCY);
    /** The base of the pull request last found for a place, and the branch it was found for. */
    readonly #hints: TtlCache<{ branch: string; base: string }>;
    /** What a host's server does not have of `OPTIONAL_FIELDS`. */
    readonly #omitted = new Map<string, Set<string>>();
    readonly #stopper = new AbortController();
    readonly #gitlab: GitLabMergeRequests | undefined;

    constructor({
        env = () => process.env,
        fallbackPaths,
        now = Date.now,
        keep = MAX_KEPT,
        gitlab,
    }: PullRequestsOptions = {}) {
        this.#env = env;
        this.#gitlab = gitlab;
        this.#fallbackPaths = fallbackPaths;
        this.#presence = new TtlCache({ limit: keep, now });
        this.#logins = new TtlCache({ limit: keep, now });
        this.#answers = new TtlCache({ limit: keep, now });
        this.#forgeBranches = new ForgeBranchReads(now, keep);
        this.#historyAnswers = new TtlCache({ limit: keep, now });
        this.#hints = new TtlCache({ limit: keep, now });
    }

    /** Ends the `gh` runs that are going on, and refuses new ones. */
    stop(): void {
        this.#stopper.abort();
    }

    #modeGeneration = 0;

    clearModeCache(): void {
        this.#modeGeneration++;
        this.#presence.clear();
        this.#logins.clear();
        this.#answers.clear();
        this.#forgeBranches.clear();
        this.#historyAnswers.clear();
        this.#hints.clear();
    }

    hasBaseHint(path: string): boolean {
        return this.#hints.peek(path) !== undefined;
    }

    /**
     * The base branch of the pull request this place was last found to have (`main`), for the git reads that compare a place with its base (`BaseOptions.base`). It is what
     * `read` last found for the branch the place has checked out now: it asks git for that branch and never runs `gh`, so the routes of status and changes can pass it freely.
     * It is nothing for a place that has had no read, whose last read found no pull request, that has moved to another branch (or a detached HEAD) since, or when the read was a
     * while ago (`HINT_TTL_MS`).
     */
    async baseHint(place: Place): Promise<string | undefined> {
        const hint = this.#hints.peek(place.path);

        // Most places have none: git is not asked for those.
        if (!hint) return undefined;

        const fast = await readHeadFast(place.path);
        const currentBranch =
            fast?.kind === 'branch'
                ? fast.branch
                : fast?.kind === 'detached'
                  ? undefined
                  : await gitLine(place.path, ['branch', '--show-current']);

        return hint.branch === currentBranch ? hint.base : undefined;
    }

    /**
     * Forgets the answer kept for the place's branch at the commit it is at, so the next `read` asks GitHub again. A push moves what GitHub says of the branch (a pull request
     * opened for it, its checks started) without moving HEAD, which is what the answer is kept by; a fetch brings the commit of a merged pull request that `read` judges it by.
     */
    async forget(place: Place): Promise<void> {
        const { branch, commit, repo } = await this.#target(place.path);

        if (repo && branch !== undefined) {
            if (commit !== undefined) this.#answers.delete(answerKey(repo, branch, commit));
            this.#historyAnswers.delete(branchPullRequestKey(repo, branch));
            this.#historyAnswers.delete(branchPullRequestKey(repo, branch, 'badge'));
        }
    }

    /** The repository of a folder, regardless of which branch it has checked out. Never takes a remote address from the client. */
    async #historyRepository(place: Place, branch: string): Promise<GitHubRepo | undefined> {
        await checkHistoryBranch(branch);
        if (!(await workingTreeRoot(place.path))) return undefined;

        const address = await gitAnswer(place.path, ['remote', 'get-url', 'origin']);
        const repo = address === undefined ? undefined : parseRemote(address);

        if (repo) await this.#gitlab?.refreshFor(repo);

        return repo;
    }

    /** One recent history per repository and branch, with the archives shared by every checkout and chat. */
    async readHistory(
        store: Store,
        place: Place,
        branch: string,
        view: GitBranchPullRequestView = 'history'
    ): Promise<GitBranchPullRequests> {
        const repo = await this.#historyRepository(place, branch);

        if (!repo) return { branch, access: 'no_remote', pullRequests: [] };
        const gitlab = this.#gitlabOf(repo);
        const provider = gitlab ? { provider: 'gitlab' as const } : {};
        const remoteState = gitlab ? undefined : remoteAccess(repo);
        const repository = repositoryKey(repo);
        if (remoteState) {
            const saved = readPullRequestHistory(store.db, repository, branch);
            const pullRequests = branchPullRequestsForView(store.db, repository, saved ?? [], view);
            return {
                branch,
                repo,
                access: remoteState,
                stale: true,
                pullRequests: await this.#withMovedPast(place.path, branch, pullRequests),
            };
        }
        const history = await cachedBranchPullRequests(this.#historyAnswers, repo, branch, view, () =>
            this.#withHistorySlot(view, async () => {
                const stale = (access: GitHubAccess) => {
                    if (this.#stopper.signal.aborted) throw unavailable('The daemon is stopping');

                    return {
                        value: {
                            branch,
                            repo,
                            ...provider,
                            access,
                            pullRequests: readPullRequestHistory(store.db, repository, branch) ?? [],
                            stale: true as const,
                        },
                        keepMs: ACCESS_MISS_TTL_MS,
                    };
                };
                try {
                    if (gitlab) {
                        const access = await gitlab.access(repo);
                        if (access !== 'ready') return stale(access);

                        const pullRequests = await gitlab.history(repo, branch, view);
                        if (pullRequests === undefined) return stale('not_signed_in');

                        if (this.#stopper.signal.aborted) throw unavailable('The daemon is stopping');
                        if (view === 'history')
                            store.tx(() => writePullRequestHistory(store.db, repository, branch, pullRequests));

                        return {
                            value: { branch, repo, ...provider, access: 'ready' as const, pullRequests },
                            keepMs: HISTORY_TTL_MS,
                        };
                    }

                    const access = await this.#accessTo(repo.host);
                    if (access.kind !== 'ready') return stale(access.kind);

                    const pullRequests = await this.#findHistory(access.gh, repo, branch, view);

                    if (pullRequests === undefined) {
                        this.#logins.delete(repo.host);
                        return stale('not_signed_in');
                    }

                    if (this.#stopper.signal.aborted) throw unavailable('The daemon is stopping');
                    if (view === 'history')
                        store.tx(() => writePullRequestHistory(store.db, repository, branch, pullRequests));

                    return {
                        value: { branch, repo, access: 'ready' as const, pullRequests },
                        keepMs: HISTORY_TTL_MS,
                    };
                } catch (error) {
                    if (!(error instanceof CommandError) || this.#stopper.signal.aborted) throw error;
                    return stale('ready');
                }
            })
        );

        if (this.#stopper.signal.aborted) throw unavailable('The daemon is stopping');

        const pullRequests = branchPullRequestsForView(store.db, repository, history.pullRequests, view);

        return { ...history, pullRequests: await this.#withMovedPast(place.path, branch, pullRequests) };
    }

    /**
     * The newest merged pull request, when none is open or a draft, marked `movedPast` if the branch has commits of its own since (`GitPullRequestSummary.movedPast`). Judged on every
     * answer, also one from the cache, since a commit made in a checkout changes it and not GitHub's list. Only the newest is judged: an older merged pull request is behind it
     * anyway, and the app does not show one in its place.
     */
    async #withMovedPast(
        cwd: string,
        branch: string,
        pullRequests: GitPullRequestSummary[]
    ): Promise<GitPullRequestSummary[]> {
        if (pullRequests.some(pr => pr.state === 'open' || pr.state === 'draft')) return pullRequests;

        const latest = pullRequests.filter(pr => pr.state === 'merged').sort((a, b) => b.number - a.number)[0];

        if (!latest?.headCommit || !(await branchMovedPast(cwd, branch, latest.headCommit, latest.base)))
            return pullRequests;

        return pullRequests.map(pr => (pr === latest ? { ...pr, movedPast: true as const } : pr));
    }

    /** A local, reversible archive. The last stored history judges membership and whether the PR has ended. */
    async archiveHistory(
        store: Store,
        place: Place,
        branch: string,
        number: number,
        archived: boolean,
        expectedRepo: GitHubRepo
    ): Promise<GitBranchPullRequests> {
        const repo = await this.#historyRepository(place, branch);

        if (!repo) throw invalid('This folder has no GitHub remote');
        if (!Number.isSafeInteger(number) || number <= 0) throw invalid('Choose a PR');
        if (this.#stopper.signal.aborted) throw unavailable('The daemon is stopping');

        const repository = repositoryKey(repo);
        if (repository !== repositoryKey(expectedRepo)) throw conflict("The folder's origin has changed");
        const cached = this.#historyAnswers.peek(branchPullRequestKey(repo, branch));

        const answer = store.tx(() => {
            const pullRequests = readPullRequestHistory(store.db, repository, branch) ?? [];
            const pr = pullRequests.find(entry => entry.number === number);

            if (!pr) throw conflict('This PR is not in the branch history');
            if (archived && !canArchivePullRequest(pr)) throw conflict('Only closed or merged PRs can be archived');

            setPullRequestArchive(store.db, repository, number, archived);

            const gitlab = this.#gitlabOf(repo);

            return {
                branch,
                repo,
                ...(gitlab && { provider: 'gitlab' as const }),
                access: (gitlab ? undefined : remoteAccess(repo)) ?? cached?.access ?? 'ready',
                pullRequests: withPullRequestArchives(store.db, repository, pullRequests),
                ...((cached === undefined || cached.stale) && { stale: true as const }),
            };
        });

        return { ...answer, pullRequests: await this.#withMovedPast(place.path, branch, answer.pullRequests) };
    }

    /** Keep the number of simultaneous branch history reads bounded, including their page reads. */
    #withHistorySlot<T>(view: GitBranchPullRequestView, read: () => Promise<T>): Promise<T> {
        return (view === 'badge' ? this.#badgeSlots : this.#historySlots).run(async () => {
            if (this.#stopper.signal.aborted) throw unavailable('The daemon is stopping');
            return await read();
        });
    }

    /** The branch, the commit and the repository `origin` names, of the place at `cwd`: what an answer is kept by. */
    async #target(cwd: string): Promise<{
        branch: string | undefined;
        commit: string | undefined;
        repo?: GitHubRepo;
        githubCom: boolean;
        address?: string;
    }> {
        const fast = await readHeadFast(cwd);
        const [branch, commit, address] = await Promise.all([
            fast?.kind === 'branch'
                ? Promise.resolve<string | undefined>(fast.branch)
                : fast?.kind === 'detached'
                  ? Promise.resolve<string | undefined>(undefined)
                  : gitAnswer(cwd, ['branch', '--show-current']),
            fast?.kind === 'detached'
                ? Promise.resolve<string | undefined>(fast.oid)
                : gitAnswer(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD']),
            gitAnswer(cwd, ['remote', 'get-url', 'origin']),
        ]);
        const repo = address === undefined ? undefined : parseRemote(address);

        return {
            branch,
            commit,
            ...(repo && { repo }),
            ...(address !== undefined && { address }),
            githubCom: address !== undefined && isGitHubComRemote(address),
        };
    }

    /** What GitHub says of the place's branch (`GET .../git/pull-request`): see `GitPullRequestInfo`. */
    async read(
        place: Place,
        includeComparison = false,
        destination?: string,
        destinationFresh = false,
        fresh = false
    ): Promise<GitPullRequestInfo> {
        const cwd = place.path;
        const generation = this.#modeGeneration;
        const answer = (cwd: string, info: GitPullRequestInfo, branch?: string) =>
            generation === this.#modeGeneration ? this.#answer(cwd, info, branch) : info;

        if (!(await workingTreeRoot(cwd))) return answer(cwd, { isRepository: false });

        const { branch, commit, repo, githubCom, address } = await this.#target(cwd);

        if (!repo) return answer(cwd, { isRepository: true, access: 'no_remote' });
        await this.#gitlab?.refreshFor(repo);
        const gitlab = this.#gitlabOf(repo);
        const remoteState = gitlab ? undefined : remoteAccess(repo);
        // The app pushes to origin explicitly. `get-url` applies insteadOf and pushInsteadOf, so compare those
        // effective addresses before a browser link or an enterprise push.
        const push = await gitRead(cwd, ['remote', 'get-url', '--push', '--all', 'origin']);
        const addresses = push?.ok && push.stdout.endsWith('\n') ? push.stdout.slice(0, -1).split('\n') : [];
        const same =
            addresses.length > 0 &&
            addresses.every(pushAddress => {
                const target = parseRemote(pushAddress);
                return target?.host === repo.host && target.owner === repo.owner && target.name === repo.name;
            });
        const browser = same && githubCom && addresses.every(isGitHubComRemote) ? { gitHubCreate: true as const } : {};
        if (gitlab) {
            const info = await this.#readGitLab(gitlab, cwd, repo, branch, commit, same, fresh);
            return withBranchInfo(
                answer(cwd, info, branch),
                place,
                branch,
                includeComparison,
                info.isRepository && info.access === 'ready'
                    ? (name, fresh) =>
                          this.#forgeBranches.read(repo, name, target => gitlab.forgeBranch(repo, target), fresh)
                    : undefined,
                destination,
                destinationFresh
            );
        }
        if (remoteState) {
            return answer(cwd, {
                isRepository: true,
                repo,
                access: remoteState,
                ...(remoteState === 'unsupported' &&
                    same &&
                    (gitSiteOf(repo.host) ? { siteCreate: true as const } : { gitLabCreate: true as const })),
            });
        }

        // A detached HEAD and a branch with no commit have no branch to look up: `gh` is not asked.
        if (branch === undefined || commit === undefined)
            return answer(cwd, { isRepository: true, access: 'ready', repo, ...browser });

        const access = await this.#accessTo(repo.host);

        if (access.kind !== 'ready') return answer(cwd, { isRepository: true, access: access.kind, repo, ...browser });

        const key = answerKey(repo, branch, commit);
        if (fresh) this.#answers.delete(key);

        const info = await cachedGitRead<GitPullRequestInfo>(this.#answers, key, async () => {
            const found = await this.#findSlots.run(() => this.#find(access.gh, repo, branch));

            // The login is no good any more, whatever was believed a moment ago: ask again next time.
            if (!found.signedIn) {
                this.#logins.delete(repo.host);

                return { value: { isRepository: true, access: 'not_signed_in', repo }, keepMs: 0 };
            }

            const pullRequest = await this.#choose(cwd, repo, branch, found);

            return {
                value: {
                    isRepository: true,
                    access: 'ready',
                    repo,
                    ...(found.defaultBranch && { defaultBranch: found.defaultBranch }),
                    ...(pullRequest && { pullRequest }),
                },
                keepMs: ANSWER_TTL_MS,
            };
        });

        // An enterprise host is only identified as GitHub after a successful gh read.
        // Require exact effective addresses: parsed repository identities discard SSH ports,
        // and different schemes, accounts or rewrites cannot be assumed equivalent here.
        const enterprise =
            repo.host !== 'github.com' &&
            info.isRepository &&
            info.access === 'ready' &&
            address !== undefined &&
            addresses.length > 0 &&
            addresses.every(pushAddress => pushAddress === address)
                ? { gitHubCreate: true as const }
                : {};
        return withBranchInfo(
            answer(cwd, { ...info, ...browser, ...enterprise }, branch),
            place,
            branch,
            includeComparison,
            info.isRepository && info.access === 'ready'
                ? (name, fresh) =>
                      this.#forgeBranches.read(
                          repo,
                          name,
                          target => this.#readForgeBranch(access.gh, repo, target),
                          fresh
                      )
                : undefined,
            destination,
            destinationFresh
        );
    }

    async #readForgeBranch(gh: string, repo: GitHubRepo, branch: string) {
        const path = `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/branches/${encodeURIComponent(branch)}`;
        const run = await this.#run(gh, ['api', '--hostname', repo.host, path], PROTECTION_TIMEOUT_MS, READ_MAX_CHARS);
        if (unanswered(run, 'GitHub')) return undefined;
        const status = run.code === 0 ? 200 : /HTTP 404\b/.test(run.stderr) ? 404 : undefined;
        const { value } = await gitHubBranchOf(branch, status, bodyOf(run.stdout), async () => {
            const rules = await this.#run(
                gh,
                ['api', '--hostname', repo.host, branchRulesPath(repo, branch)],
                PROTECTION_TIMEOUT_MS,
                READ_MAX_CHARS
            );
            return rules.code === 0 && !unanswered(rules, 'GitHub') ? JSON.parse(rules.stdout) : undefined;
        });
        return value;
    }

    /** The GitLab reader when the repository is on a GitLab host. */
    #gitlabOf(repo: GitHubRepo): GitLabMergeRequests | undefined {
        return this.#gitlab?.holds(repo) ? this.#gitlab : undefined;
    }

    /** What GitLab says of the branch: the merge request, read through `glab` with the same kept answers as a pull request. `gh` is never asked. */
    async #readGitLab(
        gitlab: GitLabMergeRequests,
        cwd: string,
        repo: GitHubRepo,
        branch: string | undefined,
        commit: string | undefined,
        same: boolean,
        fresh = false
    ): Promise<GitPullRequestInfo> {
        const base = {
            isRepository: true as const,
            repo,
            provider: 'gitlab' as const,
            ...(same && { gitLabCreate: true as const }),
        };

        // A detached HEAD and a branch with no commit have no branch to look up: `glab` is not asked.
        if (branch === undefined || commit === undefined) return { ...base, access: 'ready' };

        const access = await gitlab.access(repo);

        if (access !== 'ready') return { ...base, access };

        const key = answerKey(repo, branch, commit);
        if (fresh) this.#answers.delete(key);

        const info = await cachedGitRead<GitPullRequestInfo>(this.#answers, key, async () => {
            const found = await this.#findSlots.run(() => gitlab.find(repo, branch));

            if (!found.signedIn) return { value: { ...base, access: 'not_signed_in' as const }, keepMs: 0 };

            const pullRequest = await this.#choose(cwd, repo, branch, found);

            return {
                value: {
                    ...base,
                    access: 'ready' as const,
                    ...(found.defaultBranch && { defaultBranch: found.defaultBranch }),
                    ...(pullRequest && { pullRequest }),
                },
                keepMs: ANSWER_TTL_MS,
            };
        });

        // The push flag follows the addresses as they are now, not as they were when the answer was kept.
        if (!info.isRepository) return info;

        const { gitLabCreate: _kept, ...rest } = info;

        return { ...rest, ...(same && { gitLabCreate: true as const }) };
    }

    /** Remembers the base of the pull request in the answer for the place and its branch (and forgets it when there is none), and gives the answer back. */
    #answer(cwd: string, info: GitPullRequestInfo, branch?: string): GitPullRequestInfo {
        if (branch !== undefined && info.isRepository && info.pullRequest) {
            this.#hints.set(cwd, { branch, base: info.pullRequest.base }, HINT_TTL_MS);
        } else {
            this.#hints.delete(cwd);
        }

        return info;
    }

    /**
     * Whether `gh` is there and signed in for the host (`ready`, with where it is), as the pull request reads ask it, with the same kept answers. For the other services that reach
     * GitHub through the person's own `gh` (publishing a repository), which are not to find `gh` and ask for its login a second time.
     */
    access(host: string): Promise<Access> {
        return this.#accessTo(host);
    }

    /** Forgets that `gh` was signed in for the host: a read that found its login no good says so, and the next `access` asks again. */
    forgetLogin(host: string): void {
        this.#logins.delete(host);
    }

    /** Where `gh` is, as the pull request reads found it, whether or not it is signed in. Nothing when it is not on this machine. */
    findGh(): Promise<string | undefined> {
        return this.#locateGh();
    }

    /**
     * Forgets what was believed of `gh` and its login for the host, so the next `access` looks again: for after `gh` was installed or somebody signed in (the setup of GitHub in Settings ends
     * either), which a minute of kept answers must not hide.
     */
    forgetGh(host: string): void {
        this.#presence.delete('gh');
        this.#logins.delete(host);
    }

    /** `gh`, run with the daemon's environment and nothing more, away from any repository, until the daemon stops. */
    runGh(gh: string, args: string[], timeoutMs: number, maxChars?: number): Promise<RunResult> {
        return this.#run(gh, args, timeoutMs, maxChars);
    }

    /** `gh`, run with the daemon's environment and nothing more, away from any repository. */
    #run(gh: string, args: string[], timeoutMs: number, maxChars?: number, input?: string): Promise<RunResult> {
        const env = Object.fromEntries(
            Object.entries(this.#env()).filter((entry): entry is [string, string] => entry[1] !== undefined)
        );

        return runProgram(gh, args, {
            env,
            cwd: tmpdir(),
            timeoutMs,
            ...(maxChars !== undefined && { maxChars }),
            ...(input !== undefined && { input }),
            signal: this.#stopper.signal,
        });
    }

    /** Where a `gh` that runs is, nothing when there is none. A `gh` that was started and did not answer is `unavailable`. */
    #locateGh(): Promise<string | undefined> {
        return this.#presence.get('gh', async () => {
            const env = this.#env();
            const found = Bun.which('gh', { PATH: env.PATH ?? '' });
            const candidates = [...(found ? [found] : []), ...(this.#fallbackPaths ?? usualPaths(env))];

            for (const path of candidates) {
                if (!isFile(path)) continue;

                const run = await this.#run(path, ['--version'], VERSION_TIMEOUT_MS);

                // A `gh` that cannot be started is no `gh`; one that does not answer, or a daemon that is stopping, is no answer.
                if (run.timedOut || run.error === 'stopped') throw unanswered(run, 'gh');

                if (run.code === 0) return { value: path, keepMs: ACCESS_TTL_MS };
            }

            return { value: undefined, keepMs: ACCESS_MISS_TTL_MS };
        });
    }

    /**
     * Whether `gh` is signed in for the host, by the exit code of `gh auth status --hostname`: a token is never asked for, and what it prints is read only to tell a `gh` that
     * lacks `--active` and one account from another. The command fails when any account of the host has a bad token, so it is asked of the active account alone, the one `gh api` uses; a `gh` too old to
     * have the flag says so and is asked without it.
     */
    async #accessTo(host: string): Promise<Access> {
        const gh = await this.#locateGh();

        if (gh === undefined) return { kind: 'no_gh' };

        const account = await this.#logins.get(host, async () => {
            let run = await this.#run(gh, ['auth', 'status', '--hostname', host, '--active'], LOGIN_TIMEOUT_MS);

            if (run.code !== 0 && /unknown flag/i.test(run.stderr))
                run = await this.#run(gh, ['auth', 'status', '--hostname', host], LOGIN_TIMEOUT_MS);

            const failed = unanswered(run, 'gh');

            if (failed) throw failed;

            return run.code === 0
                ? { value: `gh:${Bun.hash(run.stdout + run.stderr).toString(36)}`, keepMs: ACCESS_TTL_MS }
                : { value: undefined, keepMs: ACCESS_MISS_TTL_MS };
        });

        return account !== undefined ? { kind: 'ready', gh, account } : { kind: 'not_signed_in' };
    }

    /**
     * One `gh api graphql` read of the branch's pull requests. A server that has not a field of `OPTIONAL_FIELDS` says so in its errors, and is asked again without it (the
     * names it lacks are kept for its host). Any failure but a login that is no good is `unavailable` with a short reason of our own, never an answer that says there is none.
     */
    async #find(gh: string, repo: GitHubRepo, branch: string): Promise<Found> {
        const omitted = this.#omitted.get(repo.host) ?? new Set<string>();

        this.#omitted.set(repo.host, omitted);

        for (let attempt = 0; attempt <= OPTIONAL_FIELDS.length; attempt++) {
            const args = [
                'api',
                'graphql',
                '--hostname',
                repo.host,
                '--method',
                'POST',
                '-f',
                `query=${queryOf(omitted)}`,
                '-f',
                `owner=${repo.owner}`,
                '-f',
                `name=${repo.name}`,
                '-f',
                `head=${branch}`,
            ];
            const run = await this.#run(gh, args, READ_TIMEOUT_MS, READ_MAX_CHARS);

            const failed = unanswered(run, 'GitHub');

            if (failed) throw failed;

            const body = bodyOf(run.stdout);
            const errors = Array.isArray(body?.errors) ? (body.errors as unknown[]) : [];
            const lacking = errors
                .map(missingField)
                .find((field): field is string => field !== undefined && !omitted.has(field));

            if (lacking !== undefined) {
                omitted.add(lacking);

                continue;
            }

            const repository = asObject(asObject(body?.data)?.repository);

            if (!repository) {
                const type = asString(asObject(errors[0])?.type);

                if (type === 'NOT_FOUND') throw unavailable(NOT_VISIBLE);

                if (type === 'RATE_LIMITED') throw unavailable(RATE_LIMIT);

                if (run.code === 0) throw unavailable(UNREADABLE);

                const failure = failureOf(run);

                if (!failure.signedIn) return { signedIn: false };

                throw unavailable(failure.message);
            }

            const pullRequests = asObject(repository.pullRequests)?.nodes;

            if (!Array.isArray(pullRequests)) throw unavailable(UNREADABLE);

            const defaultBranch = asString(asObject(repository.defaultBranchRef)?.name);

            return { signedIn: true, ...(defaultBranch && { defaultBranch }), pullRequests };
        }

        throw unavailable("Couldn't read the PR");
    }

    #findHistory(
        gh: string,
        repo: GitHubRepo,
        branch: string,
        view: GitBranchPullRequestView
    ): Promise<GitPullRequestSummary[] | undefined> {
        return readRecentBranchPullRequests(view, async (state, cursor) => {
            const args = [
                'api',
                'graphql',
                '--hostname',
                repo.host,
                '--method',
                'POST',
                '-f',
                `query=${githubHistoryQuery(state, view)}`,
                '-f',
                `owner=${repo.owner}`,
                '-f',
                `name=${repo.name}`,
                '-f',
                `head=${branch}`,
                ...(cursor === undefined ? [] : ['-f', `cursor=${cursor}`]),
            ];
            const run = await this.#run(gh, args, READ_TIMEOUT_MS, READ_MAX_CHARS);
            const failed = unanswered(run, 'GitHub');

            if (failed) throw failed;

            const body = bodyOf(run.stdout);
            const errors = Array.isArray(body?.errors) ? body.errors : [];
            const repository = asObject(asObject(body?.data)?.repository);

            if (errors.length > 0 || run.code !== 0 || !repository) {
                const type = asString(asObject(errors[0])?.type);
                if (type === 'NOT_FOUND') throw unavailable(NOT_VISIBLE);
                if (type === 'RATE_LIMITED') throw unavailable(RATE_LIMIT);

                if (run.code !== 0) {
                    const failure = failureOf(run);
                    if (!failure.signedIn) return undefined;
                    throw unavailable(failure.message);
                }

                throw unavailable(UNREADABLE);
            }

            return githubHistoryPage(repository, repo, branch);
        });
    }

    /** The pull request that is the branch's own, or nothing: the choice among those found, less one that HEAD has moved past. */
    async #choose(
        cwd: string,
        repo: GitHubRepo,
        branch: string,
        found: Extract<Found, { signedIn: true }>
    ): Promise<GitPullRequest | undefined> {
        const candidates = found.pullRequests.flatMap(node => {
            const pr = readPullRequest(node, repo.owner);

            return pr ? [pr] : [];
        });
        const chosen = choosePullRequest(candidates, {
            branch,
            ...(found.defaultBranch && { defaultBranch: found.defaultBranch }),
        });

        // A merged or closed pull request is about the work that was on the branch then: new commits since make it no pull request of what is checked out, and Create PR is offered again.
        if (!chosen || (chosen.state !== 'OPEN' && (await movedPast(cwd, chosen.headCommit)))) return undefined;

        return assemblePullRequest(chosen);
    }

    async #resolveTriage(place: Place | undefined, link: PullRequestAddress): Promise<GitHubRepo | undefined> {
        const holds = (candidate: GitHubRepo) => this.#gitlab?.holds(candidate) ?? false;
        const initial = await resolveTriageRepo(place, link, holds);
        if (initial && (initial.host === 'github.com' || this.#gitlab?.isRegistered(initial))) return initial;
        await this.#gitlab?.refreshFor(initial);
        return resolveTriageRepo(place, link, holds);
    }

    /** Reads mergeability and comments/review threads for background PR triage. */
    async readTriageDetails(
        place: Place | undefined,
        link: ChatPullRequestLink
    ): Promise<PullRequestTriageDetails | undefined> {
        const repo = await this.#resolveTriage(place, link);
        if (!repo) return undefined;

        const gitlab = this.#gitlabOf(repo);
        if (gitlab) {
            const access = await gitlab.access(repo);
            if (access !== 'ready') return undefined;
            const raw = await gitlab.triageDetail(repo, link.number);
            return raw ? parseGitLabMergeRequestTriage(raw.detail, raw.notes) : undefined;
        }

        const data = await this.#askByNumber(repo, link.number, GITHUB_TRIAGE_QUERY);
        const prNode = asObject(asObject(data?.repository)?.pullRequest);
        const viewerLogin = asString(asObject(data?.viewer)?.login);
        return parseGitHubPullRequestTriageNode(prNode, viewerLogin);
    }

    /** GitHub's API of a repository through `gh`, for its CI (`CiForges`). */
    async withActionsApi<T>(
        _place: Place | undefined,
        repo: GitHubRepo,
        run: (api: GitHubActionsApi) => Promise<T>
    ): Promise<T> {
        const access = await this.#accessTo(repo.host);

        if (access.kind === 'no_gh') throw unavailable('GitHub CLI (gh) is not on this computer');
        if (access.kind !== 'ready') throw unavailable(`GitHub CLI (gh) is not signed in to ${repo.host}`);

        const ask = async (args: string[], maxChars: number, input?: string) => {
            const result = await this.#run(
                access.gh,
                ['api', '--hostname', repo.host, ...args],
                READ_TIMEOUT_MS,
                maxChars,
                input
            );
            const failed = unanswered(result, 'GitHub');

            if (failed) throw failed;
            return result;
        };

        return run({
            authority: access.account,
            call: async (method, path, body) => {
                const result = await ask(
                    ['--method', method, path.slice(1), ...(body ? ['--input', '-'] : [])],
                    READ_MAX_CHARS,
                    body && JSON.stringify(body)
                );
                const status = result.code === 0 ? 200 : Number(/HTTP (\d{3})/.exec(result.stderr)?.[1] ?? 500);

                return {
                    status,
                    body: bodyOf(result.stdout),
                    rateLimited: result.code !== 0 && RATE_LIMITED.test(result.stderr),
                };
            },
            text: async path => {
                // A log has color codes, which `gh` prints only when told to; an older one prints them anyway and does not know the flag.
                let result = await ask([path.slice(1), '--allow-escape-sequences'], LOG_MAX_CHARS);

                if (result.code !== 0 && /unknown flag/i.test(result.stderr)) {
                    result = await ask([path.slice(1)], LOG_MAX_CHARS);
                }

                return result.code === 0 ? result.stdout : undefined;
            },
        });
    }

    async pullRequestRepo(place: Place | undefined, link: PullRequestAddress): Promise<GitHubRepo | undefined> {
        return this.#resolveTriage(place, link);
    }

    /** Until when a host that `glab` does not know is believed to be no GitLab: its CI is read every few seconds. */
    readonly #notGitLab = new Map<string, number>();

    /** What reads the CI of a repository on GitLab (`CiForges`). */
    async gitLabCi(repo: GitHubRepo): Promise<GitLabPipelines | undefined> {
        // A host that only `glab` knows is forgotten when the daemon restarts.
        if (!this.#gitlabOf(repo) && (this.#notGitLab.get(repo.host) ?? 0) < Date.now()) {
            await this.#gitlab?.refreshFor(repo);
            this.#notGitLab.set(repo.host, Date.now() + NOT_GITLAB_MS);
        }

        const gitlab = this.#gitlabOf(repo);
        if (!gitlab) return undefined;

        const access = await gitlab.access(repo);

        if (access === 'no_gh') throw unavailable('GitLab CLI (glab) is not on this computer');
        if (access !== 'ready') throw unavailable(`GitLab CLI (glab) is not signed in to ${repo.host}`);

        return gitlab.pipelines;
    }

    /** The title of a pull request by its number, or nothing when the site cannot be asked. */
    async readTitle(place: Place, link: PullRequestAddress): Promise<string | undefined> {
        const repo = await this.#resolveTriage(place, link);
        if (!repo) return undefined;

        const gitlab = this.#gitlabOf(repo);
        if (gitlab) return (await gitlab.access(repo)) === 'ready' ? gitlab.title(repo, link.number) : undefined;

        const data = await this.#askByNumber(repo, link.number, GITHUB_TITLE_QUERY);
        return asString(asObject(asObject(data?.repository)?.pullRequest)?.title);
    }

    /** One GraphQL read of a pull request by its number through `gh`: the answer's `data`, or nothing when `gh` is not there or not signed in. */
    async #askByNumber(repo: GitHubRepo, number: number, query: string): Promise<Json | undefined> {
        const access = await this.#accessTo(repo.host);
        if (access.kind !== 'ready') return undefined;

        const run = await this.#run(
            access.gh,
            [
                'api',
                'graphql',
                '--hostname',
                repo.host,
                '--method',
                'POST',
                '-f',
                `query=${query}`,
                '-f',
                `owner=${repo.owner}`,
                '-f',
                `name=${repo.name}`,
                '-F',
                `number=${number}`,
            ],
            READ_TIMEOUT_MS,
            READ_MAX_CHARS
        );
        const answered = unanswered(run, 'GitHub');
        if (answered) throw answered;

        if (run.code !== 0) {
            const failure = failureOf(run);
            if (!failure.signedIn) this.forgetLogin(repo.host);
            throw unavailable(failure.signedIn ? failure.message : 'GitHub CLI is not signed in');
        }
        return asObject(bodyOf(run.stdout)?.data);
    }
}
