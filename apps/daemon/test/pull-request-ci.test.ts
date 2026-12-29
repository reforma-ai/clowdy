import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { PullRequestCi } from '../src/git/pullRequestCi';
import { admitInteractive } from '../src/http/interactive-socket';
import { cleanTempDirs, git, Harness, startHarness } from './helpers';

import type { CiState, GitPullRequest, GitPullRequestInfo } from '@clowdy/protocol';
import type { Place } from '../src/domain/places';
import type { CiSnapshot } from '../src/git/ciRuns';
import type { CiSource } from '../src/runs/ciRuns';

afterAll(cleanTempDirs);

const PR_URL = 'https://github.com/acme/app/pull/12';
const address = { url: PR_URL, repo: 'acme/app', number: 12, provider: 'github' as const };
const place = { folder: { id: 'fld_1', path: '/x' }, path: '/x' } as Place;

const snapshot = (state: CiState, over: Partial<CiSnapshot> = {}): CiSnapshot => ({
    title: '#12 Fix login',
    url: PR_URL,
    state,
    startedAt: 1,
    jobs: [{ id: '1', name: 'test', state, steps: [] }],
    commit: 'c1',
    runIds: [7],
    failedRunIds: state === 'failed' ? [7] : [],
    ...over,
});

const pullRequest = (over: Partial<GitPullRequest> = {}): GitPullRequestInfo => ({
    isRepository: true,
    access: 'ready',
    pullRequest: {
        number: 12,
        title: 'Fix login',
        url: PR_URL,
        state: 'open',
        base: 'main',
        head: 'feature',
        headCommit: 'c1',
        updatedAt: 1,
        checks: { state: 'none', passing: 0, failing: 0, pending: 0, skipped: 0 },
        ...over,
    },
});

const checksIn = (info: GitPullRequestInfo) => info.isRepository && info.pullRequest?.checks;

let now: number;
let reads: number;
let answer: () => Promise<CiSnapshot>;
let reran: number[][];

const source: CiSource = {
    readRun: async () => {
        throw new Error('no run is read');
    },
    readPush: async () => {
        throw new Error('not here');
    },
    activeRuns: async () => [],
    readChecks: () => {
        reads++;
        return answer();
    },
    rerunFailed: async (_place, _repo, ids) => {
        reran.push([...ids]);
    },
    repoOf: async () => ({ host: 'github.com', owner: 'acme', name: 'app' }),
};

beforeEach(() => {
    now = 1_000_000;
    reads = 0;
    reran = [];
    answer = async () => snapshot('running');
});

