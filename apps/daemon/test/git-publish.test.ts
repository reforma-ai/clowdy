import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { GitPublish } from '../src/git/nativePublish';
import { PullRequests } from '../src/git/nativePullRequest';
import { GitRemote } from '../src/git/remote';
import { WriteEnvironment } from '../src/git/writeEnv';
import { cleanTempDirs, git, makeRepo, startHarness, tempDir } from './helpers';

import type { GitHubAccountResult, GitPublishRequest, GitPublishResult, GitRemoteResult } from '@clowdy/protocol';
import type { Place } from '../src/domain/places';
import type { Harness } from './helpers';

afterAll(cleanTempDirs);

const posix = process.platform !== 'win32';
/** The stand-in `gh` and the hooks are POSIX shell scripts: on Windows these cases are skipped, not run against another program. */
const withStandIn = posix ? describe : describe.skip;

const harnesses: Harness[] = [];

afterEach(async () => {
    await Promise.all(harnesses.splice(0).map(h => h.stop().catch(() => undefined)));
});

const json = async <T>(response: Response) => (await response.json()) as T;

interface Failure {
    ok: false;
    error: { code: string; message: string; details?: { hint?: string } };
}

/** A shell word for `text`, which no character of it can end. */
const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** The one `git` the stand-in uses to make a repository on its "GitHub": the real one, by its path, since the stand-in's `PATH` holds little else. */
const GIT = Bun.which('git') ?? '/usr/bin/git';

/**
 * A `gh` that is a shell script, with a GitHub of local bare repositories behind it. It answers what `gh` is asked here: `--version`, `auth status` (a login unless the folder holds
 * `signed-out`), `config get git_protocol` (`https`, or what `protocol` holds), `api user` (the login in `login`), `api user/orgs` (the lines of `orgs`) and the creation of a repository
 * (`api user/repos` and `api orgs/<organization>/repos`), which makes the bare repository `remotes/<owner>/<name>.git` that the address it answers is rewritten to (`gitConfig`, the
 * `insteadOf` of the git of the daemon's writes), so a push goes there. The files of the folder switch what it does: `revoked` (a login `gh api` finds no good), `down` (GitHub does not
 * answer), `orgs-denied`, `no-rights`, `taken` (the names of repositories that already exist), `no-bare` (the repository is made on GitHub but nothing is there to push to),
 * `unprocessable` (a 422 that is no name taken), `odd-answer` and `add-origin-to` (the path of a repository that gets an `origin` while the repository is made). Every call is written to `calls.log`.
 */
class StandIn {
    readonly root = tempDir('gh-publish');
    readonly bin = join(this.root, 'bin');
    readonly remotes = join(this.root, 'remotes');
    readonly log = join(this.root, 'calls.log');
    readonly gitConfig = join(this.root, 'gitconfig');

