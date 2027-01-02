import { afterEach, expect, test } from 'bun:test';
import { generateKeyPairSync, verify } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendGitHub } from '../src/backend/github';
import { configuredGitHubApp, configuredGitHubIssuer } from '../src/backend/githubExecution';
import { GitHubInstallationIssuer } from '../src/backend/githubIssuer';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const cleanup: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
    for (const fn of cleanup.splice(0).reverse()) await fn();
});
async function fixture(fault = '') {
    const dir = mkdtempSync(join(tmpdir(), 'github-issuer-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(dir);
    cleanup.push(() => store.close());
    const b = (await store.db.write(tx => store.bootstrap(tx)))!;
    const space = await store.db.write(tx => store.createSpace(tx, b.client.principal, b.team.id, 'Space'));
    const github = new BackendGitHub(store);
    await store.db.write(tx => github.bindInstallation(tx, b.admin.principal, 11, b.team.id));
    const input = {
        backendId: store.backendId,
        teamId: b.team.id,
        spaceId: space.id,
        repository: 'org/repo',
        installationId: 11,
        repositoryId: 22,
        permissions: { contents: 'read' as const },
    };
    const calls: string[] = [];
    let now = 100;
    const request = (async (url, options) => {
        const path = new URL(String(url)).pathname;
        calls.push(`${options!.method} ${path}`);
        expect(new URL(String(url)).origin).toBe('https://api.github.com');
        expect(options!.redirect).toBe('manual');
        if (path.startsWith('/app/')) {
            const jwt = new Headers(options!.headers).get('authorization')!.slice(7).split('.');
            expect(JSON.parse(Buffer.from(jwt[1], 'base64url').toString())).toEqual({ iat: -60, exp: 540, iss: '7' });
            expect(
                verify(
                    'RSA-SHA256',
                    Buffer.from(jwt.slice(0, 2).join('.')),
                    keys.publicKey,
                    Buffer.from(jwt[2], 'base64url')
                )
            ).toBe(true);
        }
        if (path === '/app/installations/11')
            return Response.json({ id: 11, app_id: fault === 'app' ? 999 : 7, suspended_at: null });
        if (path.endsWith('/access_tokens')) {
            expect(JSON.parse(options!.body as string)).toEqual({
                repository_ids: [22],
                permissions: { contents: 'read' },
            });
            return Response.json({
                token: 'fixture-secret',
                expires_at: new Date(fault === 'expired' ? 0 : 3_600_000).toISOString(),
                repositories: [{ id: 22, full_name: fault === 'name' ? 'other/repo' : 'org/repo' }],
                permissions: { contents: 'read', ...(fault === 'permissions' && { administration: 'write' }) },
            });
        }
        if (path === '/repos/org/repo') {
            if (fault === 'elapsed') now = 3_600_000;
            if (fault === 'revoke')
                await store.db.write(tx => github.bindInstallation(tx, b.admin.principal, 11, null));
            return Response.json({ id: fault === 'id' ? 99 : 22, full_name: 'org/repo' });
        }
        if (path === '/installation/token')
            return fault === 'delete'
                ? new Response('fixture-secret', { status: 500 })
                : new Response(null, { status: 204 });
        throw new Error('Unexpected request');
    }) as typeof fetch;
    return {
        store,
        b,
        github,
        input,
        calls,
        issuer: new GitHubInstallationIssuer(store, '7', pem, request, () => now),
    };
}
test('signs App JWT, narrows token to repository/permissions, verifies identity and revokes after use', async () => {
    const f = await fixture();
    expect(
        await f.issuer.withToken(f.input, async token => {
            expect(token).toBe('fixture-secret');
            return 42;
        })
    ).toBe(42);
    expect(f.calls).toEqual([
        'GET /app/installations/11',
        'POST /app/installations/11/access_tokens',
        'GET /repos/org/repo',
        'DELETE /installation/token',
    ]);
});
for (const fault of ['app', 'name', 'id', 'permissions', 'revoke', 'delete', 'expired', 'elapsed'])
    test(`rejects ${fault} without leaking credentials`, async () => {
        const f = await fixture(fault);
        let ran = false;
        await expect(
            f.issuer.withToken(f.input, async () => {
                ran = true;
            })
        ).rejects.toMatchObject({ code: 'forbidden' });
        expect(ran).toBe(fault === 'delete');
        if (fault !== 'app') expect(f.calls.at(-1)).toBe('DELETE /installation/token');
    });
test('admin HTTP provisioning permits binding and revocation but denies team client', async () => {
    const f = await fixture();
    const server = startBackend(f.store);
    cleanup.push(() => server.stop(true));
    const call = (token: string, teamId: string | null) =>
        fetch(`http://127.0.0.1:${server.port}/v1/github/installations`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
            },
            body: JSON.stringify({ installationId: 11, teamId }),
        });
    expect((await call(f.b.client.token, null)).status).toBe(403);
    expect((await call(f.b.admin.token, null)).status).toBe(200);
    await expect(f.issuer.withToken(f.input, async () => null)).rejects.toMatchObject({ code: 'forbidden' });
    expect(f.calls).toEqual([]);
    expect((await call(f.b.admin.token, f.b.team.id)).status).toBe(200);
});

