import { describe, expect, test } from 'bun:test';
import { chmod, lstat, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GITHUB_APP_ID, GITHUB_INSTALL_URL, GitHubAppAuth, GitHubAppError } from '../src/github/appAuth';
import { PrivateFileAppTokenStore } from '../src/github/appStore';

import type { AppToken, AppTokenStore } from '../src/github/appStore';

const initial: AppToken = {
    accessToken: 'test-access',
    refreshToken: 'test-refresh',
    expiresAt: 9999999,
    refreshExpiresAt: 99999999,
};
const responseToken = {
    access_token: 'rotated-access',
    refresh_token: 'rotated-refresh',
    token_type: 'bearer',
    expires_in: 28800,
    refresh_token_expires_in: 15552000,
};
const device = {
    device_code: 'private-device',
    user_code: 'USER-CODE',
    verification_uri: 'https://github.com/login/device',
    expires_in: 900,
    interval: 5,
};
const installation = { id: 3, app_id: GITHUB_APP_ID, account: { login: 'team' }, suspended_at: null };
const repository = { id: 4, name: 'project', full_name: 'team/project', owner: { login: 'team' } };
function fixture(responses: unknown[], record: AppToken | null = initial) {
    let token = record;
    let now = 1000;
    const calls: { url: string; init?: RequestInit }[] = [];
    const store: AppTokenStore = {
        read: async () => token,
        write: async next => {
            token = next;
        },
        clear: async () => {
            token = null;
        },
    };
    const request = (async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        const next = responses.shift();
        if (next instanceof Error) throw next;
        return next instanceof Response ? next : Response.json(next);
    }) as unknown as typeof fetch;
    const auth = new GitHubAppAuth({
        store,
        fetch: request,
        now: () => now,
        sleep: async ms => {
            now += ms;
        },
    });
    return {
        auth,
        calls,
        store,
        token: () => token,
        advance: (ms: number) => {
            now += ms;
        },
    };
}

