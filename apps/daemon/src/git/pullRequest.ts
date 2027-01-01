import { tmpdir } from 'node:os';

import {
    canArchivePullRequest,
    readPullRequestHistory,
    repositoryKey,
    setPullRequestArchive,
    withPullRequestArchives,
    writePullRequestHistory,
} from '../db/pullRequests';
import { cachedGitRead, gitAnswer, gitLine, gitRead, gitReadSignal } from '../domain/git';
import { CommandError, conflict, invalid, unavailable } from '../errors';
import { accessProblemOf, GitHubApi, graphql, NO_ANSWER, NOT_VISIBLE, RATE_LIMIT, UNREADABLE } from '../github/api';
import { TtlCache } from '../lib/cache';
import { Slots } from '../lib/slots';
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
import type { GitHubTokens } from '../github/access';
import type { GitLabPipelines } from '../gitlab/pipelines';
import type { Store } from '../store';
import type { CiForges, GitHubActionsApi } from './ciRuns';
import type { PullRequests as NativePullRequests } from './nativePullRequest';

/** How long one answer about a branch is kept: windows that ask within it share it, and a check that finishes shows within it. */
const ANSWER_TTL_MS = 15_000;

/** How long whether a repository is granted is kept for a branch that is not read (a detached HEAD, no commit yet): a yes for a minute, a no for a few seconds. */
const ACCESS_TTL_MS = 60_000;
const ACCESS_MISS_TTL_MS = 5000;

/** How long the base branch of a place's pull request is offered to the git reads that do not ask GitHub (`PullRequests.baseHint`). */
const HINT_TTL_MS = 10 * 60_000;

/** How many answers, places and repositories are kept; the oldest go first. */
const MAX_KEPT = 200;

/** How many pull requests of one branch are read: a branch name that was used again and again has more, and the newest are what counts. */
const PULL_REQUESTS_READ = 20;

/** History reads are much cheaper than the current PR's check rollup; limit the concurrent branch reads across windows. */
const HISTORY_READ_CONCURRENCY = 4;
/** The pull request of a branch with its checks is read for every place a window shows: a few at a time, so a window with many places does not start a crowd of requests. */
const FIND_CONCURRENCY = 4;
const HISTORY_TTL_MS = 30_000;
/** How long the title of a pull request is kept: it rarely changes. One that could not be read is asked again sooner. */
const TITLE_TTL_MS = 5 * 60_000;
const TITLE_MISS_TTL_MS = 30_000;

/** The read of a branch's pull requests with their checks and the repository's default branch. The `$`-names are variables, so no value is part of the text. */
const QUERY = [
    'query($owner: String!, $name: String!, $head: String!) { repository(owner: $owner, name: $name) { defaultBranchRef { name }',
    `pullRequests(headRefName: $head, first: ${PULL_REQUESTS_READ}, orderBy: { field: CREATED_AT, direction: DESC }) { nodes {`,
    'number title state url isDraft baseRefName headRefName headRefOid updatedAt isCrossRepository headRepositoryOwner { login } commits(first: 1) { totalCount } reviewDecision mergeStateStatus mergeable',
    '} } } }',
].join(' ');

/** A GraphQL answer with no repository, in our words: GitHub does not show it, a rate limit, or something unreadable. */
function noRepository(errors: unknown[]): CommandError {
    const type = asString(asObject(errors[0])?.type);
    if (type === 'NOT_FOUND') return unavailable(NOT_VISIBLE);
    if (type === 'RATE_LIMITED') return unavailable(RATE_LIMIT);
    return unavailable(UNREADABLE);
}

/** The access of a repository that is not read: GitLab.com and nested paths as `remoteAccess` says, and any host but github.com (GitHub Enterprise included) `unsupported`. */
export function hostAccess(repo: GitHubRepo): 'unsupported' | 'unknown_host' | undefined {
    return remoteAccess(repo) ?? (repo.host === 'github.com' ? undefined : 'unsupported');
}

/** The access an answer says for a failure of the connection (no account, no grant); nothing for any other failure, which stays an error. */
function accessOfFailure(error: unknown): Extract<GitHubAccess, 'grant_required'> | undefined {
    const problem = accessProblemOf(error);
    if (problem === 'login_required') return 'grant_required';
    if (problem === 'grant_required') return 'grant_required';
    return undefined;
}

