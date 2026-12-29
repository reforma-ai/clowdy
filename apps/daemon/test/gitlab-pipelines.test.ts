import { describe, expect, test } from 'bun:test';

import { lacksLogs } from '../src/git/ciRuns';
import { GitLabPipelines, gitLabFailureExcerpt, parsePipeline } from '../src/gitlab/pipelines';

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const ms = (second: number) => Date.UTC(2026, 0, 1, 0, 0, second);

const SITE = 'https://git.acme.dev/acme/web/app/-';

const rawPipeline = (over: Record<string, unknown> = {}) => ({
    id: 7,
    project_id: 1,
    name: null,
    status: 'running',
    ref: 'main',
    sha: 'abc',
    created_at: at(0),
    started_at: at(1),
    finished_at: null,
    updated_at: at(30),
    web_url: `${SITE}/pipelines/7`,
    ...over,
});

const rawJob = (id: number, name: string, status: string, over: Record<string, unknown> = {}) => ({
    id,
    name,
    status,
    allow_failure: false,
    created_at: at(0),
    started_at: ['created', 'manual', 'skipped'].includes(status) ? null : at(2),
    finished_at: ['success', 'failed', 'canceled'].includes(status) ? at(20) : null,
    web_url: `${SITE}/jobs/${id}`,
    ...over,
});

describe('parsePipeline', () => {
    test('reads the jobs in the order they were made', () => {
        const run = parsePipeline(
            rawPipeline(),
            [rawJob(3, 'deploy', 'created'), rawJob(2, 'test', 'running'), rawJob(1, 'lint', 'success')],
            []
        );

        expect(run).toEqual({
            title: 'Pipeline for main',
            url: `${SITE}/pipelines/7`,
            state: 'running',
            startedAt: ms(1),
            jobs: [
                {
                    id: '1',
                    name: 'lint',
                    state: 'passed',
                    startedAt: ms(2),
                    finishedAt: ms(20),
                    url: `${SITE}/jobs/1`,
                    steps: [],
                },
                { id: '2', name: 'test', state: 'running', startedAt: ms(2), url: `${SITE}/jobs/2`, steps: [] },
                { id: '3', name: 'deploy', state: 'waiting', url: `${SITE}/jobs/3`, steps: [] },
            ],
            commit: 'abc',
            runIds: [7],
            failedRunIds: [],
        });
    });

    test('one that stops at a manual job has ended, and says at which', () => {
        const run = parsePipeline(
            rawPipeline({ status: 'manual' }),
            [
                rawJob(1, 'build', 'success'),
                rawJob(2, 'deploy', 'manual'),
                rawJob(3, 'docs', 'manual', { allow_failure: true }),
                rawJob(4, 'notify', 'created'),
            ],
            []
        );

        expect(run).toMatchObject({ state: 'passed', finishedAt: ms(20), byHand: ['deploy'], failedRunIds: [] });
        expect(run?.jobs.map(({ state }) => state)).toEqual(['passed', 'skipped', 'skipped', 'skipped']);
    });

    test('one that stops at a manual job after another job failed has failed', () => {
        const run = parsePipeline(
            rawPipeline({ status: 'manual' }),
            [rawJob(1, 'deploy', 'failed'), rawJob(2, 'rollback', 'manual')],
            []
        );

        expect(run).toMatchObject({ state: 'failed', failedRunIds: [7] });
    });

    test('a failure the pipeline allows does not count', () => {
        const run = parsePipeline(
            rawPipeline({ status: 'success' }),
            [rawJob(1, 'audit', 'failed', { allow_failure: true })],
            []
        );

        expect(run).toMatchObject({ state: 'passed', jobs: [{ state: 'passed' }], failedRunIds: [] });
        expect(run?.byHand).toBeUndefined();
    });

    test.each([
        ['pending', [], 'waiting'],
        ['pending', [rawJob(1, 'a', 'success')], 'running'],
        ['canceled', [], 'cancelled'],
        ['skipped', [], 'passed'],
    ])('%s with %j is %s', (status, jobs, state) => {
        expect(parsePipeline(rawPipeline({ status }), jobs, [])?.state).toBe(state as never);
    });

    test('a trigger job leads to the pipeline it started and waits for no log', () => {
        const run = parsePipeline(
            rawPipeline({ status: 'failed', ref: 'refs/merge-requests/12/head' }),
            [],
            [
                rawJob(4, 'e2e', 'failed', { downstream_pipeline: { web_url: `${SITE}/pipelines/8` } }),
                rawJob(5, 'other', 'failed', { failure_reason: 'downstream_bridge_project_not_found' }),
            ]
        )!;

        expect(run).toMatchObject({
            title: 'Pipeline for !12',
            pullRequests: [12],
            failedRunIds: [7],
            jobs: [
                { name: 'e2e', url: `${SITE}/pipelines/8` },
                { name: 'other', failure: ['downstream bridge project not found'] },
            ],
        });
        expect(lacksLogs(run)).toBe(false);
    });
});

