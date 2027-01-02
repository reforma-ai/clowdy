import { isCiFinished, MAX_GIT_CHECKS } from '@clowdy/protocol';

import { unavailable } from '../errors';
import { failureMessage, graphql, okBody } from '../github/api';
import { CiWorkflows, graphOf, labelOf, patternOf, repoPath, workflowFileOf, workflowJobs } from './ciWorkflows';
import { asObject, asString } from './pullRequestRollup';

import type {
    CiJob,
    CiRun,
    CiState,
    CiStep,
    CiWorkflowRun,
    GitCheckState,
    GitChecks,
    GitHubRepo,
} from '@clowdy/protocol';
import type { Place } from '../domain/places';
import type { GitHubResponse } from '../github/api';
import type { GitLabPipelines } from '../gitlab/pipelines';
import type { FoundDefinitions, WorkflowDefinition } from './ciWorkflows';
import type { PullRequestAddress } from './pullRequestTriage';

/** GitHub's API of one repository, with the credential that the repository is read with: the person's own `gh` or the GitHub App. */
export interface GitHubActionsApi {
    /** Tells the credential from others: what one can't see another may. Never the credential itself. */
    authority: string;
    call: (method: 'GET' | 'POST', path: string, body?: Record<string, unknown>) => Promise<GitHubResponse>;
    /** What a path that answers with a file holds, or nothing when there is none yet. */
    text: (path: string) => Promise<string | undefined>;
}

/** The part of the pull request readers that this needs: they know which credential a repository is read with. */
export interface CiForges {
    /** Fails when the repository's host cannot be asked. */
    withActionsApi<T>(
        place: Place | undefined,
        repo: GitHubRepo,
        run: (api: GitHubActionsApi) => Promise<T>
    ): Promise<T>;
    /** The repository an address names, or nothing when its host is not one the space works with. */
    pullRequestRepo(place: Place | undefined, link: PullRequestAddress): Promise<GitHubRepo | undefined>;
    /** What reads the CI of a repository on GitLab, or nothing when it is not there. Fails when that host cannot be asked. */
    gitLabCi(repo: GitHubRepo): Promise<GitLabPipelines | undefined>;
}

/** A job of a workflow file, for the jobs GitHub does not list until they can start. */
export interface PlannedJob {
    /** What the job is called when it runs; an expression in it matches anything. */
    pattern: string;
    label: string;
    needs: string[];
    key: string;
}

/** CI as it was read, with what the next read and a re-run need to know. */
export interface CiSnapshot {
    title: string;
    url: string;
    state: CiState;
    /** 0 when it is not known. */
    startedAt: number;
    finishedAt?: number;
    jobs: CiJob[];
    commit?: string;
    attempt?: number;
    /** The GitHub Actions runs it consists of, or the GitLab pipeline. */
    runIds: number[];
    /** Those of them that have a failed job. */
    failedRunIds: number[];
    /** The workflow runs of GitHub Actions among them. A check of another service is in none. */
    workflows?: CiWorkflowRun[];
    /** The definitions of those runs by their IDs, which the next reading does not ask for again. */
    definitions?: Record<string, WorkflowDefinition>;
    /** Some of the definitions couldn't be read yet: another reading may bring them. */
    graphPending?: true;
    plan?: PlannedJob[];
    /** The pull requests of the repository that the run is for. */
    pullRequests?: number[];
    /** The pull request is merged or closed: the checks it had no longer matter to the chat. */
    closed?: boolean;
    /** When it was merged, 0 when that is not known. A closed one without it was not. */
    mergedAt?: number;
    /** The jobs are those that the merge of the pull request started: of which commit, when it was merged (0 when it is not known) and into which branch. `commit` stays the last one of the pull request. */
    merge?: { commit: string; at: number; branch?: string };
    /** It was merged a moment ago or the runs of the merge just ended: others may still start. */
    settling?: true;
    /** The branch whose push started the runs. `commit` is the one that was pushed. */
    push?: { branch: string };
    /** The jobs that a GitLab pipeline stopped at because somebody has to start them. */
    byHand?: string[];
    /** The commit has more checks than were read. */
    truncated?: true;
    /** There are no checks yet, and they are on their way: the commit was pushed a moment ago. */
    expected?: true;
}

/** Whether there is anything to show or to wait for: CI that failed before it made a job is there too. */
export const hasNoChecks = ({ jobs, state }: Pick<CiSnapshot, 'jobs' | 'state'>): boolean =>
    jobs.length === 0 && !isCiFinished(state);

/** A workflow run that has not ended. */
export interface ActiveRun {
    id: number;
    /** 0 when it is not known. */
    createdAt: number;
    commit?: string;
}

/** How long after a merge its first runs are expected, and how long after they end others that wait for them. */
const MERGE_SETTLES_MS = 10 * 60_000;
const NEXT_RUN_MS = 2 * 60_000;

/** Whether runs of a merge may still start. */
export const isSettling = (mergedAt: number | undefined, finishedAt: number | undefined, now: number): boolean =>
    now - (mergedAt ?? 0) < MERGE_SETTLES_MS || now - (finishedAt ?? 0) < NEXT_RUN_MS;

const MAX_STEPS = 50;
/** Logs read in one go: the rest follows with the next read. */
const MAX_LOGS = 5;
export const MAX_EXCERPT_LINES = 8;
const MAX_EXCERPT_CHARS = 300;
const MAX_LINE_READ = 2000;

