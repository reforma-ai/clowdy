import { describe, expect, test } from 'bun:test';

import {
    CiReader,
    checksOf,
    ciRunOf,
    ciStateOf,
    failureExcerpt,
    overallState,
    parsePullRequestChecks,
    parsePushChecks,
    parseWorkflowRun,
    plannedJobs,
    withPlannedJobs,
} from '../src/git/ciRuns';

import type { CiForges, GitHubActionsApi } from '../src/git/ciRuns';

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const ms = (second: number) => Date.UTC(2026, 0, 1, 0, 0, second);

const rawRun = (over: Record<string, unknown> = {}) => ({
    id: 7,
    name: 'Release',
    html_url: 'https://github.com/acme/app/actions/runs/7',
    path: '.github/workflows/release.yml',
    status: 'in_progress',
    conclusion: null,
    run_attempt: 1,
    head_sha: 'abc',
    run_started_at: at(0),
    updated_at: at(50),
    pull_requests: [],
    ...over,
});

const rawJob = (id: number, name: string, status: string, conclusion: string | null = null, steps: unknown[] = []) => ({
    id,
    name,
    status,
    conclusion,
    html_url: `https://github.com/acme/app/actions/runs/7/job/${id}`,
    started_at: at(1),
    completed_at: status === 'completed' ? at(20) : null,
    steps,
});

describe('reading states', () => {
    test('reads the words of REST and GraphQL the same', () => {
        expect(ciStateOf('completed', 'success')).toBe('passed');
        expect(ciStateOf('COMPLETED', 'TIMED_OUT')).toBe('failed');
        expect(ciStateOf('COMPLETED', 'NEUTRAL')).toBe('passed');
        expect(ciStateOf('completed', 'cancelled')).toBe('cancelled');
        expect(ciStateOf('IN_PROGRESS', null)).toBe('running');
        expect(ciStateOf('queued', null)).toBe('waiting');
    });

    test('a set of jobs goes on until its last job ends, and then says the worst of them', () => {
        expect(overallState([{ state: 'failed' }, { state: 'waiting' }])).toBe('running');
        expect(overallState([{ state: 'waiting' }, { state: 'waiting' }])).toBe('waiting');
        expect(overallState([{ state: 'passed' }, { state: 'cancelled' }, { state: 'failed' }])).toBe('failed');
        expect(overallState([{ state: 'passed' }, { state: 'skipped' }])).toBe('passed');
    });
});

describe('a workflow run', () => {
    test('keeps only the times that mean something, and leaves pinned commits out of the names of steps', () => {
        const run = parseWorkflowRun(rawRun(), {
            jobs: [
                rawJob(1, 'build', 'in_progress', null, [
                    {
                        name: `Run actions/checkout@${'a'.repeat(40)}`,
                        status: 'completed',
                        conclusion: 'success',
                        started_at: at(1),
                        completed_at: at(3),
                    },
                    { name: 'Test', status: 'queued', conclusion: null, started_at: null, completed_at: null },
                ]),
                rawJob(2, 'docs', 'queued'),
                rawJob(3, 'lint', 'completed', 'skipped'),
            ],
        });

        expect(run).toMatchObject({ title: 'Release', state: 'running', startedAt: ms(0), attempt: 1, runIds: [7] });
        expect(run?.finishedAt).toBeUndefined();
        expect(run?.jobs[0]).toMatchObject({ state: 'running', startedAt: ms(1) });
        expect(run?.jobs[0]?.steps).toEqual([
            { name: 'Run actions/checkout', state: 'passed', startedAt: ms(1), finishedAt: ms(3) },
            { name: 'Test', state: 'waiting' },
        ]);
        expect(run?.jobs[1]?.startedAt).toBeUndefined();
        expect(run?.jobs[2]).toMatchObject({ state: 'skipped' });
        expect(run?.jobs[2]?.startedAt).toBeUndefined();
    });

    test('ends when its last job ended', () => {
        const run = parseWorkflowRun(rawRun({ status: 'completed', conclusion: 'failure' }), {
            jobs: [rawJob(1, 'build', 'completed', 'failure')],
        });

        expect(run).toMatchObject({ state: 'failed', finishedAt: ms(20), failedRunIds: [7] });
    });

    test('is still running between two of its jobs, when GitHub calls it queued', () => {
        const run = parseWorkflowRun(rawRun({ status: 'queued' }), { jobs: [rawJob(1, 'a', 'completed', 'success')] });

        expect(run?.state).toBe('running');
    });
});

