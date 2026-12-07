import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GITHUB_INSTALL_URL, GitHubAppError } from '../src/github/appAuth';
import { GitHubConnection } from '../src/github/connection';
import { GitHubGitTransport, NO_GITHUB_TOKENS } from '../src/github/gitTransport';

import type { GitHubConnectionOptions } from '../src/github/connection';

const roots: string[] = [];
const temp = (name: string) => {
    const dir = mkdtempSync(join(tmpdir(), `clowdy-${name}-`));
    roots.push(dir);
    return dir;
};

afterAll(() => {
    for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const env = () => ({
    PATH: process.env.PATH ?? '',
    HOME: temp('home'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
});

function repository(...remotes: [string, string][]) {
    const path = temp('repo');
    const run = (...args: string[]) => spawnSync('git', args, { cwd: path, env: env() });
    run('init', '-q', '-b', 'main');
    for (const [kind, address] of remotes) {
        if (kind === 'url') run('remote', 'add', 'origin', address);
        else run('remote', 'set-url', '--push', 'origin', address);
    }
    return { folder: { id: 'fld_1', path } as never, path };
}

/** A device flow the test drives: `code` gives the user code, `end` ends the flow with a result or an error code. */
function deviceFlow() {
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    let onCode!: (code: { userCode: string; verificationUri: string; expiresAt: number }) => void;
    let connected = false;
    const announced: number[] = [];
    let cancelled = 0;
    const auth: GitHubConnectionOptions['auth'] = {
        authorize: async given => {
            onCode = given;
            await new Promise<void>((yes, no) => {
                resolve = yes;
                reject = no;
            });
            connected = true;
        },
        cancelAuthorization: () => {
            cancelled++;
            reject(new GitHubAppError('cancelled'));
        },
        disconnect: async () => {
            connected = false;
            return { revokeUrl: 'https://github.com/settings/connections/applications/x' };
        },
        connected: async () => connected,
        checkRepository: async (owner, repo) =>
            owner === 'acme' && repo === 'app'
                ? { state: 'granted', installationId: 1, repositoryId: 2 }
                : { state: 'grant_required', installUrl: GITHUB_INSTALL_URL },
    };
    const connection = new GitHubConnection({
        auth,
        network: new GitHubGitTransport({ tokens: NO_GITHUB_TOKENS, directory: join(temp('daemon'), 'git') }),
        announce: () => announced.push(1),
        env,
    });
    return {
        connection,
        announced,
        cancelledCount: () => cancelled,
        code: () => onCode({ userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresAt: 1 }),
        succeed: () => resolve(),
        fail: (code: GitHubAppError['code']) => reject(new GitHubAppError(code)),
    };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 5));

describe('GitHubConnection', () => {
    test('shows the code while the authorization runs, and the connection once it succeeds', async () => {
        const flow = deviceFlow();

        expect(await flow.connection.read()).toEqual({ connected: false, installUrl: GITHUB_INSTALL_URL });

        flow.connection.authorize();
        expect((await flow.connection.read()).authorizing).toBe(true);
        flow.code();
        expect((await flow.connection.read()).authorization?.userCode).toBe('ABCD-1234');
        expect((await flow.connection.read()).authorizing).toBeUndefined();

        flow.succeed();
        await settle();

        expect(await flow.connection.read()).toEqual({ connected: true, installUrl: GITHUB_INSTALL_URL });
        expect(flow.announced.length).toBeGreaterThanOrEqual(3);
    });

    test.each(['expired', 'denied', 'unavailable'] as const)('says how an authorization that %s ended', async code => {
        const flow = deviceFlow();

        flow.connection.authorize();
        flow.code();
        flow.fail(code);
        await settle();

        expect(await flow.connection.read()).toEqual({
            connected: false,
            failure: code,
            installUrl: GITHUB_INSTALL_URL,
        });
    });

    test('a cancel stops the flow and leaves no code and no failure', async () => {
        const flow = deviceFlow();

        flow.connection.authorize();
        flow.code();
        flow.connection.cancel();
        await settle();

        expect(flow.cancelledCount()).toBe(1);
        expect(await flow.connection.read()).toEqual({ connected: false, installUrl: GITHUB_INSTALL_URL });
    });

    test('a disconnect answers the revocation page and the connection is gone', async () => {
        const flow = deviceFlow();
        flow.connection.authorize();
        flow.succeed();
        await settle();

        expect((await flow.connection.disconnect()).revokeUrl).toStartWith('https://github.com/settings/connections/');
        expect((await flow.connection.read()).connected).toBe(false);
    });

    test('access: a place with no GitHub.com origin is not_github, and asks GitHub nothing', async () => {
        const { connection } = deviceFlow();

        expect(await connection.access(repository())).toEqual({ state: 'not_github' });
        expect(await connection.access(repository(['url', 'https://gitlab.com/acme/app.git']))).toEqual({
            state: 'not_github',
        });
    });

    test('access: a granted and an ungranted GitHub.com origin, by any address form', async () => {
        const { connection } = deviceFlow();

        expect(await connection.access(repository(['url', 'git@github.com:acme/app.git']))).toEqual({
            state: 'granted',
            mode: 'native',
            owner: 'acme',
            name: 'app',
            installUrl: GITHUB_INSTALL_URL,
        });
        expect(await connection.access(repository(['url', 'https://github.com/acme/other']))).toMatchObject({
            state: 'grant_required',
            owner: 'acme',
            name: 'other',
        });
    });

    test('access: an origin that mixes GitHub with another host is invalid_remote', async () => {
        const { connection } = deviceFlow();

        const access = await connection.access(
            repository(['url', 'https://github.com/acme/app.git'], ['push', 'https://example.com/acme/app.git'])
        );

        expect(access.state).toBe('invalid_remote');
    });
});

describe('GitHub App routes', () => {
    test('status, authorize, cancel, disconnect and a place’s access answer without a token in any of them', async () => {
        const { startHarness } = await import('./helpers');
        const { GitHubAppAuth } = await import('../src/github/appAuth');
        let stored: unknown = {
            accessToken: 'ghu_SECRETACCESS',
            refreshToken: 'ghr_SECRETREFRESH',
            expiresAt: Date.now() + 3_600_000,
            refreshExpiresAt: Date.now() + 7_200_000,
        };
        const requests: string[] = [];
        const githubApp = new GitHubAppAuth({
            store: {
                read: async () => stored as never,
                write: async token => {
                    stored = token;
                },
                clear: async () => {
                    stored = null;
                },
            },
            fetch: (async (input: string | URL | Request) => {
                const url = String(input);
                requests.push(url);
                if (url.includes('/user/installations?'))
                    return Response.json({
                        installations: [{ id: 7, app_id: 6104719, account: { login: 'acme' }, suspended_at: null }],
                    });
                if (url.includes('/user/installations/7/repositories'))
                    return Response.json({
                        repositories: [{ id: 9, name: 'app', full_name: 'acme/app', owner: { login: 'acme' } }],
                    });
                return new Response('{}', { status: 404 });
            }) as typeof fetch,
        });
        const h = await startHarness({}, { githubApp });

        try {
            const { path } = repository(['url', 'git@github.com:acme/app.git']);
            const { project } = h.ok('project.add', { folders: [path] });
            const folderId = project.folders[0].id as string;

            const status = await (await h.fetch('/v1/github/app')).json();
            expect(status).toEqual({ connected: true, installUrl: GITHUB_INSTALL_URL });

            const access = await h.fetch(`/v1/projects/${project.id}/git/github-access?folderId=${folderId}`);
            const body = await access.text();
            expect(JSON.parse(body)).toEqual({
                state: 'granted',
                mode: 'native',
                owner: 'acme',
                name: 'app',
                installUrl: GITHUB_INSTALL_URL,
            });
            expect(body).not.toContain('SECRET');
            const setMode = (mode: string, name = 'app') =>
                h.fetch(`/v1/projects/${project.id}/git/github-access`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ folderId, mode, repository: { owner: 'acme', name } }),
                });
            expect((await setMode('native', 'stale')).status).toBe(409);
            expect((await setMode('automatic')).status).toBe(400);
            expect(await (await setMode('native')).json()).toMatchObject({ state: 'granted', mode: 'native' });
            expect(await (await setMode('app')).json()).toMatchObject({ state: 'granted', mode: 'app' });

            expect((await h.fetch('/v1/github/app/authorize/cancel', { method: 'POST' })).status).toBe(200);
            const disconnected = await (await h.fetch('/v1/github/app/disconnect', { method: 'POST' })).text();
            expect(disconnected).not.toContain('SECRET');
            expect(stored).toBeNull();
            expect(await (await h.fetch('/v1/github/app')).json()).toEqual({
                connected: false,
                installUrl: GITHUB_INSTALL_URL,
            });
            expect(requests.every(url => url.startsWith('https://api.github.com/'))).toBe(true);
        } finally {
            await h.stop();
        }
    });
});
