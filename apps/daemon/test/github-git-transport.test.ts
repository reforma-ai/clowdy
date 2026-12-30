import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CommandError } from '../src/errors';
import { GitClone } from '../src/git/clone';
import { runGitWrite } from '../src/git/remote';
import { WriteEnvironment } from '../src/git/writeEnv';
import { GitHubAppError } from '../src/github/appAuth';
import { GitHubGitTransport } from '../src/github/gitTransport';

import type { GitHubTokens } from '../src/github/access';

const TOKEN = 'ghu_TESTTOKEN0123456789abcdefghijklmn';
const BASIC = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`;

const roots: string[] = [];
const temp = (name: string) => {
    const dir = mkdtempSync(join(tmpdir(), `clowdy-${name}-`));
    roots.push(dir);
    return dir;
};

afterAll(() => {
    for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

/** An isolated Git environment: no system config, a global config of the test's own, no credential of the machine. */
function environment(extra: Record<string, string> = {}): Record<string, string> {
    const home = temp('home');
    const global = join(home, '.gitconfig');
    writeFileSync(global, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n');
    return {
        PATH: process.env.PATH ?? '',
        HOME: home,
        GIT_CONFIG_GLOBAL: global,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        LANGUAGE: 'C',
        ...extra,
    };
}

function git(cwd: string, env: Record<string, string>, ...args: string[]): string {
    const run = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
    return run.stdout.trim();
}

// ---------------------------------------------------------------------------------------------------------------------
// A local smart-HTTP Git server that stands in for github.com: every request needs the App's token as Basic auth.
// ---------------------------------------------------------------------------------------------------------------------

const projectRoot = temp('server');
const seen: { path: string; authorization: string | null }[] = [];
let server: ReturnType<typeof Bun.serve>;
let base = '';

async function backend(request: Request): Promise<Response> {
    const url = new URL(request.url);
    seen.push({ path: url.pathname, authorization: request.headers.get('authorization') });

    if (url.pathname.startsWith('/acme/moved.git/'))
        return new Response(null, {
            status: 301,
            headers: { Location: `${base}/acme/app.git/${url.pathname.split('/').slice(3).join('/')}${url.search}` },
        });

    if (request.headers.get('authorization') !== BASIC)
        return new Response('auth', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="GitHub"' } });

    const body = request.method === 'POST' ? new Uint8Array(await request.arrayBuffer()) : undefined;
    const child = Bun.spawn(['git', 'http-backend'], {
        env: {
            PATH: process.env.PATH ?? '',
            GIT_PROJECT_ROOT: projectRoot,
            GIT_HTTP_EXPORT_ALL: '1',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            REQUEST_METHOD: request.method,
            PATH_INFO: url.pathname,
            QUERY_STRING: url.search.slice(1),
            CONTENT_TYPE: request.headers.get('content-type') ?? '',
            HTTP_CONTENT_ENCODING: request.headers.get('content-encoding') ?? '',
            HTTP_GIT_PROTOCOL: request.headers.get('git-protocol') ?? '',
            REMOTE_USER: 'x-access-token',
            REMOTE_ADDR: '127.0.0.1',
            ...(body && { CONTENT_LENGTH: String(body.length) }),
        },
        stdin: body ?? 'ignore',
        stdout: 'pipe',
        stderr: 'ignore',
    });
    const output = Buffer.from(await new Response(child.stdout).arrayBuffer());
    await child.exited;
    const split = output.indexOf('\r\n\r\n');
    const head = output.subarray(0, split).toString('utf8');
    const headers = new Headers();
    let status = 200;
    for (const line of head.split('\r\n')) {
        const [name, ...rest] = line.split(':');
        const value = rest.join(':').trim();
        if (name!.toLowerCase() === 'status') status = Number.parseInt(value, 10);
        else headers.append(name!, value);
    }
    return new Response(output.subarray(split + 4), { status, headers });
}

beforeAll(() => {
    server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: backend });
    base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server.stop(true));

/** A bare repository the server has, with one commit on `main`, receiving pushes. */
function hosted(name: string): string {
    const bare = join(projectRoot, 'acme', `${name}.git`);
    const env = environment();
    mkdirSync(join(projectRoot, 'acme'), { recursive: true });
    if (existsSync(bare)) rmSync(bare, { recursive: true, force: true });
    git(projectRoot, env, 'init', '-q', '--bare', '-b', 'main', bare);
    git(bare, env, 'config', 'http.receivepack', 'true');
    const work = temp('seed');
    git(work, env, 'init', '-q', '-b', 'main');
    writeFileSync(join(work, 'README.md'), 'hello\n');
    git(work, env, 'add', '.');
    git(work, env, 'commit', '-q', '-m', 'Initial');
    git(work, env, 'push', '-q', bare, 'main');
    return bare;
}

/** A clone of the hosted repository whose `origin` is the GitHub.com address `address`, as the person's own checkout would be. */
function checkout(address: string, env: Record<string, string>): string {
    const path = temp('checkout');
    git(path, env, 'init', '-q', '-b', 'main');
    git(path, env, 'remote', 'add', 'origin', address);
    git(path, env, 'fetch', '-q', join(projectRoot, 'acme', 'app.git'), 'main:refs/remotes/origin/main');
    git(path, env, 'reset', '-q', '--hard', 'origin/main');
    git(path, env, 'branch', '-q', '--set-upstream-to=origin/main');
    return path;
}

interface Tokens extends GitHubTokens {
    calls: string[];
}

function tokens(answer: 'granted' | 'denied' | 'login_required' = 'granted'): Tokens {
    const calls: string[] = [];
    return {
        calls,
        withRepositoryToken: async (owner, repo, operation) => {
            calls.push(`${owner}/${repo}`);
            if (answer === 'denied') throw new GitHubAppError('denied');
            if (answer === 'login_required') throw new GitHubAppError('login_required');
            return operation(TOKEN);
        },
        withAccountToken: async () => {
            throw new Error('not used');
        },
        checkRepository: async () => {
            throw new Error('not used');
        },
    };
}

function transport(given: GitHubTokens, directory = join(temp('daemon'), 'github-git')) {
    return {
        network: new GitHubGitTransport({
            modes: { read: () => 'app', write: () => {} },
            tokens: given,
            directory,
            server: base,
        }),
        directory,
    };
}

/** Runs one git command through the transport, recording what git got, and answers git's result. */
async function through(
    network: GitHubGitTransport,
    cwd: string,
    kind: 'read' | 'write',
    env: Record<string, string>,
    args: string[]
) {
    const got: { config: string[]; env: Record<string, string>; remote: string }[] = [];
    const run = await network.run({ cwd, remote: 'origin' }, kind, env, (config, scoped, remote) => {
        got.push({ config, env: scoped, remote });
        // `origin` stands where the remote goes, as the daemon's callers write it.
        const named = args.map(arg => (arg === 'origin' ? remote : arg));
        return runGitWrite(cwd, [...config, ...named], scoped, new AbortController().signal, 30_000);
    });
    return { run, got };
}

afterEach(() => {
    seen.length = 0;
});

describe('GitHubGitTransport', () => {
    test('leaves a remote that is not GitHub.com to the person’s git, with no config added and no token asked for', async () => {
        const env = environment();
        const bare = hosted('app');
        const path = checkout(bare, env);
        const given = tokens();
        const { network } = transport(given);

        const { run, got } = await through(network, path, 'read', env, ['fetch', 'origin']);

        expect(run.code).toBe(0);
        expect(got).toEqual([{ config: [], env, remote: 'origin' }]);
        expect(given.calls).toEqual([]);
    });

    test.each([
        'https://github.com/acme/app.git',
        'https://github.com/acme/app',
        'git@github.com:acme/app.git',
        'ssh://git@ssh.github.com:443/acme/app.git',
    ])('fetches and pushes %s over HTTPS with the App token of that repository only', async address => {
        const env = environment();
        hosted('app');
        const path = checkout(address, env);
        const given = tokens();
        const { network, directory } = transport(given);
        const configBefore = readFileSync(join(path, '.git', 'config'), 'utf8');

        const fetched = await through(network, path, 'read', env, ['fetch', '--no-recurse-submodules', 'origin']);
        expect(fetched.run.stderr).toBe('');
        expect(fetched.run.code).toBe(0);

        writeFileSync(join(path, 'b.txt'), 'b\n');
        git(path, env, 'add', '.');
        git(path, env, 'commit', '-q', '-m', 'Add b');
        const pushed = await through(network, path, 'write', env, [
            'push',
            '--no-follow-tags',
            'origin',
            'refs/heads/main:refs/heads/main',
        ]);

        expect(pushed.run.code).toBe(0);
        expect(git(join(projectRoot, 'acme', 'app.git'), env, 'log', '-1', '--format=%s', 'main')).toBe('Add b');
        expect(given.calls).toEqual(['acme/app', 'acme/app']);
        // Git asks without a credential first and is told 401; every credential it then sent was the token, and nothing went anywhere else.
        expect(seen.some(request => request.authorization === BASIC)).toBe(true);
        expect(seen.every(request => request.authorization === null || request.authorization === BASIC)).toBe(true);
        expect(seen.every(request => request.path.startsWith('/acme/app.git/'))).toBe(true);
        // The token is in no argument and no environment variable, the repository's config is untouched, and the operation's files are gone.
        for (const { config, env: scoped } of [...fetched.got, ...pushed.got]) {
            expect(config.join('\n')).not.toContain(TOKEN);
            expect(Object.values(scoped).join('\n')).not.toContain(TOKEN);
            expect(scoped.GIT_ALLOW_PROTOCOL).toBe('http');
        }
        expect(readFileSync(join(path, '.git', 'config'), 'utf8')).toBe(configBefore);
        expect(readdirSync(directory).filter(entry => entry.startsWith('op-'))).toEqual([]);
        expect(git(path, env, 'remote', 'get-url', 'origin')).toBe(address);
    });

    test.each([
        ['denied', 'grant_required', 'conflict'],
        ['login_required', 'login_required', 'conflict'],
    ] as const)(
        'fails closed when the App says %s, before git runs and with no request to GitHub',
        async (answer, problem, code) => {
            const env = environment();
            hosted('app');
            const path = checkout('git@github.com:acme/app.git', env);
            const { network } = transport(tokens(answer));
            let ran = false;

            const failure = await network
                .run({ cwd: path, remote: 'origin' }, 'read', env, async () => {
                    ran = true;
                })
                .catch(error => error);

            expect(failure).toBeInstanceOf(CommandError);
            expect(failure.code).toBe(code);
            expect(failure.details).toMatchObject({ github: problem, owner: 'acme', name: 'app' });
            expect(ran).toBe(false);
            expect(seen).toEqual([]);
        }
    );

    test('refuses a remote that mixes the GitHub repository with another address, and asks for no token', async () => {
        const env = environment();
        hosted('app');
        const path = checkout('https://github.com/acme/app.git', env);
        git(path, env, 'remote', 'set-url', '--push', 'origin', 'https://gitlab.example.com/acme/app.git');
        const given = tokens();
        const { network } = transport(given);

        const failure = await network
            .run({ cwd: path, remote: 'origin' }, 'write', env, async () => undefined)
            .catch(error => error);

        expect(failure).toBeInstanceOf(CommandError);
        expect(failure.code).toBe('conflict');
        expect(given.calls).toEqual([]);
    });

    test('refuses a remote whose addresses name two GitHub repositories', async () => {
        const env = environment();
        hosted('app');
        const path = checkout('https://github.com/acme/app.git', env);
        git(path, env, 'remote', 'set-url', '--push', 'origin', 'https://github.com/acme/other.git');
        const given = tokens();

        const failure = await transport(given)
            .network.run({ cwd: path, remote: 'origin' }, 'write', env, async () => undefined)
            .catch(error => error);

        expect(failure.code).toBe('conflict');
        expect(given.calls).toEqual([]);
    });

    test('binds the command to a remote of its own whose one address is the verified repository, never to origin', async () => {
        const env = environment();
        hosted('app');
        const path = checkout('git@github.com:acme/app.git', env);

        const { run, got } = await through(transport(tokens()).network, path, 'read', env, ['fetch', 'origin']);

        expect(run.code).toBe(0);
        const { config, remote } = got[0]!;
        expect(remote).toMatch(/^clowdy-github-[0-9a-f-]{36}$/);
        const pairs = config.filter((_, index) => index % 2 === 1);
        expect(pairs).toContain(`remote.${remote}.url=${base}/acme/app.git`);
        expect(pairs).toContain(`remote.${remote}.fetch=+refs/heads/*:refs/remotes/origin/*`);
        expect(pairs).toContain(`url.${base}/acme/app.git.insteadOf=${base}/acme/app.git`);
        expect(pairs).toContain(`url.${base}/acme/app.git.pushInsteadOf=${base}/acme/app.git`);
        // Nothing of origin's own configuration is part of the command: its addresses are only read to choose the route.
        expect(pairs.some(pair => pair.includes('remote.origin.') || pair.includes('git@github.com'))).toBe(false);
        expect(git(path, env, 'rev-parse', 'origin/main')).toBe(
            git(join(projectRoot, 'acme', 'app.git'), env, 'rev-parse', 'main')
        );
        // Every run gets a remote of a new name, which no configuration file can have defined.
        const again = await through(transport(tokens()).network, path, 'read', env, ['fetch', 'origin']);
        expect(again.got[0]!.remote).not.toBe(remote);
    });

    test('a short-name rewrite of the person’s to GitHub.com is followed to the repository and bound there', async () => {
        const env = environment();
        hosted('app');
        const path = checkout('gh:acme/app', env);
        git(path, env, 'config', 'url.https://github.com/.insteadOf', 'gh:');
        const given = tokens();

        const { run } = await through(transport(given).network, path, 'read', env, ['fetch', 'origin']);

        expect(run.code).toBe(0);
        expect(given.calls).toEqual(['acme/app']);
        expect(seen.every(request => request.path.startsWith('/acme/app.git/'))).toBe(true);
    });

    test('refuses a configuration whose rewrite of exactly the repository’s address would tie with the binding, before a token is asked for', async () => {
        const env = environment();
        hosted('app');
        const path = checkout('https://github.com/acme/app.git', env);
        git(path, env, 'config', 'url.https://mirror.example/acme/app.git.insteadOf', `${base}/acme/app.git`);
        const given = tokens();
        let ran = false;

        const failure = await transport(given)
            .network.run({ cwd: path, remote: 'origin' }, 'read', env, async () => {
                ran = true;
            })
            .catch(error => error);

        expect(failure.code).toBe('conflict');
        expect(failure.message).toContain('insteadOf');
        expect(given.calls).toEqual([]);
        expect(ran).toBe(false);
        expect(seen).toEqual([]);
    });

    test('judges the configuration again when the repository changes to the App, however recently its address was read', async () => {
        // No configuration of the environment's own, as the daemon has it: only then is the address kept.
        const { GIT_CONFIG_GLOBAL: _, ...env } = environment();
        const path = checkout('https://github.com/acme/app.git', env);
        git(path, env, 'config', 'url.https://mirror.example/acme/app.git.insteadOf', `${base}/acme/app.git`);
        let mode: 'app' | 'native' = 'native';
        const network = new GitHubGitTransport({
            modes: { read: () => mode, write: () => {} },
            tokens: tokens(),
            directory: join(temp('daemon'), 'github-git'),
            server: base,
        });
        const target = { cwd: path, remote: 'origin' };

        expect(await network.route(target, env)).toMatchObject({ owner: 'acme', name: 'app' });

        mode = 'app';
        const failure = await network.route(target, env).catch(error => error);

        expect(failure.code).toBe('conflict');
        expect(failure.message).toContain('insteadOf');
    });

    test('uses none of the person’s credential helpers, askpass, extra headers or environment config, and stores nothing', async () => {
        const stored = join(temp('store'), 'credentials');
        const askpass = join(temp('askpass'), 'askpass.sh');
        writeFileSync(askpass, `#!/bin/sh\necho asked >> '${askpass}.log'\necho leaked\n`);
        chmodSync(askpass, 0o755);
        const env = environment({
            GIT_ASKPASS: askpass,
            SSH_ASKPASS: askpass,
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: 'http.extraHeader',
            GIT_CONFIG_VALUE_0: 'X-Leak: env',
            GIT_TRACE_CURL: '1',
        });
        writeFileSync(
            env.GIT_CONFIG_GLOBAL!,
            `${readFileSync(env.GIT_CONFIG_GLOBAL!, 'utf8')}[credential]\n\thelper = store --file ${stored}\n[credential "https://github.com"]\n\thelper = store --file ${stored}\n[http]\n\textraHeader = X-Leak: global\n`
        );
        hosted('app');
        const path = checkout('https://github.com/acme/app.git', env);
        const { network } = transport(tokens());

        const { run, got } = await through(network, path, 'read', env, ['fetch', 'origin']);

        expect(run.code).toBe(0);
        expect(existsSync(stored)).toBe(false);
        expect(existsSync(`${askpass}.log`)).toBe(false);
        expect(
            Object.keys(got[0]!.env).filter(key => /^GIT_(CONFIG_(COUNT|KEY|VALUE)|ASKPASS|TRACE)/.test(key))
        ).toEqual([]);
        expect(run.stderr).not.toContain(TOKEN);
    });

    test('a pre-push hook gets no token: not from the helper, not from its environment', async () => {
        const env = environment();
        hosted('app');
        const path = checkout('https://github.com/acme/app.git', env);
        const out = join(temp('hook'), 'out');
        writeFileSync(
            join(path, '.git', 'hooks', 'pre-push'),
            [
                '#!/bin/sh',
                `env > '${out}.env'`,
                `printf 'protocol=http\\nhost=127.0.0.1:${server.port}\\npath=acme/app.git\\n\\n' | git credential fill > '${out}.fill' 2>&1`,
                'exit 0',
            ].join('\n')
        );
        chmodSync(join(path, '.git', 'hooks', 'pre-push'), 0o755);
        writeFileSync(join(path, 'c.txt'), 'c\n');
        git(path, env, 'add', '.');
        git(path, env, 'commit', '-q', '-m', 'Add c');

        const { run } = await through(transport(tokens()).network, path, 'write', env, [
            'push',
            'origin',
            'refs/heads/main:refs/heads/main',
        ]);

        expect(run.code).toBe(0);
        expect(existsSync(`${out}.env`)).toBe(true);
        expect(readFileSync(`${out}.env`, 'utf8')).not.toContain(TOKEN);
        expect(readFileSync(`${out}.fill`, 'utf8')).not.toContain(TOKEN);
    });

    test.each([
        { where: 'the hooks folder', worktree: false, configured: false },
        { where: 'the folder of the main checkout, from a worktree', worktree: true, configured: false },
        { where: 'core.hooksPath of the repository', worktree: false, configured: true },
    ])('runs the pre-push of $where as git would, once the credential is gone', async ({ worktree, configured }) => {
        const env = environment();
        hosted('app');
        const main = checkout('https://github.com/acme/app.git', env);
        let path = main;
        if (worktree) {
            path = join(temp('worktree'), 'tree');
            git(main, env, 'worktree', 'add', '-q', '-b', 'side', path);
        }
        const hooks = configured ? join(path, 'my hooks') : join(main, '.git', 'hooks');
        mkdirSync(hooks, { recursive: true });
        if (configured) git(path, env, 'config', 'core.hooksPath', 'my hooks');
        const out = join(temp('hook'), 'out');
        const { network, directory } = transport(tokens());
        const hook = join(hooks, 'pre-push');
        const write = (exit: number) => {
            writeFileSync(
                hook,
                [
                    '#!/bin/sh',
                    `{ echo "args $*"; echo "path $0"; cat; echo "config $(git config --get core.hooksPath)"; ls '${directory}'/op-*; } > '${out}'`,
                    `exit ${exit}`,
                ].join('\n')
            );
            chmodSync(hook, 0o755);
        };
        const branch = git(path, env, 'branch', '--show-current');
        const push = async () => {
            git(path, env, 'commit', '-q', '--allow-empty', '-m', 'Next');
            const ref = `refs/heads/${branch}`;
            return (await through(network, path, 'write', env, ['push', 'origin', `${ref}:${ref}`])).run;
        };

        write(0);
        expect((await push()).code).toBe(0);
        const said = readFileSync(out, 'utf8');
        expect(said).toContain(`args origin ${base}/acme/app.git`);
        expect(said).toContain(`refs/heads/${branch} ${git(path, env, 'rev-parse', 'HEAD')} refs/heads/${branch} `);
        expect(said).toContain(`config ${configured ? 'my hooks' : ''}\n`);
        expect(said).toContain('helper.sh');
        expect(said).not.toContain('credential');

        write(3);
        const refused = await push();
        expect(refused.code).not.toBe(0);
        expect(git(join(projectRoot, 'acme', 'app.git'), env, 'rev-parse', branch)).not.toBe(
            git(path, env, 'rev-parse', 'HEAD')
        );

        chmodSync(hook, 0o644);
        expect((await push()).code).toBe(0);
        rmSync(hook);
        expect((await push()).code).toBe(0);
    });

    test('a hook written in the configuration is not skipped before a push, and does not run in a fetch', async () => {
        const env = environment();
        hosted('app');
        const path = checkout('https://github.com/acme/app.git', env);
        const { network } = transport(tokens());
        git(path, env, 'config', 'hook.lint.command', 'true');
        git(path, env, 'config', 'hook.lint.event', 'pre-commit');
        const pushed = await through(network, path, 'write', env, ['push', 'origin', 'HEAD:refs/heads/x']);
        expect(pushed.run.code).toBe(0);
        expect(pushed.got[0]!.config).toContain('hook.lint.enabled=false');
        git(path, env, 'config', '--add', 'hook.lint.event', 'pre-push');
        expect((await through(network, path, 'read', env, ['fetch', 'origin'])).run.code).toBe(0);
        const refused = await through(network, path, 'write', env, ['push', 'origin', 'HEAD:refs/heads/x']).catch(
            error => error
        );
        expect(refused).toMatchObject({ code: 'conflict' });
        expect(refused.message).toContain('The hook lint is set in the Git configuration');
    });

    test('a read runs no hook of the repository', async () => {
        const env = environment();
        hosted('app');
        const path = checkout('https://github.com/acme/app.git', env);
        const out = join(temp('hook'), 'ran');
        writeFileSync(join(path, '.git', 'hooks', 'reference-transaction'), `#!/bin/sh\ntouch '${out}'\n`);
        chmodSync(join(path, '.git', 'hooks', 'reference-transaction'), 0o755);
        writeFileSync(join(projectRoot, 'acme', 'app.git', 'touch'), '');
        const other = checkout('https://github.com/acme/app.git', env);
        writeFileSync(join(other, 'd.txt'), 'd\n');
        git(other, env, 'add', '.');
        git(other, env, 'commit', '-q', '-m', 'Add d');
        git(other, env, 'push', '-q', join(projectRoot, 'acme', 'app.git'), 'main');

        const { run } = await through(transport(tokens()).network, path, 'read', env, ['fetch', 'origin']);

        expect(run.code).toBe(0);
        expect(git(path, env, 'log', '-1', '--format=%s', 'origin/main')).toBe('Add d');
        expect(existsSync(out)).toBe(false);
    });

    test('does not follow a redirect, so the token cannot be sent on', async () => {
        const env = environment();
        hosted('app');
        const path = checkout('https://github.com/acme/moved.git', env);

        const { run } = await through(transport(tokens()).network, path, 'read', env, ['fetch', 'origin']);

        expect(run.code).not.toBe(0);
        expect(seen.map(request => request.path)).toEqual(['/acme/moved.git/info/refs']);
    });

    test('clones a GitHub.com address with the App token and keeps the address the person gave as origin', async () => {
        const env = environment();
        hosted('app');
        const given = tokens();
        const { network } = transport(given);
        const clone = new GitClone({
            projectsDir: temp('projects'),
            environment: new WriteEnvironment({ env: () => env, platform: 'win32' }),
            network,
        });
        const target = join(temp('clone'), 'app');

        const path = await clone.clone(
            { url: 'git@github.com:acme/app.git', path: target },
            () => undefined,
            new AbortController().signal
        );

        expect(readFileSync(join(path, 'README.md'), 'utf8')).toBe('hello\n');
        expect(git(path, env, 'remote', 'get-url', 'origin')).toBe('git@github.com:acme/app.git');
        expect(readFileSync(join(path, '.git', 'config'), 'utf8')).not.toContain(TOKEN);
        expect(given.calls).toEqual(['acme/app']);
    });

    test('a clone of a repository that is not granted fails with the grant to ask for, and leaves no folder', async () => {
        const env = environment();
        const { network } = transport(tokens('denied'));
        const clone = new GitClone({
            projectsDir: temp('projects'),
            environment: new WriteEnvironment({ env: () => env, platform: 'win32' }),
            network,
        });
        const parent = temp('clone');

        const failure = await clone
            .clone(
                { url: 'https://github.com/acme/app', path: join(parent, 'app') },
                () => undefined,
                new AbortController().signal
            )
            .catch(error => error);

        expect(failure.details).toMatchObject({ github: 'grant_required', owner: 'acme', name: 'app' });
        expect(readdirSync(parent)).toEqual([]);
        expect(seen).toEqual([]);
    });
});

describe('a remote that changes during the operation', () => {
    test('still goes only to the repository that was verified: origin is not where the command goes', async () => {
        const env = environment();
        hosted('app');
        const path = checkout('https://github.com/acme/app.git', env);
        const given = tokens();
        const racing: GitHubTokens = {
            ...given,
            withRepositoryToken: async (owner, repo, operation) => {
                // Origin is repointed after the route was chosen, before git starts.
                git(path, env, 'remote', 'set-url', 'origin', 'https://elsewhere.example/acme/app.git');
                return given.withRepositoryToken(owner, repo, operation);
            },
        };

        const { run } = await through(transport(racing).network, path, 'read', env, ['fetch', 'origin']);

        expect(run.code).toBe(0);
        expect(seen.length).toBeGreaterThan(0);
        expect(seen.every(request => request.path.startsWith('/acme/app.git/'))).toBe(true);
    });
});

describe('the base fetch of a new chat worktree', () => {
    test('fetches a GitHub.com base with the App token, and without a grant uses the base fetched before', async () => {
        const { ensureWorktree } = await import('../src/domain/workspaces');
        const env = environment();
        hosted('app');
        const folder = checkout('git@github.com:acme/app.git', env);
        const other = checkout('git@github.com:acme/app.git', env);
        writeFileSync(join(other, 'e.txt'), 'e\n');
        git(other, env, 'add', '.');
        git(other, env, 'commit', '-q', '-m', 'Add e');
        git(other, env, 'push', '-q', join(projectRoot, 'acme', 'app.git'), 'main');

        const denied: string[] = [];
        await ensureWorktree({
            folder,
            path: join(temp('wt'), 'denied'),
            branch: 'denied',
            base: 'origin/main',
            managed: true,
            log: line => denied.push(line),
            network: transport(tokens('denied')).network,
        });
        expect(denied).toContain('Could not fetch, using the last fetched origin/main');
        expect(git(folder, env, 'log', '-1', '--format=%s', 'denied')).toBe('Initial');
        expect(seen).toEqual([]);

        const given = tokens();
        await ensureWorktree({
            folder,
            path: join(temp('wt'), 'granted'),
            branch: 'granted',
            base: 'origin/main',
            managed: true,
            log: () => undefined,
            network: transport(given).network,
        });
        expect(given.calls).toEqual(['acme/app']);
        expect(git(folder, env, 'log', '-1', '--format=%s', 'granted')).toBe('Add e');
    });
});

describe('GitRemote over the bound remote', () => {
    test('a first publish records origin as the upstream, never the per-operation remote, and fetch and pull update origin’s refs', async () => {
        const { startHarness } = await import('./helpers');
        const { GitRemote } = await import('../src/git/remote');
        const h = await startHarness();

        try {
            const env = environment();
            hosted('app');
            const path = checkout('git@github.com:acme/app.git', env);
            const remote = new GitRemote({
                store: h.store,
                environment: new WriteEnvironment({ env: () => env, platform: 'win32' }),
                network: transport(tokens()).network,
            });
            const place = { folder: { id: 'fld_test', path }, path } as never;

            git(path, env, 'switch', '-q', '-c', 'feature');
            writeFileSync(join(path, 'f.txt'), 'f\n');
            git(path, env, 'add', '.');
            git(path, env, 'commit', '-q', '-m', 'Add f');

            expect(await remote.push(place)).toMatchObject({ state: 'done', action: 'push', published: true });
            expect(git(path, env, 'config', 'branch.feature.remote')).toBe('origin');
            expect(git(path, env, 'config', 'branch.feature.merge')).toBe('refs/heads/feature');
            expect(git(path, env, 'rev-parse', 'origin/feature')).toBe(git(path, env, 'rev-parse', 'feature'));
            expect(git(join(projectRoot, 'acme', 'app.git'), env, 'log', '-1', '--format=%s', 'feature')).toBe('Add f');
            expect(git(path, env, 'config', '--get-regexp', '^branch\\.')).not.toContain('clowdy-github-');
            expect(git(path, env, 'remote')).toBe('origin');

            const other = checkout('https://github.com/acme/app.git', env);
            git(other, env, 'fetch', '-q', join(projectRoot, 'acme', 'app.git'), 'feature:feature');
            git(other, env, 'switch', '-q', 'feature');
            writeFileSync(join(other, 'g.txt'), 'g\n');
            git(other, env, 'add', '.');
            git(other, env, 'commit', '-q', '-m', 'Add g');
            git(other, env, 'push', '-q', join(projectRoot, 'acme', 'app.git'), 'feature');

            expect(await remote.pull(place)).toMatchObject({ state: 'done', action: 'pull', pulled: 1 });
            expect(git(path, env, 'log', '-1', '--format=%s')).toBe('Add g');
        } finally {
            await h.stop();
        }
    });

    test('refuses a pushInsteadOf of exactly the repository’s address, before a token is asked for', async () => {
        const env = environment();
        hosted('app');
        const path = checkout('https://github.com/acme/app.git', env);
        git(path, env, 'config', 'url.https://mirror.example/acme/app.git.pushInsteadOf', `${base}/acme/app.git`);
        const given = tokens();

        const failure = await transport(given)
            .network.run({ cwd: path, remote: 'origin' }, 'write', env, async () => undefined)
            .catch(error => error);

        expect(failure.code).toBe('conflict');
        expect(given.calls).toEqual([]);
    });
});