describe('PullRequestCi', () => {
    test('shares a read between those who ask at once or a moment later, by any spelling of the address', async () => {
        const ci = new PullRequestCi({ source, now: () => now });
        await Promise.all([ci.read(place, address), ci.read(place, { ...address, url: `${PR_URL.toUpperCase()}` })]);
        await ci.read(place, address, { maxAgeMs: 5000 });
        expect(reads).toBe(1);

        now += 5000;
        await ci.read(place, address, { maxAgeMs: 5000 });
        expect(reads).toBe(2);
    });

    test('fills in the counts of a row, reads again after a push, and leaves a merged one alone', async () => {
        const ci = new PullRequestCi({ source, now: () => now });
        expect(checksIn(await ci.withChecks('prj_1', place, pullRequest()))).toMatchObject({ state: 'pending' });
        await ci.withChecks('prj_1', place, pullRequest());
        expect(reads).toBe(1);

        answer = async () => snapshot('passed', { commit: 'c2' });
        expect(checksIn(await ci.withChecks('prj_1', place, pullRequest({ headCommit: 'c2' })))).toMatchObject({
            state: 'passing',
            passing: 1,
        });
        expect(reads).toBe(2);

        answer = async () => snapshot('passed', { commit: 'c2', closed: true });
        const merged = pullRequest({ headCommit: 'c2', state: 'merged' });
        await ci.withChecks('prj_1', place, merged);
        now += 60 * 60_000;
        await ci.withChecks('prj_1', place, merged);
        expect(reads).toBe(3);
    });

    test('reads a merged one again while its merge may still start runs', async () => {
        const ci = new PullRequestCi({ source, now: () => now });
        const merged = pullRequest({ state: 'merged' });
        answer = async () => snapshot('passed', { closed: true, settling: true });
        await ci.withChecks('prj_1', place, merged);

        now += 60_000;
        answer = async () => snapshot('failed', { closed: true, merge: { commit: 'm1', at: now } });
        expect(checksIn(await ci.withChecks('prj_1', place, merged))).toMatchObject({ state: 'failing' });

        now += 60 * 60_000;
        await ci.withChecks('prj_1', place, merged);
        expect(reads).toBe(2);
    });

    test('keeps the last counts of a row when CI cannot be read, and the row without any', async () => {
        const ci = new PullRequestCi({ source, now: () => now });
        await ci.withChecks('prj_1', place, pullRequest());
        now += 60_000;
        answer = async () => {
            throw new Error('rate limit');
        };
        expect(checksIn(await ci.withChecks('prj_1', place, pullRequest()))).toMatchObject({ state: 'pending' });

        const fresh = new PullRequestCi({ source, now: () => now });
        expect(checksIn(await fresh.withChecks('prj_1', place, pullRequest()))).toMatchObject({ state: 'none' });
    });

    test('does not give the checks of the commit before as those of a new one', async () => {
        const ci = new PullRequestCi({ source, now: () => now });
        answer = async () => snapshot('passed');
        await ci.withChecks('prj_1', place, pullRequest());

        answer = async () => {
            throw new Error('rate limit');
        };
        // Pending, so that the row asks again.
        expect(checksIn(await ci.withChecks('prj_1', place, pullRequest({ headCommit: 'c2' })))).toMatchObject({
            state: 'pending',
            passing: 0,
        });
    });

    test('knows the folder of an address that the site gave, and of no other', async () => {
        const ci = new PullRequestCi({ source, now: () => now });
        ci.watch('prj_1', PR_URL);
        expect(ci.folderOf('prj_1', PR_URL)).toBeUndefined();

        await ci.withChecks('prj_1', place, pullRequest());
        ci.watch('prj_1', PR_URL);
        expect(ci.folderOf('prj_1', PR_URL)).toBe('fld_1');
        expect(ci.folderOf('prj_2', PR_URL)).toBeUndefined();
    });

    test('does not let a read that began before a re-run bring the old result back', async () => {
        const ci = new PullRequestCi({ source, now: () => now });
        answer = async () => snapshot('failed');
        await ci.read(place, address);
        let end!: (value: CiSnapshot) => void;
        answer = () =>
            new Promise(resolve => {
                end = resolve;
            });
        const slow = ci.read(place, address);
        await ci.rerun(place, address);
        end(snapshot('failed'));
        await slow;
        expect(ci.of(PR_URL)?.snapshot.state).toBe('running');
    });

    test('does not hold a row back for a slow read, and announces what it gave', async () => {
        const announced: string[] = [];
        const ci = new PullRequestCi({
            source,
            now: () => now,
            announce: (id, _url, { state }) => announced.push(`${id} ${state}`),
        });
        let end!: (value: CiSnapshot) => void;
        answer = () =>
            new Promise(resolve => {
                end = resolve;
            });

        expect(checksIn(await ci.withChecks('prj_1', place, pullRequest()))).toMatchObject({ state: 'none' });
        end(snapshot('passed'));
        await Bun.sleep(1);
        expect(announced).toEqual(['prj_1 passing']);
    }, 10_000);

    test('takes a new result at once after a re-run, and the old one once GitHub had its time', async () => {
        const ci = new PullRequestCi({ source, now: () => now });
        answer = async () => snapshot('failed');
        await ci.rerun(place, address);
        expect(reran).toEqual([[7]]);

        now += 15_000;
        expect((await ci.read(place, address)).snapshot.state).toBe('running');
        now += 60_000;
        expect((await ci.read(place, address)).snapshot.state).toBe('failed');
    });
});

describe('the CI of a pull request over HTTP', () => {
    let h: Harness;
    afterEach(() => h.stop().catch(() => undefined));

    test("is given and started again for the repositories of the space's folders only", async () => {
        h = await startHarness({}, { ciRuns: source, prTriage: false });
        const repo = h.openRepo();
        git(repo.path, 'remote', 'add', 'origin', 'git@github.com:Acme/app.git');
        const route = `/v1/projects/${repo.id}/git/pull-request-ci`;
        const read = async (url: string) => (await h.fetch(`${route}?url=${encodeURIComponent(url)}`)).json();
        const rerun = (url: string) =>
            h.fetch(`${route}/rerun`, { method: 'POST', body: JSON.stringify({ url }) }).then(({ status }) => status);

        answer = async () => snapshot('failed', { finishedAt: 5 });
        expect(await read(PR_URL)).toEqual({
            ci: {
                url: PR_URL,
                title: '#12 Fix login',
                state: 'failed',
                startedAt: 1,
                finishedAt: 5,
                jobs: [{ id: '1', name: 'test', state: 'failed', steps: [] }],
                canRerun: true,
            },
        });
        expect(await read('https://github.com/acme/secret/pull/1')).toEqual({});
        expect(await read('not a pull request')).toEqual({});
        expect(await rerun('https://github.com/acme/secret/pull/1')).toBe(404);
        expect(reran).toEqual([]);

        expect(await rerun(PR_URL)).toBe(200);
        expect(reran).toEqual([[7]]);
        expect(
            h
                .events()
                .map(({ data }) => data)
                .filter(data => data.type === 'pullRequest.ci.changed')
                .at(-1)
        ).toMatchObject({ url: PR_URL, checks: { state: 'pending', pending: 1 } });
        expect(admitInteractive('GET', route)).toBeTruthy();
        expect(admitInteractive('POST', `${route}/rerun`)).toBeTruthy();
    });
});
