import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { GitPublish } from '../src/git/publish';
import { PullRequests } from '../src/git/pullRequest';
import { GitRemote } from '../src/git/remote';
import { WriteEnvironment } from '../src/git/writeEnv';
import { FAKE_TOKEN, FakeGitHub } from './githubFake';
import { cleanTempDirs, git, makeRepo, startHarness, tempDir } from './helpers';

import type { GitHubAccountResult, GitPublishRequest, GitPublishResult } from '@clowdy/protocol';
import type { Services } from '../src/commands/context';
import type { Place } from '../src/domain/places';
import type { GitNetwork } from '../src/github/gitTransport';
import type { Harness } from './helpers';

afterAll(cleanTempDirs);

const posix = process.platform !== 'win32';
/** The hooks and the trap `gh` are POSIX shell scripts: on Windows these cases are skipped. */
const withStandIn = posix ? describe : describe.skip;

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

const json = async <T>(response: Response) => (await response.json()) as T;

interface Failure {
    ok: false;
    error: { code: string; message: string; details?: Record<string, unknown> };
}

/** The real `git`, by its path, for the bare repositories of the stand-in's GitHub. */
const GIT = Bun.which('git') ?? '/usr/bin/git';

/** A Git transport that runs git as it is: the GitHub credential transport is tested on its own, here the push goes to the stand-in's bare repositories. */
const passThrough: GitNetwork = {
    run: (target, _kind, env, run) => run([], env, 'address' in target ? target.address : target.remote),
};

/**
 * GitHub's API and the App connection over a GitHub of local bare repositories: `remotes/<owner>/<name>.git`, which `https://github.com/` is rewritten to for the git of the
 * daemon's writes (`gitConfig`), so a push goes there. `create` makes one (granted to the app unless told otherwise, public or private); the API answers `GET /user`,
 * `GET /user/orgs`, `GET /repos/<owner>/<name>` (a private one only with a token of an account that may see it, here a granted one) and its `branches`.
 */
class StandIn extends FakeGitHub {
    readonly root = tempDir('gh-publish');
    readonly remotes = join(this.root, 'remotes');
    readonly gitConfig = join(this.root, 'gitconfig');
    login = 'octo';
    organizations: string[] | 'denied' = [];
    readonly #public = new Set<string>();