const CHECKS_FRAGMENT = [
    `fragment checks on Commit { statusCheckRollup { state contexts(first: ${MAX_GIT_CHECKS}) { pageInfo { hasNextPage } nodes {`,
    '__typename',
    '... on CheckRun { databaseId name status conclusion startedAt completedAt detailsUrl',
    'checkSuite { createdAt status conclusion branch { name }',
    'workflowRun { databaseId url event workflow { databaseId name } } }',
    `steps(first: ${MAX_STEPS}) { nodes { name status conclusion startedAt completedAt } } }`,
    '... on StatusContext { context state targetUrl createdAt }',
    '} } } }',
].join(' ');

export const GITHUB_CHECKS_QUERY = [
    'query($owner: String!, $name: String!, $number: Int!) {',
    'repository(owner: $owner, name: $name) { pullRequest(number: $number) {',
    'number title url state headRefOid baseRefName mergedAt',
    'commits(last: 1) { nodes { commit { oid ...checks } } }',
    'mergeCommit { oid ...checks }',
    '} } }',
    CHECKS_FRAGMENT,
].join(' ');

const GITHUB_COMMIT_QUERY = [
    'query($owner: String!, $name: String!, $commit: GitObjectID!) {',
    'repository(owner: $owner, name: $name) { object(oid: $commit) { ... on Commit { oid url ...checks } } }',
    '}',
    CHECKS_FRAGMENT,
].join(' ');

export const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

export function timeOf(value: unknown): number | undefined {
    const at = typeof value === 'string' ? Date.parse(value) : Number.NaN;

    // GitHub writes the year 1 for a time that is not known.
    return at > 0 ? at : undefined;
}

const FAILED = new Set(['failure', 'timed_out', 'action_required', 'startup_failure', 'error']);
const CANCELLED = new Set(['cancelled', 'stale']);

/** The state of a run, a job or a step by GitHub's status and conclusion, in the lower case of its REST API or the upper case of GraphQL. */
export function ciStateOf(status: unknown, conclusion: unknown): CiState {
    const at = asString(status)?.toLowerCase();

    if (at !== 'completed') return at === 'in_progress' ? 'running' : 'waiting';

    const ended = asString(conclusion)?.toLowerCase();

    // How it ended is still to come.
    if (ended === undefined) return 'waiting';
    if (FAILED.has(ended)) return 'failed';
    if (CANCELLED.has(ended)) return 'cancelled';
    return ended === 'skipped' ? 'skipped' : 'passed';
}

/** Where a set of jobs stands as a whole. */
export function overallState(jobs: readonly Pick<CiJob, 'state'>[]): CiState {
    const has = (state: CiState) => jobs.some(job => job.state === state);

    if (jobs.some(job => !isCiFinished(job.state))) {
        return has('running') || jobs.some(job => isCiFinished(job.state)) ? 'running' : 'waiting';
    }

    return has('failed') ? 'failed' : has('cancelled') ? 'cancelled' : 'passed';
}

/** What a finished snapshot says, to tell one result from the next. A re-run gives its jobs new IDs. */
export function resultOf(snapshot: CiSnapshot): string | undefined {
    if (!isCiFinished(snapshot.state)) return undefined;

    const failed = snapshot.jobs.filter(job => job.state === 'failed' || job.state === 'cancelled').map(job => job.id);

    // Once somebody starts the job that a pipeline stopped at, its end is another result.
    const byHand = snapshot.byHand ? ['by hand', ...snapshot.byHand] : [];

    return [
        // A branch that was moved forward has one commit before and after the merge.
        snapshot.merge ? `merge ${snapshot.merge.commit}` : (snapshot.commit ?? ''),
        snapshot.attempt ?? '',
        snapshot.state,
        ...failed.sort(),
        ...byHand,
    ].join(':');
}

/** A finished snapshot whose failed jobs were just started again: they wait, until a read brings what became of them. */
export function restarted(snapshot: CiSnapshot, at: number): CiSnapshot {
    const { finishedAt: _, ...rest } = snapshot;
    const jobs = rest.jobs.map(job =>
        job.state === 'failed' || job.state === 'cancelled'
            ? {
                  id: job.id,
                  name: job.name,
                  state: 'waiting' as const,
                  steps: [],
                  ...(job.url && { url: job.url }),
              }
            : job
    );
    const again = new Set(jobs.filter((job, index) => job !== rest.jobs[index]).map(({ id }) => id));
    const workflows = rest.workflows?.map(run =>
        rest.failedRunIds.includes(Number(run.id)) || run.jobIds.some(id => again.has(id))
            ? { ...run, state: 'running' as const }
            : run
    );

    return {
        ...rest,
        state: 'running',
        jobs,
        failedRunIds: [],
        startedAt: at,
        ...(workflows && { workflows }),
    };
}

/** A snapshot without what the workflow files say of its runs, which may come later than the rest and is no news of CI. */
export function withoutGraphs(snapshot: CiSnapshot): CiSnapshot {
    const { workflows: _, definitions: __, graphPending: ___, ...rest } = snapshot;

    return rest;
}

