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
    restarted,
    withPlannedJobs,
} from '../src/git/ciRuns';
import { graphOf, workflowJobs } from '../src/git/ciWorkflows';
import { PullRequests } from '../src/git/pullRequest';
import { PullRequestCi } from '../src/git/pullRequestCi';
import { GitHubApi } from '../src/github/api';

import type { CiGraphNode } from '@clowdy/protocol';
import type { Place } from '../src/domain/places';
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

/** A graph as `id < needs: jobs`, a level of calls deeper with each indent. */
const outline = (nodes: readonly CiGraphNode[] = [], indent = ''): string[] =>
    nodes.flatMap(({ id, needs, jobIds, children }) => [
        `${indent}${id} < ${needs.join(' ')}: ${jobIds.join(' ')}`,
        ...outline(children, `${indent}  `),
    ]);

describe('the graph of a run', () => {
    const graph = (source: string, names: string[]) =>
        graphOf(
            { jobs: workflowJobs(source) },
            names.map(name => ({ id: name, name }))
        );

    test('has the jobs of a matrix and of a workflow elsewhere in the node that started them', () => {
        const nodes = graph(
            `
jobs:
  build: { name: 'Build \${{ matrix.os }}', strategy: { matrix: { os: [a, b] } } }
  test: { needs: [build, gone, test], strategy: { matrix: { node: [20, 22] } } }
  shared: { needs: test, uses: acme/ci/.github/workflows/x.yml@v1 }
`,
            ['Build a', 'Build b', 'test (20)', 'test (22)', 'shared / unit', 'other']
        );

        expect(outline(nodes)).toEqual([
            'build < : Build a Build b',
            'test < build: test (20) test (22)',
            'shared < test: shared / unit',
        ]);
    });

    test('leaves out a job that may be of two, and prefers the name itself to one with expressions', () => {
        const nodes = graph(
            `
jobs:
  any: { name: '\${{ matrix.name }}', strategy: { matrix: { name: [x] } } }
  lint: {}
  one: { name: Same }
  two: { name: Same }
`,
            ['lint', 'x', 'Same']
        );

        expect(outline(nodes)).toEqual(['any < : x', 'lint < : lint', 'one < : ', 'two < : ']);
    });

    test('is not drawn from a definition that none of the jobs are of', () => {
        expect(graph('jobs: { build: {} }', ['deploy'])).toBeUndefined();
        expect(graph('jobs: [', ['deploy'])).toBeUndefined();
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
            authority: 'one',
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

    const base = '/repos/acme/app';
    const file = (source: string) => ({ content: Buffer.from(source).toString('base64') });
    const link = {
        url: 'https://github.com/acme/app/pull/164',
        repo: 'acme/app',
        number: 164,
        provider: 'github',
    } as const;
    const STABLE = `
jobs:
  approve: {}
  desktop-ota: { needs: approve, uses: ./.github/workflows/ota.yml }
  desktop-shell: { needs: approve, uses: ./.github/workflows/shell.yml }
  retain: { name: Retain releases, needs: [approve, desktop-ota, desktop-shell] }
`;
    const SHELL = `
jobs:
  decide: {}
  macos: { needs: decide }
  windows: { needs: decide }
  publish: { name: Publish installers, needs: [decide, macos, windows] }
`;

    /** Two of the runs that a merge starts have jobs and a third workflow has the name of the second. */
    function mergedPullRequest(shellState: 'IN_PROGRESS' | 'COMPLETED', canaryConclusion = 'SUCCESS') {
        const done = shellState === 'COMPLETED';
        const check = (id: number, name: string, run: number, workflow: string, conclusion: string | null) => ({
            __typename: 'CheckRun',
            databaseId: id,
            name,
            status: conclusion ? 'COMPLETED' : 'IN_PROGRESS',
            conclusion,
            startedAt: at(1),
            completedAt: conclusion && at(9),
            detailsUrl: `https://github.com/acme/app/actions/runs/${run}/job/${id}`,
            checkSuite: {
                status: run === 1 ? shellState : 'COMPLETED',
                conclusion: run === 1 && !done ? null : run === 2 ? canaryConclusion : 'SUCCESS',
                workflowRun: {
                    databaseId: run,
                    url: `https://github.com/acme/app/actions/runs/${run}`,
                    event: 'push',
                    workflow: { databaseId: run * 10, name: workflow },
                },
            },
        });

        return {
            number: 164,
            title: 'Release',
            url: 'https://github.com/acme/app/pull/164',
            state: 'MERGED',
            mergedAt: at(0),
            headRefOid: 'head',
            mergeCommit: {
                oid: 'merge',
                statusCheckRollup: {
                    contexts: {
                        nodes: [
                            check(11, 'approve', 1, 'Stable', 'SUCCESS'),
                            check(12, 'desktop-ota', 1, 'Stable', 'SKIPPED'),
                            check(13, 'desktop-shell / decide', 1, 'Stable', 'SUCCESS'),
                            check(14, 'desktop-shell / macos', 1, 'Stable', done ? 'SUCCESS' : null),
                            ...(done ? [check(15, 'desktop-shell / Publish installers', 1, 'Stable', 'SUCCESS')] : []),
                            check(21, 'publish', 2, 'Canary', canaryConclusion),
                            check(31, 'publish', 3, 'Canary', 'SUCCESS'),
                            { __typename: 'StatusContext', context: 'preview', state: 'SUCCESS', createdAt: at(2) },
                        ],
                    },
                },
            },
        };
    }

    const runAt = (id: number, path: string) => ({ id, path: `.github/workflows/${path}`, head_sha: 'merge' });

    test('tells the runs of a merge apart and keeps their graphs from the first job to the last', async () => {
        const graphqlAnswer = (state: 'IN_PROGRESS' | 'COMPLETED') => ({
            data: { repository: { pullRequest: mergedPullRequest(state) } },
        });
        const answers: Record<string, unknown> = {
            '/graphql': graphqlAnswer('IN_PROGRESS'),
            [`${base}/actions/runs/1`]: runAt(1, 'stable.yml'),
            [`${base}/actions/runs/2`]: runAt(2, 'canary.yml'),
            [`${base}/actions/runs/3`]: runAt(3, 'gone.yml'),
            [`${base}/contents/.github/workflows/stable.yml?ref=merge`]: file(STABLE),
            [`${base}/contents/.github/workflows/shell.yml?ref=merge`]: file(SHELL),
            [`${base}/contents/.github/workflows/ota.yml?ref=merge`]: file('jobs: { publish: {} }'),
            [`${base}/contents/.github/workflows/canary.yml?ref=merge`]: file('jobs: { publish: {} }'),
        };
        const { reader, asked } = readerOf(answers);
        const first = await reader.readChecks(undefined, link);

        expect(first.workflows?.map(({ id, name, state, jobIds }) => [id, name, state, jobIds.join()])).toEqual([
            ['1', 'Stable', 'running', '11,12,13,14'],
            ['2', 'Canary', 'passed', '21'],
            ['3', 'Canary', 'passed', '31'],
        ]);
        expect(first.workflows?.[0]?.url).toBe('https://github.com/acme/app/actions/runs/1');
        expect(first.jobs.map(({ id }) => id)).toEqual(['11', '12', '13', '14', '21', '31', 'status:preview']);
        expect(first.jobs[2]?.name).toBe('Stable / desktop-shell / decide');
        expect(outline(first.workflows?.[0]?.graph)).toEqual([
            'approve < : 11',
            'desktop-ota < approve: 12',
            '  desktop-ota/publish < : ',
            'desktop-shell < approve: 13 14',
            '  desktop-shell/decide < : 13',
            '  desktop-shell/macos < desktop-shell/decide: 14',
            '  desktop-shell/windows < desktop-shell/decide: ',
            '  desktop-shell/publish < desktop-shell/decide desktop-shell/macos desktop-shell/windows: ',
            'retain < approve desktop-ota desktop-shell: ',
        ]);
        // The file of this one is missing.
        expect(first.workflows?.[2]).not.toHaveProperty('graph');
        expect(ciRunOf(first).workflows).toEqual(first.workflows);
        expect(ciRunOf(first)).not.toHaveProperty('definitions');

        // Only the checks are asked for again, also for the file that is missing.
        asked.length = 0;
        answers['/graphql'] = graphqlAnswer('COMPLETED');
        const last = await reader.readChecks(undefined, link, first);

        expect(asked).toEqual(['POST /graphql']);
        expect(last.state).toBe('passed');
        expect(last.workflows?.[0]).toMatchObject({ state: 'passed', jobIds: ['11', '12', '13', '14', '15'] });
        expect(outline(last.workflows?.[0]?.graph)[7]).toEndWith(': 15');
        expect(await reader.readChecks(undefined, link, last)).toEqual(last);

        // What was stored has the definitions: nothing but the missing one is looked for after a restart.
        const restartedReader = readerOf({ '/graphql': graphqlAnswer('COMPLETED') });
        const stored = JSON.parse(JSON.stringify(last));

        expect((await restartedReader.reader.readChecks(undefined, link, stored)).workflows).toEqual(last.workflows);
        expect(restartedReader.asked).toEqual(['POST /graphql', `GET ${base}/actions/runs/3`]);
    });

    describe('a run that a newer one of its workflow took checks from', () => {
        const check = (id: number, name: string, run: number, conclusion: string, suite: string, second: number) => ({
            __typename: 'CheckRun',
            databaseId: id,
            name,
            status: 'COMPLETED',
            conclusion,
            startedAt: at(second),
            completedAt: at(second + 1),
            checkSuite: {
                status: 'COMPLETED',
                conclusion: suite,
                workflowRun: { databaseId: run, event: 'push', workflow: { databaseId: 1, name: 'CI' } },
            },
        });
        const read = (nodes: unknown[]) =>
            parsePullRequestChecks({
                number: 12,
                url: 'https://github.com/acme/app/pull/12',
                state: 'OPEN',
                commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes } } } }] },
            });

        test('has the state of the checks it has left, in whatever order they are listed', () => {
            const nodes = [
                check(1, 'build', 100, 'FAILURE', 'FAILURE', 1),
                check(2, 'lint', 100, 'SUCCESS', 'FAILURE', 1),
                check(3, 'build', 200, 'SUCCESS', 'SUCCESS', 9),
            ];

            for (const listed of [nodes, [...nodes].reverse()]) {
                const snapshot = read(listed);
                const states = snapshot?.workflows?.map(({ id, state, jobIds }) => [id, state, jobIds.join()]).sort();

                expect(snapshot).toMatchObject({ state: 'passed', failedRunIds: [] });
                expect(states).toEqual([
                    ['100', 'passed', '2'],
                    ['200', 'passed', '3'],
                ]);
            }
        });

        test('keeps the state GitHub gives when it lost none, also when its own check ran again', () => {
            const snapshot = read([
                check(1, 'build', 100, 'FAILURE', 'FAILURE', 1),
                check(2, 'build', 100, 'SUCCESS', 'FAILURE', 9),
            ]);

            expect(snapshot?.workflows).toMatchObject([{ id: '100', state: 'failed', jobIds: ['2'] }]);
        });
    });

    describe('the definition of a run', () => {
        const contents = (commit: string) => `${base}/contents/.github/workflows/release.yml?ref=${commit}`;
        const jobsPath = `${base}/actions/runs/7/jobs?per_page=100`;
        const jobs = { jobs: [rawJob(1, 'build', 'completed', 'success')] };
        const ended = (over: Record<string, unknown> = {}) =>
            rawRun({ status: 'completed', conclusion: 'success', created_at: at(10), event: 'push', ...over });

        /** A reader whose answers depend on the credential in use. */
        function readerWith(answer: (path: string, authority: string) => unknown) {
            const asked: string[] = [];
            const forges: CiForges = {
                withActionsApi: (place, _repo, run) => {
                    const authority = place?.path ?? 'one';

                    return run({
                        authority,
                        call: async (_method, path) => {
                            asked.push(path);
                            const body = await answer(path, authority);

                            return { status: body === undefined ? 404 : 200, body, rateLimited: false };
                        },
                        text: async () => undefined,
                    });
                },
                pullRequestRepo: async () => repo,
                gitLabCi: async () => undefined,
            };

            return { reader: new CiReader(forges), asked };
        }

        test('announces a late graph for a merged pull request without reading its checks again', async () => {
            const slow = Promise.withResolvers<void>();
            const pullRequest = { ...mergedPullRequest('COMPLETED'), mergedAt: new Date().toISOString() };
            const { reader, asked } = readerWith(async path => {
                if (path === '/graphql') {
                    return { data: { repository: { pullRequest } } };
                }
                await slow.promise;
                if (path === `${base}/actions/runs/2`) return runAt(2, 'canary.yml');
                return path.includes('canary.yml') ? file('jobs: { publish: {} }') : undefined;
            });
            let changes = 0;
            let now = ms(60);
            const ci = new PullRequestCi({ source: reader, now: () => now, announce: () => changes++ });
            ci.watch('project', link.url);
            const started = performance.now();
            const { snapshot: first } = await ci.read(undefined, link);

            expect(performance.now() - started).toBeLessThan(2000);
            expect(first).toMatchObject({ state: 'passed', settling: true, graphPending: true });
            expect(first.jobs).toHaveLength(8);
            expect(first.workflows?.[1]).not.toHaveProperty('graph');
            expect(ciRunOf(first)).not.toHaveProperty('graphPending');

            now += 15_000;
            slow.resolve();
            await Bun.sleep(5);
            const { snapshot: next } = await ci.read(undefined, link, { maxAgeMs: 10_000, acceptRecentGraphs: true });

            expect({
                graph: outline(next.workflows?.[1]?.graph),
                jobs: next.jobs,
                changes,
                checksReads: asked.filter(path => path === '/graphql').length,
            }).toEqual({ graph: ['publish < : 21'], jobs: first.jobs, changes: 2, checksReads: 1 });
        });

        test('a late graph does not replace a newer reading of the pull request', async () => {
            const slow = Promise.withResolvers<void>();
            const merged = mergedPullRequest('COMPLETED');
            let pullRequest: Record<string, unknown> = merged;
            const { reader } = readerWith(async path => {
                if (path === '/graphql') return { data: { repository: { pullRequest } } };

                await slow.promise;
                if (path === `${base}/actions/runs/2`) return runAt(2, 'canary.yml');
                return path.includes('canary.yml') ? file('jobs: { publish: {} }') : undefined;
            });
            const ci = new PullRequestCi({ source: reader });
            await ci.read(undefined, link);

            pullRequest = { ...merged, mergeCommit: { oid: 'new-merge' }, headRefOid: 'new-head' };
            await ci.read(undefined, link);
            slow.resolve();
            await Bun.sleep(5);

            const { snapshot } = await ci.read(undefined, link, { maxAgeMs: Number.POSITIVE_INFINITY });
            expect({ commit: snapshot.commit, jobs: snapshot.jobs }).toEqual({ commit: 'new-head', jobs: [] });
        });

        test('keeps the graph that arrives while GitHub starts the failed jobs again', async () => {
            const slow = Promise.withResolvers<void>();
            const rerunStarted = Promise.withResolvers<void>();
            const finishRerun = Promise.withResolvers<void>();
            const pullRequest = mergedPullRequest('COMPLETED', 'FAILURE');
            const { reader } = readerWith(async path => {
                if (path === '/graphql') return { data: { repository: { pullRequest } } };

                if (path === `${base}/actions/runs/2/rerun-failed-jobs`) {
                    rerunStarted.resolve();
                    await finishRerun.promise;
                    return {};
                }

                await slow.promise;
                if (path === `${base}/actions/runs/2`) return runAt(2, 'canary.yml');
                return path.includes('canary.yml') ? file('jobs: { publish: {} }') : undefined;
            });
            const ci = new PullRequestCi({ source: reader });
            await ci.read(undefined, link);

            const rerun = ci.rerun(undefined, link);
            await rerunStarted.promise;
            slow.resolve();
            await Bun.sleep(5);
            finishRerun.resolve();

            const { snapshot } = await rerun;
            expect({ state: snapshot.state, graph: outline(snapshot.workflows?.[1]?.graph) }).toEqual({
                state: 'running',
                graph: ['publish < : 21'],
            });
        });

        test('is read to its end with the GitHub App in an authorization of its own', async () => {
            const slow = Promise.withResolvers<void>();
            const ended = Promise.withResolvers<void>();
            const answers: Record<string, unknown> = {
                '/graphql': { data: { repository: { pullRequest: mergedPullRequest('COMPLETED') } } },
                [`${base}/actions/runs/1`]: runAt(1, 'stable.yml'),
                [`${base}/actions/runs/2`]: runAt(2, 'canary.yml'),
                [`${base}/actions/runs/3`]: runAt(3, 'canary.yml'),
                [`${base}/contents/.github/workflows/stable.yml?ref=merge`]: file(STABLE),
                [`${base}/contents/.github/workflows/shell.yml?ref=merge`]: file(SHELL),
                [`${base}/contents/.github/workflows/ota.yml?ref=merge`]: file('jobs: { publish: {} }'),
                [`${base}/contents/.github/workflows/canary.yml?ref=merge`]: file('jobs: { publish: {} }'),
            };
            const asked: string[] = [];
            let scopes = 0;
            let unauthorized = 0;
            const reader = new CiReader(
                new PullRequests({
                    github: {
                        withRepositoryToken: async (
                            _owner: string,
                            _name: string,
                            use: (token: string) => Promise<unknown>
                        ) => {
                            scopes++;
                            try {
                                return await use('token');
                            } finally {
                                if (--scopes === 0) ended.resolve();
                            }
                        },
                    } as never,
                    fetch: (async (address: string) => {
                        const { pathname, search } = new URL(address);

                        if (scopes === 0) unauthorized++;
                        asked.push(pathname + search);
                        // The first request of the definitions outlasts the wait, and all the others come after it.
                        if (pathname !== '/graphql') await slow.promise;
                        const body = answers[pathname + search];

                        return Response.json(body ?? {}, { status: body ? 200 : 404 });
                    }) as never,
                })
            );
            const first = await reader.readChecks(undefined, link);

            expect(first).toMatchObject({ state: 'passed', graphPending: true });
            expect(first.jobs).toHaveLength(8);
            // Well past the wait, the checks gave their authorization back and the definitions hold theirs.
            await Bun.sleep(100);
            expect(scopes).toBe(1);
            expect(asked.filter(path => path.includes('/contents/'))).toEqual([]);

            slow.resolve();
            await ended.promise;
            expect(scopes).toBe(0);
            expect(asked.filter(path => path.includes('/contents/'))).toHaveLength(4);

            asked.length = 0;
            const next = await reader.readChecks(undefined, link, first);

            expect(asked).toEqual(['/graphql']);
            expect(next).not.toHaveProperty('graphPending');
            expect(next.workflows?.every(({ graph }) => graph)).toBe(true);
            expect(outline(next.workflows?.[0]?.graph)).toContain(
                '  desktop-shell/publish < desktop-shell/decide desktop-shell/macos desktop-shell/windows: 15'
            );
            expect(unauthorized).toBe(0);
        });

        test('that one credential cannot see is still read with another, also while the first one waits', async () => {
            const slow = Promise.withResolvers<void>();
            const { reader, asked } = readerWith(async (path, authority) => {
                if (path === `${base}/actions/runs/7`) return ended();
                if (path === jobsPath) return jobs;
                if (authority === 'slow') await slow.promise;
                return authority === 'two' ? file('jobs: { build: {} }') : undefined;
            });
            const first = await reader.readRun(undefined, repo, 7);

            expect(first).toMatchObject({ state: 'passed', graphPending: true });

            // The same credential is not asked again right away.
            asked.length = 0;
            await reader.readRun(undefined, repo, 7, first);
            expect(asked).not.toContain(contents('abc'));

            const waiting = reader.readRun({ path: 'slow' } as Place, repo, 7, first);
            const second = await reader.readRun({ path: 'two' } as Place, repo, 7, first);

            expect(second).not.toHaveProperty('graphPending');
            expect(outline(second.workflows?.[0]?.graph)).toEqual(['build < : 1']);

            slow.resolve();
            expect(await waiting).toMatchObject({ graphPending: true });
        });

        const MERGE = 'f'.repeat(40);
        const named = (path: string, ref: string) => ({ referenced_workflows: [{ path, sha: MERGE, ref }] });
        const ofPullRequest = { event: 'pull_request', pull_requests: [{ number: 12 }] };
        const read = async (over: Record<string, unknown>, merge?: { date: string; head: string }) => {
            const { reader, asked } = readerWith(
                path =>
                    ({
                        [`${base}/actions/runs/7`]: ended(over),
                        [jobsPath]: jobs,
                        [`${base}/git/ref/pull/12/merge`]: merge && { object: { sha: MERGE } },
                        [`${base}/git/commits/${MERGE}`]: merge && {
                            committer: { date: merge.date },
                            parents: [{ sha: 'base' }, { sha: merge.head }],
                        },
                        [contents('abc')]: file('jobs: { build: { needs: head }, head: {} }'),
                        [contents(MERGE)]: file('jobs: { build: { needs: merged }, merged: {} }'),
                    })[path]
            );
            const run = await reader.readRun(undefined, repo, 7);

            return { needs: run.workflows?.[0]?.graph?.[0]?.needs, pending: run.graphPending, asked };
        };

        test('of a pull request is the one of the merge that GitHub made to test it', async () => {
            // GitHub names it for a workflow that the run calls.
            const own = `acme/app/.github/workflows/x.yml@${MERGE}`;
            expect(await read({ ...ofPullRequest, ...named(own, 'refs/pull/12/merge') })).toMatchObject({
                needs: ['merged'],
            });
            // Or it is the current one, older than the run.
            expect(await read(ofPullRequest, { date: at(8), head: 'abc' })).toMatchObject({ needs: ['merged'] });
        });

        test('is left out when nobody can tell of which commit it is', async () => {
            const unknown = { needs: undefined, pending: undefined };

            // It was made again after the run, or for another commit.
            expect(await read(ofPullRequest, { date: at(11), head: 'abc' })).toMatchObject(unknown);
            expect(await read(ofPullRequest, { date: at(8), head: 'def' })).toMatchObject(unknown);
            // The pull request is of a fork, and what is named is not of this repository.
            const other = named(`acme/ci/.github/workflows/x.yml@${MERGE}`, 'refs/pull/12/merge');
            expect(await read({ event: 'pull_request', pull_requests: [], ...other })).toMatchObject(unknown);

            const target = await read({ event: 'pull_request_target' });
            expect(target).toMatchObject(unknown);
            expect(target.asked).not.toContain(contents('abc'));
        });
    });

    test('tells one GitHub App credential from another without giving it away', async () => {
        const authorityOf = (token: string) =>
            new GitHubApi({
                tokens: {
                    withRepositoryToken: (_owner: string, _name: string, run: (token: string) => unknown) => run(token),
                } as never,
            }).repository('acme', 'app', async (_call, authority) => authority);

        expect(await authorityOf('secret-1')).toBe(await authorityOf('secret-1'));
        expect(await authorityOf('secret-1')).not.toBe(await authorityOf('secret-2'));
        expect(await authorityOf('secret-1')).not.toContain('secret');
    });

    test('tells the runs of a push apart', async () => {
        const { mergeCommit } = mergedPullRequest('COMPLETED');
        const object = { ...mergeCommit, url: 'https://github.com/acme/app/commit/merge' };
        const { reader } = readerOf({
            '/graphql': { data: { repository: { object } } },
            [`${base}/actions/runs/2`]: runAt(2, 'canary.yml'),
            [`${base}/contents/.github/workflows/canary.yml?ref=merge`]: file('jobs: { publish: {} }'),
        });
        const push = await reader.readPush(undefined, repo, { commit: 'merge', branch: 'main', at: 0 });

        expect(push.workflows?.map(({ id, graph }) => [id, outline(graph)])).toEqual([
            ['1', []],
            ['2', ['publish < : 21']],
            ['3', []],
        ]);
    });

    test('draws a followed run that waits, with a called file that is missing, and again once it ended', async () => {
        const answers: Record<string, unknown> = {
            [`${base}/actions/runs/7`]: rawRun(),
            [`${base}/actions/runs/7/jobs?per_page=100`]: { jobs: [rawJob(1, 'approve', 'in_progress')] },
            [`${base}/contents/.github/workflows/release.yml?ref=abc`]: file(STABLE),
        };
        const { reader } = readerOf(answers);
        const first = await reader.readRun(undefined, repo, 7);

        expect(first.workflows?.[0]?.jobIds).toEqual(first.jobs.map(({ id }) => id));
        expect(outline(first.workflows?.[0]?.graph)).toEqual([
            'approve < : 1',
            'desktop-ota < approve: planned:desktop-ota',
            'desktop-shell < approve: planned:desktop-shell',
            'retain < approve desktop-ota desktop-shell: planned:retain',
        ]);

        answers[`${base}/actions/runs/7`] = rawRun({ status: 'completed', conclusion: 'failure' });
        answers[`${base}/actions/runs/7/jobs?per_page=100`] = {
            jobs: [
                rawJob(1, 'approve', 'completed', 'success'),
                rawJob(2, 'desktop-shell / macos', 'completed', 'failure'),
            ],
        };
        const last = await reader.readRun(undefined, repo, 7, first);

        expect(last.workflows?.[0]).toMatchObject({ id: '7', name: 'Release', state: 'failed', jobIds: ['1', '2'] });
        expect(outline(last.workflows?.[0]?.graph)[2]).toBe('desktop-shell < approve: 2');

        const again = restarted(last, 5);

        expect(again.workflows?.[0]).toEqual({ ...last.workflows![0]!, state: 'running' });
    });

    test('says why failed jobs could not be started again', async () => {
        const { reader } = readerOf({});

        expect(reader.rerunFailed(undefined, repo, [7])).rejects.toThrow();
    });
});