describe('planned jobs', () => {
    const plan = plannedJobs(`
jobs:
  build:
    name: Build \${{ matrix.os }}
  test:
    needs: build
  shared:
    uses: ./.github/workflows/shared.yml
  publish:
    name: Publish (stable)
    needs: [build, test, shared]
`);
    const job = (name: string, state: 'passed' | 'running') => ({ id: name, name, state, steps: [] });

    test('adds the jobs GitHub does not list yet, with what each still waits for', () => {
        const jobs = withPlannedJobs([job('Build macos', 'passed'), job('Build linux', 'running')], plan);

        expect(jobs.slice(2)).toEqual([
            { id: 'planned:test', name: 'test', state: 'waiting', steps: [], waitsFor: ['build'] },
            { id: 'planned:shared', name: 'shared', state: 'waiting', steps: [] },
            {
                id: 'planned:publish',
                name: 'Publish (stable)',
                state: 'waiting',
                steps: [],
                waitsFor: ['build', 'test', 'shared'],
            },
        ]);
    });

    test('knows a job by its matrix values and the jobs of a reusable workflow', () => {
        const jobs = withPlannedJobs(
            [
                job('Build macos', 'passed'),
                job('test (node 22)', 'passed'),
                job('shared / unit', 'running'),
                job('Publish (stable)', 'running'),
            ],
            plan
        );

        expect(jobs).toHaveLength(4);
    });

    test('a file that is no workflow plans nothing', () => {
        expect(plannedJobs('jobs: [')).toEqual([]);
        expect(plannedJobs('just text')).toEqual([]);
    });
});

describe('the log of a failed job', () => {
    const log = (lines: string[]) => lines.map(line => `2026-01-01T00:00:00.0000000Z ${line}`).join('\n');

    test('starts at the first failed test and leaves noise out', () => {
        expect(
            failureExcerpt(
                log([
                    '##[group]Run bun test',
                    '##[endgroup]',
                    'stderr | handles an error on purpose',
                    '\u001b[31m FAIL \u001b[39m src/a.test.ts > adds',
                    'AssertionError: expected 1 to be 2',
                    '    at error (src/a.ts:1:1)',
                    ' Tests  1 failed | 9 passed',
                    '##[error]Process completed with exit code 1.',
                    '##[group]Post job',
                    'error: not ours',
                ])
            )
        ).toEqual([' FAIL  src/a.test.ts > adds', 'AssertionError: expected 1 to be 2', ' Tests  1 failed | 9 passed']);
    });

    test('gives the last lines when none names an error, and shortens a long one', () => {
        const lines = failureExcerpt(
            log(['##[endgroup]', 'one', 'x'.repeat(500), '##[error]Process completed with exit code 2.'])
        );

        expect(lines[0]).toBe('one');
        expect(lines[1]).toHaveLength(300);
        expect(lines).toHaveLength(2);
    });
});

