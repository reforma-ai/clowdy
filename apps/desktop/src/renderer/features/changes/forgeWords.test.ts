import { describe, expect, it } from 'vitest';

import { forgeWords } from './forgeWords';
import { pullRequestLabel, pullRequestNumber } from './PullRequestChip';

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
        expect(pullRequestLabel(pr)).toBe(
            'Open pull request 12 on GitHub: Open, Charge a weekend surcharge, 1 failed, 2 passed'
        );
        expect(pullRequestLabel(pr, 'gitlab')).toBe(
            'Open merge request 12 on GitLab: Open, Charge a weekend surcharge, 1 failed, 2 passed'
        );
    });
});