/** What a client shows of a snapshot. */
export const ciRunOf = (snapshot: CiSnapshot): CiRun => ({
    url: snapshot.url,
    title: snapshot.title,
    state: snapshot.state,
    startedAt: snapshot.startedAt,
    ...(snapshot.finishedAt !== undefined && { finishedAt: snapshot.finishedAt }),
    jobs: snapshot.jobs,
    ...(snapshot.workflows && { workflows: snapshot.workflows }),
    ...(isCiFinished(snapshot.state) && snapshot.failedRunIds.length > 0 && { canRerun: true }),
    ...(snapshot.merge && { afterMerge: true }),
    ...(snapshot.merge?.branch && { mergedInto: snapshot.merge.branch }),
    ...(snapshot.push && { afterPush: snapshot.push.branch }),
    ...(snapshot.settling && { settling: true }),
});

/** The checks of a pull request as counts. Everything that counts them does it here, so no two places can differ. */
export function checksOf({
    jobs,
    state,
    truncated,
    expected,
}: Pick<CiSnapshot, 'jobs' | 'state' | 'truncated' | 'expected'>): GitChecks {
    const counts = { passing: 0, failing: 0, pending: 0, skipped: 0 };

    for (const job of jobs) counts[CHECK_OF[job.state]]++;

    const waiting = jobs.filter(job => job.state === 'waiting').length;

    const total: GitChecks['state'] =
        hasNoChecks({ jobs, state }) && !expected
            ? 'none'
            : counts.failing > 0 || CHECK_OF[state] === 'failing'
              ? 'failing'
              : counts.pending > 0 || CHECK_OF[state] === 'pending'
                ? 'pending'
                : 'passing';

    return { state: total, ...counts, ...(waiting > 0 && { waiting }), ...(truncated && { truncated }) };
}

const CHECK_OF = {
    passed: 'passing',
    failed: 'failing',
    cancelled: 'failing',
    skipped: 'skipped',
    running: 'pending',
    waiting: 'pending',
} as const satisfies Record<CiState, GitCheckState>;

/** A job or a step with the times that mean something: one that waits has not started, one that was skipped took no time. */
export function timed(name: string, state: CiState, started: unknown, completed: unknown): CiStep {
    const startedAt = state === 'waiting' || state === 'skipped' ? undefined : timeOf(started);
    const finishedAt = startedAt !== undefined && isCiFinished(state) ? timeOf(completed) : undefined;

    return {
        name,
        state,
        ...(startedAt !== undefined && { startedAt }),
        ...(finishedAt !== undefined && { finishedAt }),
    };
}

function stepsOf(raw: unknown): CiStep[] {
    return asArray(raw)
        .slice(0, MAX_STEPS)
        .flatMap(item => {
            const step = asObject(item);
            // `Run actions/checkout@<commit>`: the pinned commit tells a reader nothing.
            const name = asString(step?.name)?.replace(/@[0-9a-f]{40}\b/g, '');

            return step && name
                ? [
                      timed(
                          name,
                          ciStateOf(step.status, step.conclusion),
                          step.started_at ?? step.startedAt,
                          step.completed_at ?? step.completedAt
                      ),
                  ]
                : [];
        });
}

export const latest = (jobs: readonly CiJob[]): number | undefined => {
    const ends = jobs.flatMap(job => job.finishedAt ?? []);

    return ends.length > 0 ? Math.max(...ends) : undefined;
};

/** Only an address a browser may open: what a check says of itself is not trusted. */
export const webUrl = (value: unknown): string | undefined => {
    const url = asString(value);

    return url && /^https?:\/\//i.test(url) ? url : undefined;
};

// ---------------------------------------------------------------------------------------------------------------------
// The jobs a workflow file plans
// ---------------------------------------------------------------------------------------------------------------------

/** The jobs of a workflow file, or nothing when it cannot be read. */
export const plannedJobs = (source: string): PlannedJob[] => plannedOf(workflowJobs(source));

const plannedOf = (jobs: WorkflowDefinition['jobs']): PlannedJob[] =>
    jobs.map(job => ({ key: job.key, pattern: patternOf(job.name), label: labelOf(job), needs: job.needs }));

/**
 * The jobs of a run that goes on, with those GitHub does not list yet: a job appears there only when the jobs it needs have ended. A matrix adds its values in brackets to a job's name,
 * a reusable workflow its own jobs after a slash.
 */
export function withPlannedJobs(jobs: readonly CiJob[], plan: readonly PlannedJob[]): CiJob[] {
    const listed = new Map(
        plan.map(planned => {
            const name = new RegExp(`^${planned.pattern}(?: \\(.*\\)| / .*)?$`);

            return [planned.key, jobs.filter(job => name.test(job.name))] as const;
        })
    );
    const labels = new Map(plan.map(planned => [planned.key, planned.label]));

    return [
        ...jobs,
        ...plan
            .filter(planned => listed.get(planned.key)?.length === 0)
            .map(planned => {
                const unfinished = planned.needs.filter(key => {
                    const needed = listed.get(key) ?? [];

                    return needed.length === 0 || needed.some(job => !isCiFinished(job.state));
                });
                const waitsFor = [...new Set(unfinished.map(key => labels.get(key) ?? key))];

                return {
                    id: `planned:${planned.key}`,
                    name: planned.label,
                    state: 'waiting' as const,
                    steps: [],
                    ...(waitsFor.length > 0 && { waitsFor }),
                };
            }),
    ];
}

// ---------------------------------------------------------------------------------------------------------------------
// Logs
// ---------------------------------------------------------------------------------------------------------------------

// biome-ignore lint/suspicious/noControlCharactersInRegex: the color codes of a log start with the escape character
export const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
const LOG_TIME = /^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/;
const TELLING =
    /\b(?:errors?|fail(?:ed|ures?|s)?|fatal|panic(?:ked)?|exception|assert\w*|expected|received|cannot|not found|denied|undefined)\b|[A-Za-z]+Error\b|[✗✖×✕]/i;