describe('the checks of a pull request', () => {
    const check = (id: number, name: string, workflow: string, runId: number, conclusion: string, started = 1) => ({
        __typename: 'CheckRun',
        databaseId: id,
        name,
        status: 'COMPLETED',
        conclusion,
        startedAt: at(started),
        completedAt: at(started + 5),
        detailsUrl: `https://github.com/acme/app/actions/runs/${runId}/job/${id}`,
        checkSuite: { workflowRun: { databaseId: runId, workflow: { name: workflow } } },
        steps: { nodes: [] },
    });
    const pullRequest = (nodes: unknown[], over: Record<string, unknown> = {}) => ({
        number: 12,
        title: 'Fix login',
        url: 'https://github.com/acme/app/pull/12',
        state: 'OPEN',
        headRefOid: 'abc',
        commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes } } } }] },
        ...over,
    });

    test('names the workflow only when there are several, and counts the last time a check ran', () => {
        const one = parsePullRequestChecks(
            pullRequest([check(1, 'test', 'CI', 7, 'FAILURE', 1), check(2, 'test', 'CI', 7, 'SUCCESS', 9)])
        );
        expect(one).toMatchObject({ title: '#12 Fix login', state: 'passed', commit: 'abc', failedRunIds: [] });
        expect(one?.jobs.map(({ id, name }) => [id, name])).toEqual([['2', 'test']]);

        const two = parsePullRequestChecks(
            pullRequest([check(1, 'test', 'CI', 7, 'FAILURE'), check(2, 'test', 'Docs', 8, 'SUCCESS')])
        );
        expect(two?.jobs.map(job => job.name)).toEqual(['CI / test', 'Docs / test']);
        expect(two).toMatchObject({ state: 'failed', runIds: [7, 8], failedRunIds: [7] });
    });

    test('counts a workflow for each event it runs for, and a check that waits as the newest', () => {
        const on = (event: string, id: number, conclusion: string, started: number) => ({
            ...check(id, 'test', 'CI', id, conclusion, started),
            checkSuite: { workflowRun: { databaseId: id, event, workflow: { name: 'CI' } } },
        });
        const both = parsePullRequestChecks(
            pullRequest([on('push', 1, 'FAILURE', 1), on('pull_request', 2, 'SUCCESS', 9)])
        );
        expect(both).toMatchObject({ state: 'failed', failedRunIds: [1] });
        expect(both?.jobs.map(job => job.name)).toEqual(['test (push)', 'test (pull_request)']);

        const queued = { ...check(3, 'test', 'CI', 7, '', 1), status: 'QUEUED', startedAt: null, completedAt: null };
        const again = parsePullRequestChecks(pullRequest([queued, check(1, 'test', 'CI', 7, 'FAILURE', 1)]));
        expect(again).toMatchObject({ state: 'waiting', startedAt: 0 });
        expect(again?.jobs).toHaveLength(1);
    });

    test('takes the word of GitHub on checks that are more than it reads', () => {
        const more = (state: string, hasNextPage = true) =>
            parsePullRequestChecks({
                ...pullRequest([]),
                commits: {
                    nodes: [
                        {
                            commit: {
                                statusCheckRollup: {
                                    state,
                                    contexts: { pageInfo: { hasNextPage }, nodes: [check(1, 'a', 'CI', 7, 'SUCCESS')] },
                                },
                            },
                        },
                    ],
                },
            })?.state;

        expect(more('FAILURE')).toBe('failed');
        expect(more('PENDING')).toBe('running');
        expect(more('SUCCESS')).toBe('passed');
        expect(more('FAILURE', false)).toBe('passed');
    });

    test('takes the checks of other services, and opens only web addresses', () => {
        const run = parsePullRequestChecks(
            pullRequest([
                {
                    __typename: 'StatusContext',
                    context: 'deploy',
                    state: 'PENDING',
                    createdAt: at(3),
                    targetUrl: 'javascript:alert(1)',
                },
            ])
        );

        expect(run).toMatchObject({ state: 'running', startedAt: ms(3) });
        expect(run?.jobs[0]?.url).toBeUndefined();
    });

    test('says nothing without checks, and that a merged one is closed', () => {
        expect(parsePullRequestChecks(pullRequest([]))).toMatchObject({ state: 'waiting', jobs: [], commit: 'abc' });
        expect(parsePullRequestChecks(undefined)).toBeUndefined();
        expect(parsePullRequestChecks(pullRequest([], { state: 'MERGED' }))?.closed).toBe(true);
    });

    test('of a pushed commit have the names of their workflows, without what a clock or a pull request started', () => {
        const on = (event: string, id: number, name: string, workflow: string, runId: number) => ({
            ...check(id, name, workflow, runId, 'SUCCESS'),
            checkSuite: {
                branch: { name: 'next' },
                workflowRun: { databaseId: runId, event, workflow: { name: workflow } },
            },
        });
        const commit = (nodes: unknown[]) => ({
            oid: 'abc123',
            url: 'https://github.com/acme/app/commit/abc123',
            statusCheckRollup: { contexts: { nodes } },
        });
        const deploy = on('push', 1, 'deploy', 'Deploy', 7);
        const at = Date.parse('2026-01-02T00:00:00Z');
        const next = { branch: 'next', at };
        const of = (branch: string | null, createdAt: string, id: number) => {
            const { checkSuite, ...rest } = on('push', id, 'test', `CI ${id}`, id);
            return { ...rest, checkSuite: { ...checkSuite, createdAt, branch: branch && { name: branch } } };
        };

        expect(
            parsePushChecks(
                commit([deploy, on('schedule', 2, 'nightly', 'Nightly', 8), on('pull_request', 3, 'test', 'CI', 9)]),
                next
            )
        ).toMatchObject({
            title: 'Deploy',
            url: 'https://github.com/acme/app/actions/runs/7',
            state: 'passed',
            commit: 'abc123',
            push: { branch: 'next' },
            jobs: [{ name: 'deploy' }],
        });
        expect(parsePushChecks(commit([deploy, on('push', 4, 'plan', 'CI', 10)]), next)).toMatchObject({
            title: 'Deploy, CI',
            url: 'https://github.com/acme/app/commit/abc123/checks',
            jobs: [{ name: 'Deploy / deploy' }, { name: 'CI / plan' }],
            runIds: [7, 10],
        });
        expect(parsePushChecks(commit([]), next)).toMatchObject({ state: 'waiting', jobs: [], runIds: [] });
        // GitHub does not know the commit yet.
        expect(parsePushChecks(null, next)).toBeUndefined();

        // The same commit ran for another branch before. A branch that is gone has no name any more.
        const runs = [
            of('feature', '2026-01-02T00:00:05Z', 20),
            of('next', '2026-01-01T00:00:00Z', 21),
            of(null, '2026-01-01T00:00:00Z', 22),
            of(null, '2026-01-02T00:00:05Z', 23),
        ];
        expect(parsePushChecks(commit(runs), next)?.runIds).toEqual([21, 23]);
    });

    describe('of a merged one', () => {
        const mergedAt = '2026-01-01T00:00:00Z';
        const now = Date.parse(mergedAt);
        const on = (event: string, id: number, conclusion = 'SUCCESS') => ({
            ...check(id, event, 'CI', id, conclusion),
            checkSuite: { workflowRun: { databaseId: id, event, workflow: { name: 'CI' } } },
        });
        const merged = (nodes: unknown[], later = 0, oid = 'merge') =>
            parsePullRequestChecks(
                pullRequest([on('pull_request', 1)], {
                    state: 'MERGED',
                    mergedAt,
                    baseRefName: 'main',
                    mergeCommit: { oid, statusCheckRollup: { contexts: { nodes } } },
                }),
                now + later
            );

        test('are the ones its merge started, without those that only ran on the same commit', () => {
            const run = merged([on('schedule', 2, 'FAILURE'), on('pull_request', 3, 'FAILURE'), on('push', 4)]);

            expect(run).toMatchObject({ closed: true, mergedAt: now, state: 'passed', commit: 'abc', runIds: [4] });
            expect(run?.merge).toEqual({ commit: 'merge', at: now, branch: 'main' });
            expect(ciRunOf(run!)).toMatchObject({ afterMerge: true, mergedInto: 'main' });
        });

        test('are its own until the merge starts some, which is expected for a while', () => {
            expect(merged([])).toMatchObject({ mergedAt: now, runIds: [1], settling: true });
            expect(
                parsePullRequestChecks(pullRequest([on('pull_request', 1)], { state: 'CLOSED' }), now)
            ).not.toHaveProperty('mergedAt');
            expect(merged([])?.merge).toBeUndefined();
            expect(merged([], 11 * 60_000)?.settling).toBeUndefined();
            // The branch was moved forward to the last commit of the pull request.
            expect(merged([on('push', 4)], 0, 'abc')?.merge).toBeUndefined();
        });
    });
});