test('callback failures are sanitized and still revoke the installation token', async () => {
    const f = await fixture();
    await expect(
        f.issuer.withToken(f.input, async () => {
            throw new Error('fixture-secret');
        })
    ).rejects.toMatchObject({ code: 'forbidden', message: 'Team GitHub operation failed' });
    expect(f.calls.at(-1)).toBe('DELETE /installation/token');
});
test('trusted issuer configuration is optional, paired and requires a private key file', async () => {
    const f = await fixture();
    expect(configuredGitHubIssuer(f.store, {})).toBeUndefined();
    expect(() => configuredGitHubIssuer(f.store, { CLOWDY_BACKEND_GITHUB_APP_ID: '7' })).toThrow();
    expect(() => configuredGitHubIssuer(f.store, { CLOWDY_BACKEND_GITHUB_PRIVATE_KEY: '/unused' })).toThrow();
    const dir = mkdtempSync(join(tmpdir(), 'github-key-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'key.pem');
    writeFileSync(path, pem);
    // Not as an option of the write: a strict umask would make the file private.
    chmodSync(path, 0o644);
    const env = { CLOWDY_BACKEND_GITHUB_APP_ID: '7', CLOWDY_BACKEND_GITHUB_PRIVATE_KEY: path };
    if (process.platform !== 'win32') expect(() => configuredGitHubIssuer(f.store, env)).toThrow();
    chmodSync(path, 0o600);
    expect(configuredGitHubIssuer(f.store, env)).toBeInstanceOf(GitHubInstallationIssuer);
});

test('the App is a service only with all of its settings, and its secrets are private files', async () => {
    const f = await fixture();
    const dir = mkdtempSync(join(tmpdir(), 'github-app-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = (name: string, text: string, mode = 0o600) => {
        writeFileSync(join(dir, name), text);
        chmodSync(join(dir, name), mode);
        return join(dir, name);
    };
    const issuer = new GitHubInstallationIssuer(f.store, '7', pem);
    const env = {
        CLOWDY_BACKEND_GITHUB_APP_SLUG: 'clowdy-test',
        CLOWDY_BACKEND_GITHUB_APP_CLIENT_ID: 'Iv1.client',
        CLOWDY_BACKEND_GITHUB_APP_CLIENT_SECRET_FILE: file('client', 'client-secret\n'),
        CLOWDY_BACKEND_GITHUB_APP_WEBHOOK_SECRET_FILE: file('webhook', 'webhook-secret\n'),
    };
    expect(configuredGitHubApp(issuer, {})).toBeUndefined();
    expect(configuredGitHubApp(issuer, env)).toMatchObject({
        id: 7,
        slug: 'clowdy-test',
        clientSecret: 'client-secret',
        webhookSecret: 'webhook-secret',
    });
    expect(() => configuredGitHubApp(undefined, env)).toThrow('together');
    for (const name of Object.keys(env)) expect(() => configuredGitHubApp(issuer, { ...env, [name]: '' })).toThrow();
    expect(() => configuredGitHubApp(issuer, { ...env, CLOWDY_BACKEND_GITHUB_APP_SLUG: 'Clowdy App' })).toThrow();
    const webhook = (path: string) => ({ ...env, CLOWDY_BACKEND_GITHUB_APP_WEBHOOK_SECRET_FILE: path });
    expect(() => configuredGitHubApp(issuer, webhook(file('empty', '\n')))).toThrow('empty');
    if (process.platform !== 'win32')
        expect(() => configuredGitHubApp(issuer, webhook(file('open', 'secret', 0o644)))).toThrow('private');
});

test('a token for a connection has only what was asked for, and is given back whatever happens', async () => {
    const f = await fixture();
    const calls: [string, unknown][] = [];
    const request = (async (url, options) => {
        const path = new URL(String(url)).pathname;
        calls.push([`${options!.method} ${path}`, options!.body && JSON.parse(options!.body as string)]);
        if (path === '/app/installations/12') return Response.json({ message: 'Not Found' }, { status: 404 });
        if (path === '/app/installations/11')
            return Response.json({
                id: 11,
                app_id: 7,
                suspended_at: null,
                account: { login: 'acme' },
                permissions: {},
            });
        if (path.endsWith('/access_tokens')) return Response.json({ token: 'fixture-secret' });
        return new Response(null, { status: 204 });
    }) as typeof fetch;
    const issuer = new GitHubInstallationIssuer(f.store, '7', pem, request);
    expect(await issuer.installation(11)).toEqual({ account: 'acme', isSuspended: false, permissions: {} });
    expect(await issuer.installation(12)).toBeUndefined();
    calls.length = 0;
    const access = { installationId: 11, repositoryId: 22, permissions: { pull_requests: 'write' as const } };
    await expect(
        issuer.withConnectionToken(access, async token => {
            expect(token).toBe('fixture-secret');
            throw new Error('GitHub said no');
        })
    ).rejects.toThrow('GitHub said no');
    expect(calls).toEqual([
        ['POST /app/installations/11/access_tokens', { repository_ids: [22], permissions: { pull_requests: 'write' } }],
        ['DELETE /installation/token', undefined],
    ]);
});

test('issuer permits read-only merge readiness permission bundle and rejects unsafe combinations', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'github-issuer-readiness-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(dir);
    cleanup.push(() => store.close());
    const b = (await store.db.write(tx => store.bootstrap(tx)))!;
    const space = await store.db.write(tx => store.createSpace(tx, b.client.principal, b.team.id, 'Space'));
    const github = new BackendGitHub(store);
    await store.db.write(tx => github.bindInstallation(tx, b.admin.principal, 11, b.team.id));

    const calls: string[] = [];
    const readOnlyPermissions = {
        contents: 'read' as const,
        pull_requests: 'read' as const,
        checks: 'read' as const,
        actions: 'read' as const,
    };
    const request = (async (url, options) => {
        const path = new URL(String(url)).pathname;
        calls.push(`${options!.method} ${path}`);
        if (path === '/app/installations/11') return Response.json({ id: 11, app_id: 7, suspended_at: null });
        if (path.endsWith('/access_tokens')) {
            expect(JSON.parse(options!.body as string)).toEqual({
                repository_ids: [22],
                permissions: readOnlyPermissions,
            });
            return Response.json({
                token: 'fixture-readonly-secret',
                expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
                repositories: [{ id: 22, full_name: 'org/repo' }],
                permissions: { ...readOnlyPermissions, metadata: 'read' },
            });
        }
        if (path === '/repos/org/repo') return Response.json({ id: 22, full_name: 'org/repo' });
        if (path === '/installation/token') return new Response(null, { status: 204 });
        throw new Error(`Unexpected request: ${path}`);
    }) as typeof fetch;

    const issuer = new GitHubInstallationIssuer(store, '7', pem, request);
    const baseInput = {
        backendId: store.backendId,
        teamId: b.team.id,
        spaceId: space.id,
        repository: 'org/repo',
        installationId: 11,
        repositoryId: 22,
    };

    expect(
        await issuer.withToken({ ...baseInput, permissions: readOnlyPermissions }, async token => {
            expect(token).toBe('fixture-readonly-secret');
            return 'ok';
        })
    ).toBe('ok');
    expect(calls).toEqual([
        'GET /app/installations/11',
        'POST /app/installations/11/access_tokens',
        'GET /repos/org/repo',
        'DELETE /installation/token',
    ]);

    // Unsafe write mixes or ungranted scopes like statuses are rejected before calling GitHub.
    calls.length = 0;
    for (const badPermissions of [
        { contents: 'write', pull_requests: 'read', checks: 'read', actions: 'read' },
        { contents: 'read', pull_requests: 'write', checks: 'read', actions: 'read' },
        { contents: 'read', pull_requests: 'read', checks: 'read', actions: 'read', statuses: 'read' },
        { checks: 'read' },
        { contents: 'read', actions: 'write' },
    ]) {
        await expect(
            issuer.withToken(
                {
                    ...baseInput,
                    permissions: badPermissions as unknown as typeof readOnlyPermissions,
                },
                async () => 'nope'
            )
        ).rejects.toMatchObject({ code: 'forbidden' });
    }
    expect(calls).toEqual([]);
});
