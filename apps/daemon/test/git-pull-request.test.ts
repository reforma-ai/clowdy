import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { openDatabase } from '../src/db/connection';
import { writePullRequestHistory } from '../src/db/pullRequests';
import { CommandError } from '../src/errors';
import { ForgeBranchReads } from '../src/git/comparisonBranch';
import { parseRemote } from '../src/git/githubRemote';
import { PullRequests } from '../src/git/pullRequest';
import { rollupChecks } from '../src/git/pullRequestRollup';
import { Store } from '../src/store';
import { FAKE_TOKEN, FakeGitHub } from './githubFake';
import { cleanTempDirs, git, makeRepo, REAL_GIT, startHarness, tempDir } from './helpers';

import type {
    GitBranchPullRequests,
    GitChecks,
    GitHubRepo,
    GitPullRequest,
    GitPullRequestInfo,
    GitStatus,
} from '@clowdy/protocol';
import type { Place } from '../src/domain/places';
import type { FakeReply } from './githubFake';
import type { Harness } from './helpers';

afterAll(cleanTempDirs);

const posix = process.platform !== 'win32';
/** The stand-in `gh` is a POSIX shell script: on Windows these cases are skipped, not run against another program. */
const withStandIn = posix ? describe : describe.skip;

describe('parseRemote', () => {
    const repo = (host: string, owner = 'acme', name = 'app'): GitHubRepo => ({ host, owner, name });

    test('reads the host, the owner and the name of every form of address', () => {
        expect(parseRemote('https://github.com/acme/app.git')).toEqual(repo('github.com'));
        expect(parseRemote('https://github.com/acme/app')).toEqual(repo('github.com'));
        expect(parseRemote('https://github.com/acme/app/')).toEqual(repo('github.com'));
        expect(parseRemote('git@github.com:acme/app.git')).toEqual(repo('github.com'));
        expect(parseRemote('github.com:acme/app')).toEqual(repo('github.com'));
        expect(parseRemote('ssh://git@github.com/acme/app.git')).toEqual(repo('github.com'));
        expect(parseRemote('ssh://git@git.example.com:2222/acme/app.git')).toEqual(repo('git.example.com'));
        expect(parseRemote('git://github.com/acme/app.git')).toEqual(repo('github.com'));
        expect(parseRemote('  https://GitHub.com/Acme/my.app.git\n')).toEqual(repo('github.com', 'Acme', 'my.app'));
        expect(parseRemote('git@ghe.corp.example:team/service-api.git')).toEqual(
            repo('ghe.corp.example', 'team', 'service-api')
        );
    });

    test("keeps the port of a web address, which is the server's, and drops the port of ssh", () => {
        expect(parseRemote('https://ghe.example.com:8443/acme/app.git')).toEqual(repo('ghe.example.com:8443'));
        expect(parseRemote('https://gitlab.com:443/group/app.git')).toEqual(repo('gitlab.com', 'group', 'app'));
        expect(parseRemote('https://github.com:443/acme/app.git')).toEqual(repo('github.com'));
        expect(parseRemote('http://github.com:80/acme/app.git')).toEqual(repo('github.com'));
        expect(parseRemote('http://gitlab.com:80/group/app.git')).toEqual(repo('gitlab.com', 'group', 'app'));
        expect(parseRemote('git@ssh.bitbucket.org:acme/app.git')).toEqual(repo('bitbucket.org', 'acme', 'app'));
        const azure = repo('dev.azure.com', 'acme/site/_git', 'app');
        expect(parseRemote('git@ssh.dev.azure.com:v3/acme/site/app')).toEqual(azure);
        expect(parseRemote('ssh://git@ssh.dev.azure.com/v3/acme/site/app')).toEqual(azure);
        expect(parseRemote('https://acme@dev.azure.com/acme/site/_git/app')).toEqual(azure);
        expect(parseRemote('git@ssh.dev.azure.com:v3/acme/app')).toBeUndefined();
        expect(parseRemote('https://dev.azure.com/acme/My%20Site/_git/app')).toEqual(
            repo('dev.azure.com', 'acme/My Site/_git', 'app')
        );
        expect(parseRemote('https://dev.azure.com/acme/a%2Fb/_git/app')).toBeUndefined();
        expect(parseRemote('http://gitlab.com:443/group/app.git')).toEqual(repo('gitlab.com:443', 'group', 'app'));
        expect(parseRemote('https://ghe.example.com:443/acme/app.git')).toEqual(repo('ghe.example.com:443'));
        expect(parseRemote('ssh://git@ghe.example.com:22/acme/app.git')).toEqual(repo('ghe.example.com'));
    });

    test('takes the ssh over port 443 name of GitHub for GitHub', () => {
        expect(parseRemote('ssh://git@ssh.github.com:443/acme/app.git')).toEqual(repo('github.com'));
    });

    test('leaves out a credential, whatever form it has', () => {
        for (const address of [
            'https://user:s3cret@github.com/acme/app.git',
            'https://s3cret@github.com/acme/app.git',
            'https://x-access-token:ghp_s3cret@github.com/acme/app',
            'ssh://user:s3cret@github.com/acme/app.git',
        ]) {
            const parsed = parseRemote(address);

            expect(parsed).toEqual(repo('github.com'));
            expect(JSON.stringify(parsed)).not.toContain('s3cret');
        }
    });

    test('says nothing of an address that is not host/owner/repo', () => {
        for (const address of [
            '',
            '   ',
            '/srv/git/app.git',
            '../app',
            'app',
            'C:\\work\\app',
            'C:/work/app',
            'file:///srv/git/app.git',
            'ftp://github.com/acme/app.git',
            'https://github.com/acme',
            'https://github.com/acme/app/extra',
            'https://github.com/',
            'https://github.com',
            'git@github.com:acme',
            'git@github.com:/acme/app.git',
            'https://github.com/acme/app.git?x=1',
            'https://-evil.example/acme/app',
            'https://github.com/../app',
            'https://github.com/acme/ app',
            'https://[::1]/acme/app',
        ]) {
            expect(parseRemote(address)).toBeUndefined();
        }
    });
});