/** How test runners name a test that failed, the surest first: what stands before the first one is the noise of the tests that passed. */
const FAILED_TEST = [/^\s*(?:FAIL\b|--- FAIL|not ok\b|FAILED\b|❌|⎯+ (?:Failed|Unhandled))/, /^\s*[✗✖×✕✘] /];
/** A count of nothing, a package manager's word on its script, and what GitHub adds after every failed step: neither says why. */
const EMPTY_WORDS =
    /\b0 (?:errors?|fail(?:ed|ures?|s)?)\b|^Process completed with exit code \d+\.?$|\bELIFECYCLE\b|DeprecationWarning|^\s*(?:at |✓)/i;

/** The lines of a job's log that say why it failed: those of the step that failed that name an error, else its last ones. */
export function failureExcerpt(log: string): string[] {
    const lines = log.split('\n').map(line => line.replace(LOG_TIME, '').replace(ANSI, '').trimEnd());
    // Tools mark errors of their own the same way, before the step ends.
    const ended = lines.findIndex(line => line.startsWith('##[error]Process completed'));
    const failedAt = ended === -1 ? lines.findIndex(line => line.startsWith('##[error]')) : ended;
    const end = failedAt === -1 ? lines.length : failedAt + 1;
    let start = end - 1;

    // The log of a step starts with a group that holds its command and settings.
    while (start > 0 && !lines[start]!.startsWith('##[endgroup]')) start--;

    const own = lines
        .slice(start, end)
        .map(line => line.replace(/^##\[error\]/, ''))
        .filter(line => !line.startsWith('##['));

    return tellingLines(own);
}

/** The lines of what a failed script printed that name an error, else its last ones. */
export function tellingLines(printed: readonly string[]): string[] {
    const own = printed
        // The patterns take long over a line without spaces, such as a file in base64.
        .map(line => line.replace(ANSI, '').slice(0, MAX_LINE_READ).trimEnd())
        .filter(line => line.trim() !== '' && !EMPTY_WORDS.test(line.trim()));
    const firstTest = FAILED_TEST.map(named => own.findIndex(line => named.test(line))).find(index => index !== -1);
    const telling = own.slice(firstTest ?? 0).filter(line => TELLING.test(line));
    const chosen = telling.length > 0 ? telling.slice(0, MAX_EXCERPT_LINES) : own.slice(-MAX_EXCERPT_LINES);

    return chosen.map(line => (line.length > MAX_EXCERPT_CHARS ? `${line.slice(0, MAX_EXCERPT_CHARS - 1)}…` : line));
}

// ---------------------------------------------------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------------------------------------------------

/** A workflow run by GitHub's REST answers for the run and its jobs. */
export function parseWorkflowRun(rawRun: unknown, rawJobs: unknown): CiSnapshot | undefined {
    const run = asObject(rawRun);
    const id = run?.id;
    const url = webUrl(run?.html_url);

    if (!run || typeof id !== 'number' || !url) return undefined;

    const jobs = asArray(asObject(rawJobs)?.jobs).flatMap((item): CiJob[] => {
        const job = asObject(item);
        const name = asString(job?.name);

        if (!job || !name || typeof job.id !== 'number') return [];

        const jobUrl = webUrl(job.html_url);

        return [
            {
                id: String(job.id),
                ...timed(name, ciStateOf(job.status, job.conclusion), job.started_at, job.completed_at),
                ...(jobUrl && { url: jobUrl }),
                steps: stepsOf(job.steps),
            },
        ];
    });
    const own = ciStateOf(run.status, run.conclusion);
    // GitHub calls a run whose later jobs wait `queued` again between two jobs.
    const state = isCiFinished(own) ? (own === 'skipped' ? 'passed' : own) : overallOfUnfinished(own, jobs);
    const finishedAt = isCiFinished(state) ? (latest(jobs) ?? timeOf(run.updated_at)) : undefined;
    const title = asString(run.name) ?? asString(run.display_title) ?? 'CI';

    return {
        title,
        url,
        state,
        startedAt: timeOf(run.run_started_at) ?? timeOf(run.created_at) ?? 0,
        ...(finishedAt !== undefined && { finishedAt }),
        jobs,
        ...(asString(run.head_sha) && { commit: asString(run.head_sha) }),
        attempt: typeof run.run_attempt === 'number' ? run.run_attempt : 1,
        runIds: [id],
        failedRunIds: state === 'failed' || state === 'cancelled' ? [id] : [],
        workflows: [{ id: String(id), name: title, state, url, jobIds: jobs.map(job => job.id) }],
        pullRequests: asArray(run.pull_requests).flatMap(item => {
            const number = asObject(item)?.number;

            return typeof number === 'number' ? [number] : [];
        }),
    };
}

const overallOfUnfinished = (own: CiState, jobs: readonly CiJob[]): CiState =>
    own === 'running' || jobs.some(job => job.state !== 'waiting') ? 'running' : 'waiting';

/**
 * The events whose workflows a merge or a push may start, itself or through the runs it started. Those of others, such as a clock or a comment, run on the last commit of the branch and have
 * nothing to do with it, and those of a merge queue ran before it.
 */
const EVENTS_OF_MERGE = new Set([
    'push',
    'workflow_run',
    'workflow_dispatch',
    'check_run',
    'check_suite',
    'status',
    'deployment',
    'deployment_status',
    'dynamic',
]);

/**
 * The checks of a pull request's last commit: no jobs while it has none. Once it is merged and its merge has checks, those. Nothing when the answer is of no pull request.
 */
export function parsePullRequestChecks(
    node: unknown,
    now = Date.now(),
    definitions?: Record<string, WorkflowDefinition>
): CiSnapshot | undefined {
    const pr = asObject(node);
    const url = webUrl(pr?.url);

    if (!pr || !url || typeof pr.number !== 'number') return undefined;

    const own = asObject(asObject(asArray(asObject(pr.commits)?.nodes)[0])?.commit);
    const merge = pr.state === 'MERGED' ? asObject(pr.mergeCommit) : undefined;
    const mergeCommit = asString(merge?.oid);
    const mergedAt = timeOf(pr.mergedAt);
    const base = asString(pr.baseRefName);
    // A branch that was moved forward has one commit for both, and nothing tells their checks apart.
    const ofMerge =
        mergeCommit && mergeCommit !== pr.headRefOid
            ? checksOfCommit(merge, event => event === undefined || EVENTS_OF_MERGE.has(event), definitions)
            : undefined;
    const afterMerge = ofMerge !== undefined && ofMerge.jobs.length > 0;
    const { names: _, ...checks } = afterMerge ? ofMerge : checksOfCommit(own, undefined, definitions);
    const settling = pr.state === 'MERGED' && isSettling(mergedAt, ofMerge?.finishedAt, now);

    return {
        title: `#${pr.number} ${asString(pr.title) ?? ''}`.trim(),
        url,
        ...checks,
        ...(asString(pr.headRefOid) && { commit: asString(pr.headRefOid) }),
        ...(pr.state !== 'OPEN' && { closed: true }),
        ...(pr.state === 'MERGED' && { mergedAt: mergedAt ?? 0 }),
        ...(afterMerge &&
            mergeCommit && { merge: { commit: mergeCommit, at: mergedAt ?? 0, ...(base && { branch: base }) } }),
        ...(settling && { settling }),
    };
}

/** What GitHub's clock and this one may differ by. */
const PUSH_CLOCK_MS = 60_000;

/**
 * The runs that the push of a commit to a branch at `at` started: no jobs while it has none. A commit that was in another branch before has its earlier runs still, which are not of this
 * push. Nothing when the answer is of no commit.
 */
export function parsePushChecks(
    node: unknown,
    { branch, at }: { branch: string; at: number },
    definitions?: Record<string, WorkflowDefinition>
): CiSnapshot | undefined {
    const commit = asObject(node);
    const oid = asString(commit?.oid);
    const url = webUrl(commit?.url);

    if (!commit || !oid || !url) return undefined;

    const isOfPush = (event: string | undefined, check: Record<string, unknown>) => {
        const suite = asObject(check.checkSuite);
        const of = asString(asObject(suite?.branch)?.name);
        const isOfBranch =
            of === undefined ? (timeOf(suite?.createdAt ?? check.createdAt) ?? 0) >= at - PUSH_CLOCK_MS : of === branch;

        return isOfBranch && (event === undefined || EVENTS_OF_MERGE.has(event));
    };
    const { names, ...checks } = checksOfCommit(commit, isOfPush, definitions);
    const [runId, ...others] = checks.runIds;

    return {
        // What GitHub lists them under. A check of another service has a name of its own only.
        title: namesOf(names.length > 0 ? names : checks.jobs.map(job => job.name)),
        url:
            runId !== undefined && others.length === 0
                ? url.replace(/\/commit\/[0-9a-f]+$/, `/actions/runs/${runId}`)
                : `${url}/checks`,
        ...checks,
        commit: oid,
        push: { branch },
    };
}

const MAX_NAMES = 4;

/** The names of what runs, for the title of all of it. */
export const namesOf = (names: readonly string[]): string => {
    const all = [...new Set(names)];
    const more = all.length - MAX_NAMES;

    return all.length === 0 ? 'CI' : `${all.slice(0, MAX_NAMES).join(', ')}${more > 0 ? ` +${more}` : ''}`;
};

type CommitChecks = Pick<
    CiSnapshot,
    | 'state'
    | 'startedAt'
    | 'finishedAt'
    | 'jobs'
    | 'runIds'
    | 'failedRunIds'
    | 'workflows'
    | 'definitions'
    | 'truncated'
> & {
    /** What the workflows are called. */
    names: string[];
};

interface FoundCheck {
    job: CiJob;
    at: number;
    workflow?: string;
    event?: string;
    runId?: number;
    /** The run as GitHub gives it, and the suite that has its state. */
    run?: Record<string, unknown>;
    suite?: Record<string, unknown>;
}

/** The workflow runs that checks are of, each with the checks that GitHub says are its own. */
function workflowRunsOf(
    checks: readonly FoundCheck[],
    replaced: ReadonlySet<number>,
    definitions: Record<string, WorkflowDefinition>
): CiWorkflowRun[] {
    const runs = new Map<number, FoundCheck[]>();

    for (const check of checks) {
        if (check.runId !== undefined) runs.set(check.runId, [...(runs.get(check.runId) ?? []), check]);
    }

    return [...runs].map(([id, own]) => {
        const { run, suite, workflow } = own[0]!;
        const jobs = own.map(({ job }) => job);
        const url = webUrl(run?.url);
        const definition = definitions[id];
        const graph = definition && graphOf(definition, jobs);
        const suiteState = stateOfSuite(suite, jobs);

        return {
            id: String(id),
            name: workflow ?? 'CI',
            // Once the suite ends, its result still counts checks that a newer run replaced.
            state: replaced.has(id) && isCiFinished(suiteState) ? overallState(jobs) : suiteState,
            ...(url && { url }),
            jobIds: jobs.map(job => job.id),
            ...(graph && { graph }),
        };
    });
}

/** The state of a run: some of its jobs may not be listed yet, or be more than were read. */
function stateOfSuite(suite: Record<string, unknown> | undefined, jobs: readonly CiJob[]): CiState {
    if (asString(suite?.status) === undefined) return overallState(jobs);

    const own = ciStateOf(suite?.status, suite?.conclusion);

    return isCiFinished(own) ? (own === 'skipped' ? 'passed' : own) : overallOfUnfinished(own, jobs);
}

/** The checks of a commit, or those of them that `counts` takes by the event that started their workflow. */
function checksOfCommit(
    commit: Record<string, unknown> | undefined,
    counts: (event: string | undefined, check: Record<string, unknown>) => boolean = () => true,
    definitions: Record<string, WorkflowDefinition> = {}
): CommitChecks {
    const rollup = asObject(commit?.statusCheckRollup);
    const contexts = asObject(rollup?.contexts);
    const found = new Map<string, FoundCheck>();
    /** The runs that have a check less, as another run of the same workflow has a newer one. */
    const replaced = new Set<number>();

    for (const item of asArray(contexts?.nodes)) {
        const check = asObject(item);
        const isStatus = check?.__typename === 'StatusContext' || typeof check?.context === 'string';
        const name = asString(isStatus ? check?.context : check?.name);

        if (!check || !name) continue;

        const suite = asObject(check.checkSuite);
        const run = asObject(suite?.workflowRun);
        const workflow = asString(asObject(run?.workflow)?.name);
        const state = isStatus ? statusState(asString(check.state)) : ciStateOf(check.status, check.conclusion);
        const event = asString(run?.event);

        if (!counts(event, check)) continue;

        // One that has no start yet is the newest: it waits for a machine.
        const at = timeOf(check.startedAt ?? check.createdAt) ?? (isCiFinished(state) ? 0 : Number.POSITIVE_INFINITY);
        // A workflow that runs for a push and for the pull request has its jobs twice, and both count.
        // Two files may give their workflows one name, and the checks of both count.
        const key = [asObject(run?.workflow)?.databaseId ?? '', workflow, event, name].join('\n');
        const earlier = found.get(key);

        // A check that ran again is listed once for each time: the last one counts.
        const isOlder = earlier !== undefined && earlier.at > at;
        const runId = typeof run?.databaseId === 'number' ? run.databaseId : undefined;
        const loser = isOlder ? runId : earlier?.runId;

        if (earlier && loser !== undefined && earlier.runId !== runId) replaced.add(loser);
        if (isOlder) continue;

        const jobUrl = webUrl(isStatus ? check.targetUrl : check.detailsUrl);

        found.set(key, {
            at,
            workflow,
            event,
            run,
            suite,
            ...(runId !== undefined && { runId }),
            job: {
                id: typeof check.databaseId === 'number' ? String(check.databaseId) : `status:${name}`,
                ...timed(name, state, isStatus ? undefined : check.startedAt, check.completedAt),
                ...(jobUrl && { url: jobUrl }),
                steps: stepsOf(asObject(check.steps)?.nodes),
            },
        });
    }

    const checks = [...found.values()];
    const names = [...new Set(checks.flatMap(check => check.workflow ?? []))];
    const manyWorkflows = names.length > 1;
    const jobs = checks.map(({ job, workflow, event }) => {
        const twin = checks.some(
            other =>
                other.job !== job && other.job.name === job.name && other.workflow === workflow && other.event !== event
        );
        const name = twin && event ? `${job.name} (${event})` : job.name;

        return { ...job, name: manyWorkflows && workflow ? `${workflow} / ${name}` : name };
    });
    const listed = jobs.length > 0 ? overallState(jobs) : 'waiting';
    const truncated = asObject(contexts?.pageInfo)?.hasNextPage === true;
    const state = truncated ? worseOf(listed, asString(rollup?.state)) : listed;
    // A check of another service says when it was made, not when it started.
    const starts = checks.flatMap(({ job, at }) => job.startedAt ?? (at > 0 && Number.isFinite(at) ? at : []));
    const finishedAt = isCiFinished(state) ? latest(jobs) : undefined;
    const runIds = (among: typeof checks) => [...new Set(among.flatMap(check => check.runId ?? []))];
    // By the names the jobs have in their run.
    const workflows = workflowRunsOf(checks, replaced, definitions);

    return {
        state,
        startedAt: starts.length > 0 ? Math.min(...starts) : 0,
        ...(finishedAt !== undefined && { finishedAt }),
        jobs,
        runIds: runIds(checks),
        failedRunIds: runIds(checks.filter(({ job }) => job.state === 'failed' || job.state === 'cancelled')),
        names,
        ...(workflows.length > 0 && { workflows }),
        ...(Object.keys(definitions).length > 0 && { definitions }),
        ...(truncated && { truncated }),
    };
}

/** The state of checks that are more than were read, with what GitHub says of all of them. */
function worseOf(listed: CiState, all: string | undefined): CiState {
    if (listed !== 'passed') return listed;
    const state = statusState(all === 'EXPECTED' ? 'PENDING' : all);

    return state === 'waiting' ? listed : state;
}

function statusState(state: string | undefined): CiState {
    switch (state) {
        case 'SUCCESS':
            return 'passed';
        case 'FAILURE':
        case 'ERROR':
            return 'failed';
        case 'PENDING':
            return 'running';
        default:
            return 'waiting';
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------------------------------

/** Whether a failed job has no lines of its log yet: GitHub takes a moment to have the log, and only some are read at once. */
export const lacksLogs = (snapshot: CiSnapshot): boolean =>
    snapshot.jobs.some(job => hasLog(job) && job.failure === undefined);

/** A check of another service has an address of its own and no log on GitHub. A trigger job of GitLab has none either. */
const hasLog = (job: CiJob): boolean =>
    job.state === 'failed' && /^\d+$/.test(job.id) && /\/actions\/runs\/|\/-\/jobs\/\d/.test(job.url ?? '');

/** How long a reading of CI waits for the definitions of its runs, and how long it may have taken with them: a row shows its checks within three seconds. */
const GRAPH_WAIT_MS = 1000;
const GRAPH_BY_MS = 2000;

/** Reads CI and starts failed jobs again, with the credential the repository is read with everywhere else. */
export class CiReader {
    readonly #workflows = new CiWorkflows();

    constructor(private readonly forges: CiForges) {}

    /** One workflow run of GitHub Actions or one GitLab pipeline. `known` is what the last read gave: its workflow file and logs are not read again. */
    async readRun(place: Place | undefined, repo: GitHubRepo, runId: number, known?: CiSnapshot): Promise<CiSnapshot> {
        const gitlab = await this.forges.gitLabCi(repo);

        if (gitlab) return gitlab.readPipeline(repo, runId, known);

        return this.forges.withActionsApi(place, repo, async api => {
            const path = `${repoPath(repo)}/actions/runs/${runId}`;
            const [run, jobs] = await Promise.all([
                api.call('GET', path).then(answer => okBody(answer)),
                api.call('GET', `${path}/jobs?per_page=100`).then(answer => okBody(answer)),
            ]);
            const snapshot = parseWorkflowRun(run, jobs);

            if (!snapshot) throw unavailable("GitHub's answer couldn't be read");

            await this.#addPlan(api, repo, run, snapshot, known);
            await this.#addGraph(place, repo, run, snapshot, known);
            await this.#addFailures(api, repo, snapshot, known);

            return snapshot;
        });
    }

    /** The newest workflow runs of a repository that have not ended. `branch` is for GitLab only, whose newest pipeline of it is meant. */
    async activeRuns(place: Place | undefined, repo: GitHubRepo, branch?: string): Promise<ActiveRun[]> {
        const gitlab = await this.forges.gitLabCi(repo);

        if (gitlab) return branch === undefined ? [] : gitlab.activeRuns(repo, branch);
        if (branch !== undefined) return [];

        return this.forges.withActionsApi(place, repo, async api => {
            const answer = okBody(await api.call('GET', `${repoPath(repo)}/actions/runs?per_page=30`));

            return asArray(asObject(answer)?.workflow_runs).flatMap(item => {
                const run = asObject(item);
                const commit = asString(run?.head_sha);
                const createdAt = timeOf(run?.created_at) ?? 0;

                return typeof run?.id === 'number' && !isCiFinished(ciStateOf(run.status, run.conclusion))
                    ? [{ id: run.id, createdAt, ...(commit && { commit }) }]
                    : [];
            });
        });
    }

    /** Reads the checks of a linked pull or merge request, with a follow-up when workflow definitions take longer. */
    async readChecks(
        place: Place | undefined,
        link: PullRequestAddress,
        known?: CiSnapshot,
        afterGraphs?: (update: Promise<CiSnapshot | undefined>) => void
    ): Promise<CiSnapshot> {
        const startedAt = Date.now();
        const repo = await this.forges.pullRequestRepo(place, link);

        if (!repo) throw unavailable("Clowdy can't read CI on this host");

        const gitlab = await this.forges.gitLabCi(repo);

        if (gitlab) return gitlab.readMergeRequest(repo, link.number, known);

        return this.forges.withActionsApi(place, repo, async api => {
            const { data, errors } = await graphql(api.call, GITHUB_CHECKS_QUERY, {
                owner: repo.owner,
                name: repo.name,
                number: link.number,
            });
            const node = asObject(data?.repository)?.pullRequest;
            const now = Date.now();
            const snapshot = parsePullRequestChecks(node, now);

            // Checks that GitHub does not show are left out of the answer, which would then look like none or like passed ones.
            if (!snapshot || errors.length > 0) throw unavailable("The pull request couldn't be read");
            // What ran for a pull request that was closed is not shown.
            if (snapshot.closed && !snapshot.merge) return snapshot;

            const withDefinitions = ({ definitions, pending }: FoundDefinitions): CiSnapshot => ({
                ...(parsePullRequestChecks(node, now, definitions) ?? snapshot),
                ...(pending && { graphPending: true }),
            });
            const read = await this.#definitionsOf(place, repo, snapshot, known, startedAt);
            const defined = withDefinitions(read);

            await this.#addFailures(api, repo, defined, known);

            if (afterGraphs && read.remaining) {
                afterGraphs(
                    read.remaining.then(complete => {
                        const sameDefinitions = Object.entries(complete.definitions).every(
                            ([id, definition]) => read.definitions[id] === definition
                        );
                        if (sameDefinitions && read.pending === complete.pending) return undefined;

                        return { ...withDefinitions(complete), jobs: defined.jobs };
                    })
                );
            }

            return defined;
        });
    }

    /** The runs that the push of a commit to a branch started: no jobs while there are none. */
    async readPush(
        place: Place | undefined,
        repo: GitHubRepo,
        push: { commit: string; branch: string; at: number },
        known?: CiSnapshot
    ): Promise<CiSnapshot> {
        const startedAt = Date.now();
        const gitlab = await this.forges.gitLabCi(repo);

        if (gitlab) return gitlab.readPush(repo, push.commit, push.branch, known);

        return this.forges.withActionsApi(place, repo, async api => {
            const { data, errors } = await graphql(api.call, GITHUB_COMMIT_QUERY, {
                owner: repo.owner,
                name: repo.name,
                commit: push.commit,
            });
            const node = asObject(data?.repository)?.object;
            const snapshot = parsePushChecks(node, push);

            if (!snapshot || errors.length > 0) throw unavailable("The commit couldn't be read");

            const { definitions, pending } = await this.#definitionsOf(place, repo, snapshot, known, startedAt);
            const defined = parsePushChecks(node, push, definitions) ?? snapshot;

            if (pending) defined.graphPending = true;

            await this.#addFailures(api, repo, defined, known);

            return defined;
        });
    }

    /** Starts the failed jobs of the runs again, with the jobs that depend on them. */
    async rerunFailed(place: Place | undefined, repo: GitHubRepo, runIds: readonly number[]): Promise<void> {
        const gitlab = await this.forges.gitLabCi(repo);

        if (gitlab) return gitlab.retry(repo, runIds);

        return this.forges.withActionsApi(place, repo, async api => {
            for (const runId of runIds) {
                const answer = await api.call('POST', `${repoPath(repo)}/actions/runs/${runId}/rerun-failed-jobs`);

                if (answer.status < 200 || answer.status >= 300) {
                    throw unavailable(failureMessage(answer, "GitHub didn't start the jobs again"));
                }
            }
        });
    }

    /** The repository of an address, or nothing when its host is not one the space works with. */
    repoOf(place: Place | undefined, link: PullRequestAddress): Promise<GitHubRepo | undefined> {
        return this.forges.pullRequestRepo(place, link);
    }

    /** Adds the jobs of a run that GitHub does not list yet. */
    async #addPlan(
        api: GitHubActionsApi,
        repo: GitHubRepo,
        rawRun: unknown,
        snapshot: CiSnapshot,
        known: CiSnapshot | undefined
    ): Promise<void> {
        if (isCiFinished(snapshot.state)) return;

        const file = workflowFileOf(rawRun);
        const jobs = known?.plan?.length || !file ? undefined : await this.#workflows.jobsOf(api, repo, file);
        const plan = jobs ? plannedOf(jobs) : known?.plan;

        if (plan) {
            snapshot.plan = plan;
            snapshot.jobs = withPlannedJobs(snapshot.jobs, plan);
        }
    }

    /** Adds the graph of a run that is read by itself. */
    async #addGraph(
        place: Place | undefined,
        repo: GitHubRepo,
        rawRun: unknown,
        snapshot: CiSnapshot,
        known: CiSnapshot | undefined
    ): Promise<void> {
        const runs = new Map(snapshot.runIds.map(id => [id, rawRun]));
        const { definitions, pending } = await this.#definitionsOf(place, repo, snapshot, known, Date.now(), runs);

        if (pending) snapshot.graphPending = true;
        if (Object.keys(definitions).length > 0) snapshot.definitions = definitions;

        snapshot.workflows = snapshot.workflows?.map(run => {
            const definition = definitions[run.id];
            const graph = definition && graphOf(definition, snapshot.jobs);

            return { ...run, jobIds: snapshot.jobs.map(job => job.id), ...(graph && { graph }) };
        });
    }

    #definitionsOf(
        place: Place | undefined,
        repo: GitHubRepo,
        { runIds }: CiSnapshot,
        known: CiSnapshot | undefined,
        startedAt: number,
        runs?: ReadonlyMap<number, unknown>
    ) {
        const left = startedAt + GRAPH_BY_MS - Date.now();

        return this.#workflows.definitionsOf(task => this.forges.withActionsApi(place, repo, task), {
            repo,
            runIds,
            known: known?.definitions,
            runs,
            waitMs: Math.max(0, Math.min(GRAPH_WAIT_MS, left)),
        });
    }

    /** Gives the failed jobs the lines of their log that say why. A log that cannot be read leaves its job without them. */
    async #addFailures(
        api: GitHubActionsApi,
        repo: GitHubRepo,
        snapshot: CiSnapshot,
        known: CiSnapshot | undefined
    ): Promise<void> {
        const read = new Map(known?.jobs.map(job => [job.id, job.failure]));
        const unread: CiJob[] = [];

        for (const job of snapshot.jobs.filter(hasLog)) {
            const failure = read.get(job.id);

            if (failure) job.failure = failure;
            else unread.push(job);
        }

        await Promise.all(
            unread.slice(0, MAX_LOGS).map(async job => {
                const log = await api.text(`${repoPath(repo)}/actions/jobs/${job.id}/logs`).catch(() => undefined);

                if (log !== undefined) job.failure = failureExcerpt(log);
            })
        );
    }
}