describe('GitHub App authorization', () => {
    test('polls with slowdown, persists rotating credentials and exposes only the user code', async () => {
        const f = fixture([device, { error: 'authorization_pending' }, { error: 'slow_down' }, responseToken], null);
        let publicCode: unknown;
        await f.auth.authorize(code => {
            publicCode = code;
        });
        expect(publicCode).toEqual({
            userCode: 'USER-CODE',
            verificationUri: device.verification_uri,
            expiresAt: 901000,
        });
        expect(f.token()?.accessToken).toBe('rotated-access');
        expect(f.calls[3]?.init?.body).toContain('device_code=private-device');
        expect(f.calls.every(call => call.init?.redirect === 'error')).toBe(true);
    });
    test('cancellation during token delivery does not persist credentials', async () => {
        const f = fixture([device, responseToken], null);
        await expect(f.auth.authorize(() => f.auth.cancelAuthorization())).rejects.toMatchObject({ code: 'cancelled' });
        expect(f.token()).toBeNull();
    });
    test('expires pending flow and rejects denied authorization', async () => {
        const expired = fixture([{ ...device, expires_in: 5 }], null);
        await expect(expired.auth.authorize(() => {})).rejects.toMatchObject({ code: 'expired' });
        expect(expired.calls).toHaveLength(1);
        const denied = fixture([device, { error: 'access_denied' }], null);
        await expect(denied.auth.authorize(() => {})).rejects.toMatchObject({ code: 'denied' });
        expect(denied.token()).toBeNull();
    });
    test('cancellation before device response suppresses stale user codes', async () => {
        let deliver!: (response: Response) => void;
        const f = fixture([], null);
        const auth = new GitHubAppAuth({
            store: f.store,
            fetch: (() =>
                new Promise<Response>(resolve => {
                    deliver = resolve;
                })) as unknown as typeof fetch,
        });
        let shown = false;
        const pending = auth.authorize(() => {
            shown = true;
        });
        auth.cancelAuthorization();
        deliver(Response.json(device));
        await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
        expect(shown).toBe(false);
        expect(f.token()).toBeNull();
    });
    test('rejects a token response received after device expiry', async () => {
        let now = 1000;
        let calls = 0;
        const f = fixture([], null);
        const auth = new GitHubAppAuth({
            store: f.store,
            now: () => now,
            sleep: async ms => {
                now += ms;
            },
            fetch: (async () => {
                if (++calls === 1) return Response.json({ ...device, expires_in: 10 });
                now += 10000;
                return Response.json(responseToken);
            }) as unknown as typeof fetch,
        });
        await expect(auth.authorize(() => {})).rejects.toMatchObject({ code: 'expired' });
        expect(f.token()).toBeNull();
    });
    test('transient refresh failures retain credentials for a later retry', async () => {
        const f = fixture([{ error: 'server_error' }], { ...initial, expiresAt: 1 });
        expect(await f.auth.checkRepository('team', 'project')).toMatchObject({ state: 'unavailable' });
        expect(f.token()?.refreshToken).toBe(initial.refreshToken);
    });
    test('serializes concurrent refresh and rotates once', async () => {
        const f = fixture([responseToken, { installations: [] }, { installations: [] }], { ...initial, expiresAt: 1 });
        await Promise.all([f.auth.listInstallations(), f.auth.listInstallations()]);
        expect(f.calls.filter(call => call.url.includes('oauth/access_token'))).toHaveLength(1);
        expect(f.token()?.refreshToken).toBe('rotated-refresh');
        expect(f.calls[1]?.init?.headers).toMatchObject({ Authorization: 'Bearer rotated-access' });
    });
    test('expired refresh or revoked refresh requires login without fallback', async () => {
        const expired = fixture([], { ...initial, expiresAt: 1, refreshExpiresAt: 1 });
        expect(await expired.auth.checkRepository('team', 'project')).toMatchObject({ state: 'login_required' });
        expect(expired.calls).toHaveLength(0);
        const revoked = fixture([{ error: 'bad_refresh_token' }], { ...initial, expiresAt: 1 });
        expect(await revoked.auth.checkRepository('team', 'project')).toMatchObject({ state: 'login_required' });
        expect(revoked.token()).toBeNull();
    });
    test('preselects the public repository and its account on a new installation without sending a token', async () => {
        const f = fixture([{ installations: [] }, { ...repository, private: false, owner: { login: 'team', id: 42 } }]);
        const access = await f.auth.checkRepository('team', 'project');
        expect(access.state).toBe('grant_required');
        if (access.state !== 'grant_required') throw new Error('Expected grant');
        const url = new URL(access.installUrl);
        expect(url.pathname).toBe('/apps/clowdy-app/installations/new/permissions');
        expect(url.searchParams.get('suggested_target_id')).toBe('42');
        expect(url.searchParams.getAll('repository_ids[]')).toEqual(['4']);
        expect(new Headers(f.calls[1]?.init?.headers).has('Authorization')).toBe(false);
    });

    test('keeps the generic picker for an existing installation or inaccessible metadata', async () => {
        const existing = fixture([{ installations: [installation] }, { repositories: [] }]);
        expect(await existing.auth.checkRepository('team', 'project')).toEqual({
            state: 'grant_required',
            installUrl: GITHUB_INSTALL_URL,
        });
        expect(existing.calls).toHaveLength(2);
        const inaccessible = fixture([{ installations: [] }, new Response(null, { status: 404 })]);
        expect(await inaccessible.auth.checkRepository('team', 'project')).toEqual({
            state: 'grant_required',
            installUrl: GITHUB_INSTALL_URL,
        });
    });

    test('checks installed repository identity before releasing a credential', async () => {
        const f = fixture([{ installations: [installation] }, { repositories: [repository] }]);
        expect(await f.auth.withRepositoryToken('TEAM', 'project', async token => token === 'test-access')).toBe(true);
        expect(f.calls[1]?.url).toContain('/user/installations/3/repositories');
        const denied = fixture([{ installations: [installation] }, { repositories: [] }]);
        let invoked = false;
        await expect(
            denied.auth.withRepositoryToken('team', 'private', async () => {
                invoked = true;
            })
        ).rejects.toMatchObject({ code: 'denied' });
        expect(invoked).toBe(false);
    });
    test('caches grants and invalidates on denial, authentication failure and explicit revocation', async () => {
        const responses = Array.from({ length: 4 }, () => [
            { installations: [installation] },
            { repositories: [repository] },
        ]).flat();
        const f = fixture(responses);
        await f.auth.withRepositoryToken('team', 'project', async () => true);
        await f.auth.withRepositoryToken('TEAM', 'PROJECT', async () => true);
        expect(f.calls).toHaveLength(2);
        for (const code of ['denied', 'login_required'] as const) {
            await expect(
                f.auth.withRepositoryToken('team', 'project', async () => {
                    throw new GitHubAppError(code);
                })
            ).rejects.toMatchObject({ code });
            await f.auth.withRepositoryToken('team', 'project', async () => true);
        }
        expect(f.calls).toHaveLength(6);
        f.auth.invalidateRepositoryGrant('team', 'project');
        await f.auth.withRepositoryToken('team', 'project', async () => true);
        expect(f.calls).toHaveLength(8);
    });

    test('expires repository grants after three minutes', async () => {
        const f = fixture([{ installations: [installation] }, { repositories: [repository] }, { installations: [] }]);
        await f.auth.withRepositoryToken('team', 'project', async () => true);
        f.advance(3 * 60_000);
        await expect(f.auth.withRepositoryToken('team', 'project', async () => true)).rejects.toMatchObject({
            code: 'denied',
        });
        expect(f.calls).toHaveLength(3);
    });

    test('login, missing grant, suspended and unrelated apps fail closed', async () => {
        expect(await fixture([], null).auth.checkRepository('team', 'project')).toMatchObject({
            state: 'login_required',
        });
        const f = fixture([
            {
                installations: [
                    { ...installation, app_id: 1 },
                    { ...installation, suspended_at: 'today' },
                ],
            },
        ]);
        expect(await f.auth.checkRepository('team', 'project')).toMatchObject({ state: 'grant_required' });
        expect(f.calls).toHaveLength(1);
    });
    test('malformed responses, redirects and dependency errors reveal no tokens', async () => {
        for (const response of [
            { installations: 'bad' },
            new Response('', { status: 302 }),
            new Error('test-access'),
        ]) {
            const f = fixture([response]);
            expect(await f.auth.checkRepository('team', 'project')).toMatchObject({ state: 'unavailable' });
        }
        const f = fixture([]);
        expect(await f.auth.checkRepository('team', '../escape')).toMatchObject({ state: 'unavailable' });
        expect(f.calls).toHaveLength(0);
    });
    test('finds a granted repository on a later installation repository page', async () => {
        const firstPage = Array.from({ length: 100 }, (_, index) => ({
            ...repository,
            id: index + 10,
            name: `other-${index}`,
            full_name: `team/other-${index}`,
        }));
        const f = fixture([
            { installations: [installation] },
            { repositories: firstPage },
            { repositories: [repository] },
        ]);
        expect(await f.auth.checkRepository('team', 'project')).toEqual({
            state: 'granted',
            installationId: 3,
            repositoryId: 4,
        });
        expect(f.calls[2]?.url).toEndWith('per_page=100&page=2');
    });
    test('disconnect prevents a late token response from restoring credentials', async () => {
        let deliver!: (response: Response) => void;
        let started!: () => void;
        const tokenRequest = new Promise<void>(resolve => {
            started = resolve;
        });
        let calls = 0;
        const f = fixture([], null);
        const auth = new GitHubAppAuth({
            store: f.store,
            sleep: async () => {},
            fetch: (async () => {
                if (++calls === 1) return Response.json(device);
                started();
                return new Promise<Response>(resolve => {
                    deliver = resolve;
                });
            }) as unknown as typeof fetch,
        });
        const pending = auth.authorize(() => {});
        await tokenRequest;
        await auth.disconnect();
        deliver(Response.json(responseToken));
        await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
        expect(f.token()).toBeNull();
    });
    test('reuses conditional ETags (304 Not Modified), warms withRepositoryToken grants, and sees revocations immediately in checkRepository', async () => {
        const secondRepo = { id: 5, name: 'other', full_name: 'team/other', owner: { login: 'team' } };
        const f = fixture([
            Response.json({ installations: [installation] }, { headers: { etag: '"inst-1"' } }),
            Response.json({ repositories: [repository, secondRepo] }, { headers: { etag: '"repos-1"' } }),
            new Response(null, { status: 304, headers: { etag: '"inst-1"' } }),
            new Response(null, { status: 304, headers: { etag: '"repos-1"' } }),
            Response.json({ installations: [installation] }, { headers: { etag: '"inst-2"' } }),
            Response.json({ repositories: [secondRepo] }, { headers: { etag: '"repos-2"' } }),
        ]);

        // Checking one repo populates withRepositoryToken grants for all repos discovered in the installation.
        expect(await f.auth.checkRepository('team', 'project')).toMatchObject({ state: 'granted', repositoryId: 4 });
        expect(await f.auth.withRepositoryToken('team', 'other', async t => t)).toBe('test-access');
        expect(f.calls).toHaveLength(2);

        // checkRepository always verifies with GitHub via conditional ETag (304 reuses cached payload).
        expect(await f.auth.checkRepository('team', 'project')).toMatchObject({ state: 'granted', repositoryId: 4 });
        expect(f.calls).toHaveLength(4);
        expect(new Headers(f.calls[2]?.init?.headers).get('if-none-match')).toBe('"inst-1"');
        expect(new Headers(f.calls[3]?.init?.headers).get('if-none-match')).toBe('"repos-1"');

        // When GitHub revokes a repository, checkRepository observes it immediately (0 ms lag) and clears its grant.
        expect(await f.auth.checkRepository('team', 'project')).toMatchObject({ state: 'grant_required' });
        expect(f.calls).toHaveLength(6);
    });

    test('deduplicates concurrent grant checks and blocks in-flight writes after disconnect or account switch', async () => {
        const f = fixture([{ installations: [installation] }, { repositories: [repository] }]);
        const results = await Promise.all([
            f.auth.checkRepository('team', 'project'),
            f.auth.checkRepository('team', 'project'),
            f.auth.checkRepository('TEAM', 'PROJECT'),
        ]);
        expect(results.every(r => r.state === 'granted')).toBe(true);
        expect(f.calls).toHaveLength(2);

        // An in-flight check that resolves after disconnect cannot resurrect grants or ETags.
        let deliverRepos!: (response: Response) => void;
        let callNum = 0;
        let currentToken: AppToken | null = initial;
        const raceAuth = new GitHubAppAuth({
            now: () => 1000,
            store: {
                read: async () => currentToken,
                write: async next => {
                    currentToken = next;
                },
                clear: async () => {
                    currentToken = null;
                },
            },
            fetch: (async () => {
                callNum++;
                if (callNum === 1) {
                    return Response.json({ installations: [installation] }, { headers: { etag: '"i-race"' } });
                }
                if (callNum === 2) {
                    return new Promise<Response>(resolve => {
                        deliverRepos = resolve;
                    });
                }
                return Response.json({ installations: [] });
            }) as unknown as typeof fetch,
        });

        const pendingCheck = raceAuth.checkRepository('team', 'project');
        while (callNum < 2) await Bun.sleep(1);
        await raceAuth.disconnect();
        deliverRepos(Response.json({ repositories: [repository] }, { headers: { etag: '"r-race"' } }));
        await pendingCheck;

        // Reconnect with a new account token: stale grants/ETags from the disconnected account must not apply.
        currentToken = { ...initial, accessToken: 'second-account-token' };
        await expect(raceAuth.withRepositoryToken('team', 'project', async () => true)).rejects.toMatchObject({
            code: 'denied',
        });
    });

    test('disconnect clears daemon credentials and supplies browser revocation', async () => {
        const f = fixture([]);
        expect(await f.auth.disconnect()).toEqual({
            revokeUrl: 'https://github.com/settings/connections/applications/Iv23livgSfoXF0jxoELy',
        });
        expect(f.token()).toBeNull();
        expect(f.calls).toHaveLength(0);
    });
});

test('private POSIX storage round trips, refuses insecure permissions and symlink files', async () => {
    if (process.platform === 'win32') return;
    const directory = await mkdtemp(join(tmpdir(), 'clowdy-github-test-'));
    try {
        const store = new PrivateFileAppTokenStore(join(directory, 'private'));
        expect(await store.read()).toBeNull();
        await store.write(initial);
        expect(await store.read()).toEqual(initial);
        expect((await lstat(join(directory, 'private/tokens.json'))).mode & 0o777).toBe(0o600);
        await chmod(join(directory, 'private/tokens.json'), 0o644);
        await expect(store.read()).rejects.toThrow();
        await store.clear();
        await symlink(join(directory, 'outside'), join(directory, 'private/tokens.json'));
        await expect(store.read()).rejects.toThrow();
        await store.clear();
        expect(Bun.spawnSync(['mkfifo', join(directory, 'private/tokens.json')]).exitCode).toBe(0);
        await expect(store.read()).rejects.toThrow();
        await chmod(join(directory, 'private'), 0o755);
        await expect(store.write(initial)).rejects.toThrow();
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});