    constructor() {
        super();
        this.granted.clear();
        mkdirSync(this.remotes);
        writeFileSync(
            this.gitConfig,
            `[url "file://${this.remotes}/"]\n\tinsteadOf = https://github.com/\n\tinsteadOf = git@github.com:\n`
        );
        this.on(request => {
            const path = request.path.split('?')[0]!;
            const signed = request.headers.authorization !== undefined;
            if (request.method !== 'GET') return undefined;
            if (path === '/user') return signed ? { body: { login: this.login, id: 1 } } : { status: 401, body: {} };
            if (path === '/user/orgs') {
                if (this.organizations === 'denied') return { status: 403, body: { message: 'Forbidden' } };
                return { body: this.organizations.map(login => ({ login })) };
            }
            const repo = /^\/repos\/([^/]+)\/([^/]+)(\/branches)?$/.exec(path);
            if (!repo) return undefined;
            const fullName = `${repo[1]}/${repo[2]}`.toLowerCase();
            const visible =
                existsSync(this.repository(fullName)) &&
                (this.#public.has(fullName) || (signed && this.granted.has(fullName)));
            if (!visible) return { status: 404, body: { message: 'Not Found' } };
            if (!repo[3]) return { body: { full_name: `${repo[1]}/${repo[2]}`, private: !this.#public.has(fullName) } };
            const refs = Bun.spawnSync([GIT, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'], {
                cwd: this.repository(fullName),
            })
                .stdout.toString()
                .split('\n')
                .filter(Boolean);
            return { body: refs.slice(0, 1).map(name => ({ name })) };
        });
    }

    /** Makes `<owner>/<name>` on the stand-in's GitHub, empty, granted to the app unless told otherwise. */
    create(fullName: string, { granted = true, visible = false, commit = false } = {}): string {
        const path = this.repository(fullName);
        Bun.spawnSync([GIT, 'init', '-q', '--bare', '-b', 'main', path]);
        if (granted) this.grant(fullName);
        if (visible) this.#public.add(fullName.toLowerCase());
        if (commit) {
            const work = makeRepo(tempDir('gh-publish-existing'));
            git(work, 'push', '-q', path, 'HEAD:refs/heads/main');
        }
        return path;
    }

    /** Where the stand-in's GitHub keeps `<owner>/<name>`. */
    repository(fullName: string): string {
        return join(this.remotes, `${fullName.toLowerCase()}.git`);
    }

    /** The branches the stand-in's GitHub has of `<owner>/<name>`. */
    branches(fullName: string): string {
        return Bun.spawnSync([GIT, 'for-each-ref', '--format=%(refname)'], { cwd: this.repository(fullName) })
            .stdout.toString()
            .trim();
    }

    /** The `WriteEnvironment` of the daemon in a test: the person's own configuration and the system's stay out, and what the stand-in's GitHub is is in. */
    writes = (): WriteEnvironment =>
        new WriteEnvironment({
            env: () => ({
                ...process.env,
                GIT_CONFIG_GLOBAL: this.gitConfig,
                GIT_CONFIG_NOSYSTEM: '1',
                SHELL: '/usr/bin/true',
            }),
        });
}

/** A publisher over the stand-in, pushing to its bare repositories. */
function publisherOf(gh: StandIn, h: Harness, now?: () => number): GitPublish {
    const environment = gh.writes();
    return new GitPublish({
        store: h.store,
        github: gh.tokens,
        fetch: gh.fetch,
        remote: new GitRemote({ store: h.store, environment, network: passThrough }),
        ...(now && { now }),
    });
}

interface Started {
    h: Harness;
    gh: StandIn;
    publisher: GitPublish;
}

/** A daemon whose GitHub is the stand-in for the publish and the account routes, and whose git writes reach its bare repositories. */
async function start(gh = new StandIn(), pullRequests = new PullRequests({ github: gh.tokens, fetch: gh.fetch })) {
    const h = await startHarness({}, { gitEnvironment: gh.writes(), pullRequests });

    harnesses.push(h);

    const publisher = publisherOf(gh, h);
    (h.daemon.services as Services).gitPublish = publisher;

    return { h, gh, publisher } satisfies Started;
}

/** A repository on `main` with one commit, no `origin` and its own identity. */
function repository(): string {
    const path = makeRepo(tempDir('git-publish'));

    git(path, 'config', 'user.name', 'Test');
    git(path, 'config', 'user.email', 'test@example.com');
    git(path, 'config', 'commit.gpgsign', 'false');

    return path;
}

/** A hook of a repository. */
function hook(path: string, name: string, ...lines: string[]): void {
    const file = join(path, '.git', 'hooks', name);

    mkdirSync(join(path, '.git', 'hooks'), { recursive: true });
    writeFileSync(file, ['#!/bin/sh', ...lines].join('\n'));
    chmodSync(file, 0o755);
}

/** What `git config` has of a key in the repository itself, nothing when it has none. */
const configOf = (path: string, key: string): string | undefined => {
    const run = Bun.spawnSync(['git', 'config', '--local', '--get', key], {
        cwd: path,
        stdout: 'pipe',
        stderr: 'pipe',
    });

    return run.exitCode === 0 ? run.stdout.toString().trim() : undefined;
};

/** The project of `path`, and the requests of the account and of the publishing of its folder. */
function open(h: Harness, path: string) {
    const { project } = h.ok('project.add', { folders: [path] });
    const folderId = project.folders[0].id as string;
    const url = `/v1/projects/${project.id}/git/publish`;
    const publish = (body: Partial<GitPublishRequest> = {}, place: Record<string, string> = {}) =>
        h.fetch(url, {
            method: 'POST',
            body: JSON.stringify({ folderId, name: 'app', private: true, ...place, ...body }),
        });
    const ok = async (body: Partial<GitPublishRequest> = {}, place: Record<string, string> = {}) => {
        const response = await publish(body, place);

        expect(response.status).toBe(200);

        return json<GitPublishResult>(response);
    };
    const failure = async (
        status: number,
        body: Partial<GitPublishRequest> = {},
        place: Record<string, string> = {}
    ) => {
        const response = await publish(body, place);

        expect(response.status).toBe(status);

        return (await json<Failure>(response)).error;
    };
    const status = async () =>
        json<{ upstream?: { name: string; ahead: number; behind: number }; branch?: string }>(
            await h.fetch(`/v1/projects/${project.id}/git/status?folderId=${folderId}`)
        );

    return { project, folderId, publish, ok, failure, status };
}

const account = async (h: Harness) => json<GitHubAccountResult>(await h.fetch('/v1/git/github/account'));

withStandIn('GET /v1/git/github/account', () => {
    test('says which account is connected to the app and its organizations, in the order GitHub lists them', async () => {
        const { h, gh } = await start();

        gh.organizations = ['acme', 'beta-labs', 'gamma-inc'];

        expect(await account(h)).toEqual({
            state: 'ready',
            host: 'github.com',
            login: 'octo',
            organizations: ['acme', 'beta-labs', 'gamma-inc'],
        });
        expect(gh.requests.map(request => request.url)).toEqual([
            'https://api.github.com/user',
            'https://api.github.com/user/orgs?per_page=100&page=1',
        ]);
        for (const request of gh.requests) {
            expect(request.headers.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
            expect(request.redirect).toBe('error');
        }
    });

    test('has no organizations for an account with none, and none when they cannot be read', async () => {
        const { h, gh, publisher } = await start();

        expect(await account(h)).toEqual({ state: 'ready', host: 'github.com', login: 'octo', organizations: [] });
        gh.organizations = 'denied';
        publisher.forgetAccount();
        expect(await account(h)).toEqual({ state: 'ready', host: 'github.com', login: 'octo', organizations: [] });
    });

    test('leaves out a login that is not one', async () => {
        const { h, gh } = await start();

        gh.organizations = ['acme', '../etc', '', 'bad org', 'acme', '-dash', 'ok-1'];

        expect(((await account(h)) as { organizations: string[] }).organizations).toEqual(['acme', 'ok-1']);
    });

    test('says not_signed_in when no account is connected, without asking GitHub', async () => {
        const { h, gh } = await start();

        gh.signedIn = false;

        expect(await account(h)).toEqual({ state: 'not_signed_in' });
        expect(gh.requests).toEqual([]);
    });

    test('says not_signed_in when GitHub no longer takes the token', async () => {
        const { h, gh } = await start();

        gh.route('GET', '/user', { status: 401, body: { message: 'Bad credentials' } });

        expect(await account(h)).toEqual({ state: 'not_signed_in' });
    });

    test('is unavailable when GitHub does not answer, with a reason of ours', async () => {
        const { h, gh, publisher } = await start();

        gh.unreachable = true;
        let response = await h.fetch('/v1/git/github/account');
        expect(response.status).toBe(503);
        expect((await json<Failure>(response)).error.message).toBe("GitHub didn't answer");

        gh.unreachable = false;
        publisher.forgetAccount();
        gh.route('GET', '/user', 'network');
        response = await h.fetch('/v1/git/github/account');
        expect(response.status).toBe(503);
        expect((await json<Failure>(response)).error.message).toBe("GitHub didn't answer");
    });

    test('keeps the answer for a few seconds, so opening the dialog twice asks GitHub once, and asks again after', async () => {
        const gh = new StandIn();
        const { h } = await start(gh);
        const clock = { now: 1_000_000 };
        const publisher = publisherOf(gh, h, () => clock.now);
        const users = () => gh.requests.filter(request => request.path === '/user').length;

        expect(await publisher.account()).toMatchObject({ state: 'ready', login: 'octo' });
        expect(await publisher.account()).toMatchObject({ state: 'ready', login: 'octo' });
        expect(users()).toBe(1);

        gh.login = 'someone-else';
        clock.now += 4000;
        expect(await publisher.account()).toMatchObject({ login: 'octo' });
        clock.now += 2000;
        expect(await publisher.account()).toMatchObject({ login: 'someone-else' });
        expect(users()).toBe(2);
        publisher.stop();
    });

    test('asks GitHub once for requests that come together', async () => {
        const { h, gh } = await start();

        gh.delayMs = 50;
        await Promise.all([account(h), account(h), account(h)]);
        expect(gh.requests.filter(request => request.path === '/user')).toHaveLength(1);
    });

    test('is behind the token', async () => {
        const { h } = await start();

        expect((await fetch(`${h.url}/v1/git/github/account`)).status).toBe(401);
    });
});

withStandIn('POST /v1/projects/:id/git/publish', () => {
    test('publishes into the empty repository of the account granted to the app: origin over https, the branch with its upstream set', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { ok, status } = open(h, path);

        gh.create('octo/app');

        expect(await ok({ name: 'app' })).toEqual({
            url: 'https://github.com/octo/app',
            remote: 'https://github.com/octo/app.git',
            branch: 'main',
        });
        // The repository is read, never created: nothing but reads is sent to GitHub.
        expect(gh.requests.map(request => `${request.method} ${request.path}`)).toEqual([
            'GET /user',
            'GET /repos/octo/app',
            'GET /repos/octo/app/branches?per_page=1',
        ]);
        expect(configOf(path, 'remote.origin.url')).toBe('https://github.com/octo/app.git');
        expect(configOf(path, 'branch.main.remote')).toBe('origin');
        expect(configOf(path, 'branch.main.merge')).toBe('refs/heads/main');
        expect(git(gh.repository('octo/app'), 'rev-parse', 'refs/heads/main')).toBe(git(path, 'rev-parse', 'HEAD'));
        // What the sidebar reads is as it is after a push: the branch has its upstream, and nothing is ahead or behind.
        expect((await status()).upstream).toMatchObject({ ahead: 0, behind: 0 });
    });

    test('publishes into a repository of an organization, without reading the account', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { ok } = open(h, path);

        gh.create('acme/my.app_2');

        expect(
            await ok({ name: 'my.app_2', description: '  A small app  ', private: false, organization: 'acme' })
        ).toEqual({
            url: 'https://github.com/acme/my.app_2',
            remote: 'https://github.com/acme/my.app_2.git',
            branch: 'main',
        });
        expect(gh.requests.some(request => request.path === '/user')).toBe(false);
        expect(configOf(path, 'remote.origin.url')).toBe('https://github.com/acme/my.app_2.git');
        expect(git(gh.repository('acme/my.app_2'), 'rev-parse', 'refs/heads/main')).toBe(
            git(path, 'rev-parse', 'HEAD')
        );
    });

    test('publishes the branch that is checked out, whatever its name, and only that one', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { ok } = open(h, path);

        gh.create('octo/app');
        git(path, 'switch', '-q', '-c', 'feature/login');
        writeFileSync(join(path, 'login.txt'), 'x\n');
        git(path, 'add', 'login.txt');
        git(path, 'commit', '-q', '-m', 'Add login');

        expect((await ok()).branch).toBe('feature/login');
        expect(gh.branches('octo/app')).toBe('refs/heads/feature/login');
        expect(configOf(path, 'branch.feature/login.remote')).toBe('origin');
    });

    test('asks to create a repository GitHub does not have, with github.com/new prefilled, and sets no origin', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);

        const error = await failure(409, {
            name: 'new-app',
            private: false,
            description: 'A small app',
            organization: 'acme',
        });

        expect(error).toMatchObject({
            code: 'conflict',
            message: 'Create acme/new-app on GitHub and grant Clowdy access to it',
            details: {
                reason: 'create_required',
                owner: 'acme',
                name: 'new-app',
                installUrl: 'https://github.com/apps/clowdy-app/installations/new',
            },
        });
        const created = new URL(String(error.details?.createUrl));
        expect(created.origin + created.pathname).toBe('https://github.com/new');
        expect(Object.fromEntries(created.searchParams)).toEqual({
            name: 'new-app',
            owner: 'acme',
            visibility: 'public',
            description: 'A small app',
        });
        // The anonymous read carries no credential.
        const anonymous = gh.requests.at(-1)!;
        expect(anonymous.path).toBe('/repos/acme/new-app');
        expect(anonymous.headers.authorization).toBeUndefined();
        expect(configOf(path, 'remote.origin.url')).toBeUndefined();
        expect(gh.requests.every(request => request.method === 'GET')).toBe(true);
    });