    constructor(login = 'octo') {
        mkdirSync(this.bin);
        mkdirSync(this.remotes);
        writeFileSync(this.file('login'), login);

        const script = `#!/bin/sh
state=\${0%/*}/..
{ for arg in "$@"; do printf '%s\\n' "$arg"; done; echo '---'; } >> "$state/calls.log"
endpoint=''
name=''
private=''
for arg in "$@"; do
    case "$arg" in
        user|user/orgs|user/repos|orgs/*/repos) endpoint=$arg ;;
        name=*) name=\${arg#name=} ;;
        private=*) private=\${arg#private=} ;;
    esac
done
case "$1" in
    --version) echo 'gh version 0.0.0 (stand-in)'; exit 0 ;;
    auth)
        if [ -f "$state/signed-out" ]; then echo 'You are not logged into any GitHub hosts. To log in, run: gh auth login' >&2; exit 1; fi
        echo 'Logged in to github.com account (stand-in)'; exit 0 ;;
    config)
        if [ -f "$state/protocol" ]; then cat "$state/protocol"; else echo https; fi
        exit 0 ;;
    api)
        if [ -f "$state/revoked" ]; then echo '{"message":"Bad credentials"}'; echo 'gh: Bad credentials (HTTP 401)' >&2; exit 1; fi
        if [ -f "$state/down" ]; then echo 'gh: Service Unavailable (HTTP 503)' >&2; exit 1; fi
        case "$endpoint" in
            user) printf '{"login":"%s","id":1}' "$(cat "$state/login")"; exit 0 ;;
            user/orgs)
                if [ -f "$state/orgs-denied" ]; then echo '{"message":"Resource not accessible"}'; echo 'gh: Resource not accessible by personal access token (HTTP 403)' >&2; exit 1; fi
                if [ -f "$state/orgs" ]; then cat "$state/orgs"; fi
                exit 0 ;;
            user/repos|orgs/*/repos)
                if [ "$endpoint" = user/repos ]; then
                    owner=$(cat "$state/login")
                else
                    owner=\${endpoint#orgs/}
                    owner=\${owner%/repos}
                    if ! grep -qx "$owner" "$state/orgs" 2>/dev/null; then echo '{"message":"Not Found"}'; echo 'gh: Not Found (HTTP 404)' >&2; exit 1; fi
                    if [ -f "$state/no-rights" ]; then echo '{"message":"You do not have permission to create repositories in this organization"}'; echo 'gh: You do not have permission (HTTP 403)' >&2; exit 1; fi
                fi
                if grep -qx "$name" "$state/taken" 2>/dev/null || [ -d "$state/remotes/$owner/$name.git" ]; then
                    echo '{"message":"Repository creation failed.","errors":[{"resource":"Repository","code":"custom","field":"name","message":"name already exists on this account"}]}'
                    echo 'gh: Repository creation failed.: name already exists on this account (HTTP 422)' >&2
                    exit 1
                fi
                if [ -f "$state/unprocessable" ]; then
                    echo '{"message":"Repository creation failed.","errors":[{"resource":"Repository","code":"custom","message":"private repositories are not available for this organization."}]}'
                    echo 'gh: Repository creation failed. (HTTP 422)' >&2
                    exit 1
                fi
                if [ ! -f "$state/no-bare" ]; then "${GIT}" init -q --bare -b main "$state/remotes/$owner/$name.git"; fi
                if [ -f "$state/add-origin-to" ]; then "${GIT}" -C "$(cat "$state/add-origin-to")" remote add origin file:///elsewhere; fi
                if [ -f "$state/odd-answer" ]; then printf '{"full_name":"%s/%s","clone_url":"https://example.com/elsewhere.git"}' "$owner" "$name"; exit 0; fi
                printf '{"name":"%s","full_name":"%s/%s","private":%s,"html_url":"https://github.com/%s/%s","clone_url":"https://github.com/%s/%s.git","ssh_url":"git@github.com:%s/%s.git"}' "$name" "$owner" "$name" "$private" "$owner" "$name" "$owner" "$name" "$owner" "$name"
                exit 0 ;;
        esac ;;
esac
exit 64
`;

        writeFileSync(join(this.bin, 'gh'), script);
        chmodSync(join(this.bin, 'gh'), 0o755);
        // What the daemon's own git writes see of the person's configuration: the addresses of GitHub are these folders.
        writeFileSync(
            this.gitConfig,
            `[url "file://${this.remotes}/"]\n\tinsteadOf = https://github.com/\n\tinsteadOf = git@github.com:\n`
        );
    }

    file(name: string): string {
        return join(this.root, name);
    }

    /** The environment that finds this `gh`, with the few programs its script uses. */
    env = (): Record<string, string> => ({ PATH: `${this.bin}:/usr/bin:/bin` });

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

    /** Turns on what a file of the folder switches. */
    set(name: string, text = ''): void {
        writeFileSync(this.file(name), text);
    }

    unset(name: string): void {
        rmSync(this.file(name), { force: true });
    }

    organizations(...logins: string[]): void {
        this.set('orgs', logins.map(login => `${login}\n`).join(''));
    }

    /** The calls so far: the arguments of each. */
    calls(): string[][] {
        if (!existsSync(this.log)) return [];

        return readFileSync(this.log, 'utf8')
            .split('---\n')
            .filter(call => call !== '')
            .map(call => call.replace(/\n$/, '').split('\n'));
    }

    /** The calls that made a repository. */
    creations(): string[][] {
        return this.calls().filter(call => call.includes('POST'));
    }

    /** The whole log, for a test that looks for what must not be in it. */
    text(): string {
        return existsSync(this.log) ? readFileSync(this.log, 'utf8') : '';
    }

    /** Where the stand-in's GitHub keeps `<owner>/<name>`. */
    repository(fullName: string): string {
        return join(this.remotes, `${fullName}.git`);
    }
}

