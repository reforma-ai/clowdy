import { describe, expect, test } from 'bun:test';

import { accessProblemOf, GitHubApi, graphql, okBody } from '../src/github/api';
import { FAKE_TOKEN, FakeGitHub } from './githubFake';

import type { GitHubCall } from '../src/github/api';

const apiOf = (gh: FakeGitHub, timeoutMs?: number) =>
    new GitHubApi({ tokens: gh.tokens, fetch: gh.fetch, ...(timeoutMs && { timeoutMs }) });

describe('GitHubApi', () => {
    test('sends the token of a granted repository to the API origin only, with the version and redirects refused', async () => {
        const gh = new FakeGitHub();
        gh.route('GET', '/repos/acme/app', { body: { full_name: 'acme/app' } });

        const body = await apiOf(gh).repository('acme', 'app', async call =>
            okBody(await call('GET', '/repos/acme/app'))
        );

        expect(body).toEqual({ full_name: 'acme/app' });
        expect(gh.requests).toHaveLength(1);
        expect(gh.requests[0]).toMatchObject({ url: 'https://api.github.com/repos/acme/app', redirect: 'error' });
        expect(gh.requests[0]!.headers).toMatchObject({
            authorization: `Bearer ${FAKE_TOKEN}`,
            'x-github-api-version': '2022-11-28',
            accept: 'application/vnd.github+json',
        });
    });

    test('supports PUT requests to the API origin with JSON body and redirects refused', async () => {
        const gh = new FakeGitHub();
        gh.route('PUT', '/repos/acme/app/pulls/12/merge', { body: { merged: true, sha: 'a'.repeat(40) } });

        const response = await apiOf(gh).repository('acme', 'app', call =>
            call('PUT', '/repos/acme/app/pulls/12/merge', { sha: 'b'.repeat(40), merge_method: 'merge' })
        );

        expect(response.status).toBe(200);
        expect(gh.requests).toHaveLength(1);
        expect(gh.requests[0]).toMatchObject({
            method: 'PUT',
            url: 'https://api.github.com/repos/acme/app/pulls/12/merge',
            redirect: 'error',
            body: { sha: 'b'.repeat(40), merge_method: 'merge' },
        });
        expect(gh.requests[0]!.headers['content-type']).toBe('application/json');
    });

    test('fails a repository that is not granted, or with no account, with the shared access details and no request', async () => {
        const gh = new FakeGitHub();
        const api = apiOf(gh);
        const read = (owner: string, name: string) => api.repository(owner, name, call => call('GET', '/user'));

        const denied = await read('acme', 'private').catch((error: unknown) => error);
        expect(denied).toMatchObject({
            code: 'conflict',
            details: { github: 'grant_required', owner: 'acme', name: 'private' },
        });
        expect(accessProblemOf(denied)).toBe('grant_required');

        gh.signedIn = false;
        const signedOut = await read('acme', 'app').catch((error: unknown) => error);
        expect(accessProblemOf(signedOut)).toBe('login_required');

        gh.signedIn = true;
        gh.unreachable = true;
        expect(await read('acme', 'app').catch((error: unknown) => error)).toMatchObject({ code: 'unavailable' });

        // An owner or a name GitHub would not take never reaches the connection.
        for (const [owner, name] of [
            ['acme/x', 'app'],
            ['acme', '..'],
            ['-acme', 'app'],
            ['acme', 'a b'],
        ] as const)
            expect(accessProblemOf(await read(owner, name).catch((error: unknown) => error))).toBe('grant_required');
        expect(gh.requests).toEqual([]);
    });

    test('takes a token GitHub rejects as no connected account', async () => {
        const gh = new FakeGitHub();
        gh.route('GET', '/user', { status: 401, body: { message: 'Bad credentials' } });

        const error = await apiOf(gh)
            .account(call => call('GET', '/user'))
            .catch((failure: unknown) => failure);

        expect(accessProblemOf(error)).toBe('login_required');
        expect(JSON.stringify(error)).not.toContain(FAKE_TOKEN);
    });

    test('refuses a path that leaves the API origin, and a call kept after its callback', async () => {
        const gh = new FakeGitHub();
        const api = apiOf(gh);
        let kept: GitHubCall | undefined;

        for (const path of ['//evil.example/x', 'https://evil.example/x', '/repos/../user', 'repos/acme/app'])
            await expect(api.account(call => call('GET', path))).rejects.toThrow('Invalid GitHub API path');

        await api.account(async call => {
            kept = call;
        });
        await expect(kept!('GET', '/user')).rejects.toThrow('used after its authorization ended');
        expect(gh.requests).toEqual([]);
    });

    test('sends no credential for an anonymous read', async () => {
        const gh = new FakeGitHub();
        gh.route('GET', '/repos/acme/app', { body: {} });

        await apiOf(gh).anonymous(call => call('GET', '/repos/acme/app'));

        expect(gh.requests[0]!.headers.authorization).toBeUndefined();
    });

    test('says no answer, a timeout, a rate limit and an oversized answer in our words', async () => {
        const gh = new FakeGitHub();
        const api = apiOf(gh, 50);
        const get = () => api.account(async call => okBody(await call('GET', '/user')));

        gh.route('GET', '/user', 'network');
        await expect(get()).rejects.toMatchObject({ code: 'unavailable', message: "GitHub didn't answer" });

        gh.route('GET', '/user', { body: {} });
        gh.delayMs = 200;
        await expect(get()).rejects.toMatchObject({ code: 'unavailable', message: "GitHub didn't answer" });
        gh.delayMs = 0;

        gh.route('GET', '/user', { status: 429, body: {} });
        await expect(get()).rejects.toMatchObject({ message: "GitHub's rate limit is reached" });
        gh.route('GET', '/user', { status: 403, body: {}, headers: { 'retry-after': '60' } });
        await expect(get()).rejects.toMatchObject({ message: "GitHub's rate limit is reached" });
        gh.route('GET', '/user', { status: 403, body: { message: 'Resource not accessible by integration' } });
        await expect(get()).rejects.toMatchObject({ message: 'GitHub refused the request' });

        gh.route('GET', '/user', { body: { big: 'x'.repeat(2 * 1024 * 1024 + 1) } });
        await expect(get()).rejects.toMatchObject({ message: "GitHub's answer couldn't be read" });
    });

    test('reads GraphQL data and errors, with the query and variables as JSON', async () => {
        const gh = new FakeGitHub();
        gh.route('POST', '/graphql', { body: { data: { viewer: { login: 'octo' } }, errors: [{ type: 'X' }] } });

        const answer = await apiOf(gh).repository('acme', 'app', call =>
            graphql(call, 'query($a: String!) { viewer { login } }', { a: 'b' })
        );

        expect(answer).toEqual({ data: { viewer: { login: 'octo' } }, errors: [{ type: 'X' }] });
        expect(gh.requests[0]!.body).toEqual({
            query: 'query($a: String!) { viewer { login } }',
            variables: { a: 'b' },
        });
        expect(gh.requests[0]!.headers['content-type']).toBe('application/json');
    });

    test('forwards safe conditional headers (If-None-Match) and returns ETag + 304 without invalidating grants', async () => {
        const gh = new FakeGitHub();
        let calls = 0;
        gh.on(request => {
            if (request.path !== '/repos/acme/app/branches/main') return undefined;
            calls++;
            if (request.headers['if-none-match'] === '"v1"') {
                return { status: 304, headers: { etag: '"v1"' } };
            }
            return { status: 200, headers: { etag: '"v1"' }, body: { name: 'main', protected: true } };
        });

        const first = await apiOf(gh).repository('acme', 'app', call => call('GET', '/repos/acme/app/branches/main'));
        expect(first.status).toBe(200);
        expect(first.etag).toBe('"v1"');

        const second = await apiOf(gh).repository('acme', 'app', call =>
            call('GET', '/repos/acme/app/branches/main', undefined, {
                'If-None-Match': first.etag!,
                Authorization: 'Bearer spoofed',
            })
        );
        expect(second.status).toBe(304);
        expect(calls).toBe(2);
        // Caller-provided Authorization header is ignored; only safe conditional headers pass through.
        expect(gh.requests[1]!.headers['if-none-match']).toBe('"v1"');
        expect(gh.requests[1]!.headers.authorization).not.toBe('Bearer spoofed');
    });

    test('refuses requests once stopped', async () => {
        const gh = new FakeGitHub();
        const api = apiOf(gh);

        api.stop();

        await expect(api.account(call => call('GET', '/user'))).rejects.toMatchObject({
            message: 'The daemon is stopping',
        });
    });
});

test.each([
    ['/repos/acme/app/pulls/1', 404, false],
    ['/repos/acme/app/contents/missing', 404, false],
    ['/repos/acme/app?x=1', 404, true],
    ['/repos/acme/app/pulls/1', 403, true],
] as const)('grant invalidation for %s returning %s', async (path, status, invalidated) => {
    const gh = new FakeGitHub();
    gh.route('GET', path.split('?')[0], { status, body: { message: 'Not Found' } });
    const revoked: string[] = [];
    const api = new GitHubApi({
        tokens: {
            ...gh.tokens,
            invalidateRepositoryGrant: (owner, repo) => {
                revoked.push(`${owner}/${repo}`);
            },
        },
        fetch: gh.fetch,
    });
    await api.repository('acme', 'app', call => call('GET', path));
    expect(revoked).toEqual(invalidated ? ['acme/app'] : []);
});