    test('asks to create or grant a private repository that is not granted, since GitHub shows it to nobody', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);

        gh.create('octo/app', { granted: false });

        expect(await failure(409)).toMatchObject({
            code: 'conflict',
            details: { reason: 'create_required', owner: 'octo', name: 'app' },
        });
        expect(gh.branches('octo/app')).toBe('');
    });

    test('asks to grant an existing public repository that is not granted to the app, and pushes nothing', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);

        gh.create('octo/app', { granted: false, visible: true });

        expect(await failure(409)).toMatchObject({
            code: 'conflict',
            details: {
                github: 'grant_required',
                owner: 'octo',
                name: 'app',
                installUrl: 'https://github.com/apps/clowdy-app/installations/new',
            },
        });
        expect(configOf(path, 'remote.origin.url')).toBeUndefined();
        expect(gh.branches('octo/app')).toBe('');
    });

    test('refuses a repository that already has commits, so a project with history is never pushed into', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);

        gh.create('octo/app', { commit: true });
        const before = gh.branches('octo/app');

        expect(await failure(409)).toMatchObject({
            code: 'conflict',
            message: 'octo/app already has commits, publish only into an empty repository',
        });
        expect(configOf(path, 'remote.origin.url')).toBeUndefined();
        expect(gh.branches('octo/app')).toBe(before);
    });

    test('refuses without a connected account, and is unavailable when GitHub cannot be asked, and sets no origin', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);

        gh.create('octo/app');
        gh.signedIn = false;
        expect(await failure(409)).toMatchObject({ code: 'conflict', details: { github: 'login_required' } });

        gh.signedIn = true;
        gh.unreachable = true;
        expect(await failure(503)).toMatchObject({ code: 'unavailable', message: "GitHub didn't answer" });

        gh.unreachable = false;
        gh.route('GET', '/repos/octo/app/branches', {
            status: 403,
            body: { message: 'API rate limit exceeded' },
            headers: { 'x-ratelimit-remaining': '0' },
        });
        expect(await failure(503)).toMatchObject({ code: 'unavailable', message: "GitHub's rate limit is reached" });
        expect(configOf(path, 'remote.origin.url')).toBeUndefined();
    });

    test('takes the longest name and an empty organization as none', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { ok } = open(h, path);
        const name = 'n'.repeat(100);

        gh.create(`octo/${name}`);

        expect((await ok({ name, description: '😀'.repeat(350), organization: '' })).url).toBe(
            `https://github.com/octo/${name}`
        );
    });

    test('never runs gh, and the token is in no URL and no answer', async () => {
        const bin = tempDir('trap-gh');
        const ran = join(bin, 'ran');
        writeFileSync(join(bin, 'gh'), `#!/bin/sh\ntouch '${ran}'\nexit 0\n`);
        chmodSync(join(bin, 'gh'), 0o755);
        const original = process.env.PATH;
        process.env.PATH = `${bin}:${original}`;
        try {
            const { h, gh } = await start();
            const path = repository();
            const { ok, failure } = open(h, path);

            gh.organizations = ['acme'];
            expect(JSON.stringify(await account(h))).not.toContain(FAKE_TOKEN);
            expect(JSON.stringify(await failure(409, { name: 'missing' }))).not.toContain(FAKE_TOKEN);
            gh.create('octo/app');
            expect(JSON.stringify(await ok())).not.toContain(FAKE_TOKEN);
            expect(gh.requests.some(request => request.url.includes(FAKE_TOKEN))).toBe(false);
            expect(configOf(path, 'remote.origin.url')).not.toContain(FAKE_TOKEN);
        } finally {
            process.env.PATH = original;
        }
        expect(existsSync(ran)).toBe(false);
    });

    test('is refused for a name, a description or an organization GitHub would not take, before GitHub is asked anything', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);
        const refused = async (body: Partial<GitPublishRequest>) => {
            expect(await failure(400, body)).toMatchObject({ code: 'invalid' });
        };

        for (const name of ['', ' ', 'a b', 'a/b', '.', '..', 'x'.repeat(101), '../x', 'ünï', 'a\nb', 'app!', 'a@b'])
            await refused({ name });

        await refused({ description: 'x'.repeat(351) });
        await refused({ description: '😀'.repeat(351) });
        await refused({ description: 'a\u0000b' });
        await refused({ organization: 'bad org' });
        await refused({ organization: 'a/b' });
        await refused({ organization: '../orgs' });
        await refused({ organization: '-x?y=1' });

        expect(gh.requests).toEqual([]);
    });

    test('is refused for a place that has an origin already, and asks GitHub nothing', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);

        git(path, 'remote', 'add', 'origin', 'https://example.com/elsewhere.git');

        expect(await failure(409)).toMatchObject({ code: 'conflict', message: 'The repository already has an origin' });
        expect(gh.requests).toEqual([]);
        expect(configOf(path, 'remote.origin.url')).toBe('https://example.com/elsewhere.git');
    });

    test('is refused for a branch with no commit yet', async () => {
        const { h, gh } = await start();
        const path = tempDir('git-publish');

        git(path, 'init', '-q', '-b', 'main');

        const { failure } = open(h, path);

        expect(await failure(409)).toMatchObject({ code: 'conflict', message: 'main has no commits yet' });
        expect(gh.requests).toEqual([]);
    });

    test('is refused for a HEAD that is on no branch', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);

        git(path, 'checkout', '-q', '--detach');

        expect(await failure(409)).toMatchObject({
            code: 'conflict',
            message: 'HEAD is detached, switch to a branch to publish',
        });
        expect(gh.requests).toEqual([]);
    });

    test('is refused while a merge or a rebase is under way, and says to finish or abort it', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);

        git(path, 'switch', '-q', '-c', 'side');
        writeFileSync(join(path, 'README.md'), 'side\n');
        git(path, 'commit', '-q', '-am', 'Side');
        git(path, 'switch', '-q', 'main');
        writeFileSync(join(path, 'README.md'), 'main\n');
        git(path, 'commit', '-q', '-am', 'Main');
        // A real merge that stops on a conflict.
        Bun.spawnSync(['git', 'merge', '-q', 'side'], { cwd: path, stdout: 'pipe', stderr: 'pipe' });
        expect(existsSync(join(path, '.git', 'MERGE_HEAD'))).toBe(true);

        const merging = await failure(409);

        expect(merging).toMatchObject({ code: 'conflict', message: 'A merge is in progress' });
        expect(merging.details).toEqual({ hint: 'Finish or abort it first' });

        git(path, 'merge', '--abort');
        mkdirSync(join(path, '.git', 'rebase-merge'));
        expect(await failure(409)).toMatchObject({ code: 'conflict', message: 'A rebase is in progress' });
        expect(gh.requests).toEqual([]);
    });

    test('is refused for a branch that tracks something but origin, before a repository is made for it', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);

        git(path, 'branch', '-q', 'feat', 'main');
        git(path, 'branch', '-q', '--set-upstream-to=main', 'feat');
        git(path, 'switch', '-q', 'feat');

        expect(await failure(400)).toMatchObject({
            code: 'invalid',
            message: 'feat tracks a local branch, and only origin is used',
        });
        expect(gh.requests).toEqual([]);
    });

    test('is refused for a place that is no repository', async () => {
        const { h, gh } = await start();
        const folder = tempDir('git-publish');
        const { failure } = open(h, folder);

        expect(await failure(400)).toMatchObject({
            code: 'invalid',
            message: 'The folder is not the root of a git repository',
        });
        expect(gh.requests).toEqual([]);
    });

    test('is refused for a folder inside a repository, which is no place of its own', async () => {
        const { h, gh } = await start();
        const path = repository();

        mkdirSync(join(path, 'inner'));

        const { failure } = open(h, join(path, 'inner'));

        expect(await failure(400)).toMatchObject({ code: 'invalid' });
        expect(gh.requests).toEqual([]);
    });

    test('keeps origin when the push fails, and says so: a hook that refuses the push is the reason', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);

        gh.create('octo/app');
        hook(path, 'pre-push', "echo '✖ not today' >&2", 'exit 1');

        const error = await failure(409);

        expect(error.message).toBe('Connected octo/app, but publishing the branch failed: ✖ not today');
        expect(configOf(path, 'remote.origin.url')).toBe('https://github.com/octo/app.git');
        expect(gh.branches('octo/app')).toBe('');

        // The same publish, again: the place has an origin now, so it is refused.
        expect(await failure(409)).toMatchObject({ message: 'The repository already has an origin' });

        // The branch is published from there, as the sidebar's Publish branch does.
        hook(path, 'pre-push', 'exit 0');
        const place = { path, folder: { id: 'f', path } } as Place;
        const remote = new GitRemote({ store: h.store, environment: gh.writes(), network: passThrough });
        await remote.pushOnLine(place);
        expect(git(gh.repository('octo/app'), 'rev-parse', 'refs/heads/main')).toBe(git(path, 'rev-parse', 'HEAD'));
    });

    test('says the repository was connected to nothing when an origin was added by somebody else meanwhile, and does not touch it', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);

        gh.create('octo/app');
        // While GitHub is read, somebody gives the folder an origin.
        gh.on(request => {
            if (request.path.startsWith('/repos/octo/app/branches'))
                Bun.spawnSync([GIT, '-C', path, 'remote', 'add', 'origin', 'file:///elsewhere']);
            return undefined;
        });

        const error = await failure(409);

        expect(error.code).toBe('conflict');
        expect(error.message).toBe(
            'Connected octo/app (https://github.com/octo/app.git), but adding it as origin failed: An origin was added meanwhile, so the repository was not connected'
        );
        expect(configOf(path, 'remote.origin.url')).toBe('file:///elsewhere');
        expect(gh.branches('octo/app')).toBe('');
    });

    test('makes one repository when two requests for one place come together, and refuses the other', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { publish } = open(h, path);

        gh.create('octo/first');
        gh.create('octo/second');

        // Different names, so a name that is taken cannot be what stops the second.
        const [first, second] = await Promise.all([publish({ name: 'first' }), publish({ name: 'second' })]);
        const statuses = [first.status, second.status].sort();

        expect(statuses).toEqual([200, 409]);
        expect([gh.branches('octo/first'), gh.branches('octo/second')].filter(Boolean)).toHaveLength(1);

        const refused = await json<Failure>(first.status === 409 ? first : second);

        expect(refused.error.message).toBe('The repository already has an origin');
        expect(git(path, 'remote')).toBe('origin');
    });

    test('makes one repository when a worktree and its checkout ask together, since the origin is the repository’s', async () => {
        const { h, gh } = await start();
        const path = repository();
        const tree = join(tempDir('git-publish'), 'chat-tree');

        git(path, 'worktree', 'add', '-q', '-b', 'chat-branch', tree);
        gh.create('octo/one');
        gh.create('octo/two');

        const { project, publish } = open(h, path);
        const workspaceId = (
            (await h.okAsync('chat.create', { projectId: project.id, workspace: { mode: 'existing', path: tree } }))
                .chat.workspace as { id: string }
        ).id;
        const responses = await Promise.all([publish({ name: 'one' }, { workspaceId }), publish({ name: 'two' })]);

        expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
        expect([gh.branches('octo/one'), gh.branches('octo/two')].filter(Boolean)).toHaveLength(1);

        const refused = await json<Failure>(responses.find(response => response.status === 409) as Response);

        expect(refused.error.message).toBe('The repository already has an origin');
    });

    test('publishes the worktree’s own branch when only the worktree asks', async () => {
        const { h, gh } = await start();
        const path = repository();
        const tree = join(tempDir('git-publish'), 'chat-tree');

        git(path, 'worktree', 'add', '-q', '-b', 'chat-branch', tree);
        writeFileSync(join(tree, 'in-the-tree.txt'), 'x\n');
        git(tree, 'add', 'in-the-tree.txt');
        git(tree, 'commit', '-q', '-m', 'Add a file');
        gh.create('octo/app');

        const { project, ok } = open(h, path);
        const workspaceId = (
            (await h.okAsync('chat.create', { projectId: project.id, workspace: { mode: 'existing', path: tree } }))
                .chat.workspace as { id: string }
        ).id;

        expect((await ok({}, { workspaceId })).branch).toBe('chat-branch');
        expect(gh.branches('octo/app')).toBe('refs/heads/chat-branch');
        expect(git(tree, 'rev-parse', 'refs/remotes/origin/chat-branch')).toBe(git(tree, 'rev-parse', 'HEAD'));
        // The origin is the repository's, so the checkout has it too; its own branch is not sent.
        expect(configOf(path, 'remote.origin.url')).toBe('https://github.com/octo/app.git');
        expect(configOf(path, 'branch.main.remote')).toBeUndefined();
    });

    test('is behind the token, and says a project, a folder, a workspace that is none, and a body that is none', async () => {
        const { h } = await start();
        const path = repository();
        const { project, folderId, publish } = open(h, path);
        const url = `/v1/projects/${project.id}/git/publish`;

        expect(
            (
                await fetch(`${h.url}${url}`, {
                    method: 'POST',
                    body: JSON.stringify({ folderId, name: 'app', private: true }),
                })
            ).status
        ).toBe(401);
        expect(
            (
                await h.fetch('/v1/projects/prj_unknown/git/publish', {
                    method: 'POST',
                    body: JSON.stringify({ folderId, name: 'app', private: true }),
                })
            ).status
        ).toBe(404);
        expect((await publish({}, { folderId: 'fld_unknown' })).status).toBe(404);
        expect((await publish({}, { workspaceId: 'wks_unknown' })).status).toBe(404);
        expect((await h.fetch(url, { method: 'POST', body: JSON.stringify({}) })).status).toBe(400);
        expect((await h.fetch(url, { method: 'POST', body: JSON.stringify({ folderId, name: 'app' }) })).status).toBe(
            400
        );
        expect((await h.fetch(url, { method: 'POST', body: 'not json' })).status).toBe(400);
    });

    test('has the pull request of the branch asked of GitHub again after a publish, whether it worked or not', async () => {
        const gh = new StandIn();

        class Watching extends PullRequests {
            forgotten: string[] = [];

            override async forget(place: Parameters<PullRequests['forget']>[0]): Promise<void> {
                this.forgotten.push(place.path);
                await super.forget(place);
            }
        }

        const pullRequests = new Watching({ github: gh.tokens, fetch: gh.fetch });
        const { h } = await start(gh, pullRequests);
        const path = repository();
        const { ok, failure } = open(h, path);

        gh.create('octo/app');
        await failure(400, { name: '' });
        expect(pullRequests.forgotten).toHaveLength(1);
        await ok();
        expect(pullRequests.forgotten).toHaveLength(2);
    });
});