const E = '\u001b[0K';
const LOG = [
    `${E}Running with gitlab-runner 19.5.3${E}`,
    `section_start:1:prepare_executor\r${E}Preparing the "docker" executor`,
    'WARNING: failed to pull the cache',
    `section_end:2:prepare_executor\r${E}section_start:2:step_script\r${E}Executing "step_script" stage`,
    '\u001b[32;1m$ bun run test --expected errors\u001b[0;m',
    `section_start:3:my_part[collapsed=true]\r${E}My part`,
    'PASS a.test.ts logs an error on purpose',
    '10%\r50%\r100% done',
    '\u001b[31mFAIL\u001b[39m b.test.ts',
    '  expected 1 to be 2',
    `section_end:4:my_part\r${E}`,
    'error: script "test" exited with code 1',
    `section_end:5:step_script\r${E}section_start:5:cleanup_file_variables\r${E}Cleaning up: error-free`,
    `section_end:6:cleanup_file_variables\r${E}\u001b[31;1mERROR: Job failed: exit code 1`,
    '\u001b[0;m',
].join('\n');

describe('gitLabFailureExcerpt', () => {
    const wanted = ['FAIL b.test.ts', '  expected 1 to be 2', 'error: script "test" exited with code 1'];

    test('takes the lines of the script that say why', () => {
        expect(gitLabFailureExcerpt(LOG)).toEqual(wanted);
    });

    test('reads a log whose lines have a time, and those that go on with the one before', () => {
        const timed = LOG.replace(`\r${E}section_start:2`, `\r${E}\n+section_start:2`)
            .split('\n')
            .map(line => `2026-12-28T13:19:29.463535Z 01O${line.startsWith('+') ? '' : ' '}${line}`)
            .join('\n');

        expect(gitLabFailureExcerpt(timed)).toEqual(wanted);
    });

    test('says what the runner says when the script did not start or was stopped', () => {
        const pull = 'section_start:1:prepare_executor\r\nERROR: Job failed: failed to pull image "x": not found\n';

        expect(gitLabFailureExcerpt(pull)).toEqual(['ERROR: Job failed: failed to pull image "x": not found']);
        expect(gitLabFailureExcerpt(LOG.replace('exit code 1', 'execution took longer than 1h0m0s seconds'))).toEqual([
            'ERROR: Job failed: execution took longer than 1h0m0s seconds',
            ...wanted,
        ]);
    });

    test('reads what a progress bar left, and gives up on no long line', () => {
        const start = Date.now();
        const log = [
            'section_start:1:step_script\r',
            'Downloading 0%\r59%\rError: checksum mismatch\r\r',
            'A'.repeat(300_000),
            '\r'.repeat(300_000),
            'section_start:1:a['.repeat(20_000),
        ].join('\n');

        expect(gitLabFailureExcerpt(log)).toEqual(['Error: checksum mismatch']);
        expect(Date.now() - start).toBeLessThan(2000);
    });

    test('an empty log has no lines', () => {
        expect(gitLabFailureExcerpt('')).toEqual([]);
    });
});