interface Started {
    h: Harness;
    gh: StandIn;
    pullRequests: PullRequests;
}

/** A daemon whose `gh` is the stand-in, and whose git writes reach its GitHub. */
async function start(gh = new StandIn(), env: () => Record<string, string> = gh.env): Promise<Started> {
    const pullRequests = new PullRequests({ env, fallbackPaths: [] });
    const h = await startHarness({}, { gitEnvironment: gh.writes(), pullRequests });

    harnesses.push(h);

    return { h, gh, pullRequests };
}

/** The service on its own, with a clock the test moves: what is kept for a time is judged by it. */
async function directly(gh = new StandIn()) {
    const pullRequests = new PullRequests({ env: gh.env, fallbackPaths: [] });
    const h = await startHarness({}, { gitEnvironment: gh.writes(), pullRequests });

    harnesses.push(h);

    const clock = { now: 1_000_000 };
    const publisher = new GitPublish({
        store: h.store,
        pullRequests,
        remote: new GitRemote({ store: h.store, environment: gh.writes() }),
        now: () => clock.now,
    });

    return { h, gh, publisher, clock };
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

/** Every first word of what the stand-in was asked (`api`, `auth status`, `config get`): what `gh` was used for. */
const usedFor = (gh: StandIn): string[] =>
    [...new Set(gh.calls().map(call => (call[0] === 'api' ? 'api' : call.slice(0, 2).join(' '))))].sort();

withStandIn('GET /v1/git/github/account', () => {
    test('says who gh is signed in as on github.com and the organizations of that account, in the order GitHub lists them', async () => {
        const { h, gh } = await start();

        gh.organizations('acme', 'beta-labs', 'gamma_inc');

        expect(await account(h)).toEqual({
            state: 'ready',
            host: 'github.com',
            login: 'octo',
            organizations: ['acme', 'beta-labs', 'gamma_inc'],
        });
        expect(gh.calls()).toEqual([
            ['--version'],
            ['auth', 'status', '--hostname', 'github.com', '--active'],
            ['api', '--hostname', 'github.com', 'user'],
            ['api', '--hostname', 'github.com', 'user/orgs', '--paginate', '--jq', '.[].login'],
        ]);
    });

    test('has no organizations for an account with none', async () => {
        const { h } = await start();

        expect(await account(h)).toEqual({ state: 'ready', host: 'github.com', login: 'octo', organizations: [] });
    });

    test('has no organizations, and no failure, when they cannot be read (the read:org scope is missing)', async () => {
        const { h, gh } = await start();

        gh.set('orgs-denied');
        gh.organizations('acme');

        expect(await account(h)).toEqual({ state: 'ready', host: 'github.com', login: 'octo', organizations: [] });
    });

    test('leaves out a login that is not one', async () => {
        const { h, gh } = await start();

        gh.set('orgs', 'acme\n../etc\n\nbad org\nacme\n-dash\nok-1\n');

        expect(((await account(h)) as { organizations: string[] }).organizations).toEqual(['acme', 'ok-1']);
    });

    test('says gh is not installed when there is none on the path or in the usual places, and runs nothing', async () => {
        const gh = new StandIn();
        const { h } = await start(gh, () => ({ PATH: tempDir('empty-path') }));

        expect(await account(h)).toEqual({ state: 'no_gh' });
        expect(gh.calls()).toEqual([]);
    });

    test('says gh is not signed in for github.com, without asking GitHub anything', async () => {
        const { h, gh } = await start();

        gh.set('signed-out');

        expect(await account(h)).toEqual({ state: 'not_signed_in' });
        expect(usedFor(gh)).toEqual(['--version', 'auth status']);
    });

    test('says not signed in when the login that was good has gone bad, and asks for the login again next time', async () => {
        const { publisher, clock, gh } = await directly();
        const asked = () => gh.calls().filter(call => call[0] === 'auth').length;

        expect(await publisher.account()).toMatchObject({ state: 'ready' });
        expect(asked()).toBe(1);

        // The answer is kept for a moment: a login that is gone shows once it is asked again.
        gh.set('revoked');
        clock.now += 6000;
        expect(await publisher.account()).toEqual({ state: 'not_signed_in' });
        expect(asked()).toBe(1);

        // The login `gh` was believed to have is forgotten with it, so `gh auth status` is asked again, and says what it says.
        gh.unset('revoked');
        gh.set('signed-out');
        expect(await publisher.account()).toEqual({ state: 'not_signed_in' });
        expect(asked()).toBe(2);
        publisher.stop();
    });

    test('does not go on showing the account once a publish found its login no good', async () => {
        const { publisher, gh } = await directly();
        const place = { path: repository() } as Place;

        expect(await publisher.account()).toMatchObject({ state: 'ready', login: 'octo' });

        // The login goes bad inside the few seconds the answer is kept: the publish finds out, and what was kept goes with it.
        gh.set('revoked');
        await expect(publisher.publish(place, { folderId: 'none', name: 'app', private: true })).rejects.toMatchObject({
            code: 'unavailable',
            message: 'Install GitHub CLI and sign in',
        });
        expect(await publisher.account()).toEqual({ state: 'not_signed_in' });
        publisher.stop();
    });

    test('is unavailable when GitHub does not answer, with a reason of ours and none of gh', async () => {
        const { h, gh } = await start();

        gh.set('down');

        const response = await h.fetch('/v1/git/github/account');

        expect(response.status).toBe(503);
        expect((await json<Failure>(response)).error.message).toBe("GitHub didn't answer");
    });

    test('uses gh for nothing but its login, the protocol it is set to use and the reads and the creation of this account', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { ok } = open(h, path);

        gh.organizations('acme');
        await account(h);
        await ok();

        expect(usedFor(gh)).toEqual(['--version', 'api', 'auth status', 'config get']);

        // No token is asked for or shown, no other account is switched to, and what `gh` keeps is never changed.
        for (const call of gh.calls()) {
            expect(call).not.toContain('--show-token');
            expect(call).not.toContain('token');
            expect(call[0] === 'auth' ? call[1] : 'status').toBe('status');
            expect(call[0] === 'config' ? call[1] : 'get').toBe('get');
        }
    });

    test('keeps the answer for a few seconds, so opening the dialog twice asks GitHub once, and asks again after', async () => {
        const { publisher, clock, gh } = await directly();
        const users = () => gh.calls().filter(call => call.at(-1) === 'user').length;

        expect(await publisher.account()).toMatchObject({ state: 'ready', login: 'octo' });
        expect(await publisher.account()).toMatchObject({ state: 'ready', login: 'octo' });
        expect(users()).toBe(1);

        gh.set('login', 'someone-else');
        clock.now += 4000;
        expect(await publisher.account()).toMatchObject({ login: 'octo' });
        clock.now += 2000;
        expect(await publisher.account()).toMatchObject({ login: 'someone-else' });
        expect(users()).toBe(2);
        publisher.stop();
    });

    test('asks GitHub once for requests that come together', async () => {
        const { h, gh } = await start();

        await Promise.all([account(h), account(h), account(h)]);
        expect(gh.calls().filter(call => call.at(-1) === 'user')).toHaveLength(1);
    });

    test('is behind the token', async () => {
        const { h } = await start();

        expect((await fetch(`${h.url}/v1/git/github/account`)).status).toBe(401);
    });
});

