import { Database } from 'bun:sqlite';
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { CreatePullRequests } from '../src/git/nativeCreatePullRequest';
import { GitPublish } from '../src/git/nativePublish';
import { PullRequests } from '../src/git/nativePullRequest';
import { GitRemote } from '../src/git/remote';
import { WriteEnvironment } from '../src/git/writeEnv';
import { Glab } from '../src/gitlab/glab';
import { GitLabHosts } from '../src/gitlab/hosts';
import { GitLabMergeRequests } from '../src/gitlab/mergeRequests';
import { runProgram } from '../src/process/run';
import { cleanTempDirs, git, makeRepo, startHarness, tempDir } from './helpers';

import type { Place } from '../src/domain/places';
import type { Harness } from './helpers';

/**
 * The user's real `glab`, run against a GitLab of this test on the loopback (`gitlab.test`, its API address set in a `glab` configuration of the test's own). It checks what the
 * stand-ins cannot: the arguments, encodings and headers `glab` itself sends, and that a GitLab token of the daemon's environment never reaches the server. Skipped where `glab`
 * is not installed. No real GitLab server is reached.
 */
const realGlab = Bun.which('glab');
const withGlab = realGlab && process.platform !== 'win32' ? describe : describe.skip;
const HOST = 'gitlab.test';
const PROJECT = 'acme%2Fplatform%2Fapp';
const GOOD = 'test-token-good';

afterAll(cleanTempDirs);

const harnesses: Harness[] = [];
const stops: Array<() => void> = [];

