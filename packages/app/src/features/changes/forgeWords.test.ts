import { describe, expect, it } from 'vitest';

import { commitWebUrl, forgeWords, pullRequestNumber, resolveRemoteRepository } from './forgeWords';
import { pullRequestLabel } from './PullRequestChip';

const pr = {
    number: 12,
    title: 'Charge a weekend surcharge',
    url: 'https://gitlab.example.com/acme/app/-/merge_requests/12',
    state: 'open',
    base: 'main',
    head: 'feature',
    updatedAt: 0,
    checks: { state: 'failing', passing: 2, failing: 1, pending: 0, skipped: 0 },
} as const;

describe('the words of a pull request site', () => {
    it('are GitHub pull requests without a provider, and GitLab merge requests with it', () => {
        expect(forgeWords(undefined)).toMatchObject({ site: 'GitHub', cli: 'GitHub CLI', short: 'PR' });
        expect(forgeWords('gitlab')).toMatchObject({ site: 'GitLab', cli: 'GitLab CLI', short: 'MR' });
        expect(forgeWords('gitlab').request).toBe('merge request');
    });

    it('number a pull request `PR #12` and a merge request `MR !12`', () => {
        expect(pullRequestNumber(12)).toBe('PR #12');
        expect(pullRequestNumber(12, 'gitlab')).toBe('MR !12');
    });

    it('name the row for a screen reader on its site', () => {
        expect(pullRequestLabel(pr)).toBe('Open PR 12 on GitHub: Open, Charge a weekend surcharge, 1 failed, 2 passed');
        expect(pullRequestLabel(pr, 'gitlab')).toBe(
            'Open merge request 12 on GitLab: Open, Charge a weekend surcharge, 1 failed, 2 passed'
        );
        expect(pullRequestLabel({ ...pr, commitCount: 13 })).toBe(
            'Open PR 12 on GitHub: Open, Charge a weekend surcharge, 13 commits, 1 failed, 2 passed'
        );
        expect(pullRequestLabel({ ...pr, commitCount: 1 })).toBe(
            'Open PR 12 on GitHub: Open, Charge a weekend surcharge, 1 commit, 1 failed, 2 passed'
        );
        expect(pullRequestLabel({ ...pr, commitCount: 0 })).toBe(
            'Open PR 12 on GitHub: Open, Charge a weekend surcharge, 1 failed, 2 passed'
        );
    });

    it('resolves repository providers and commit URLs for GitHub and GitLab', () => {
        const gh = resolveRemoteRepository({ remoteUrl: 'git@github.com:acme/app.git' }, undefined);
        expect(gh).toEqual({ url: 'https://github.com/acme/app', provider: 'GitHub' });
        expect(commitWebUrl(gh, 'abc1234')).toEqual({
            url: 'https://github.com/acme/app/commit/abc1234',
            provider: 'GitHub',
        });

        const gl = resolveRemoteRepository({ remoteUrl: 'https://gitlab.example.com/acme/app.git' }, 'gitlab');
        expect(gl).toEqual({ url: 'https://gitlab.example.com/acme/app', provider: 'GitLab' });
        expect(commitWebUrl(gl, 'abc1234')).toEqual({
            url: 'https://gitlab.example.com/acme/app/-/commit/abc1234',
            provider: 'GitLab',
        });

        const unknown = resolveRemoteRepository({ remoteUrl: 'https://git.corp.example/acme/app.git' }, undefined);
        expect(unknown).toEqual({ url: 'https://git.corp.example/acme/app', provider: undefined });
        expect(commitWebUrl(unknown, 'abc1234')).toBeUndefined();
    });
});