describe('rollupChecks', () => {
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
        const checks = rollupChecks([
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

        expect(checks).toMatchObject({ state: 'failing', passing: 3, failing: 4, pending: 4, skipped: 1 });
        expect(checks.truncated).toBeUndefined();
    });

    test('adds up to pending when nothing failed and something is not done, passing when all are, and none when no check ran', () => {
        expect(rollupChecks([run('a', 'COMPLETED', 'SUCCESS'), run('b', 'QUEUED', null)]).state).toBe('pending');
        expect(rollupChecks([run('a', 'COMPLETED', 'SUCCESS'), run('b', 'COMPLETED', 'SKIPPED')]).state).toBe(
            'passing'
        );
        expect(rollupChecks([run('a', 'COMPLETED', 'SKIPPED')]).state).toBe('passing');
        expect(rollupChecks([])).toEqual({ state: 'none', passing: 0, failing: 0, pending: 0, skipped: 0 });
    });

    test('keeps the run that began last of a name, a commit status by its context, and the later in the list when neither has a time', () => {
        const checks = rollupChecks([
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
        const checks = rollupChecks([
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

        expect(rollupChecks(page, { more: true, state: 'FAILURE' })).toMatchObject({
            state: 'failing',
            truncated: true,
            passing: 2,
        });
        expect(rollupChecks(page, { more: true, state: 'PENDING' }).state).toBe('pending');
        expect(rollupChecks(page, { more: true, state: 'SUCCESS' }).state).toBe('passing');
        expect(rollupChecks([run('a', 'COMPLETED', 'FAILURE')], { more: true, state: 'SUCCESS' }).state).toBe(
            'failing'
        );
        // Without more checks than were read, GitHub's own total is not asked.
        expect(rollupChecks(page, { more: false, state: 'FAILURE' }).state).toBe('passing');
    });
});

/**
 * GitHub's API and the App connection, with nothing of GitHub behind them: the GraphQL read of a branch answers what `reply` set for that branch (and page cursor), and an
 * empty answer for any other.
 */
class StandIn extends FakeGitHub {
    readonly #replies = new Map<string, FakeReply>();

    constructor() {
        super();
        this.on(request => {
            if (request.path !== '/graphql') return undefined;
            const { query, variables } = request.body as {
                query: string;
                variables: { head: string; cursor?: string };
            };
            const state = /states: \[(OPEN|MERGED)\]/.exec(query)?.[1] ?? '';
            return this.#replies.get(`${variables.head}:${variables.cursor ?? ''}:${state}`) ?? { body: {} };
        });
    }

    /** What the API answers when asked for `branch`. */
    reply(branch: string, reply: FakeReply, cursor = '', state = ''): void {
        this.#replies.set(`${branch}:${cursor}:${state}`, reply);
    }

    signOut(): void {
        this.signedIn = false;
    }

    signIn(): void {
        this.signedIn = true;
    }

    /** The reads of pull requests, as the branch each asked for. */
    reads(): string[] {
        return this.graphqlVariables().map(variables => String(variables.head));
    }
}

/** A pull request as GitHub's GraphQL answers it. */
function node(
    fields: Record<string, unknown> = {},
    contexts: unknown[] = [],
    rollupState: string | null = 'SUCCESS',
    hasNextPage = false
): Record<string, unknown> {
    return {
        number: 7,
        title: 'Add the weekend rate',
        state: 'OPEN',
        url: 'https://github.com/acme/app/pull/7',
        isDraft: false,
        baseRefName: 'main',
        headRefName: 'feature',
        headRefOid: '0'.repeat(40),
        updatedAt: '2026-11-20T10:00:00Z',
        isCrossRepository: false,
        headRepositoryOwner: { login: 'acme' },
        reviewDecision: null,
        mergeStateStatus: 'CLEAN',
        mergeable: 'MERGEABLE',
        commits: {
            nodes: [
                {
                    commit: {
                        statusCheckRollup:
                            rollupState === null
                                ? null
                                : { state: rollupState, contexts: { nodes: contexts, pageInfo: { hasNextPage } } },
                    },
                },
            ],
        },
        ...fields,
    };
}

/** What GitHub's GraphQL answers to the read of a branch. */
const graphql = (nodes: unknown[], defaultBranch = 'main') => ({
    data: { repository: { defaultBranchRef: { name: defaultBranch }, pullRequests: { nodes } } },
});

const historyPage = (nodes: unknown[], endCursor?: string) => ({
    data: {
        repository: {
            pullRequests: { nodes, pageInfo: { hasNextPage: endCursor !== undefined, endCursor } },
        },
    },
});

/** GitHub's lightweight history node. History asks for the head commit, and not for checks or mergeability. */
const historyNode = (number: number, state = 'OPEN', extra: Record<string, unknown> = {}) => ({
    number,
    title: `Pull request ${number}`,
    state,
    url: `https://github.com/acme/app/pull/${number}`,
    isDraft: false,
    baseRefName: 'main',
    headRefName: 'feature',
    updatedAt: '2026-11-20T10:00:00Z',
    isCrossRepository: false,
    headRepositoryOwner: { login: 'acme' },
    ...extra,
});

const checkRun = (name: string, status: string, conclusion: string | null) => ({
    __typename: 'CheckRun',
    name,
    status,
    conclusion,
    startedAt: '2026-11-20T10:00:00Z',
});

/** A place at a checkout, as `resolvePlace` makes one for a folder. */
const placeAt = (path: string): Place => ({ folder: { id: 'fld_test', path }, path });

/** A repository on the branch `feature`, one commit past `main`, whose `origin` is at `address` (none when it is `null`). */
function repoOn(address: string | null = 'https://github.com/acme/app.git'): {
    path: string;
    place: Place;
    main: string;
    head: string;
} {
    const path = makeRepo(tempDir('git-pull-request'), 'app');
    const main = git(path, 'rev-parse', 'HEAD');

    git(path, 'checkout', '-q', '-b', 'feature');
    writeFileSync(join(path, 'feature.txt'), 'one\n');
    git(path, 'add', '.');
    git(path, 'commit', '-q', '-m', 'Feature work');

    if (address !== null) git(path, 'remote', 'add', 'origin', address);

    return { path, place: placeAt(path), main, head: git(path, 'rev-parse', 'HEAD') };
}

/** Adds a commit on the branch that is checked out. */
function commitMore(path: string, name = 'more.txt'): string {
    writeFileSync(join(path, name), 'more\n');
    git(path, 'add', '.');
    git(path, 'commit', '-q', '-m', `Add ${name}`);

    return git(path, 'rev-parse', 'HEAD');
}

/** Runs `action` with a `git` on the daemon's `PATH` that dies without an answer when it is asked for a commit (`<ref>^{commit}`), as one killed for the time does. */
async function withGitSilentOnCommits<T>(action: () => Promise<T>): Promise<T> {
    const bin = tempDir('git-silent');
    const path = process.env.PATH;

    writeFileSync(
        join(bin, 'git'),
        `#!/bin/sh\ncase "$*" in *'^{commit}'*) kill -9 $$ ;; esac\nexec ${REAL_GIT} "$@"\n`
    );
    chmodSync(join(bin, 'git'), 0o755);
    process.env.PATH = `${bin}:${path}`;

    try {
        return await action();
    } finally {
        process.env.PATH = path;
    }
}

/** What a read of a place that is a repository answers: the answer is checked to be one. */
function ready(info: GitPullRequestInfo): Extract<GitPullRequestInfo, { isRepository: true }> {
    if (!info.isRepository) throw new Error('The place is not a repository');

    return info;
}

withStandIn('PullRequests', () => {
    let gh: StandIn;
    let now: number;
    let pullRequests: PullRequests;

    beforeEach(() => {
        gh = new StandIn();
        now = 1_000_000;
        pullRequests = new PullRequests({ github: gh.tokens, fetch: gh.fetch, now: () => now });
    });

    afterEach(() => {
        pullRequests.stop();
    });

    /** Reads the place and gives back what it says of its pull request. */
    async function pullRequestOf(place: Place): Promise<GitPullRequest | undefined> {
        return ready(await pullRequests.read(place)).pullRequest;
    }

    describe('access', () => {
        test('a mode reset discards a previously ready App answer after access is revoked', async () => {
            const { place } = repoOn();
            gh.reply('feature', { body: graphql([]) });
            expect(ready(await pullRequests.read(place))).toMatchObject({ access: 'ready', gitHubCreate: true });
            gh.signOut();
            pullRequests.clearModeCache();
            const fresh = ready(await pullRequests.read(place));
            expect(fresh.access).toBe('grant_required');
            expect(fresh.gitHubCreate).toBeUndefined();
        });

        test('reads a granted repository with the app token, on the API origin only, refusing redirects', async () => {
            const { place } = repoOn();

            gh.reply('feature', { body: graphql([node()]) });

            expect((await pullRequestOf(place))?.number).toBe(7);
            expect(gh.requests).toHaveLength(1);
            const [request] = gh.requests;
            expect(request).toMatchObject({ method: 'POST', url: 'https://api.github.com/graphql', redirect: 'error' });
            expect(request!.headers.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
            expect(request!.headers['x-github-api-version']).toBe('2022-11-28');
        });

        test('says grant_required when no account is connected, without a request', async () => {
            const { place } = repoOn();

            gh.signOut();

            expect(await pullRequests.read(place)).toEqual({
                isRepository: true,
                access: 'grant_required',
                repo: { host: 'github.com', owner: 'acme', name: 'app' },
            });
            expect(gh.requests).toEqual([]);
        });

        test('says grant_required for a repository not granted to the app, and reads it once it is', async () => {
            const { place } = repoOn('https://github.com/acme/private.git');

            expect(await pullRequests.read(place)).toEqual({
                isRepository: true,
                access: 'grant_required',
                repo: { host: 'github.com', owner: 'acme', name: 'private' },
            });
            expect(gh.requests).toEqual([]);

            // Not kept: a grant shows at the next read.
            gh.grant('acme/private');
            gh.reply('feature', { body: graphql([]) });
            expect(await pullRequests.read(place)).toMatchObject({ access: 'ready' });
        });

        test('says grant_required for a detached HEAD on a repository not granted, ready for a granted one, and reads no pull request', async () => {
            const granted = repoOn();
            const denied = repoOn('https://github.com/acme/private.git');
            git(granted.path, 'checkout', '-q', '--detach');
            git(denied.path, 'checkout', '-q', '--detach');

            expect(ready(await pullRequests.read(granted.place)).access).toBe('ready');
            expect(ready(await pullRequests.read(denied.place)).access).toBe('grant_required');
            gh.signOut();
            now += 6000;
            expect(ready(await pullRequests.read(denied.place)).access).toBe('grant_required');
            expect(gh.requests).toEqual([]);
        });

        test('is unavailable when GitHub cannot be asked, and keeps no failure', async () => {
            const { place } = repoOn();

            gh.unreachable = true;
            await expect(pullRequests.read(place)).rejects.toMatchObject({ code: 'unavailable' });

            gh.unreachable = false;
            gh.reply('feature', 'network');
            await expect(pullRequests.read(place)).rejects.toMatchObject({
                code: 'unavailable',
                message: "GitHub didn't answer",
            });

            gh.reply('feature', { body: graphql([node()]) });
            expect((await pullRequestOf(place))?.number).toBe(7);
        });

        test('says a rate limit in our words, whether GitHub answers 403 with no remaining requests, 429 or a GraphQL error', async () => {
            const { place } = repoOn();

            gh.reply('feature', {
                status: 403,
                body: { message: 'API rate limit exceeded for user' },
                headers: { 'x-ratelimit-remaining': '0' },
            });
            await expect(pullRequests.read(place)).rejects.toMatchObject({ message: "GitHub's rate limit is reached" });

            gh.reply('feature', { status: 429, body: {} });
            await expect(pullRequests.read(place)).rejects.toMatchObject({ message: "GitHub's rate limit is reached" });

            gh.reply('feature', { body: { data: { repository: null }, errors: [{ type: 'RATE_LIMITED' }] } });
            await expect(pullRequests.read(place)).rejects.toMatchObject({ message: "GitHub's rate limit is reached" });
        });

        test('takes a token GitHub rejects (HTTP 401) as no connected account, and does not keep it', async () => {
            const { place } = repoOn();

            gh.reply('feature', { status: 401, body: { message: 'Bad credentials' } });
            expect(ready(await pullRequests.read(place)).access).toBe('grant_required');

            gh.reply('feature', { body: graphql([node()]) });
            expect((await pullRequestOf(place))?.number).toBe(7);
        });

        test('says unsupported for a GitHub Enterprise host, and asks nothing', async () => {
            const ssh = repoOn('git@ghe.example.com:team/app.git');
            const web = repoOn('https://ghe.example.com/team/app.git');
            const port = repoOn('https://github.com:8443/acme/app.git');

            expect(await pullRequests.read(ssh.place)).toEqual({
                isRepository: true,
                access: 'unsupported',
                repo: { host: 'ghe.example.com', owner: 'team', name: 'app' },
            });
            expect(ready(await pullRequests.read(web.place)).access).toBe('unsupported');
            expect(ready(await pullRequests.read(port.place)).access).toBe('unsupported');
            expect(gh.requests).toEqual([]);
        });

        test('identifies GitLab and nested unknown hosts without a request', async () => {
            const gitlab = repoOn('https://user:secret@gitlab.com/group/subgroup/app.git');
            const unknown = repoOn('git@git.example.com:group/subgroup/app.git');
            const standardPort = repoOn('https://gitlab.com:443/group/app.git');

            expect(await pullRequests.read(gitlab.place)).toEqual({
                isRepository: true,
                access: 'unsupported',
                repo: { host: 'gitlab.com', owner: 'group/subgroup', name: 'app' },
                gitLabCreate: true,
            });
            expect(await pullRequests.read(standardPort.place)).toEqual({
                isRepository: true,
                access: 'unsupported',
                repo: { host: 'gitlab.com', owner: 'group', name: 'app' },
                gitLabCreate: true,
            });
            expect(await pullRequests.read(unknown.place)).toEqual({
                isRepository: true,
                access: 'unknown_host',
                repo: { host: 'git.example.com', owner: 'group/subgroup', name: 'app' },
            });
            expect(gh.requests).toEqual([]);
        });

        test('offers GitLab creation only when every effective push URL names the fetch project', async () => {
            const { path, place } = repoOn('https://user:secret@gitlab.com/group/subgroup/app.git');
            git(path, 'remote', 'set-url', '--add', '--push', 'origin', 'git@gitlab.com:group/subgroup/app.git');
            git(path, 'remote', 'set-url', '--add', '--push', 'origin', 'https://gitlab.com/group/subgroup/app.git');
            expect(await pullRequests.read(place)).toEqual({
                isRepository: true,
                access: 'unsupported',
                repo: { host: 'gitlab.com', owner: 'group/subgroup', name: 'app' },
                gitLabCreate: true,
            });

            git(path, 'remote', 'set-url', '--add', '--push', 'origin', 'git@gitlab.com:group/other.git');
            expect(await pullRequests.read(place)).toEqual({
                isRepository: true,
                access: 'unsupported',
                repo: { host: 'gitlab.com', owner: 'group/subgroup', name: 'app' },
            });
        });

        test('does not offer GitHub browser creation without App access even for matching push destinations', async () => {
            const { path, place } = repoOn('https://user:secret@github.com/acme/app.git');
            gh.signOut();
            git(path, 'remote', 'set-url', '--add', '--push', 'origin', 'git@github.com:acme/app.git');
            git(path, 'remote', 'set-url', '--add', '--push', 'origin', 'https://github.com:443/acme/app.git');
            git(path, 'remote', 'set-url', '--add', '--push', 'origin', 'ssh://git@ssh.github.com:443/acme/app.git');
            expect(await pullRequests.read(place)).toEqual({
                isRepository: true,
                access: 'grant_required',
                repo: { host: 'github.com', owner: 'acme', name: 'app' },
            });
            git(path, 'remote', 'set-url', '--add', '--push', 'origin', 'git@github.com:acme/other.git');
            expect(await pullRequests.read(place)).toEqual({
                isRepository: true,
                access: 'grant_required',
                repo: { host: 'github.com', owner: 'acme', name: 'app' },
            });
        });

        test('does not identify a custom SSH port or a web URL at the SSH host as GitHub.com', async () => {
            const customFetch = repoOn('ssh://git@github.com:2222/acme/app.git');
            const customPush = repoOn('https://github.com/acme/app.git');
            const webSshHost = repoOn('https://ssh.github.com/acme/app.git');
            git(customPush.path, 'remote', 'set-url', '--push', 'origin', 'ssh://git@github.com:2222/acme/app.git');
            gh.signOut();
            expect(await pullRequests.read(customFetch.place)).not.toHaveProperty('gitHubCreate');
            expect(await pullRequests.read(customPush.place)).not.toHaveProperty('gitHubCreate');
            expect(await pullRequests.read(webSshHost.place)).not.toHaveProperty('gitHubCreate');
        });

        test('does not offer GitLab creation when origin pushes to another host', async () => {
            const { path, place } = repoOn('https://gitlab.com/group/app.git');
            git(path, 'remote', 'set-url', '--push', 'origin', 'git@git.example.com:group/app.git');
            expect(await pullRequests.read(place)).toEqual({
                isRepository: true,
                access: 'unsupported',
                repo: { host: 'gitlab.com', owner: 'group', name: 'app' },
            });
        });

        test('says there is no remote for a repository with no origin, and asks nothing', async () => {
            const { place } = repoOn(null);

            expect(await pullRequests.read(place)).toEqual({ isRepository: true, access: 'no_remote' });
            expect(gh.requests).toEqual([]);
        });

        test('says there is no remote for an origin that is not host/owner/repo, a remote of another name does not count', async () => {
            const local = repoOn('/srv/git/app.git');
            const other = repoOn(null);

            git(other.path, 'remote', 'add', 'upstream', 'https://github.com/acme/app.git');

            expect(await pullRequests.read(local.place)).toEqual({ isRepository: true, access: 'no_remote' });
            expect(await pullRequests.read(other.place)).toEqual({ isRepository: true, access: 'no_remote' });
            expect(gh.requests).toEqual([]);
        });

        test('says a folder that is not a repository is none', async () => {
            expect(await pullRequests.read(placeAt(tempDir('plain')))).toEqual({ isRepository: false });
            expect(gh.requests).toEqual([]);
        });

        test('never runs gh, even when one is first on the PATH', async () => {
            const { place } = repoOn();
            const bin = tempDir('trap-gh');
            const ran = join(bin, 'ran');
            writeFileSync(join(bin, 'gh'), `#!/bin/sh\ntouch '${ran}'\nexit 0\n`);
            chmodSync(join(bin, 'gh'), 0o755);
            const path = process.env.PATH;
            process.env.PATH = `${bin}:${path}`;
            try {
                gh.reply('feature', { body: graphql([node()]) });
                expect((await pullRequestOf(place))?.number).toBe(7);
                gh.signOut();
                now += 60_000;
                expect(ready(await pullRequests.read(place)).access).toBe('grant_required');
            } finally {
                process.env.PATH = path;
            }
            expect(existsSync(ran)).toBe(false);
        });
    });

    describe('the read', () => {
        test.each([
            ['refs/remotes/upstream/release', 'refs/heads/upstream/release', 'upstream%2Frelease'],
            ['refs/heads/origin/dev', 'refs/remotes/origin/dev', 'dev'],
        ])('does not substitute a different target with the same short name for %s', async (base, other, webName) => {
            const { main, path, place } = repoOn();
            git(path, 'update-ref', base, main);
            git(path, 'update-ref', other, main);
            gh.reply('feature', { body: graphql([]) });
            gh.route('GET', `/repos/acme/app/branches/${webName}`, {
                body: { name: decodeURIComponent(webName), protected: true },
            });
            place.workspace = {
                id: 'workspace',
                projectId: 'project',
                folderId: place.folder.id,
                path,
                comparisonBase: base,
                managed: false,
                ready: true,
                createdAt: 0,
            };

            expect(ready(await pullRequests.read(place, true)).comparisonBranch).toBeUndefined();
            expect(gh.requests.map(request => request.path)).toEqual(['/graphql']);
        });

        test('asks GitHub once for the branch with the repository and the branch as variables', async () => {
            const { place } = repoOn('https://github.com/acme/app.git');

            gh.reply('feature', { body: graphql([]) });
            await pullRequests.read(place);

            expect(gh.requests).toHaveLength(1);
            const body = gh.requests[0]!.body as { query: string; variables: unknown };

            expect(body.variables).toEqual({ owner: 'acme', name: 'app', head: 'feature' });
            expect(body.query).toMatch(
                /^query\(\$owner: String!, \$name: String!, \$head: String!\) \{ repository\(owner: \$owner, name: \$name\)/
            );
            expect(body.query).toContain(
                'pullRequests(headRefName: $head, first: 20, orderBy: { field: CREATED_AT, direction: DESC })'
            );
            expect(body.query).toContain('statusCheckRollup { state contexts(first: 100)');
            expect(body.query).toContain('reviewDecision mergeStateStatus mergeable');
            expect(body.query).not.toMatch(/detailsUrl|targetUrl/);
        });

        test('answers an open pull request with the CI summary', async () => {
            const { place, head } = repoOn();

            gh.reply('feature', {
                body: graphql([
                    node(
                        { headRefOid: head, reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BLOCKED' },
                        [
                            checkRun('lint', 'COMPLETED', 'SUCCESS'),
                            checkRun('unit', 'COMPLETED', 'FAILURE'),
                            checkRun('e2e', 'IN_PROGRESS', null),
                            {
                                __typename: 'StatusContext',
                                context: 'ci/legacy',
                                state: 'SUCCESS',
                                createdAt: '2026-11-20T10:00:00Z',
                            },
                        ],
                        'FAILURE'
                    ),
                ]),
            });

            const info = ready(await pullRequests.read(place));

            expect(info).toEqual({
                isRepository: true,
                access: 'ready',
                repo: { host: 'github.com', owner: 'acme', name: 'app' },
                gitHubCreate: true,
                pullRequest: {
                    number: 7,
                    title: 'Add the weekend rate',
                    url: 'https://github.com/acme/app/pull/7',
                    state: 'open',
                    base: 'main',
                    head: 'feature',
                    headCommit: head,
                    updatedAt: Date.parse('2026-11-20T10:00:00Z'),
                    reviewDecision: 'review_required',
                    mergeability: 'blocked',
                    checks: {
                        state: 'failing',
                        passing: 2,
                        failing: 1,
                        pending: 1,
                        skipped: 0,
                    },
                },
            });
        });

        test('answers a draft, and an open pull request that GitHub has not yet worked out or that conflicts', async () => {
            const { place } = repoOn();

            gh.reply('feature', { body: graphql([node({ isDraft: true, mergeStateStatus: 'DRAFT' })]) });
            expect(await pullRequestOf(place)).toMatchObject({ state: 'draft', checks: { state: 'none' } });
            expect((await pullRequestOf(place))?.mergeability).toBeUndefined();

            now += 20_000;
            gh.reply('feature', {
                body: graphql([node({ isDraft: true, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' })]),
            });
            expect(await pullRequestOf(place)).toMatchObject({ state: 'draft', mergeability: 'conflicts' });

            now += 20_000;
            gh.reply('feature', {
                body: graphql(
                    [node({ mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN', reviewDecision: 'APPROVED' })],
                    'main'
                ),
            });
            expect(await pullRequestOf(place)).toMatchObject({ state: 'open', reviewDecision: 'approved' });
            expect((await pullRequestOf(place))?.mergeability).toBeUndefined();

            now += 20_000;
            gh.reply('feature', {
                body: graphql([
                    node({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY', reviewDecision: 'CHANGES_REQUESTED' }),
                ]),
            });
            expect(await pullRequestOf(place)).toMatchObject({
                state: 'open',
                mergeability: 'conflicts',
                reviewDecision: 'changes_requested',
            });

            now += 20_000;
            gh.reply('feature', { body: graphql([node({ mergeStateStatus: 'CLEAN' })]) });
            expect(await pullRequestOf(place)).toMatchObject({ mergeability: 'mergeable' });
        });

        test('answers a pull request with no check, and one whose commit has no rollup', async () => {
            const { place } = repoOn();

            gh.reply('feature', { body: graphql([node({}, [], null)]) });

            expect((await pullRequestOf(place))?.checks).toEqual({
                state: 'none',
                passing: 0,
                failing: 0,
                pending: 0,
                skipped: 0,
            });
        });

        test('says a branch with no pull request is ready, with none', async () => {
            const { place } = repoOn();

            gh.reply('feature', { body: graphql([]) });

            expect(await pullRequests.read(place)).toEqual({
                isRepository: true,
                access: 'ready',
                repo: { host: 'github.com', owner: 'acme', name: 'app' },
                gitHubCreate: true,
            });
        });

        test('keeps a merged pull request when the branch has nothing new, and drops it once HEAD has moved past it', async () => {
            const { place, path, head } = repoOn();

            gh.reply('feature', { body: graphql([node({ state: 'MERGED', headRefOid: head })]) });

            expect(await pullRequestOf(place)).toMatchObject({ number: 7, state: 'merged' });
            expect((await pullRequestOf(place))?.mergeability).toBeUndefined();

            // New work on the branch: the merged pull request is about what was there, and the branch has none.
            commitMore(path);
            expect(await pullRequests.read(place)).toEqual({
                isRepository: true,
                access: 'ready',
                repo: { host: 'github.com', owner: 'acme', name: 'app' },
                gitHubCreate: true,
            });
        });

        test('picks up a new open pull request on a branch whose old one merged', async () => {
            const { place, path, head } = repoOn();

            gh.reply('feature', { body: graphql([node({ state: 'MERGED', headRefOid: head })]) });
            expect(await pullRequestOf(place)).toMatchObject({ number: 7, state: 'merged' });

            const next = commitMore(path);

            gh.reply('feature', {
                body: graphql([
                    node({ number: 9, url: 'https://github.com/acme/app/pull/9', headRefOid: next }),
                    node({ state: 'MERGED', headRefOid: head }),
                ]),
            });
            expect(await pullRequestOf(place)).toMatchObject({ number: 9, state: 'open', headCommit: next });
        });

        test('keeps a closed pull request as it keeps a merged one, and drops it the same way', async () => {
            const { place, path, head } = repoOn();

            gh.reply('feature', { body: graphql([node({ state: 'CLOSED', headRefOid: head })]) });
            expect(await pullRequestOf(place)).toMatchObject({ number: 7, state: 'closed' });

            commitMore(path);
            expect(await pullRequestOf(place)).toBeUndefined();
        });

        test('keeps a merged pull request that is ahead of HEAD, or whose commit the repository does not have', async () => {
            const { place, path, head } = repoOn();
            const ahead = commitMore(path);

            git(path, 'reset', '-q', '--hard', head);

            // The pull request's branch has a commit more than the place (someone pushed): HEAD is among its commits.
            gh.reply('feature', { body: graphql([node({ state: 'MERGED', headRefOid: ahead })]) });
            expect(await pullRequestOf(place)).toMatchObject({ state: 'merged' });

            // The place has never fetched what the pull request's branch is at: it cannot say, and keeps it.
            now += 20_000;
            gh.reply('feature', { body: graphql([node({ state: 'MERGED', headRefOid: 'a'.repeat(40) })]) });
            expect(await pullRequestOf(place)).toMatchObject({ state: 'merged' });

            // A hash that is none is not given to git at all.
            now += 20_000;
            gh.reply('feature', { body: graphql([node({ state: 'MERGED', headRefOid: '--all' })]) });
            expect(await pullRequestOf(place)).toMatchObject({ state: 'merged' });

            // A branch that diverged from the pull request's branch has commits it lacks.
            now += 20_000;
            git(path, 'checkout', '-q', '-b', 'other', head);
            gh.reply('other', { body: graphql([node({ state: 'MERGED', headRefOid: ahead, headRefName: 'other' })]) });
            commitMore(path, 'other.txt');
            expect(await pullRequestOf(place)).toBeUndefined();
        });

        test('keeps a merged pull request that HEAD has moved past when git does not answer whether it has the commit', async () => {
            const { place, path, head } = repoOn();

            commitMore(path);
            gh.reply('feature', { body: graphql([node({ state: 'MERGED', headRefOid: head })]) });

            expect(await withGitSilentOnCommits(() => pullRequestOf(place))).toMatchObject({
                number: 7,
                state: 'merged',
            });
        });

        test('never drops an open pull request, however far the branch has moved', async () => {
            const { place, path } = repoOn();

            commitMore(path);
            gh.reply('feature', { body: graphql([node({ headRefOid: 'b'.repeat(40) })]) });

            expect(await pullRequestOf(place)).toMatchObject({ state: 'open' });
        });

        test('prefers an open pull request to a newer merged one, and the newest open one among several', async () => {
            const { place, head } = repoOn();

            gh.reply('feature', {
                body: graphql([
                    node({ number: 9, state: 'MERGED', headRefOid: head }),
                    node({ number: 5, headRefOid: head }),
                    node({ number: 8, headRefOid: head }),
                    node({ number: 3, state: 'CLOSED', headRefOid: head }),
                ]),
            });

            expect(await pullRequestOf(place)).toMatchObject({ number: 8, state: 'open' });
        });

        test('takes the newest of those that are not open when none is', async () => {
            const { place, head } = repoOn();

            gh.reply('feature', {
                body: graphql([
                    node({ number: 4, state: 'CLOSED', headRefOid: head }),
                    node({ number: 9, state: 'MERGED', headRefOid: head }),
                    node({ number: 6, state: 'CLOSED', headRefOid: head }),
                ]),
            });

            expect(await pullRequestOf(place)).toMatchObject({ number: 9, state: 'merged' });
        });

        test('skips a pull request that comes from a fork, whichever way GitHub says so', async () => {
            const { place, head } = repoOn();

            gh.reply('feature', {
                body: graphql([
                    node({
                        number: 12,
                        isCrossRepository: true,
                        headRepositoryOwner: { login: 'stranger' },
                        headRefOid: head,
                    }),
                    node({
                        number: 11,
                        isCrossRepository: false,
                        headRepositoryOwner: { login: 'Stranger' },
                        headRefOid: head,
                    }),
                    node({ number: 10, isCrossRepository: true, headRepositoryOwner: null, headRefOid: head }),
                ]),
            });
            expect(await pullRequestOf(place)).toBeUndefined();

            now += 20_000;
            gh.reply('feature', {
                body: graphql([
                    node({ number: 12, isCrossRepository: true, headRepositoryOwner: { login: 'stranger' } }),
                    node({ number: 7, headRepositoryOwner: { login: 'ACME' } }),
                ]),
            });
            expect(await pullRequestOf(place)).toMatchObject({ number: 7 });
        });

        test("counts only an open pull request on the repository's default branch", async () => {
            const { place, path } = repoOn();

            git(path, 'checkout', '-q', 'main');
            gh.reply('main', { body: graphql([node({ number: 3, state: 'MERGED', headRefName: 'main' })], 'main') });
            expect(await pullRequestOf(place)).toBeUndefined();

            now += 20_000;
            gh.reply('main', {
                body: graphql(
                    [
                        node({ number: 3, state: 'MERGED', headRefName: 'main' }),
                        node({ number: 4, headRefName: 'main' }),
                    ],
                    'main'
                ),
            });
            expect(await pullRequestOf(place)).toMatchObject({ number: 4 });

            // Another branch is not the default one: its merged pull request counts.
            now += 20_000;
            git(path, 'checkout', '-q', 'feature');
            gh.reply('feature', {
                body: graphql([node({ state: 'MERGED', headRefOid: git(path, 'rev-parse', 'HEAD') })], 'main'),
            });
            expect(await pullRequestOf(place)).toMatchObject({ state: 'merged' });
        });

        test('says a branch with a slash is looked up by its own name', async () => {
            const { place, path } = repoOn();

            git(path, 'checkout', '-q', '-b', 'user/fix-it');
            gh.reply('user/fix-it', { body: graphql([node({ headRefName: 'user/fix-it' })]) });

            expect(await pullRequestOf(place)).toMatchObject({ head: 'user/fix-it' });
            expect(gh.reads()).toEqual(['user/fix-it']);
        });

        test('keeps what a read answers when GitHub adds errors to it', async () => {
            const { place } = repoOn();

            gh.reply('feature', {
                body: { ...graphql([node()]), errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible' }] },
            });

            expect(await pullRequestOf(place)).toMatchObject({ number: 7 });
        });

        test('keeps a pull request whose node lacks its number, address or state out of the choice', async () => {
            const { place } = repoOn();

            gh.reply('feature', {
                body: graphql([
                    null,
                    'text',
                    { state: 'OPEN' },
                    node({ url: undefined }),
                    node({ number: 99, url: 'file:///etc/passwd' }),
                    node({ state: 'DRAFT' }),
                    node({ number: 5 }),
                ]),
            });

            expect(await pullRequestOf(place)).toMatchObject({ number: 5 });
        });

        test("reads the first hundred checks and says there are more, taking GitHub's own total into account", async () => {
            const { place } = repoOn();
            const many = Array.from({ length: 100 }, (_, index) =>
                checkRun(`job ${String(index).padStart(3, '0')}`, 'COMPLETED', 'SUCCESS')
            );

            gh.reply('feature', { body: graphql([node({}, many, 'PENDING', true)]) });

            const checks = (await pullRequestOf(place))?.checks as GitChecks;

            expect(checks).toMatchObject({ state: 'pending', truncated: true, passing: 100 });
        });
    });

    describe('a read that fails', () => {
        const expectUnavailable = async (read: Promise<unknown>, message: string) => {
            const error = await read.then(
                () => undefined,
                (failure: unknown) => failure
            );

            expect(error).toBeInstanceOf(CommandError);
            expect(error).toMatchObject({ code: 'unavailable', message });
        };

        test('is unavailable with a short reason, never an answer that says there is none', async () => {
            const { place } = repoOn();

            gh.reply('feature', { status: 502, body: { message: 'Bad gateway' } });
            await expectUnavailable(pullRequests.read(place), "GitHub didn't answer");

            gh.reply('feature', 'network');
            await expectUnavailable(pullRequests.read(place), "GitHub didn't answer");

            gh.reply('feature', {
                status: 403,
                body: { message: 'API rate limit exceeded for user ID 1' },
            });
            await expectUnavailable(pullRequests.read(place), "GitHub's rate limit is reached");

            gh.reply('feature', {
                body: {
                    data: { repository: null },
                    errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }],
                },
            });
            await expectUnavailable(pullRequests.read(place), "GitHub's rate limit is reached");

            gh.reply('feature', { status: 403, body: { message: 'Resource not accessible by integration' } });
            await expectUnavailable(pullRequests.read(place), 'GitHub refused the request');

            gh.reply('feature', { status: 418, body: { message: 'something nobody expected' } });
            await expectUnavailable(pullRequests.read(place), "GitHub's answer couldn't be read");
        });

        test('is unavailable for a repository the account cannot see, and for an answer that cannot be read', async () => {
            const { place } = repoOn();

            gh.reply('feature', {
                body: {
                    data: { repository: null },
                    errors: [
                        {
                            type: 'NOT_FOUND',
                            path: ['repository'],
                            message: "Could not resolve to a Repository with the name 'acme/app'.",
                        },
                    ],
                },
            });
            await expectUnavailable(
                pullRequests.read(place),
                "GitHub doesn't show this repository to the connected account"
            );

            gh.reply('feature', { status: 404, body: { message: 'Not Found' } });
            await expectUnavailable(
                pullRequests.read(place),
                "GitHub doesn't show this repository to the connected account"
            );

            gh.reply('feature', { body: undefined });
            await expectUnavailable(pullRequests.read(place), "GitHub's answer couldn't be read");

            gh.reply('feature', { body: { data: { repository: { pullRequests: {} } } } });
            await expectUnavailable(pullRequests.read(place), "GitHub's answer couldn't be read");
        });

        test('keeps no failure: the next read asks again, and a read that succeeds is kept', async () => {
            const { place } = repoOn();

            gh.reply('feature', { status: 502, body: {} });
            await expectUnavailable(pullRequests.read(place), "GitHub didn't answer");
            await expectUnavailable(pullRequests.read(place), "GitHub didn't answer");
            expect(gh.reads()).toHaveLength(2);

            gh.reply('feature', { body: graphql([node()]) });
            expect(await pullRequestOf(place)).toMatchObject({ number: 7 });
            await pullRequestOf(place);
            expect(gh.reads()).toHaveLength(3);
        });

        test('is unavailable when the daemon is stopping', async () => {
            const { place } = repoOn();

            pullRequests.stop();

            await expectUnavailable(pullRequests.read(place), 'The daemon is stopping');
        });
    });

    describe('what is not asked', () => {
        test('reads no pull request for a detached HEAD, only whether the repository is granted', async () => {
            const { place, path } = repoOn();

            git(path, 'checkout', '-q', '--detach');

            expect(await pullRequests.read(place)).toEqual({
                isRepository: true,
                access: 'ready',
                repo: { host: 'github.com', owner: 'acme', name: 'app' },
                gitHubCreate: true,
            });
            expect(gh.requests).toEqual([]);
        });

        test('reads no pull request for a branch with no commit yet', async () => {
            const path = join(tempDir('git-pull-request'), 'fresh');

            mkdirSync(path);
            git(path, 'init', '-q', '-b', 'topic');
            git(path, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');

            expect(await pullRequests.read(placeAt(path))).toEqual({
                isRepository: true,
                access: 'ready',
                repo: { host: 'github.com', owner: 'acme', name: 'app' },
                gitHubCreate: true,
            });
            expect(gh.requests).toEqual([]);
        });
    });

    describe('the cache', () => {
        test('shares one read among the windows that ask at once, and keeps its answer for fifteen seconds', async () => {
            const { place } = repoOn();

            gh.reply('feature', { body: graphql([node()]) });

            const answers = await Promise.all([
                pullRequests.read(place),
                pullRequests.read(place),
                pullRequests.read(place),
            ]);

            expect(answers[1]).toEqual(answers[0]);
            expect(answers[2]).toEqual(answers[0]);
            expect(gh.reads()).toEqual(['feature']);

            now += 14_000;
            await pullRequests.read(place);
            expect(gh.reads()).toHaveLength(1);

            now += 2000;
            gh.reply('feature', { body: graphql([node({ title: 'Updated title' })]) });
            // The first ask past its time is given the new answer, not the old one with a promise of a newer.
            const next = await pullRequests.read(place);
            expect(next.isRepository && next.pullRequest?.title).toBe('Updated title');
            expect(gh.reads()).toHaveLength(2);

            // A turn that ended may have opened the pull request a moment ago: its read takes no kept answer.
            gh.reply('feature', { body: graphql([node({ title: 'Brand new' })]) });
            const freshRead = await pullRequests.read(place, false, undefined, false, true);
            expect(freshRead.isRepository && freshRead.pullRequest?.title).toBe('Brand new');
            expect(gh.reads()).toHaveLength(3);
        });

        test('ForgeBranchReads drops stale ETag after eviction and retries unconditionally on 304 without cached value', async () => {
            let clock = 1_000_000;
            const reads = new ForgeBranchReads(() => clock, 1);
            const repo: GitHubRepo = { host: 'github.com', owner: 'acme', name: 'app' };
            const seenEtags: Array<string | undefined> = [];

            // 1. Seed `main` with an ETag.
            expect(
                await reads.read(repo, 'main', async (_b, _f, etag) => {
                    seenEtags.push(etag);
                    return { value: { protection: 'protected' }, etag: '"e-main"' };
                })
            ).toEqual({ protection: 'protected' });

            // 2. Evict `main` from the limit-1 cache by reading `dev`.
            await reads.read(repo, 'dev', async () => ({ value: { protection: 'unprotected' }, etag: '"e-dev"' }));

            // 3. Re-reading `main` must NOT send the evicted ETag (so it never returns undefined on a 304).
            expect(
                await reads.read(repo, 'main', async (_b, _f, etag) => {
                    seenEtags.push(etag);
                    if (etag) return { value: undefined, notModified: true };
                    return { value: { protection: 'protected' }, etag: '"e-main"' };
                })
            ).toEqual({ protection: 'protected' });
            expect(seenEtags).toEqual([undefined, undefined]);

            // 4. Past the time it is held (11 min): ETag is also dropped so it asks unconditionally and never returns undefined.
            clock += 11 * 60_000;
            const afterExpiryEtags: Array<string | undefined> = [];
            expect(
                await reads.read(repo, 'main', async (_b, _f, etag) => {
                    afterExpiryEtags.push(etag);
                    if (etag) return { value: undefined, notModified: true };
                    return { value: { protection: 'unprotected' }, etag: '"e-main-2"' };
                })
            ).toEqual({ protection: 'unprotected' });
            expect(afterExpiryEtags).toEqual([undefined]);

            // 5. Past its own time (31 s) but still held: asks with the ETag, and a 304 gives the held value.
            clock += 31_000;
            const heldEtags: Array<string | undefined> = [];
            const held = await reads.read(repo, 'main', async (_b, _f, etag) => {
                heldEtags.push(etag);
                return { value: undefined, notModified: true };
            });
            expect(held).toEqual({ protection: 'unprotected' });
            expect(heldEtags).toEqual(['"e-main-2"']);
        });

        test('asks again when the commit the place is at has changed, and for another branch', async () => {
            const { place, path } = repoOn();

            gh.reply('feature', { body: graphql([node()]) });
            await pullRequests.read(place);
            commitMore(path);
            await pullRequests.read(place);
            expect(gh.reads()).toEqual(['feature', 'feature']);

            git(path, 'checkout', '-q', '-b', 'second');
            gh.reply('second', { body: graphql([]) });
            await pullRequests.read(place);
            expect(gh.reads()).toEqual(['feature', 'feature', 'second']);
        });

        test('forgets the answer of the branch the place is on, and only that one, so a push is seen by the next read', async () => {
            const { place, path } = repoOn();

            gh.reply('feature', { body: graphql([]) });
            await pullRequests.read(place);
            await pullRequests.read(place);
            expect(gh.reads()).toEqual(['feature']);

            // The pull request was opened on GitHub after the push: HEAD has not moved, and a kept answer would still say there is none.
            gh.reply('feature', { body: graphql([node()]) });
            await pullRequests.forget(place);
            expect((await pullRequestOf(place))?.number).toBe(7);
            expect(gh.reads()).toEqual(['feature', 'feature']);

            // Another branch's answer is kept.
            git(path, 'checkout', '-q', '-b', 'second');
            gh.reply('second', { body: graphql([]) });
            await pullRequests.read(place);
            git(path, 'checkout', '-q', 'feature');
            await pullRequests.forget(place);
            git(path, 'checkout', '-q', 'second');
            await pullRequests.read(place);
            expect(gh.reads()).toEqual(['feature', 'feature', 'second']);

            // A place with no repository, no origin or a detached HEAD has nothing to forget.
            await pullRequests.forget({ ...place, path: tempDir('no-repository') });
            git(path, 'checkout', '-q', '--detach');
            await pullRequests.forget(place);
        });

        test('keeps the answer of a repository apart from another that has a branch of the same name', async () => {
            const first = repoOn('https://github.com/acme/app.git');
            const second = repoOn('https://github.com/acme/other.git');
            gh.grant('acme/other');

            gh.reply('feature', { body: graphql([node()]) });
            await pullRequests.read(first.place);
            await pullRequests.read(second.place);
            expect(gh.reads()).toEqual(['feature', 'feature']);
        });

        test('shares a failure among those who were waiting for it, and keeps it for none', async () => {
            const { place } = repoOn();

            gh.reply('feature', { status: 502, body: {} });
            gh.delayMs = 200;

            const outcomes = await Promise.allSettled([pullRequests.read(place), pullRequests.read(place)]);

            expect(outcomes.map(outcome => outcome.status)).toEqual(['rejected', 'rejected']);
            expect(gh.reads()).toHaveLength(1);
        });

        test('holds as many answers as it is told to, the oldest going first', async () => {
            const { place, path } = repoOn();
            const small = new PullRequests({ github: gh.tokens, fetch: gh.fetch, now: () => now, keep: 3 });

            for (const name of ['one', 'two', 'three', 'four']) {
                git(path, 'checkout', '-q', '-B', name);
                gh.reply(name, { body: graphql([]) });
                await small.read(place);
            }

            expect(gh.reads()).toEqual(['one', 'two', 'three', 'four']);

            // The first of them was let go, and is read again; the last is still there.
            git(path, 'checkout', '-q', 'four');
            await small.read(place);
            expect(gh.reads()).toHaveLength(4);
            git(path, 'checkout', '-q', 'one');
            await small.read(place);
            expect(gh.reads()).toEqual(['one', 'two', 'three', 'four', 'one']);
            small.stop();
        });
    });

    describe('the base of the pull request', () => {
        test('a delayed App read cannot restore a base or cached access after a mode reset', async () => {
            const { place } = repoOn();
            gh.reply('feature', { body: graphql([node({ baseRefName: 'dev' })]) });
            let release!: () => void;
            let started!: () => void;
            const waiting = new Promise<void>(resolve => (release = resolve));
            const entered = new Promise<void>(resolve => (started = resolve));
            const fetch = (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
                started();
                await waiting;
                return gh.fetch(input, init);
            }) as typeof globalThis.fetch;
            pullRequests.stop();
            pullRequests = new PullRequests({ github: gh.tokens, fetch, now: () => now });
            const old = pullRequests.read(place);
            await entered;
            pullRequests.clearModeCache();
            release();
            expect(ready(await old).access).toBe('ready');
            expect(await pullRequests.baseHint(place)).toBeUndefined();
            gh.signOut();
            const fresh = ready(await pullRequests.read(place));
            expect(fresh.access).toBe('grant_required');
            expect(fresh.gitHubCreate).toBeUndefined();
        });

        test('is the last one found for the place, forgotten when a read finds none or the place is not a repository', async () => {
            const { place, path, head } = repoOn();

            expect(await pullRequests.baseHint(place)).toBeUndefined();

            gh.reply('feature', { body: graphql([node({ baseRefName: 'dev' })]) });
            await pullRequests.read(place);
            expect(await pullRequests.baseHint(place)).toBe('dev');
            // Another place has its own.
            expect(await pullRequests.baseHint(placeAt(join(path, '..', 'elsewhere')))).toBeUndefined();

            // A merged pull request is the branch's own too, while the branch has nothing new.
            now += 20_000;
            gh.reply('feature', {
                body: graphql([node({ baseRefName: 'release', state: 'MERGED', headRefOid: head })]),
            });
            await pullRequests.read(place);
            expect(await pullRequests.baseHint(place)).toBe('release');

            commitMore(path);
            await pullRequests.read(place);
            expect(await pullRequests.baseHint(place)).toBeUndefined();
        });

        test('is forgotten when gh is gone, not signed in, or the remote is', async () => {
            const { place, path, head } = repoOn();

            gh.reply('feature', { body: graphql([node({ baseRefName: 'dev', headRefOid: head })]) });
            await pullRequests.read(place);
            expect(await pullRequests.baseHint(place)).toBe('dev');

            git(path, 'remote', 'remove', 'origin');
            await pullRequests.read(place);
            expect(await pullRequests.baseHint(place)).toBeUndefined();

            git(path, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
            await pullRequests.read(place);
            expect(await pullRequests.baseHint(place)).toBe('dev');

            gh.signOut();
            now += 70_000;
            await pullRequests.read(place);
            expect(await pullRequests.baseHint(place)).toBeUndefined();
        });

        test('holds for ten minutes and is then forgotten', async () => {
            const { place } = repoOn();

            gh.reply('feature', { body: graphql([node({ baseRefName: 'dev' })]) });
            await pullRequests.read(place);
            now += 9 * 60_000;
            expect(await pullRequests.baseHint(place)).toBe('dev');
            now += 2 * 60_000;
            expect(await pullRequests.baseHint(place)).toBeUndefined();
        });

        test('belongs to the branch it was found for: another branch or a detached HEAD has none, and it is back with the branch', async () => {
            const { place, path } = repoOn();

            gh.reply('feature', { body: graphql([node({ baseRefName: 'dev' })]) });
            await pullRequests.read(place);
            expect(await pullRequests.baseHint(place)).toBe('dev');

            git(path, 'checkout', '-q', '-b', 'second');
            expect(await pullRequests.baseHint(place)).toBeUndefined();

            git(path, 'checkout', '-q', '--detach');
            expect(await pullRequests.baseHint(place)).toBeUndefined();

            git(path, 'checkout', '-q', 'feature');
            expect(await pullRequests.baseHint(place)).toBe('dev');

            // The new commit is the same branch's: the pull request's base does not change with it.
            commitMore(path);
            expect(await pullRequests.baseHint(place)).toBe('dev');
        });

        test('is found also when the answer comes from the cache', async () => {
            const first = repoOn();

            gh.reply('feature', { body: graphql([node({ baseRefName: 'dev' })]) });
            await pullRequests.read(first.place);
            pullRequests.stop();

            // Another daemon of the same machine's kind: a new service, with the cache of the first not shared.
            pullRequests = new PullRequests({ github: gh.tokens, fetch: gh.fetch, now: () => now });
            await pullRequests.read(first.place);
            await pullRequests.read(first.place);
            expect(await pullRequests.baseHint(first.place)).toBe('dev');
        });
    });

    describe('a credential in the remote', () => {
        const token = 'ghp_s3cretT0ken';

        test('is nowhere in the answer, in what gh was run with, or in an error', async () => {
            const { place } = repoOn(`https://octocat:${token}@github.com/acme/app.git`);

            gh.reply('feature', { body: graphql([node()]) });

            const info = await pullRequests.read(place);

            expect(JSON.stringify(info)).not.toContain(token);
            expect(JSON.stringify(info)).not.toContain('octocat');
            expect(info).toMatchObject({ repo: { host: 'github.com', owner: 'acme', name: 'app' } });
            expect(gh.text()).not.toContain(token);
            expect(gh.text()).not.toContain('octocat');

            now += 20_000;
            gh.reply('feature', 'network');

            const failure = await pullRequests.read(place).then(
                () => undefined,
                (error: unknown) => error as CommandError
            );

            expect(failure).toBeInstanceOf(CommandError);
            expect(JSON.stringify({ message: failure?.message, details: failure?.details })).not.toContain(token);
            expect(gh.text()).not.toContain(token);
        });

        test('does not keep a remote that is not a repository from being said to have none, and does not repeat it', async () => {
            const { place } = repoOn(`https://octocat:${token}@internal.example/just-one-part`);

            const info = await pullRequests.read(place);

            expect(info).toEqual({ isRepository: true, access: 'no_remote' });
            expect(JSON.stringify(info)).not.toContain(token);
            expect(gh.requests).toEqual([]);
        });
    });
});

withStandIn('Branch pull request history', () => {
    let gh: StandIn;
    let now: number;
    let pullRequests: PullRequests;
    let store: Store;
    let databasePath: string;

    beforeEach(() => {
        gh = new StandIn();
        now = 1_000_000;
        pullRequests = new PullRequests({ github: gh.tokens, fetch: gh.fetch, now: () => now });
        databasePath = join(tempDir('pull-request-history'), 'clowdy.db');
        store = new Store(openDatabase(databasePath));
    });

    afterEach(() => {
        pullRequests.stop();
        store.db.close();
    });

    const read = (place: Place, branch = 'feature') => pullRequests.readHistory(store, place, branch);
    const archive = (place: Place, number: number, archived: boolean) =>
        pullRequests.archiveHistory(store, place, 'feature', number, archived, {
            host: 'github.com',
            owner: 'acme',
            name: 'app',
        });

    test('reads all pages for the explicit branch, retains historical PRs, and excludes forks or other branches', async () => {
        const { path, place } = repoOn();
        git(path, 'checkout', '-q', 'main');
        git(path, 'branch', '-D', 'feature');
        gh.reply('feature', {
            body: historyPage(
                [
                    historyNode(17, 'OPEN', { isDraft: true }),
                    historyNode(16, 'MERGED'),
                    historyNode(15, 'OPEN', { isCrossRepository: true }),
                ],
                'next-page'
            ),
        });
        gh.reply(
            'feature',
            {
                body: historyPage([
                    historyNode(14, 'CLOSED'),
                    historyNode(13, 'OPEN', { headRepositoryOwner: { login: 'another' } }),
                    historyNode(12, 'OPEN', { headRefName: 'other' }),
                    historyNode(11),
                ]),
            },
            'next-page'
        );

        expect(await read(place)).toEqual({
            branch: 'feature',
            access: 'ready',
            repo: { host: 'github.com', owner: 'acme', name: 'app' },
            pullRequests: [
                {
                    number: 17,
                    title: 'Pull request 17',
                    url: 'https://github.com/acme/app/pull/17',
                    state: 'draft',
                    base: 'main',
                    head: 'feature',
                    updatedAt: Date.parse('2026-11-20T10:00:00Z'),
                },
                {
                    number: 16,
                    title: 'Pull request 16',
                    url: 'https://github.com/acme/app/pull/16',
                    state: 'merged',
                    base: 'main',
                    head: 'feature',
                    updatedAt: Date.parse('2026-11-20T10:00:00Z'),
                },
                {
                    number: 14,
                    title: 'Pull request 14',
                    url: 'https://github.com/acme/app/pull/14',
                    state: 'closed',
                    base: 'main',
                    head: 'feature',
                    updatedAt: Date.parse('2026-11-20T10:00:00Z'),
                },
                {
                    number: 11,
                    title: 'Pull request 11',
                    url: 'https://github.com/acme/app/pull/11',
                    state: 'open',
                    base: 'main',
                    head: 'feature',
                    updatedAt: Date.parse('2026-11-20T10:00:00Z'),
                },
            ],
        });
        const badge = await pullRequests.readHistory(store, place, 'feature', 'badge');
        expect(badge.pullRequests.map(pr => pr.number)).toEqual([17]);
        expect(gh.reads()).toEqual(['feature', 'feature']);
        expect(gh.graphqlVariables().at(1)).toMatchObject({ cursor: 'next-page' });
        expect(gh.text()).not.toContain('statusCheckRollup');
    });

    test('stops reading older archive pages and keeps an open PR beyond the recent history', async () => {
        const { place } = repoOn();
        gh.reply('feature', {
            body: historyPage(
                Array.from({ length: 100 }, (_, index) => historyNode(800 - index, 'CLOSED')),
                'older-archive'
            ),
        });
        gh.reply('feature', { body: historyPage([historyNode(5, 'OPEN', { isDraft: true })]) }, '', 'OPEN');

        const answer = await read(place);
        expect({
            rows: answer.pullRequests.map(pr => [pr.number, pr.state]),
            cursors: gh.graphqlVariables().map(variables => variables.cursor),
        }).toEqual({
            rows: [
                [800, 'closed'],
                [799, 'closed'],
                [798, 'closed'],
                [797, 'closed'],
                [796, 'closed'],
                [795, 'closed'],
                [794, 'closed'],
                [793, 'closed'],
                [792, 'closed'],
                [791, 'closed'],
                [5, 'draft'],
            ],
            cursors: [undefined, undefined],
        });
    });

    test('keeps ten archived PRs when the newest merge is still the branch’s badge', async () => {
        const { place } = repoOn();
        gh.reply('feature', {
            body: historyPage([
                historyNode(20, 'MERGED'),
                ...Array.from({ length: 12 }, (_, index) => historyNode(19 - index, 'CLOSED')),
            ]),
        });

        const answer = await read(place);
        expect(answer.pullRequests.map(pr => [pr.number, pr.state])).toEqual([
            [20, 'merged'],
            [19, 'closed'],
            [18, 'closed'],
            [17, 'closed'],
            [16, 'closed'],
            [15, 'closed'],
            [14, 'closed'],
            [13, 'closed'],
            [12, 'closed'],
            [11, 'closed'],
            [10, 'closed'],
        ]);
    });

    test('deduplicates simultaneous reads across worktrees and equivalent origin addresses, then invalidates on git changes', async () => {
        const first = repoOn('https://github.com/ACME/App.git');
        const second = repoOn('git@github.com:acme/app.git');
        const tree = join(tempDir('git-pull-request'), 'shared-tree');
        git(first.path, 'worktree', 'add', '-q', '-b', 'other', tree, 'main');
        gh.reply('feature', { body: historyPage([historyNode(10, 'MERGED')]) });

        const histories = await Promise.all([read(first.place), read(second.place), read(placeAt(tree))]);

        expect(histories.map(history => history.pullRequests.map(pr => pr.number))).toEqual([[10], [10], [10]]);
        expect(gh.reads()).toEqual(['feature']);
        await archive(second.place, 10, true);
        expect((await read(first.place)).pullRequests[0]?.archived).toBe(true);
        expect(gh.reads()).toEqual(['feature']);

        gh.reply('feature', { body: historyPage([historyNode(11), historyNode(10, 'MERGED')]) });
        await pullRequests.forget(first.place);
        expect((await read(second.place)).pullRequests.map(pr => pr.number)).toEqual([11, 10]);
        expect(gh.reads()).toEqual(['feature', 'feature']);
    });

    test('marks the newest merged pull request once the branch has commits of its own since, also from the cache and after an archive', async () => {
        const { path, place, head } = repoOn();
        gh.reply('feature', { body: historyPage([historyNode(10, 'MERGED', { headRefOid: head })]) });

        // The branch is where the pull request left it, and its commits are in no base (a squash merge leaves them out): still the state of the branch.
        const merged = await read(place);
        expect(merged.pullRequests[0]).toMatchObject({ number: 10, state: 'merged', headCommit: head });
        expect(merged.pullRequests[0]?.movedPast).toBeUndefined();

        commitMore(path);

        const moved = await read(place);
        expect(moved.pullRequests[0]?.movedPast).toBe(true);
        expect(gh.reads()).toEqual(['feature']);

        // A linked worktree of the repository sees the branch as it is in the checkout that has it.
        const tree = join(tempDir('git-pull-request'), 'linked-tree');
        git(path, 'worktree', 'add', '-q', '-b', 'other', tree, 'main');
        expect((await read(placeAt(tree))).pullRequests[0]?.movedPast).toBe(true);
        expect((await archive(place, 10, true)).pullRequests[0]).toMatchObject({ archived: true, movedPast: true });
    });

    test('does not count a merge of the base into the branch, or a base that moved on, as work of its own', async () => {
        const { path, place, head } = repoOn();
        gh.reply('feature', { body: historyPage([historyNode(10, 'MERGED', { headRefOid: head })]) });

        git(path, 'checkout', '-q', 'main');
        commitMore(path, 'base.txt');
        git(path, 'checkout', '-q', 'feature');

        expect((await read(place)).pullRequests[0]?.movedPast).toBeUndefined();

        // What Update from main does: the branch has a commit that is not on the pull request's branch, but it is a merge, and what it brings is in the base.
        git(path, 'merge', '-q', '--no-edit', 'main');

        expect((await read(place)).pullRequests[0]?.movedPast).toBeUndefined();

        commitMore(path, 'own.txt');

        expect((await read(place)).pullRequests[0]?.movedPast).toBe(true);
    });

    test('judges only the newest merged pull request, and only while none is open and the repository can say', async () => {
        const { path, place, head, main } = repoOn();
        const absent = 'a'.repeat(40);
        const read10 = async (nodes: unknown[]) => {
            await pullRequests.forget(place);
            gh.reply('feature', { body: historyPage(nodes) });

            return (await read(place)).pullRequests;
        };

        commitMore(path);

        // The older pull request is passed by too, but it is the newest that stands for the branch.
        const both = await read10([
            historyNode(10, 'MERGED', { headRefOid: head }),
            historyNode(9, 'MERGED', { headRefOid: main }),
        ]);
        expect(both.map(pr => [pr.number, pr.movedPast])).toEqual([
            [10, true],
            [9, undefined],
        ]);
        // A live pull request, a draft as well, is shown as it is, and the merged one is history either way.
        expect(
            (await read10([historyNode(11), historyNode(10, 'MERGED', { headRefOid: head })])).map(pr => pr.movedPast)
        ).toEqual([undefined, undefined]);
        expect(
            (
                await read10([
                    historyNode(11, 'OPEN', { isDraft: true }),
                    historyNode(10, 'MERGED', { headRefOid: head }),
                ])
            ).map(pr => pr.movedPast)
        ).toEqual([undefined, undefined]);
        // No head commit in the row, a commit the repository does not have, and a closed pull request: nothing to judge by.
        expect((await read10([historyNode(10, 'MERGED')]))[0]?.movedPast).toBeUndefined();
        expect((await read10([historyNode(10, 'MERGED', { headRefOid: absent })]))[0]?.movedPast).toBeUndefined();
        expect((await read10([historyNode(10, 'CLOSED', { headRefOid: head })]))[0]?.movedPast).toBeUndefined();
        // A branch that is not local has no commits to speak of.
        git(path, 'checkout', '-q', 'main');
        git(path, 'branch', '-D', 'feature');
        expect((await read10([historyNode(10, 'MERGED', { headRefOid: head })]))[0]?.movedPast).toBeUndefined();
    });

    test('takes the base as origin has it when the local base is behind', async () => {
        const { path, place, head } = repoOn();
        gh.reply('feature', { body: historyPage([historyNode(10, 'MERGED', { headRefOid: head })]) });

        // What the branch merged from the base is on `origin/main` only, the local `main` has not caught up with it.
        git(path, 'checkout', '-q', 'main');
        git(path, 'update-ref', 'refs/remotes/origin/main', commitMore(path, 'base.txt'));
        git(path, 'reset', '-q', '--hard', 'HEAD~1');
        git(path, 'checkout', '-q', 'feature');
        git(path, 'merge', '-q', '--no-edit', 'origin/main');

        expect((await read(place)).pullRequests[0]?.movedPast).toBeUndefined();

        commitMore(path, 'own.txt');

        expect((await read(place)).pullRequests[0]?.movedPast).toBe(true);
    });

    test('does not mark a branch that git cannot count the commits of', async () => {
        const { path, place, head } = repoOn();
        gh.reply('feature', { body: historyPage([historyNode(10, 'MERGED', { headRefOid: head })]) });
        const middle = commitMore(path, 'one.txt');
        commitMore(path, 'two.txt');

        // Both ends are in the repository and the commit between them is not: that is an error of git, and an error is not "moved past".
        rmSync(join(path, '.git', 'objects', middle.slice(0, 2), middle.slice(2)));

        expect((await read(place)).pullRequests[0]?.movedPast).toBeUndefined();
    });

    test('does not mark a branch when git does not answer whether the repository has the base', async () => {
        const { path, place, head } = repoOn();
        gh.reply('feature', { body: historyPage([historyNode(10, 'MERGED', { headRefOid: head })]) });
        commitMore(path, 'own.txt');

        const [latest] = (await withGitSilentOnCommits(() => read(place))).pullRequests;

        expect([latest?.number, latest?.movedPast]).toEqual([10, undefined]);
    });

    test('retains saved history and allows archiving when a host is no longer identified', async () => {
        const { place } = repoOn('git@git.example.com:team/subgroup/app.git');
        const repo = { host: 'git.example.com', owner: 'team/subgroup', name: 'app' };
        writePullRequestHistory(store.db, 'git.example.com/team/subgroup/app', 'feature', [
            {
                number: 1,
                title: 'Change',
                url: 'https://ghe.example.com/team/app/pull/1',
                state: 'closed',
                base: 'main',
                head: 'feature',
                updatedAt: 1,
            },
        ]);
        expect(await read(place)).toMatchObject({ access: 'unknown_host', stale: true, pullRequests: [{ number: 1 }] });
        expect(await pullRequests.archiveHistory(store, place, 'feature', 1, true, repo)).toMatchObject({
            access: 'unknown_host',
            stale: true,
            pullRequests: [{ number: 1, archived: true }],
        });
        expect(gh.requests).toEqual([]);
    });

    test('keeps the complete stored history and archive across restarts, partial failures, offline reads and restores', async () => {
        const { place } = repoOn();
        gh.reply('feature', {
            body: historyPage([historyNode(3, 'MERGED'), historyNode(2, 'CLOSED'), historyNode(1)]),
        });
        expect((await read(place)).pullRequests).toHaveLength(3);
        expect((await archive(place, 2, true)).pullRequests.find(pr => pr.number === 2)?.archived).toBe(true);
        await expect(archive(place, 1, true)).rejects.toThrow('Only closed or merged');
        await expect(archive(place, 99, true)).rejects.toThrow('not in the branch history');

        // A failure on page two must not leave a partial list as the last good answer.
        gh.reply('feature', { body: historyPage([historyNode(4)], 'missing-page') });
        gh.reply('feature', { status: 502, body: {} }, 'missing-page');
        now += 31_000;
        expect(await read(place)).toMatchObject({
            access: 'ready',
            stale: true,
            pullRequests: [{ number: 3 }, { number: 2, archived: true }, { number: 1 }],
        });

        pullRequests.stop();
        store.db.close();
        store = new Store(openDatabase(databasePath));
        gh.signOut();
        pullRequests = new PullRequests({ github: gh.tokens, fetch: gh.fetch, now: () => now });
        expect(await read(place)).toMatchObject({
            access: 'grant_required',
            stale: true,
            pullRequests: [{ number: 3 }, { number: 2, archived: true }, { number: 1 }],
        });
        expect((await archive(place, 2, false)).pullRequests.find(pr => pr.number === 2)?.archived).toBeUndefined();
        expect((await read(place)).pullRequests.find(pr => pr.number === 2)?.archived).toBeUndefined();
    });

    test('keeps the saved history, marked stale, for a repository not granted or without an account', async () => {
        const { place } = repoOn();
        gh.reply('feature', { body: historyPage([historyNode(3, 'MERGED')]) });
        expect((await read(place)).pullRequests).toHaveLength(1);

        gh.revoke('acme/app');
        now += 31_000;
        expect(await read(place)).toMatchObject({
            access: 'grant_required',
            stale: true,
            pullRequests: [{ number: 3 }],
        });

        gh.grant('acme/app');
        gh.signOut();
        now += 31_000;
        expect(await read(place)).toMatchObject({
            access: 'grant_required',
            stale: true,
            pullRequests: [{ number: 3 }],
        });
        expect(gh.reads()).toEqual(['feature']);
    });

    test('a reopened PR loses its archive and stays visible if it closes again', async () => {
        const { place } = repoOn();
        gh.reply('feature', {
            body: historyPage([historyNode(2, 'CLOSED'), historyNode(1, 'OPEN', { isDraft: true })]),
        });
        await read(place);
        await archive(place, 2, true);
        await expect(archive(place, 1, true)).rejects.toThrow('Only closed or merged');

        now += 31_000;
        gh.reply('feature', { body: historyPage([historyNode(2), historyNode(1, 'OPEN', { isDraft: true })]) });
        expect((await read(place)).pullRequests.find(pr => pr.number === 2)).toMatchObject({ state: 'open' });
        expect((await read(place)).pullRequests.find(pr => pr.number === 2)?.archived).toBeUndefined();
        now += 31_000;
        gh.reply('feature', { body: historyPage([historyNode(2, 'MERGED')]) });
        expect((await read(place)).pullRequests[0]?.archived).toBeUndefined();
    });

    test('does not archive a different repository after the folder origin changes', async () => {
        const { path, place } = repoOn();
        gh.reply('feature', { body: historyPage([historyNode(1, 'MERGED')]) });
        await read(place);

        git(path, 'remote', 'set-url', 'origin', 'https://github.com/acme/another.git');
        gh.reply('feature', {
            body: historyPage([historyNode(1, 'MERGED', { url: 'https://github.com/acme/another/pull/1' })]),
        });
        await read(place);
        await expect(archive(place, 1, true)).rejects.toThrow('origin has changed');
        expect((await read(place)).pullRequests[0]?.archived).toBeUndefined();
    });

    test('distinguishes a successful empty history from a read that has never succeeded', async () => {
        const { place } = repoOn();
        gh.reply('feature', { status: 502, body: {} });
        expect(await read(place)).toMatchObject({ stale: true, pullRequests: [] });
        gh.reply('feature', { body: historyPage([]) });
        now += 6000;
        expect((await read(place)).stale).toBeUndefined();
        expect((await read(place)).pullRequests).toEqual([]);

        const noRemote = repoOn(null);
        expect(await read(noRemote.place)).toEqual({ branch: 'feature', access: 'no_remote', pullRequests: [] });
    });

    test('does not replace a good history with an invalid link or a looping pagination cursor', async () => {
        const { place } = repoOn();
        gh.reply('feature', { body: historyPage([historyNode(1)]) });
        const original = await read(place);

        now += 31_000;
        gh.reply('feature', {
            body: historyPage([historyNode(2, 'OPEN', { url: 'https://user:secret@github.com/acme/app/pull/2' })]),
        });
        expect(await read(place)).toEqual({ ...original, stale: true });

        now += 6_000;
        gh.reply('feature', { body: historyPage([historyNode(3)], 'repeated') });
        gh.reply('feature', { body: historyPage([historyNode(4)], 'repeated') }, 'repeated');
        expect(await read(place)).toEqual({ ...original, stale: true });
    });
});

withStandIn('GET /v1/projects/:id/git/pull-request', () => {
    let gh: StandIn;
    let now: number;
    let h: Harness;

    beforeEach(async () => {
        gh = new StandIn();
        now = 1_000_000;
        h = await startHarness(
            {},
            { pullRequests: new PullRequests({ github: gh.tokens, fetch: gh.fetch, now: () => now }) }
        );
    });

    afterEach(async () => {
        await h.stop();
    });

    const json = async <T>(response: Response) => (await response.json()) as T;

    test('reads protection for the current comparison branch, separately from the PR for HEAD', async () => {
        const { path, main, head } = repoOn();
        git(path, 'branch', 'release/next', main);
        const { project } = h.ok('project.add', { folders: [path] });
        const folderId = project.folders[0].id;
        const selectBase = (baseBranch: string) =>
            h.ok('project.updateFolder', { projectId: project.id, folderId, settings: { baseBranch } });
        const read = async (query = '') =>
            json(await h.fetch(`/v1/projects/${project.id}/git/pull-request?folderId=${folderId}${query}`));
        gh.reply('feature', { body: graphql([], 'main') });
        gh.route('GET', '/repos/acme/app/branches/main', { body: { name: 'main', protected: true } });
        gh.route('GET', '/repos/acme/app/branches/release%2Fnext', {
            body: { name: 'release/next', protected: false, commit: { sha: main } },
        });

        selectBase('main');
        expect(await read()).toMatchObject({
            defaultBranch: 'main',
            comparisonBranch: { name: 'main', local: true, protection: 'protected' },
        });
        expect(await read('&destination=release%2Fnext')).toMatchObject({
            defaultBranch: 'main',
            requestDestination: { name: 'release/next', commit: main, protection: 'unprotected' },
        });
        gh.route('GET', '/repos/acme/app/branches/release%2Fnext', {
            body: { name: 'release/next', protected: false, commit: { sha: head } },
        });
        const fresh = async () =>
            (await read('&destination=release%2Fnext&destinationFresh=1')) as Extract<
                GitPullRequestInfo,
                { isRepository: true }
            >;
        expect((await fresh()).requestDestination).toEqual({ name: 'release/next', protection: 'unprotected' });
        git(path, 'update-ref', 'refs/heads/release/next', head);
        expect((await fresh()).requestDestination).toEqual({
            name: 'release/next',
            commit: head,
            protection: 'unprotected',
        });
        git(path, 'update-ref', 'refs/heads/release/next', main);
        selectBase('release/next');
        expect(await read()).toMatchObject({
            defaultBranch: 'main',
            comparisonBranch: { name: 'release/next', local: true, protection: 'unprotected' },
        });
    });

    test('leaves an obscured comparison target unknown and recognizes a verified local-only branch', async () => {
        const { path, main } = repoOn();
        git(path, 'branch', 'obscured', main);
        git(path, 'branch', 'local-only', main);
        const { project } = h.ok('project.add', { folders: [path] });
        const folderId = project.folders[0].id;
        const read = async (baseBranch: string) => {
            h.ok('project.updateFolder', { projectId: project.id, folderId, settings: { baseBranch } });
            return json<Extract<GitPullRequestInfo, { isRepository: true }>>(
                await h.fetch(`/v1/projects/${project.id}/git/pull-request?folderId=${folderId}`)
            );
        };
        gh.reply('feature', { body: graphql([]) });
        gh.route('GET', '/repos/acme/app/branches/local-only', { status: 404, body: { message: 'Branch not found' } });

        expect((await read('obscured')).comparisonBranch).toEqual({ name: 'obscured', local: true });
        expect((await read('local-only')).comparisonBranch).toEqual({
            name: 'local-only',
            local: true,
            protection: 'local',
        });
    });

    test('an automatic shutdown waits for pull request creation to finish', async () => {
        const { path, head } = repoOn();
        const { project } = h.ok('project.add', { folders: [path] });
        let entered!: () => void;
        let release!: () => void;
        const started = new Promise<void>(resolve => (entered = resolve));
        const hold = new Promise<void>(resolve => (release = resolve));
        Object.assign(h.daemon.services.createPullRequests, {
            create: async () => {
                entered();
                await hold;
                return { url: 'https://github.com/acme/app/pull/21' };
            },
        });
        const creating = h.fetch(`/v1/projects/${project.id}/git/pull-request/create`, {
            method: 'POST',
            body: JSON.stringify({
                folderId: project.folders[0].id,
                branch: 'feature',
                commit: head,
                base: { name: 'main', commit: head },
            }),
        });
        void creating.catch(() => undefined);
        try {
            await started;
            expect((await h.fetch('/v1/shutdown?ifGitIdle=1', { method: 'POST' })).status).toBe(409);
        } finally {
            release();
        }
        expect((await creating).status).toBe(200);
        await Bun.sleep(1050);
        expect((await h.fetch('/v1/shutdown?ifGitIdle=1', { method: 'POST' })).status).toBe(200);
    });

    test('disconnecting creation aborts the service request', async () => {
        const { path, head } = repoOn();
        const { project } = h.ok('project.add', { folders: [path] });
        let entered!: () => void;
        let stopped!: () => void;
        const started = new Promise<void>(resolve => (entered = resolve));
        const aborted = new Promise<void>(resolve => (stopped = resolve));
        Object.assign(h.daemon.services.createPullRequests, {
            create: async (_place: Place, _target: unknown, signal: AbortSignal) => {
                entered();
                await new Promise<void>(resolve =>
                    signal.addEventListener(
                        'abort',
                        () => {
                            stopped();
                            resolve();
                        },
                        { once: true }
                    )
                );
                signal.throwIfAborted();
            },
        });
        const controller = new AbortController();
        const request = h.fetch(`/v1/projects/${project.id}/git/pull-request/create`, {
            method: 'POST',
            body: JSON.stringify({
                folderId: project.folders[0].id,
                branch: 'feature',
                commit: head,
                base: { name: 'main', commit: head },
            }),
            signal: controller.signal,
        });
        const outcome = request.catch(error => error);
        await started;
        controller.abort();
        await aborted;
        expect(await outcome).toMatchObject({ name: 'AbortError' });
    });

    test('creation refreshes the cached PR when GitHub confirms it', async () => {
        const { path, head } = repoOn();
        const { project } = h.ok('project.add', { folders: [path] });
        const folderId = project.folders[0].id as string;
        const base = `/v1/projects/${project.id}/git/pull-request`;
        const read = async () =>
            json<Extract<GitPullRequestInfo, { isRepository: true }>>(await h.fetch(`${base}?folderId=${folderId}`));
        gh.reply('feature', { body: graphql([]) });
        expect((await read()).pullRequest).toBeUndefined();

        Object.assign(h.daemon.services.createPullRequests, {
            create: async (place: Place, target: { branch: string; commit: string; attribution: boolean }) => {
                expect([place.path, target.branch, target.commit, target.attribution]).toEqual([
                    project.folders[0].path,
                    'feature',
                    head,
                    true,
                ]);
                gh.reply('feature', {
                    body: graphql([node({ headRefOid: head, number: 21, url: 'https://github.com/acme/app/pull/21' })]),
                });
                return { url: 'https://github.com/acme/app/pull/21' };
            },
        });
        const create = await h.fetch(`${base}/create`, {
            method: 'POST',
            body: JSON.stringify({
                folderId,
                branch: 'feature',
                commit: head,
                base: { name: 'main', commit: head },
                attribution: true,
            }),
        });
        expect([create.status, await create.json(), (await read()).pullRequest?.number]).toEqual([
            200,
            { url: 'https://github.com/acme/app/pull/21' },
            21,
        ]);
    });

    test('serves branch history and local archive behind the token, with folder and branch validation', async () => {
        const { path } = repoOn();
        const { project } = h.ok('project.add', { folders: [path] });
        const folderId = project.folders[0].id as string;
        const base = `/v1/projects/${project.id}/git/pull-requests`;
        const request = `${base}?folderId=${folderId}&branch=feature`;

        gh.reply('feature', { body: historyPage([historyNode(7)], 'older-open') }, '', 'OPEN');
        const badge = await json<GitBranchPullRequests>(await h.fetch(`${request}&view=badge`));
        expect(badge.pullRequests.map(pr => pr.number)).toEqual([7]);
        expect(gh.text()).toContain('states: [OPEN], first: 1,');

        gh.reply('feature', { body: historyPage([historyNode(5, 'MERGED'), historyNode(2)]) });
        const history = await json<GitBranchPullRequests>(await h.fetch(request));
        expect(history.pullRequests.map(pr => pr.number)).toEqual([5, 2]);
        expect(gh.graphqlVariables().map(variables => variables.cursor)).toEqual([undefined, undefined]);

        const mark = (number: number, archived: boolean) =>
            h.fetch(`${base}/archive`, {
                method: 'POST',
                body: JSON.stringify({ folderId, branch: 'feature', number, archived, repo: history.repo }),
            });
        expect((await json<GitBranchPullRequests>(await mark(5, true))).pullRequests[0]?.archived).toBe(true);
        expect((await json<GitBranchPullRequests>(await h.fetch(request))).pullRequests[0]?.archived).toBe(true);
        expect((await mark(2, true)).status).toBe(409);
        expect((await mark(5, false)).status).toBe(200);
        expect((await json<GitBranchPullRequests>(await h.fetch(request))).pullRequests[0]?.archived).toBeUndefined();

        expect((await fetch(`${h.url}${request}`)).status).toBe(401);
        expect((await h.fetch(`${base}?branch=feature`)).status).toBe(400);
        expect((await h.fetch(`${base}?folderId=${folderId}`)).status).toBe(400);
        expect((await h.fetch(`${base}?folderId=${folderId}&branch=bad..name`)).status).toBe(400);
        expect((await h.fetch(`${base}?folderId=unknown&branch=feature`)).status).toBe(404);
        expect(
            (await h.fetch(`/v1/projects/unknown/git/pull-requests?folderId=${folderId}&branch=feature`)).status
        ).toBe(404);
        expect(
            (
                await fetch(`${h.url}${base}/archive`, {
                    method: 'POST',
                    body: JSON.stringify({
                        folderId,
                        branch: 'feature',
                        number: 5,
                        archived: true,
                        repo: history.repo,
                    }),
                })
            ).status
        ).toBe(401);
    });

    test("answers the pull request of a folder's checkout and of a chat's worktree, each for its own branch, behind the token", async () => {
        const { path, head } = repoOn();
        const tree = join(tempDir('git-pull-request'), 'chat-tree');

        git(path, 'worktree', 'add', '-q', '-b', 'chat-branch', tree, 'main');

        const treeHead = commitMore(tree, 'in-tree.txt');
        const { project } = h.ok('project.add', { folders: [path] });
        const folderId = project.folders[0].id as string;
        const workspaceId = (
            (await h.okAsync('chat.create', { projectId: project.id, workspace: { mode: 'existing', path: tree } }))
                .chat.workspace as { id: string }
        ).id;
        const base = `/v1/projects/${project.id}/git/pull-request`;

        gh.reply('feature', {
            body: graphql([node({ headRefOid: head, number: 21, url: 'https://github.com/acme/app/pull/21' })]),
        });
        gh.reply('chat-branch', {
            body: graphql([
                node({
                    headRefOid: treeHead,
                    number: 22,
                    state: 'MERGED',
                    headRefName: 'chat-branch',
                    url: 'https://github.com/acme/app/pull/22',
                }),
            ]),
        });

        const own = await json<Extract<GitPullRequestInfo, { isRepository: true }>>(
            await h.fetch(`${base}?folderId=${folderId}`)
        );
        const inTree = await json<Extract<GitPullRequestInfo, { isRepository: true }>>(
            await h.fetch(`${base}?folderId=${folderId}&workspaceId=${workspaceId}`)
        );

        expect(own).toMatchObject({
            isRepository: true,
            access: 'ready',
            repo: { host: 'github.com', owner: 'acme', name: 'app' },
            pullRequest: { number: 21, state: 'open', head: 'feature' },
        });
        expect(inTree).toMatchObject({
            isRepository: true,
            access: 'ready',
            pullRequest: { number: 22, state: 'merged', head: 'chat-branch' },
        });
        expect(gh.reads()).toEqual(['feature', 'chat-branch']);

        expect((await fetch(`${h.url}${base}?folderId=${folderId}`)).status).toBe(401);
        expect((await h.fetch(base)).status).toBe(400);
        expect((await h.fetch(`${base}?folderId=fld_unknown`)).status).toBe(404);
        expect((await h.fetch(`/v1/projects/prj_unknown/git/pull-request?folderId=${folderId}`)).status).toBe(404);
        expect((await h.fetch(`${base}?folderId=${folderId}&workspaceId=wks_unknown`)).status).toBe(404);

        h.store.db.query('UPDATE workspaces SET ready = 0 WHERE id = ?').run(workspaceId);
        expect((await h.fetch(`${base}?folderId=${folderId}&workspaceId=${workspaceId}`)).status).toBe(503);
        h.store.db.query('UPDATE workspaces SET ready = 1 WHERE id = ?').run(workspaceId);

        rmSync(tree, { recursive: true });
        expect((await h.fetch(`${base}?folderId=${folderId}&workspaceId=${workspaceId}`)).status).toBe(503);
    });

    test('says a folder that is no repository is none, a repository not granted is grant_required, and a failed read is unavailable with its reason', async () => {
        const plain = tempDir('git-pull-request');
        const { path } = repoOn();
        const { project } = h.ok('project.add', { folders: [plain, path] });
        const [plainId, repoId] = project.folders.map((folder: { id: string }) => folder.id);
        const base = `/v1/projects/${project.id}/git/pull-request`;

        expect(await json<GitPullRequestInfo>(await h.fetch(`${base}?folderId=${plainId}`))).toEqual({
            isRepository: false,
        });

        gh.reply('feature', { status: 502, body: {} });

        const failed = await h.fetch(`${base}?folderId=${repoId}`);

        expect(failed.status).toBe(503);
        expect(await json(failed)).toMatchObject({
            ok: false,
            error: { code: 'unavailable', message: "GitHub didn't answer" },
        });

        await h.stop();
        h = await startHarness(
            {},
            {
                pullRequests: new PullRequests({ github: gh.tokens, fetch: gh.fetch, now: () => now }),
            }
        );
        gh.revoke('acme/app');

        const second = h.ok('project.add', { folders: [path] }).project;

        expect(
            await json<GitPullRequestInfo>(
                await h.fetch(`/v1/projects/${second.id}/git/pull-request?folderId=${second.folders[0].id}`)
            )
        ).toEqual({
            isRepository: true,
            access: 'grant_required',
            repo: { host: 'github.com', owner: 'acme', name: 'app' },
        });

        // The routes of the local git answer on this machine all the same.
        expect((await h.fetch(`/v1/projects/${second.id}/git/status?folderId=${second.folders[0].id}`)).status).toBe(
            200
        );
    });

    test('gives the status, the changes and the file reads the base of the pull request that was found, and never asks GitHub itself', async () => {
        const path = makeRepo(tempDir('git-pull-request'), 'app');

        git(path, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
        git(path, 'checkout', '-q', '-b', 'dev');
        writeFileSync(join(path, 'dev.txt'), 'dev\n');
        git(path, 'add', '.');
        git(path, 'commit', '-q', '-m', 'Dev work');
        git(path, 'checkout', '-q', '-b', 'feature');
        writeFileSync(join(path, 'feature.txt'), 'feature\n');
        git(path, 'add', '.');
        git(path, 'commit', '-q', '-m', 'Feature work');

        const { project } = h.ok('project.add', { folders: [path] });
        const folderId = project.folders[0].id as string;
        h.ok('project.updateFolder', { projectId: project.id, folderId, settings: { baseBranch: 'main' } });
        const base = `/v1/projects/${project.id}/git`;
        const query = `?folderId=${folderId}`;
        const baseOf = async () =>
            (await json<Extract<GitStatus, { isRepository: true }>>(await h.fetch(`${base}/status${query}`))).base;
        const changed = async () =>
            (
                await json<{ files: Array<{ path: string }> }>(await h.fetch(`${base}/changes${query}&scope=all`))
            ).files.map(file => file.path);

        // Nothing has asked GitHub: the folder's own base, which is `main`, the default branch of the repository.
        expect(await baseOf()).toMatchObject({ state: 'ready', name: 'main', ahead: 2 });
        expect(await changed()).toEqual(['dev.txt', 'feature.txt']);

        gh.reply('feature', {
            body: graphql([node({ baseRefName: 'dev', headRefOid: git(path, 'rev-parse', 'HEAD') })]),
        });
        expect(await json(await h.fetch(`${base}/pull-request${query}`))).toMatchObject({
            pullRequest: { number: 7, base: 'dev' },
        });

        const reads = gh.requests.length;

        expect(await baseOf()).toMatchObject({ state: 'ready', name: 'dev', ahead: 1 });
        expect(await changed()).toEqual(['feature.txt']);

        // Another branch of the place is not the pull request's: its reads compare with the folder's own base until it has a read of its own.
        git(path, 'checkout', '-q', '-b', 'other');
        expect(await baseOf()).toMatchObject({ name: 'main', ahead: 2 });
        expect(await changed()).toEqual(['dev.txt', 'feature.txt']);
        git(path, 'checkout', '-q', 'feature');
        expect(await baseOf()).toMatchObject({ name: 'dev', ahead: 1 });

        expect(await json(await h.fetch(`${base}/file${query}&scope=all&path=feature.txt`))).toMatchObject({
            state: 'text',
            modified: 'feature\n',
        });
        expect((await h.fetch(`${base}/file${query}&scope=all&path=dev.txt`)).status).toBe(404);
        expect(gh.requests).toHaveLength(reads);

        // The pull request merged and the branch went on: no pull request, and the folder's own base again.
        gh.reply('feature', {
            body: graphql([node({ baseRefName: 'dev', state: 'MERGED', headRefOid: git(path, 'rev-parse', 'HEAD') })]),
        });
        now += 20_000;
        commitMore(path, 'after.txt');
        expect(await json<GitPullRequestInfo>(await h.fetch(`${base}/pull-request${query}`))).toEqual({
            isRepository: true,
            access: 'ready',
            repo: { host: 'github.com', owner: 'acme', name: 'app' },
            gitHubCreate: true,
            defaultBranch: 'main',
            comparisonBranch: { name: 'main', local: true },
        });
        expect(await baseOf()).toMatchObject({ name: 'main', ahead: 3 });
        expect(await json(await h.fetch(`${base}/file${query}&scope=all&path=dev.txt`))).toMatchObject({
            state: 'text',
        });
    });
});