withStandIn('POST /v1/projects/:id/git/publish', () => {
    test('makes a private repository for the account, adds it as origin over https and publishes the branch with its upstream set', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { ok, status } = open(h, path);

        expect(await ok({ name: 'app' })).toEqual({
            url: 'https://github.com/octo/app',
            remote: 'https://github.com/octo/app.git',
            branch: 'main',
        });

        // One creation, for the account, with the name and the privacy and no description, and not a repository with a first commit of its own.
        expect(gh.creations()).toEqual([
            [
                'api',
                'user/repos',
                '--hostname',
                'github.com',
                '--method',
                'POST',
                '-f',
                'name=app',
                '-F',
                'private=true',
            ],
        ]);
        expect(gh.text()).not.toContain('auto_init');
        expect(configOf(path, 'remote.origin.url')).toBe('https://github.com/octo/app.git');
        expect(configOf(path, 'branch.main.remote')).toBe('origin');
        expect(configOf(path, 'branch.main.merge')).toBe('refs/heads/main');
        expect(git(gh.repository('octo/app'), 'rev-parse', 'refs/heads/main')).toBe(git(path, 'rev-parse', 'HEAD'));
        // What the sidebar reads is as it is after a push: the branch has its upstream, and nothing is ahead or behind.
        expect((await status()).upstream).toMatchObject({ ahead: 0, behind: 0 });
    });

    test('makes it in an organization, public, with a description, and takes the ssh address when gh is set to use ssh', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { ok } = open(h, path);

        gh.organizations('acme');
        gh.set('protocol', 'ssh\n');

        expect(
            await ok({ name: 'my.app_2', description: '  A small app  ', private: false, organization: 'acme' })
        ).toEqual({
            url: 'https://github.com/acme/my.app_2',
            remote: 'git@github.com:acme/my.app_2.git',
            branch: 'main',
        });
        expect(gh.creations()).toEqual([
            [
                'api',
                'orgs/acme/repos',
                '--hostname',
                'github.com',
                '--method',
                'POST',
                '-f',
                'name=my.app_2',
                '-f',
                'description=A small app',
                '-F',
                'private=false',
            ],
        ]);
        expect(configOf(path, 'remote.origin.url')).toBe('git@github.com:acme/my.app_2.git');
        expect(git(gh.repository('acme/my.app_2'), 'rev-parse', 'refs/heads/main')).toBe(
            git(path, 'rev-parse', 'HEAD')
        );
    });

    test('takes the https address when gh says nothing of a protocol, or something else', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { ok } = open(h, path);

        gh.set('protocol', 'git\n');

        expect((await ok()).remote).toBe('https://github.com/octo/app.git');
    });

    test('publishes the branch that is checked out, whatever its name, and only that one', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { ok } = open(h, path);

        git(path, 'switch', '-q', '-c', 'feature/login');
        writeFileSync(join(path, 'login.txt'), 'x\n');
        git(path, 'add', 'login.txt');
        git(path, 'commit', '-q', '-m', 'Add login');

        expect((await ok()).branch).toBe('feature/login');
        expect(git(gh.repository('octo/app'), 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/feature/login');
        expect(configOf(path, 'branch.feature/login.remote')).toBe('origin');
    });

    test('is refused by a name that is already taken, with the name in the words, and leaves the repository as it was', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);

        gh.set('taken', 'app\n');

        const error = await failure(409);

        expect(error).toMatchObject({ code: 'conflict', message: 'A repository named app already exists' });
        expect(gh.creations()).toHaveLength(1);
        expect(configOf(path, 'remote.origin.url')).toBeUndefined();
        expect(existsSync(gh.repository('octo/app'))).toBe(false);
    });

    test('is refused with the reason GitHub gives when it will not take the repository for another reason, without its full stop', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);

        gh.set('unprocessable');

        expect(await failure(400)).toMatchObject({
            code: 'invalid',
            message:
                "GitHub doesn't take this repository: private repositories are not available for this organization",
        });
        expect(configOf(path, 'remote.origin.url')).toBeUndefined();
    });

    test('is refused as taken in an organization too', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);

        gh.organizations('acme');
        gh.set('taken', 'app\n');

        expect(await failure(409, { organization: 'acme' })).toMatchObject({
            code: 'conflict',
            message: 'A repository named app already exists',
        });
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

        expect(gh.calls()).toEqual([]);
    });

    test('takes the longest name and description and the empty ones', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { ok } = open(h, path);

        expect((await ok({ name: 'n'.repeat(100), description: '😀'.repeat(350), organization: '' })).url).toBe(
            `https://github.com/octo/${'n'.repeat(100)}`
        );
        // An empty description says nothing.
        const creation = gh.creations()[0] as string[];

        expect(creation).toContain('description=' + '😀'.repeat(350));
        expect(creation).toContain('user/repos');

        const other = repository();
        const second = open(h, other);

        await second.ok({ name: 'second', description: '   ' });
        expect(gh.creations()[1]?.some(arg => arg.startsWith('description='))).toBe(false);
    });

    test('is refused for a place that has an origin already, and asks GitHub nothing', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);

        git(path, 'remote', 'add', 'origin', 'https://example.com/elsewhere.git');

        expect(await failure(409)).toMatchObject({ code: 'conflict', message: 'The repository already has an origin' });
        expect(gh.calls()).toEqual([]);
        expect(configOf(path, 'remote.origin.url')).toBe('https://example.com/elsewhere.git');
    });

    test('is refused for a branch with no commit yet', async () => {
        const { h, gh } = await start();
        const path = tempDir('git-publish');

        git(path, 'init', '-q', '-b', 'main');

        const { failure } = open(h, path);

        expect(await failure(409)).toMatchObject({ code: 'conflict', message: 'main has no commits yet' });
        expect(gh.calls()).toEqual([]);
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
        expect(gh.calls()).toEqual([]);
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
        expect(gh.calls()).toEqual([]);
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
        expect(gh.calls()).toEqual([]);
    });

    test('is refused for a place that is no repository', async () => {
        const { h, gh } = await start();
        const folder = tempDir('git-publish');
        const { failure } = open(h, folder);

        expect(await failure(400)).toMatchObject({
            code: 'invalid',
            message: 'The folder is not the root of a git repository',
        });
        expect(gh.calls()).toEqual([]);
    });

    test('is refused for a folder inside a repository, which is no place of its own', async () => {
        const { h, gh } = await start();
        const path = repository();

        mkdirSync(join(path, 'inner'));

        const { failure } = open(h, join(path, 'inner'));

        expect(await failure(400)).toMatchObject({ code: 'invalid' });
        expect(gh.calls()).toEqual([]);
    });

    test('is unavailable without gh, and with a gh that is not signed in, and makes nothing', async () => {
        const gh = new StandIn();
        const none = await start(gh, () => ({ PATH: tempDir('empty-path') }));
        const path = repository();
        const first = open(none.h, path);

        expect(await first.failure(503)).toMatchObject({
            code: 'unavailable',
            message: 'Install GitHub CLI and sign in',
        });

        const { h } = await start(gh);
        const second = open(h, repository());

        gh.set('signed-out');
        expect(await second.failure(503)).toMatchObject({
            code: 'unavailable',
            message: 'Install GitHub CLI and sign in',
        });
        expect(gh.creations()).toEqual([]);
        expect(configOf(path, 'remote.origin.url')).toBeUndefined();
    });

    test('is unavailable when the login has gone bad by the time the repository is made', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);

        gh.set('revoked');

        expect(await failure(503)).toMatchObject({ code: 'unavailable', message: 'Install GitHub CLI and sign in' });
        expect(configOf(path, 'remote.origin.url')).toBeUndefined();
    });

    test('is unavailable when GitHub does not answer, with a reason of ours and nothing of gh', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);

        gh.set('down');

        const error = await failure(503);

        expect(error).toMatchObject({ code: 'unavailable', message: "GitHub didn't answer" });
        expect(error.message).not.toContain('gh:');
        expect(configOf(path, 'remote.origin.url')).toBeUndefined();
    });

    test('says an organization that is not the account’s, and one the account may not make repositories in', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);

        gh.organizations('acme');

        expect(await failure(400, { organization: 'stranger' })).toMatchObject({
            code: 'invalid',
            message: "stranger isn't an organization you can create a repository in",
        });

        gh.set('no-rights');
        expect(await failure(400, { organization: 'acme' })).toMatchObject({
            code: 'invalid',
            message: "You can't create a repository in acme",
        });
        expect(configOf(path, 'remote.origin.url')).toBeUndefined();
    });

    test('is unavailable, and sets no origin, when GitHub answers with something that is not a repository', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);

        gh.set('odd-answer');

        expect(await failure(503)).toMatchObject({
            code: 'unavailable',
            message: "GitHub's answer couldn't be read, the repository may have been created",
        });
        expect(configOf(path, 'remote.origin.url')).toBeUndefined();
    });

    test('keeps origin when the push fails after the repository was made, says so, and the sidebar publishes the branch from there', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { project, folderId, failure } = open(h, path);

        // The repository is made on GitHub and there is nothing at its address to push to.
        gh.set('no-bare');

        const error = await failure(409);

        expect(error.code).toBe('conflict');
        expect(error.message).toStartWith('Created octo/app on GitHub, but publishing the branch failed: ');
        expect(error.message.split('\n')).toHaveLength(1);
        expect(gh.creations()).toHaveLength(1);
        expect(configOf(path, 'remote.origin.url')).toBe('https://github.com/octo/app.git');
        // The repository is never deleted: gh was asked nothing else.
        expect(gh.text()).not.toMatch(/DELETE|delete/);

        // The same publish, again: the place has an origin now, so it is refused, and no second repository is made.
        expect(await failure(409)).toMatchObject({ message: 'The repository already has an origin' });
        expect(gh.creations()).toHaveLength(1);

        // The sidebar's own Publish branch finishes it once there is something at the address.
        Bun.spawnSync([GIT, 'init', '-q', '--bare', '-b', 'main', gh.repository('octo/app')]);

        const push = await h.fetch(`/v1/projects/${project.id}/git/push`, {
            method: 'POST',
            body: JSON.stringify({ folderId }),
        });

        expect(push.status).toBe(200);
        expect(await json<GitRemoteResult>(push)).toMatchObject({ state: 'done', action: 'push', published: true });
        expect(git(gh.repository('octo/app'), 'rev-parse', 'refs/heads/main')).toBe(git(path, 'rev-parse', 'HEAD'));
    });

    test('has the push behave as the sidebar’s own: a hook that refuses the push is the reason, and origin stays', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);

        hook(path, 'pre-push', "echo '✖ not today' >&2", 'exit 1');

        const error = await failure(409);

        expect(error.message).toBe('Created octo/app on GitHub, but publishing the branch failed: ✖ not today');
        expect(configOf(path, 'remote.origin.url')).toBe('https://github.com/octo/app.git');
        expect(gh.creations()).toHaveLength(1);
        expect(
            Bun.spawnSync([GIT, 'rev-parse', '--verify', '-q', 'refs/heads/main'], { cwd: gh.repository('octo/app') })
                .exitCode
        ).not.toBe(0);
    });

    test('says the repository was made and where, when an origin was added by somebody else meanwhile, and does not touch it', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { failure } = open(h, path);

        // While GitHub makes the repository, somebody gives the folder an origin.
        gh.set('add-origin-to', path);

        const error = await failure(409);

        expect(error.code).toBe('conflict');
        expect(error.message).toBe(
            'Created octo/app on GitHub (https://github.com/octo/app.git), but adding it as origin failed: An origin was added meanwhile, so the repository was not connected'
        );
        expect(configOf(path, 'remote.origin.url')).toBe('file:///elsewhere');
        expect(
            Bun.spawnSync([GIT, 'rev-parse', '--verify', '-q', 'refs/heads/main'], { cwd: gh.repository('octo/app') })
                .exitCode
        ).not.toBe(0);
    });

    test('makes one repository when two requests for one place come together, and refuses the other', async () => {
        const { h, gh } = await start();
        const path = repository();
        const { publish } = open(h, path);

        // Different names, so a name that is taken cannot be what stops the second.
        const [first, second] = await Promise.all([publish({ name: 'first' }), publish({ name: 'second' })]);
        const statuses = [first.status, second.status].sort();

        expect(statuses).toEqual([200, 409]);
        expect(gh.creations()).toHaveLength(1);

        const refused = await json<Failure>(first.status === 409 ? first : second);

        expect(refused.error.message).toBe('The repository already has an origin');
        expect(git(path, 'remote')).toBe('origin');
    });

    test('makes one repository when a worktree and its checkout ask together, since the origin is the repository’s', async () => {
        const { h, gh } = await start();
        const path = repository();
        const tree = join(tempDir('git-publish'), 'chat-tree');

        git(path, 'worktree', 'add', '-q', '-b', 'chat-branch', tree);

        const { project, publish } = open(h, path);
        const workspaceId = (
            (await h.okAsync('chat.create', { projectId: project.id, workspace: { mode: 'existing', path: tree } }))
                .chat.workspace as { id: string }
        ).id;
        const responses = await Promise.all([publish({ name: 'one' }, { workspaceId }), publish({ name: 'two' })]);

        expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
        expect(gh.creations()).toHaveLength(1);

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

        const { project, ok } = open(h, path);
        const workspaceId = (
            (await h.okAsync('chat.create', { projectId: project.id, workspace: { mode: 'existing', path: tree } }))
                .chat.workspace as { id: string }
        ).id;

        expect((await ok({}, { workspaceId })).branch).toBe('chat-branch');
        expect(git(gh.repository('octo/app'), 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/chat-branch');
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

        const pullRequests = new Watching({ env: gh.env, fallbackPaths: [] });
        const h = await startHarness({}, { gitEnvironment: gh.writes(), pullRequests });

        harnesses.push(h);

        const path = repository();
        const { ok, failure } = open(h, path);

        await failure(400, { name: '' });
        expect(pullRequests.forgotten).toHaveLength(1);
        await ok();
        expect(pullRequests.forgotten).toHaveLength(2);
    });
});
