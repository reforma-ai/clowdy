import { describe, expect, test } from 'vitest';

import { GITHUB_ACCESS_LEVELS, gitHubAccessLevelOf } from './backendGithub';

describe('the level of a grant', () => {
    test('is the one whose operations it has, in any order', () => {
        for (const [level, operations] of Object.entries(GITHUB_ACCESS_LEVELS))
            expect(gitHubAccessLevelOf([...operations].reverse())).toBe(level);
    });

    test('is custom when it allows less or more than a level', () => {
        expect(gitHubAccessLevelOf(['clone'])).toBe('custom');
        expect(gitHubAccessLevelOf(['clone', 'fetch', 'push'])).toBe('custom');
        expect(gitHubAccessLevelOf(['clone', 'fetch', 'merge_pull_request'])).toBe('custom');
    });
});