afterEach(async () => {
    for (const stop of stops.splice(0)) stop();
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

interface Seen {
    method: string;
    path: string;
    token: string | null;
    body?: unknown;
}

/** A GitLab of the test: answers the endpoints the daemon uses for the project `acme/platform/app`, and records every request with the token it carried. */
function fakeGitLab(head: () => string, base: () => string) {
    const seen: Seen[] = [];
    const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        async fetch(request) {
            const url = new URL(request.url);
            const path = url.pathname.replace(/^\/api\/v4\//, '') + url.search;
            const token = request.headers.get('private-token') ?? request.headers.get('authorization');
            const text = await request.text();

            seen.push({ method: request.method, path, token, ...(text && { body: JSON.parse(text) }) });

            if (token !== GOOD && token !== `Bearer ${GOOD}`)
                return Response.json({ message: '401 Unauthorized' }, { status: 401 });

            const mr = {
                iid: 5,
                title: 'Nested change',
                state: 'opened',
                draft: false,
                web_url: `https://${HOST}/acme/platform/app/-/merge_requests/5`,
                source_branch: 'feature',
                target_branch: 'develop',
                sha: head(),
                updated_at: '2026-12-01T10:00:00Z',
                source_project_id: 1,
                target_project_id: 1,
                detailed_merge_status: 'mergeable',
            };
            const routes: Record<string, unknown> = {
                'GET user': { username: 'maria' },
                [`GET projects/${PROJECT}`]: { default_branch: 'main' },
                [`GET projects/${PROJECT}/merge_requests?source_branch=feature&state=all&order_by=created_at&sort=desc&per_page=20`]:
                    [mr],
                [`GET projects/${PROJECT}/merge_requests/5`]: { ...mr, head_pipeline: { id: 7, status: 'success' } },
                [`GET projects/${PROJECT}/merge_requests/5/approvals`]: { approvals_left: 0, approved_by: [{}] },
                [`GET projects/${PROJECT}/pipelines/7/jobs?per_page=100`]: [{ name: 'test', status: 'success' }],
                [`GET projects/${PROJECT}/repository/branches/feature`]: { commit: { id: head() } },
                [`GET projects/${PROJECT}/repository/branches/main`]: { commit: { id: base() } },
                [`GET projects/${PROJECT}/merge_requests?state=opened&source_branch=feature&per_page=100`]: [],
                [`POST projects/${PROJECT}/merge_requests`]: {
                    iid: 6,
                    web_url: `https://${HOST}/acme/platform/app/-/merge_requests/6`,
                },
                'GET namespaces/acme%2Fteam': { id: 42 },
                'POST projects': {
                    path_with_namespace: 'acme/team/site',
                    web_url: `https://${HOST}/acme/team/site`,
                    http_url_to_repo: `https://${HOST}/acme/team/site.git`,
                    ssh_url_to_repo: `git@${HOST}:acme/team/site.git`,
                },
            };
            const body = routes[`${request.method} ${path}`];

            return body === undefined
                ? Response.json({ message: '404 Not Found' }, { status: 404 })
                : Response.json(body, { status: request.method === 'POST' ? 201 : 200 });
        },
    });

    stops.push(() => server.stop(true));

    return { seen, port: server.port };
}

/** A `glab` configuration of the test's own for `gitlab.test`: its API on the loopback over http, https git, and a token only when `token` is given. */
async function configure(port: number | undefined, token?: string): Promise<Record<string, string>> {
    const config = tempDir('glab-config');
    const env = {
        PATH: `${dirname(realGlab!)}:/usr/bin:/bin`,
        HOME: config,
        GLAB_CONFIG_DIR: config,
        // What the daemon may have in its own environment, which `glab` must never see.
        GITLAB_TOKEN: GOOD,
        GITLAB_HOST: HOST,
    };
    const set = async (...args: string[]) => {
        const run = await runProgram(realGlab!, ['config', 'set', ...args, '--host', HOST], {
            env: { ...env, GITLAB_TOKEN: '', NO_COLOR: '1', GLAB_CHECK_UPDATE: 'false', GLAB_SEND_TELEMETRY: 'false' },
            cwd: config,
            timeoutMs: 15_000,
        });

        if (run.code !== 0) throw new Error(run.stderr);
    };

    await set('api_protocol', 'http');
    await set('api_host', `127.0.0.1:${port}`);
    await set('git_protocol', 'https');
    if (token) await set('token', token);

    return env;
}

function repository(): { path: string; place: Place; head: string; base: string } {
    const path = makeRepo(tempDir('real-glab-repo'), 'app');
    const base = git(path, 'rev-parse', 'HEAD');

    git(path, 'checkout', '-q', '-b', 'feature');
    git(path, 'commit', '-q', '--allow-empty', '-m', 'Change');
    git(path, 'remote', 'add', 'origin', `https://${HOST}/acme/platform/app.git`);

    return { path, place: { path, folder: { id: 'f', path } } as Place, head: git(path, 'rev-parse', 'HEAD'), base };
}

function services(env: Record<string, string>) {
    const db = new Database(':memory:');

    db.run('CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');

    const hosts = new GitLabHosts(db);
    const glab = new Glab({ env: () => env, fallbackPaths: [] });
    const pullRequests = new PullRequests({
        env: () => env,
        fallbackPaths: [],
        gitlab: new GitLabMergeRequests(glab, hosts),
    });

    hosts.add(HOST);
    stops.push(() => {
        glab.stop();
        pullRequests.stop();
    });

    return { hosts, glab, pullRequests };
}

withGlab('the real glab against a GitLab on the loopback', () => {
    test('reads the merge request of a nested group project, creates one, and reads the account, sending only the stored token', async () => {
        const repo = repository();
        const gitlab = fakeGitLab(
            () => repo.head,
            () => repo.base
        );
        const env = await configure(gitlab.port, GOOD);
        const { hosts, glab, pullRequests } = services(env);

        const read = await pullRequests.read(repo.place);
        const created = await new CreatePullRequests(
            { setting: id => id === 'codex', gitTextProviders: () => ['codex'] },
            { signedIn: async () => true },
            { generate: async () => ({ title: 'Add @/etc/hosts', body: 'Body' }), stop() {} },
            { hosts, glab }
        ).create(
            repo.place,
            { branch: 'feature', commit: repo.head, base: { name: 'main', commit: repo.base }, attribution: false },
            new AbortController().signal
        );

        expect([
            read.isRepository && [read.provider, read.access, read.pullRequest?.number, read.pullRequest?.base],
            read.isRepository && [
                read.pullRequest?.reviewDecision,
                read.pullRequest?.mergeability,
                read.pullRequest?.checks.state,
            ],
            created,
            gitlab.seen.find(request => request.method === 'POST')?.body,
            gitlab.seen.every(request => request.token === GOOD || request.token === `Bearer ${GOOD}`),
        ]).toEqual([
            ['gitlab', 'ready', 5, 'develop'],
            // Its checks are filled in by `PullRequestCi`, not by this read.
            ['approved', 'mergeable', 'none'],
            { url: `https://${HOST}/acme/platform/app/-/merge_requests/6` },
            { source_branch: 'feature', target_branch: 'main', title: 'Add @/etc/hosts', description: 'Body' },
            true,
        ]);
    });

    test('without a stored login the host is not signed in, and the token of the environment is never sent', async () => {
        const repo = repository();
        const gitlab = fakeGitLab(
            () => repo.head,
            () => repo.base
        );
        const env = await configure(gitlab.port);
        const { pullRequests } = services(env);

        const read = await pullRequests.read(repo.place);

        expect([read.isRepository && read.access, gitlab.seen.map(request => [request.path, request.token])]).toEqual([
            'not_signed_in',
            [['user', null]],
        ]);
    });

    test('publishes to a subgroup: the project is made with the group id and the branch is pushed', async () => {
        const gitlab = fakeGitLab(
            () => '',
            () => ''
        );
        const env = await configure(gitlab.port, GOOD);
        const { hosts, glab, pullRequests } = services(env);
        const remotes = tempDir('real-glab-remotes');
        const bare = join(remotes, 'acme', 'team', 'site.git');
        const gitConfig = join(remotes, 'gitconfig');

        mkdirSync(bare, { recursive: true });
        git(bare, 'init', '-q', '--bare');
        writeFileSync(gitConfig, `[url "file://${remotes}/"]\n\tinsteadOf = https://${HOST}/\n`);

        const writes = new WriteEnvironment({
            env: () => ({
                ...process.env,
                GIT_CONFIG_GLOBAL: gitConfig,
                GIT_CONFIG_NOSYSTEM: '1',
                SHELL: '/usr/bin/true',
            }),
        });
        const h = await startHarness({}, { gitEnvironment: writes });

        harnesses.push(h);

        const path = makeRepo(tempDir('real-glab-publish'));
        const result = await new GitPublish({
            store: h.store,
            pullRequests,
            remote: new GitRemote({ store: h.store, environment: writes }),
            gitlab: { hosts, glab },
        }).publish({ path, folder: { id: 'f', path } } as Place, {
            folderId: 'f',
            name: 'site',
            private: true,
            provider: 'gitlab',
            host: HOST,
            namespace: 'acme/team',
        });

        expect([
            result,
            gitlab.seen.find(request => request.method === 'POST')?.body,
            git(bare, 'rev-parse', 'main') === git(path, 'rev-parse', 'HEAD'),
        ]).toEqual([
            { url: `https://${HOST}/acme/team/site`, remote: `https://${HOST}/acme/team/site.git`, branch: 'main' },
            { name: 'site', path: 'site', visibility: 'private', namespace_id: '42' },
            true,
        ]);
    });
});