describe('checksOf', () => {
    test('says that CI without a job failed or is on its way, and not that there is none', () => {
        expect(checksOf({ jobs: [], state: 'failed' }).state).toBe('failing');
        expect(checksOf({ jobs: [], state: 'waiting', expected: true }).state).toBe('pending');
        expect(checksOf({ jobs: [], state: 'waiting' }).state).toBe('none');
    });

    /** The counts of a pull request whose last commit has these checks. */
    const countsOf = (nodes: unknown[], { state, more }: { state?: string; more: boolean } = { more: false }) =>
        checksOf(
            parsePullRequestChecks({
                number: 12,
                url: 'https://github.com/acme/app/pull/12',
                state: 'OPEN',
                commits: {
                    nodes: [
                        {
                            commit: {
                                statusCheckRollup: { state, contexts: { nodes, pageInfo: { hasNextPage: more } } },
                            },
                        },
                    ],
                },
            })!
        );
    const run = (name: string, status: string, conclusion: string | null, startedAt?: string) => ({
        __typename: 'CheckRun',
        name,
        status,
        conclusion,
        startedAt: startedAt ?? null,
    });
    const context = (name: string, state: string, createdAt?: string) => ({
        __typename: 'StatusContext',
        context: name,
        state,
        createdAt: createdAt ?? null,
    });

    test('counts each check by how it ended', () => {
        const checks = countsOf([
            run('lint', 'COMPLETED', 'SUCCESS'),
            run('typecheck', 'COMPLETED', 'NEUTRAL'),
            run('e2e', 'IN_PROGRESS', null),
            run('deploy', 'QUEUED', null),
            run('docs', 'COMPLETED', 'SKIPPED'),
            run('unit', 'COMPLETED', 'FAILURE'),
            run('build', 'COMPLETED', 'TIMED_OUT'),
            run('approve', 'COMPLETED', 'ACTION_REQUIRED'),
            run('odd', 'COMPLETED', null),
            context('coverage', 'SUCCESS'),
            context('legacy', 'ERROR'),
            context('required', 'EXPECTED'),
        ]);

        expect(checks).toMatchObject({ state: 'failing', passing: 3, failing: 4, pending: 4, waiting: 3, skipped: 1 });
        expect(checks.truncated).toBeUndefined();
    });

    test('adds up to pending when nothing failed and something is not done, passing when all are, and none when no check ran', () => {
        expect(countsOf([run('a', 'COMPLETED', 'SUCCESS'), run('b', 'QUEUED', null)]).state).toBe('pending');
        expect(countsOf([run('a', 'COMPLETED', 'SUCCESS'), run('b', 'COMPLETED', 'SKIPPED')]).state).toBe('passing');
        expect(countsOf([run('a', 'COMPLETED', 'SKIPPED')]).state).toBe('passing');
        expect(countsOf([])).toEqual({ state: 'none', passing: 0, failing: 0, pending: 0, skipped: 0 });
    });

    test('keeps the run that began last of a name, a commit status by its context, and the later in the list when neither has a time', () => {
        const checks = countsOf([
            run('build', 'COMPLETED', 'FAILURE', '2026-11-20T10:00:00Z'),
            run('build', 'COMPLETED', 'SUCCESS', '2026-11-20T10:05:00Z'),
            run('build', 'COMPLETED', 'FAILURE', '2026-11-20T09:00:00Z'),
            context('ci/old', 'FAILURE', '2026-11-20T10:00:00Z'),
            context('ci/old', 'SUCCESS', '2026-11-20T11:00:00Z'),
            run('plain', 'COMPLETED', 'FAILURE'),
            run('plain', 'COMPLETED', 'SUCCESS'),
        ]);

        expect(checks).toEqual({ state: 'passing', passing: 3, failing: 0, pending: 0, skipped: 0 });
    });

    test('ignores a node it cannot read, and a check with no name', () => {
        const checks = countsOf([
            null,
            'text',
            4,
            {},
            { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
            run('ok', 'COMPLETED', 'SUCCESS'),
        ]);

        expect(checks).toEqual({ state: 'passing', passing: 1, failing: 0, pending: 0, skipped: 0 });
    });

    test("takes the worse of its own state and GitHub's when GitHub has more checks than were read", () => {
        const page = [run('a', 'COMPLETED', 'SUCCESS'), run('b', 'COMPLETED', 'SUCCESS')];

        expect(countsOf(page, { more: true, state: 'FAILURE' })).toMatchObject({
            state: 'failing',
            truncated: true,
            passing: 2,
        });
        expect(countsOf(page, { more: true, state: 'PENDING' }).state).toBe('pending');
        expect(countsOf(page, { more: true, state: 'SUCCESS' }).state).toBe('passing');
        expect(countsOf([run('a', 'COMPLETED', 'FAILURE')], { more: true, state: 'SUCCESS' }).state).toBe('failing');
        // Without more checks than were read, GitHub's own total is not asked.
        expect(countsOf(page, { more: false, state: 'FAILURE' }).state).toBe('passing');
    });
});

describe('CiReader', () => {
    const repo = { host: 'github.com', owner: 'acme', name: 'app' };

    function readerOf(answers: Record<string, unknown>, logs: Record<string, string> = {}) {
        const asked: string[] = [];
        const api: GitHubActionsApi = {
            call: async (method, path) => {
                asked.push(`${method} ${path}`);
                const body = answers[path];
                return { status: body === undefined ? 404 : 200, body, rateLimited: false };
            },
            text: async path => {
                asked.push(`LOG ${path}`);
                return logs[path];
            },
        };
        const forges: CiForges = {
            withActionsApi: (_place, _repo, run) => run(api),
            pullRequestRepo: async () => repo,
            gitLabCi: async () => undefined,
        };

        return { reader: new CiReader(forges), asked };
    }

    test('fails when GitHub does not show some of the checks, instead of taking them for none', async () => {
        const call: GitHubActionsApi['call'] = async () => ({
            status: 200,
            rateLimited: false,
            body: {
                data: {
                    repository: {
                        pullRequest: {
                            number: 12,
                            title: 'Fix',
                            url: 'https://github.com/acme/app/pull/12',
                            state: 'OPEN',
                        },
                    },
                },
                errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }],
            },
        });
        const reader = new CiReader({
            withActionsApi: (_place, _repo, run) => run({ call } as GitHubActionsApi),
            pullRequestRepo: async () => repo,
            gitLabCi: async () => undefined,
        });
        const link = { url: 'https://github.com/acme/app/pull/12', repo: 'acme/app', number: 12, provider: 'github' };

        await expect(reader.readChecks(undefined, link as never)).rejects.toThrow("couldn't be read");
    });

    test('reads the workflow file and the log of a failed job once', async () => {
        const base = '/repos/acme/app';
        const file = Buffer.from('jobs:\n  build: {}\n  publish:\n    needs: build\n').toString('base64');
        const { reader, asked } = readerOf(
            {
                [`${base}/actions/runs/7`]: rawRun(),
                [`${base}/actions/runs/7/jobs?per_page=100`]: { jobs: [rawJob(1, 'build', 'completed', 'failure')] },
                [`${base}/contents/.github/workflows/release.yml?ref=abc`]: { content: file },
            },
            { [`${base}/actions/jobs/1/logs`]: 'error: broken\n##[error]Process completed with exit code 1.' }
        );
        const first = await reader.readRun(undefined, repo, 7);

        expect(first.jobs.map(job => [job.name, job.state])).toEqual([
            ['build', 'failed'],
            ['publish', 'waiting'],
        ]);
        expect(first.jobs[0]?.failure).toEqual(['error: broken']);

        asked.length = 0;
        const second = await reader.readRun(undefined, repo, 7, first);

        expect(second).toEqual(first);
        expect(asked).toEqual([`GET ${base}/actions/runs/7`, `GET ${base}/actions/runs/7/jobs?per_page=100`]);
    });

    test('says why failed jobs could not be started again', async () => {
        const { reader } = readerOf({});

        expect(reader.rerunFailed(undefined, repo, [7])).rejects.toThrow();
    });
});