/** What a read of one branch's pull requests found. */
interface Found {
    defaultBranch?: string;
    pullRequests: unknown[];
}

export interface PullRequestsOptions {
    native?: NativePullRequests;
    useApp?: (place: Place) => Promise<boolean>;
    /** The GitHub App connection: the only credential pull requests are read with. */
    github: GitHubTokens;
    /** The HTTP client of the API: the global `fetch` unless a test gives one. */
    fetch?: typeof fetch;
    /** The clock, in milliseconds. */
    now?: () => number;
    /** How many answers (and as many places and repositories) are kept, the oldest going first: `MAX_KEPT`. */
    keep?: number;
}

/** What an answer about a branch is kept by: the repository, the branch and the commit the place is at (a new commit asks again). */
const answerKey = (repo: GitHubRepo, branch: string, commit: string): string =>
    `${repo.host}/${repo.owner}/${repo.name}#${branch}@${commit}`;

/** Simple ASCII branch names that are guaranteed valid per `git check-ref-format`, avoiding a subprocess on every history read. */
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
 * The pull request of a place's branch, read from GitHub's API with the GitHub App user token of the connected account, for a github.com repository granted to the app (each
 * read re-checks the grant). No `gh`, SSH key or other credential of the machine is used. Kept for a time, each asked for once at a time however many windows ask: the answer for
 * a branch (a few seconds, by repository, branch and the commit the place is at) and, for a branch that is not read, whether the repository is granted. The address of `origin`
 * is read to get the owner and the name, and goes no further.
 */
export class PullRequests implements CiForges {
    readonly #api: GitHubApi;
    readonly #github: GitHubTokens;
    readonly #access: TtlCache<GitHubAccess>;
    readonly #answers: TtlCache<GitPullRequestInfo>;
    readonly #forgeBranches: ForgeBranchReads;
    readonly #historyAnswers: TtlCache<GitBranchPullRequests>;
    readonly #titles: TtlCache<string | undefined>;
    readonly #historySlots = new Slots(HISTORY_READ_CONCURRENCY);
    readonly #badgeSlots = new Slots(HISTORY_READ_CONCURRENCY);
    readonly #findSlots = new Slots(FIND_CONCURRENCY);
    /** The base of the pull request last found for a place, and the branch it was found for. */
    readonly #hints: TtlCache<{ branch: string; base: string }>;
    readonly #stopper = new AbortController();

    constructor(private readonly options: PullRequestsOptions) {
        const { github, fetch, now = Date.now, keep = MAX_KEPT } = options;
        this.#github = github;
        this.#api = new GitHubApi({ tokens: github, ...(fetch && { fetch }) });
        this.#access = new TtlCache({ limit: keep, now });
        this.#answers = new TtlCache({ limit: keep, now });
        this.#forgeBranches = new ForgeBranchReads(now, keep);
        this.#historyAnswers = new TtlCache({ limit: keep, now });
        this.#titles = new TtlCache({ limit: keep, now });
        this.#hints = new TtlCache({ limit: keep, now });
    }

    /** Ends the requests that are going on, and refuses new ones. */
    stop(): void {
        this.options.native?.stop();
        this.#stopper.abort();
        this.#api.stop();
    }

    #modeGeneration = 0;

    clearModeCache(): void {
        this.#modeGeneration++;
        this.options.native?.clearModeCache();
        this.#access.clear();
        this.#answers.clear();
        this.#forgeBranches.clear();
        this.#historyAnswers.clear();
        this.#titles.clear();
        this.#hints.clear();
    }

    /**
     * The base branch of the pull request this place was last found to have (`main`), for the git reads that compare a place with its base (`BaseOptions.base`). It is what
     * `read` last found for the branch the place has checked out now: it asks git for that branch and never asks GitHub, so the routes of status and changes can pass it freely.
     * It is nothing for a place that has had no read, whose last read found no pull request, that has moved to another branch (or a detached HEAD) since, or when the read was a
     * while ago (`HINT_TTL_MS`).
     */
    async baseHint(place: Place): Promise<string | undefined> {
        const hint = this.#hints.peek(place.path);
        const native = this.options.native;
        if (!hint && !native?.hasBaseHint(place.path)) return undefined;
        if (native && !(await this.options.useApp!(place))) return native.baseHint(place);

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
        await this.options.native?.forget(place);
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

        return address === undefined ? undefined : parseRemote(address);
    }