describe('GitLabPipelines', () => {
    const repo = { host: 'git.acme.dev', owner: 'acme/web', name: 'app' };
    const PROJECT = 'projects/acme%2Fweb%2Fapp';

    function pipelinesOf(answers: Record<string, unknown>, logs: Record<string, string> = {}) {
        const asked: string[] = [];
        const reader = new GitLabPipelines({
            api: async (_host, args) => {
                const key = args.join(' ');
                asked.push(key);
                return key in answers ? { ok: true, body: answers[key] } : { ok: false, status: 404 };
            },
            text: async (_host, args) => {
                asked.push(args.join(' '));
                return logs[args.join(' ')];
            },
        });

        return { reader, asked };
    }

    const pipelineAt = (project: string, pipeline: unknown, jobs: unknown[]) => ({
        [`${project}/pipelines/7`]: pipeline,
        [`${project}/pipelines/7/jobs?per_page=100`]: jobs,
    });
    const mergeRequest = (over: Record<string, unknown> = {}) => ({
        iid: 3,
        title: 'Fix login',
        state: 'opened',
        sha: 'abc',
        project_id: 1,
        web_url: `${SITE}/merge_requests/3`,
        head_pipeline: { id: 7, project_id: 1, sha: 'abc', ref: 'refs/merge-requests/3/head' },
        ...over,
    });
    const failed = [rawJob(1, 'test', 'failed')];
    const trace = `${PROJECT}/jobs/1/trace`;

    test('reads the log of a failed job once, and shows a pipeline without its trigger jobs', async () => {
        const { reader, asked } = pipelinesOf(pipelineAt(PROJECT, rawPipeline({ status: 'failed' }), failed), {
            [trace]: LOG,
        });
        const first = await reader.readPipeline(repo, 7);

        expect(first).toMatchObject({ state: 'failed', failedRunIds: [7], jobs: [{ name: 'test' }] });
        expect(first.jobs[0]?.failure?.[0]).toBe('FAIL b.test.ts');
        expect(asked).toContain(trace);

        asked.length = 0;
        expect(await reader.readPipeline(repo, 7, first)).toEqual(first);
        expect(asked).not.toContain(trace);
    });

    test('a job that never ran says why, and a log that cannot be read is asked for again', async () => {
        const stuck = [rawJob(1, 'test', 'failed', { failure_reason: 'stuck_or_timeout_failure' })];
        const answers = pipelineAt(PROJECT, rawPipeline({ status: 'failed' }), stuck);

        const told = await pipelinesOf(answers, { [trace]: '' }).reader.readPipeline(repo, 7);
        expect(told.jobs[0]?.failure).toEqual(['stuck or timeout failure']);

        const untold = await pipelinesOf(answers).reader.readPipeline(repo, 7);
        expect(lacksLogs(untold)).toBe(true);
    });

    test('finds a failed job that a full page of newer ones leaves out', async () => {
        const many = Array.from({ length: 100 }, (_, i) => rawJob(i + 2, `job ${i}`, 'success'));
        const { reader } = pipelinesOf({
            ...pipelineAt(PROJECT, rawPipeline({ status: 'manual' }), many),
            [`${PROJECT}/pipelines/7/jobs?scope=failed&per_page=100`]: failed,
        });

        expect(await reader.readPipeline(repo, 7)).toMatchObject({ state: 'failed', jobs: { 0: { name: 'test' } } });
    });

    test('fails when the trigger jobs cannot be read for the moment', async () => {
        const answers = pipelineAt(PROJECT, rawPipeline({ status: 'manual' }), []);
        const reader = new GitLabPipelines({
            api: async (_host, args) =>
                args[0]?.includes('/bridges')
                    ? { ok: false, status: 502 }
                    : { ok: true, body: answers[args.join(' ')] },
            text: async () => undefined,
        });

        expect(reader.readPipeline(repo, 7)).rejects.toThrow();
    });

    test('gives a merge request the jobs of its pipeline, which can be started again', async () => {
        const { reader } = pipelinesOf(
            {
                [`${PROJECT}/merge_requests/3`]: mergeRequest(),
                ...pipelineAt(PROJECT, rawPipeline({ status: 'failed' }), failed),
            },
            { [trace]: LOG }
        );

        expect(await reader.readMergeRequest(repo, 3)).toMatchObject({
            title: '#3 Fix login',
            url: `${SITE}/merge_requests/3`,
            commit: 'abc',
            state: 'failed',
            failedRunIds: [7],
            jobs: [{ name: 'test' }],
        });
    });

    test('has no checks while the last commit has no pipeline', async () => {
        const old = { id: 6, project_id: 1, sha: 'old', ref: 'fix' };
        const readWith = (head_pipeline: unknown, pushedAt: number) =>
            pipelinesOf({
                [`${PROJECT}/merge_requests/3`]: mergeRequest({ head_pipeline }),
                [`${PROJECT}/merge_requests/3/versions?per_page=1`]: [{ created_at: new Date(pushedAt).toISOString() }],
            }).reader.readMergeRequest(repo, 3);
        const none = { state: 'waiting', jobs: [], commit: 'abc' };

        expect(await readWith(null, Date.now())).toMatchObject(none);
        // One is on its way right after a push, unless the push made none.
        expect(await readWith(old, Date.now() - 30_000)).toMatchObject({ ...none, expected: true });
        expect((await readWith(old, Date.now() - 10 * 60_000)).expected).toBeUndefined();
    });

    test('takes the pipeline of the merged result, and one that runs in a fork without a re-run', async () => {
        const versions = `${PROJECT}/merge_requests/3/versions?per_page=1`;
        const answers = {
            [`${PROJECT}/merge_requests/3`]: mergeRequest({
                head_pipeline: {
                    id: 7,
                    project_id: 9,
                    sha: 'merged',
                    ref: 'refs/merge-requests/3/merge',
                    created_at: at(10),
                },
            }),
            [versions]: [{ head_commit_sha: 'abc', created_at: at(9) }],
            ...pipelineAt('projects/9', rawPipeline({ status: 'failed' }), failed),
        };
        const { reader, asked } = pipelinesOf(answers);

        expect(await reader.readMergeRequest(repo, 3)).toMatchObject({
            state: 'failed',
            commit: 'abc',
            failedRunIds: [],
        });
        expect(asked).toContain('projects/9/jobs/1/trace');

        // Pushed after that pipeline was made.
        const pushed = { ...answers, [versions]: [{ head_commit_sha: 'abc', created_at: at(11) }] };
        expect(await pipelinesOf(pushed).reader.readMergeRequest(repo, 3)).toMatchObject({
            state: 'waiting',
            jobs: [],
        });
    });

    test('reads no logs of a merge request that is merged', async () => {
        const { reader, asked } = pipelinesOf({
            [`${PROJECT}/merge_requests/3`]: mergeRequest({ state: 'merged' }),
            ...pipelineAt(PROJECT, rawPipeline({ status: 'failed' }), failed),
        });

        expect(await reader.readMergeRequest(repo, 3)).toMatchObject({ closed: true });
        expect(asked).not.toContain(trace);
    });

    test('takes the pipeline that a push started, or none', async () => {
        const list = `${PROJECT}/pipelines?sha=abc&ref=release%2F1.0&per_page=20`;
        const read = (found: unknown[]) =>
            pipelinesOf({
                [list]: found,
                ...pipelineAt(PROJECT, rawPipeline({ status: 'failed' }), failed),
            }).reader.readPush(repo, 'abc', 'release/1.0');

        expect(
            await read([
                { id: 8, source: 'schedule' },
                { id: 7, source: 'push' },
            ])
        ).toMatchObject({ state: 'failed', commit: 'abc', push: { branch: 'release/1.0' }, runIds: [7] });
        expect(await read([])).toMatchObject({ state: 'waiting', jobs: [], commit: 'abc' });
    });

    test('takes the pipeline that the merge of a merge request started, with its log and a re-run', async () => {
        const readWith = (commits: Record<string, unknown>, sha: string) =>
            pipelinesOf(
                {
                    [`${PROJECT}/merge_requests/3`]: mergeRequest({
                        state: 'merged',
                        merged_at: new Date().toISOString(),
                        target_branch: 'release/1.0',
                        head_pipeline: { id: 6, project_id: 1, sha: 'abc', ref: 'fix' },
                        ...commits,
                    }),
                    [`${PROJECT}/pipelines?sha=${sha}&ref=release%2F1.0&per_page=20`]: [
                        { id: 8, source: 'schedule' },
                        { id: 7, source: 'push' },
                    ],
                    ...pipelineAt(PROJECT, rawPipeline({ status: 'failed' }), failed),
                },
                { [trace]: LOG }
            ).reader.readMergeRequest(repo, 3);

        const run = await readWith({ merge_commit_sha: 'merge', squash_commit_sha: 'squash' }, 'merge');
        expect(run).toMatchObject({
            title: '#3 Fix login',
            commit: 'abc',
            closed: true,
            settling: true,
            state: 'failed',
            failedRunIds: [7],
            merge: { commit: 'merge', branch: 'release/1.0' },
        });
        expect(run.mergedAt).toBe(run.merge!.at);
        expect(run.jobs[0]?.failure?.[0]).toBe('FAIL b.test.ts');

        // Without a merge commit the branch was moved forward.
        expect((await readWith({ squash_commit_sha: 'squash' }, 'squash')).merge?.commit).toBe('squash');
        expect((await readWith({ merge_commit_sha: null }, 'abc')).merge?.commit).toBe('abc');

        // GitLab is merging it at this moment.
        const head_pipeline = { id: 7, project_id: 1, sha: 'abc', ref: 'fix' };
        const locked = await readWith({ state: 'locked', merged_at: null, head_pipeline }, 'abc');
        expect(locked.closed).toBeUndefined();
        expect(locked.mergedAt).toBeUndefined();
    });

    test('finds the pipeline of a branch only while it goes on', async () => {
        const path = `${PROJECT}/pipelines?ref=release%2F1.0&per_page=1`;

        expect(await pipelinesOf({ [path]: [rawPipeline()] }).reader.activeRuns(repo, 'release/1.0')).toEqual([
            { id: 7, createdAt: ms(0), commit: 'abc' },
        ]);
        expect(
            await pipelinesOf({ [path]: [rawPipeline({ status: 'manual' })] }).reader.activeRuns(repo, 'release/1.0')
        ).toEqual([]);
    });

    test('starts the failed jobs again, and says so when it cannot', async () => {
        const post = `--method POST ${PROJECT}/pipelines/7/retry`;
        const { reader, asked } = pipelinesOf({ [post]: rawPipeline() });

        await reader.retry(repo, [7]);
        expect(asked).toEqual([post]);
        expect(pipelinesOf({}).reader.retry(repo, [7])).rejects.toThrow();
    });
});
