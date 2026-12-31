import { describe, expect, test } from 'bun:test';

import { mergeGitHubPullRequest } from '../src/git/mergePullRequest';
import { accessProblemOf, GitHubApi } from '../src/github/api';
import { FAKE_TOKEN, FakeGitHub } from './githubFake';

const HEAD_SHA = '1111111111111111111111111111111111111111';
const MERGE_SHA = '2222222222222222222222222222222222222222';

const apiOf = (gh: FakeGitHub) => new GitHubApi({ tokens: gh.tokens, fetch: gh.fetch });

describe('mergeGitHubPullRequest', () => {
    test.each(['merge', 'squash', 'rebase'] as const)(
        'merges pull request with %s at exact reviewed SHA and returns merge commit SHA',
        async method => {
            const gh = new FakeGitHub();
            gh.route('PUT', '/repos/acme/app/pulls/42/merge', {
                status: 200,
                body: { sha: MERGE_SHA, merged: true, message: 'Pull Request successfully merged' },
            });

            const result = await mergeGitHubPullRequest(
                apiOf(gh),
                { owner: 'acme', name: 'app' },
                { number: 42, sha: HEAD_SHA, method }
            );

            expect(result).toEqual({ sha: MERGE_SHA });
            expect(gh.requests).toHaveLength(1);
            expect(gh.requests[0]).toMatchObject({
                method: 'PUT',
                url: 'https://api.github.com/repos/acme/app/pulls/42/merge',
                redirect: 'error',
                body: { sha: HEAD_SHA, merge_method: method },
            });
            expect(gh.requests[0]!.headers.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
        }
    );

    test('validates PR number, 40-digit commit SHA, merge method, and repository before making requests', async () => {
        const gh = new FakeGitHub();
        const api = apiOf(gh);

        for (const number of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
            await expect(
                mergeGitHubPullRequest(api, { owner: 'acme', name: 'app' }, { number, sha: HEAD_SHA, method: 'merge' })
            ).rejects.toMatchObject({ code: 'invalid' });
        }

        for (const sha of ['', 'abc1234', 'A'.repeat(40), 'g'.repeat(40), 'a'.repeat(64)]) {
            await expect(
                mergeGitHubPullRequest(api, { owner: 'acme', name: 'app' }, { number: 1, sha, method: 'merge' })
            ).rejects.toMatchObject({ code: 'invalid' });
        }

        await expect(
            mergeGitHubPullRequest(
                api,
                { owner: 'acme', name: 'app' },
                { number: 1, sha: HEAD_SHA, method: 'ff' as 'merge' }
            )
        ).rejects.toMatchObject({ code: 'invalid' });

        for (const repo of [
            { owner: 'acme/x', name: 'app' },
            { owner: 'acme', name: '..' },
            { owner: '-acme', name: 'app' },
        ]) {
            const err = await mergeGitHubPullRequest(api, repo, {
                number: 1,
                sha: HEAD_SHA,
                method: 'merge',
            }).catch((error: unknown) => error);
            expect(accessProblemOf(err)).toBe('grant_required');
        }

        expect(gh.requests).toEqual([]);
    });

    test('requires GitHub 200 confirmation with merged:true and a valid 40-digit merge SHA', async () => {
        const gh = new FakeGitHub();
        const api = apiOf(gh);

        for (const reply of [
            { status: 200, body: { sha: MERGE_SHA, merged: false } },
            { status: 200, body: { merged: true } },
            { status: 200, body: { sha: FAKE_TOKEN, merged: true } },
            { status: 200, body: { sha: 'A'.repeat(40), merged: true } },
            { status: 201, body: { sha: MERGE_SHA, merged: true } },
            { status: 204, body: undefined },
        ]) {
            gh.route('PUT', '/repos/acme/app/pulls/9/merge', reply);
            const error = await mergeGitHubPullRequest(
                api,
                { owner: 'acme', name: 'app' },
                { number: 9, sha: HEAD_SHA, method: 'merge' }
            ).catch((failure: unknown) => failure);
            expect(error).toMatchObject({ code: 'unavailable', message: 'GitHub did not confirm the merge' });
            expect(String(error)).not.toContain(FAKE_TOKEN);
        }
    });

    test('sanitizes GitHub rejections and preserves account-token access errors', async () => {
        const gh = new FakeGitHub();
        const api = apiOf(gh);
        const run = () =>
            mergeGitHubPullRequest(api, { owner: 'acme', name: 'app' }, { number: 5, sha: HEAD_SHA, method: 'merge' });

        for (const [status, code, message, headers] of [
            [405, 'conflict', 'GitHub refused to merge the pull request', undefined],
            [409, 'conflict', 'Pull request head changed or has merge conflicts', undefined],
            [422, 'conflict', 'GitHub did not accept the pull request merge', undefined],
            [404, 'unavailable', 'Pull request was not found on GitHub', undefined],
            [403, 'unavailable', 'GitHub refused the request', undefined],
            [429, 'unavailable', "GitHub's rate limit is reached", undefined],
            [403, 'unavailable', "GitHub's rate limit is reached", { 'retry-after': '30' }],
            [502, 'unavailable', "GitHub didn't answer", undefined],
        ] as const) {
            gh.route('PUT', '/repos/acme/app/pulls/5/merge', {
                status,
                body: { message: `raw upstream ${FAKE_TOKEN}` },
                ...(headers && { headers }),
            });
            const error = await run().catch((failure: unknown) => failure);
            expect(error).toMatchObject({ code, message });
            expect(JSON.stringify(error)).not.toContain('raw upstream');
            expect(JSON.stringify(error)).not.toContain(FAKE_TOKEN);
        }

        gh.route('PUT', '/repos/acme/app/pulls/5/merge', 'network');
        await expect(run()).rejects.toMatchObject({ code: 'unavailable', message: 'GitHub did not confirm the merge' });

        gh.route('PUT', '/repos/acme/app/pulls/5/merge', { status: 401, body: { message: 'Bad credentials' } });
        const unauthorized = await run().catch((failure: unknown) => failure);
        expect(accessProblemOf(unauthorized)).toBe('login_required');

        gh.revoke('acme/app');
        const denied = await run().catch((failure: unknown) => failure);
        expect(accessProblemOf(denied)).toBe('grant_required');
    });

    test('honors abort signal before sending request', async () => {
        const gh = new FakeGitHub();
        const controller = new AbortController();
        controller.abort();

        await expect(
            mergeGitHubPullRequest(
                apiOf(gh),
                { owner: 'acme', name: 'app' },
                { number: 3, sha: HEAD_SHA, method: 'merge' },
                controller.signal
            )
        ).rejects.toThrow();
        expect(gh.requests).toEqual([]);
    });
});