    /** One recent history per repository and branch, with the archives shared by every checkout and chat. */
    async readHistory(
        store: Store,
        place: Place,
        branch: string,
        view: GitBranchPullRequestView = 'history'
    ): Promise<GitBranchPullRequests> {
        if (this.options.native && !(await this.options.useApp!(place)))
            return this.options.native.readHistory(store, place, branch, view);
        const repo = await this.#historyRepository(place, branch);

        if (!repo) return { branch, access: 'no_remote', pullRequests: [] };
        const remoteState = hostAccess(repo);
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
                            access,
                            pullRequests: readPullRequestHistory(store.db, repository, branch) ?? [],
                            stale: true as const,
                        },
                        keepMs: ACCESS_MISS_TTL_MS,
                    };
                };
                try {
                    const pullRequests = await this.#findHistory(repo, branch, view);

                    if (this.#stopper.signal.aborted) throw unavailable('The daemon is stopping');
                    if (view === 'history')
                        store.tx(() => writePullRequestHistory(store.db, repository, branch, pullRequests));

                    return {
                        value: { branch, repo, access: 'ready' as const, pullRequests },
                        keepMs: HISTORY_TTL_MS,
                    };
                } catch (error) {
                    if (!(error instanceof CommandError) || this.#stopper.signal.aborted) throw error;
                    return stale(accessOfFailure(error) ?? 'ready');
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
        if (this.options.native && !(await this.options.useApp!(place)))
            return this.options.native.archiveHistory(store, place, branch, number, archived, expectedRepo);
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

            return {
                branch,
                repo,
                access: hostAccess(repo) ?? cached?.access ?? 'ready',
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
        if (this.options.native && !(await this.options.useApp!(place)))
            return this.options.native.read(place, includeComparison, destination, destinationFresh, fresh);
        const cwd = place.path;
        const generation = this.#modeGeneration;
        const answer = (cwd: string, info: GitPullRequestInfo, branch?: string) =>
            generation === this.#modeGeneration ? this.#answer(cwd, info, branch) : info;

        if (!(await workingTreeRoot(cwd))) return answer(cwd, { isRepository: false });

        const { branch, commit, repo, githubCom } = await this.#target(cwd);

        if (!repo) return answer(cwd, { isRepository: true, access: 'no_remote' });
        const remoteState = hostAccess(repo);
        // The app pushes to origin explicitly. `get-url` applies insteadOf and pushInsteadOf, so compare those
        // effective addresses before a browser link.
        const push = await gitRead(cwd, ['remote', 'get-url', '--push', '--all', 'origin']);
        const addresses = push?.ok && push.stdout.endsWith('\n') ? push.stdout.slice(0, -1).split('\n') : [];
        const same =
            addresses.length > 0 &&
            addresses.every(pushAddress => {
                const target = parseRemote(pushAddress);
                return target?.host === repo.host && target.owner === repo.owner && target.name === repo.name;
            });
        const browser = same && githubCom && addresses.every(isGitHubComRemote) ? { gitHubCreate: true as const } : {};
        if (remoteState) {
            // GitLab.com is known; any other host, GitHub Enterprise included, is not read.
            return answer(cwd, {
                isRepository: true,
                repo,
                access: remoteState,
                ...(remoteState === 'unsupported' &&
                    repo.host === 'gitlab.com' &&
                    same && { gitLabCreate: true as const }),
            });
        }

        // A detached HEAD and a branch with no commit have no branch to look up: only whether the repository is granted is asked.
        if (branch === undefined || commit === undefined) {
            const access = await this.#accessOf(repo);
            return answer(cwd, { isRepository: true, access, repo, ...(access === 'ready' && browser) });
        }

        const key = answerKey(repo, branch, commit);
        if (fresh) this.#answers.delete(key);

        const info = await cachedGitRead<GitPullRequestInfo>(this.#answers, key, async () => {
            let found: Found;
            try {
                found = await this.#findSlots.run(() => this.#find(repo, branch));
            } catch (error) {
                const access = accessOfFailure(error);
                // No account or no grant is an answer, never kept: connecting or granting shows at the next read.
                if (access) return { value: { isRepository: true, access, repo }, keepMs: 0 };
                throw error;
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

        return withBranchInfo(
            answer(cwd, { ...info, ...(info.isRepository && info.access === 'ready' && browser) }, branch),
            place,
            branch,
            includeComparison,
            info.isRepository && info.access === 'ready'
                ? (name, fresh) =>
                      this.#forgeBranches.read(
                          repo,
                          name,
                          (branchName, _fresh, etag) => {
                              const signal = gitReadSignal();
                              const timeout = AbortSignal.timeout(PROTECTION_TIMEOUT_MS);
                              return this.#api.repository(
                                  repo.owner,
                                  repo.name,
                                  async call => {
                                      const path = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/branches/${encodeURIComponent(branchName)}`;
                                      const result = await call(
                                          'GET',
                                          path,
                                          undefined,
                                          etag ? { 'If-None-Match': etag } : undefined
                                      );
                                      if (result.status === 304) return { value: undefined, notModified: true };
                                      const { value, byRules } = await gitHubBranchOf(
                                          branchName,
                                          result.status,
                                          result.body,
                                          async () => {
                                              const rules = await call('GET', `/${branchRulesPath(repo, branchName)}`);
                                              return rules.status === 200 ? rules.body : undefined;
                                          }
                                      );
                                      return { value, ...(!byRules && result.etag && { etag: result.etag }) };
                                  },
                                  signal ? AbortSignal.any([signal, timeout]) : timeout
                              );
                          },
                          fresh
                      )
                : undefined,
            destination,
            destinationFresh
        );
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

    /** Whether the repository is granted, as an access, for a branch that is not read; kept a minute, a no a few seconds. */
    #accessOf(repo: GitHubRepo): Promise<GitHubAccess> {
        return this.#access.get(`${repo.owner}/${repo.name}`.toLowerCase(), async () => {
            if (this.#stopper.signal.aborted) throw unavailable('The daemon is stopping');
            const checked = await this.#github.checkRepository(repo.owner, repo.name);
            if (checked.state === 'unavailable') throw unavailable(NO_ANSWER);
            const access: GitHubAccess =
                checked.state === 'granted'
                    ? 'ready'
                    : checked.state === 'login_required'
                      ? 'grant_required'
                      : 'grant_required';
            return { value: access, keepMs: access === 'ready' ? ACCESS_TTL_MS : ACCESS_MISS_TTL_MS };
        });
    }

    /**
     * One GraphQL read of the branch's pull requests with the repository's token. A missing account or grant fails with `gitHubAccessError`; any other failure is `unavailable`
     * with a short reason of our own, never an answer that says there is none.
     */
    #find(repo: GitHubRepo, branch: string): Promise<Found> {
        return this.#api.repository(repo.owner, repo.name, async call => {
            const { data, errors } = await graphql(call, QUERY, { owner: repo.owner, name: repo.name, head: branch });
            const repository = asObject(data?.repository);

            if (!repository) throw noRepository(errors);

            const pullRequests = asObject(repository.pullRequests)?.nodes;

            if (!Array.isArray(pullRequests)) throw unavailable(UNREADABLE);

            const defaultBranch = asString(asObject(repository.defaultBranchRef)?.name);

            return { ...(defaultBranch && { defaultBranch }), pullRequests };
        });
    }

    #findHistory(repo: GitHubRepo, branch: string, view: GitBranchPullRequestView): Promise<GitPullRequestSummary[]> {
        return this.#api.repository(repo.owner, repo.name, async call => {
            const rows = await readRecentBranchPullRequests(view, async (state, cursor) => {
                const { data, errors } = await graphql(call, githubHistoryQuery(state, view), {
                    owner: repo.owner,
                    name: repo.name,
                    head: branch,
                    ...(cursor !== undefined && { cursor }),
                });
                const repository = asObject(data?.repository);
                if (errors.length > 0 || !repository) throw noRepository(errors);
                return githubHistoryPage(repository, repo, branch);
            });
            if (!rows) throw unavailable(UNREADABLE);
            return rows;
        });
    }

    /** The pull request that is the branch's own, or nothing: the choice among those found, less one that HEAD has moved past. */
    async #choose(cwd: string, repo: GitHubRepo, branch: string, found: Found): Promise<GitPullRequest | undefined> {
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

    /** The title of a pull request by its address, with the credential the repository is read with, or nothing when it cannot be told. */
    readTitle(place: Place, link: PullRequestAddress): Promise<string | undefined> {
        return this.#titles.get(link.url, async () => {
            const title = await this.#findTitle(place, link).catch(() => undefined);
            return { value: title, keepMs: title ? TITLE_TTL_MS : TITLE_MISS_TTL_MS };
        });
    }

    async #findTitle(place: Place, link: PullRequestAddress): Promise<string | undefined> {
        if (this.options.native && !(await this.options.useApp!(place)))
            return this.options.native.readTitle(place, link);

        const repo = await resolveTriageRepo(place, link);
        if (!repo || hostAccess(repo)) return undefined;

        return this.#api.repository(repo.owner, repo.name, async call => {
            const { data } = await graphql(call, GITHUB_TITLE_QUERY, {
                owner: repo.owner,
                name: repo.name,
                number: link.number,
            });
            return asString(asObject(asObject(data?.repository)?.pullRequest)?.title);
        });
    }

    /** Whether the repository is read through the person's own `gh` or `glab` and not with the GitHub App. */
    async #isNative(place: Place | undefined, repo: GitHubRepo | undefined, gitlab: boolean): Promise<boolean> {
        const forced = gitlab || (repo !== undefined && hostAccess(repo) !== undefined);

        return this.options.native !== undefined && (forced || !place || !(await this.options.useApp!(place)));
    }

    /** GitHub's API of a repository with the credential it is read with, for its CI (`CiForges`). */
    async withActionsApi<T>(
        place: Place | undefined,
        repo: GitHubRepo,
        run: (api: GitHubActionsApi) => Promise<T>
    ): Promise<T> {
        if (await this.#isNative(place, repo, false)) return this.options.native!.withActionsApi(place, repo, run);
        if (hostAccess(repo)) throw unavailable(`Clowdy can't read CI on ${repo.host}`);

        return this.#api.repository(repo.owner, repo.name, (call, authority) =>
            run({ authority: `app:${authority}`, call, text: path => this.#api.file(repo.owner, repo.name, path) })
        );
    }

    async pullRequestRepo(place: Place | undefined, link: PullRequestAddress): Promise<GitHubRepo | undefined> {
        const repo = await resolveTriageRepo(place, link);

        if (await this.#isNative(place, repo, link.provider === 'gitlab')) {
            return this.options.native!.pullRequestRepo(place, link);
        }

        return repo && !hostAccess(repo) ? repo : undefined;
    }

    async gitLabCi(repo: GitHubRepo): Promise<GitLabPipelines | undefined> {
        return this.options.native?.gitLabCi(repo);
    }

    async readTriageDetails(
        place: Place | undefined,
        link: ChatPullRequestLink
    ): Promise<PullRequestTriageDetails | undefined> {
        const repo = await resolveTriageRepo(place, link);
        if (await this.#isNative(place, repo, link.provider === 'gitlab')) {
            return this.options.native!.readTriageDetails(place, link);
        }

        if (!repo || hostAccess(repo)) return undefined;

        return this.#api.repository(repo.owner, repo.name, async call => {
            const { data, errors } = await graphql(call, GITHUB_TRIAGE_QUERY, {
                owner: repo.owner,
                name: repo.name,
                number: link.number,
            });
            const repository = asObject(data?.repository);
            if (!repository) throw noRepository(errors);
            const viewerLogin = asString(asObject(data?.viewer)?.login);
            return parseGitHubPullRequestTriageNode(asObject(repository.pullRequest), viewerLogin);
        });
    }
}
