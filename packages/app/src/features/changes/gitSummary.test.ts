import { describe, expect, it } from 'vitest';

import { accessHint, accessHintTitle, CHANGE_KIND_VIEW, splitPath } from './gitSummary';

import type { GitChangeKind } from '@clowdy/protocol';

describe('a changed file', () => {
    it('has a letter, a name and a colour for each thing that can happen to it', () => {
        const kinds: GitChangeKind[] = [
            'added',
            'modified',
            'deleted',
            'renamed',
            'copied',
            'typechange',
            'conflicted',
        ];

        expect(kinds.map(kind => CHANGE_KIND_VIEW[kind].glyph)).toEqual(['A', 'M', 'D', 'R', 'C', 'T', 'U']);
        expect(CHANGE_KIND_VIEW.added.color).toBe('success');
        expect(CHANGE_KIND_VIEW.deleted.color).toBe('danger');
        expect(CHANGE_KIND_VIEW.conflicted.color).toBe('danger');
        expect(new Set(kinds.map(kind => CHANGE_KIND_VIEW[kind].label)).size).toBe(kinds.length);
    });

    it('has its path split into a folder, with its slash, and a name', () => {
        expect(splitPath('src/booking/price.ts')).toEqual({ folder: 'src/booking/', name: 'price.ts' });
        expect(splitPath('README.md')).toEqual({ folder: '', name: 'README.md' });
        expect(splitPath('a/b')).toEqual({ folder: 'a/', name: 'b' });
    });
});

describe('a repository on an unidentified host', () => {
    it.each(['no_gh', 'not_signed_in', 'unknown_host', 'unsupported'] as const)(
        'shows no hint when access is %s',
        access => {
            const repo = { host: 'git.example.com', owner: 'team', name: 'project' };

            expect(accessHint(access, repo)).toBeUndefined();
            expect(accessHintTitle(access, repo)).toBeUndefined();
        }
    );
});

describe('a repository on a GitLab host', () => {
    const repo = { host: 'git.example.com', owner: 'group/sub', name: 'project' };

    it('says how to set up glab when the daemon reads the host as GitLab, whatever its name', () => {
        expect(accessHint('no_gh', repo, 'gitlab')).toBe('Install glab to see merge requests');
        expect(accessHint('not_signed_in', repo, 'gitlab')).toBe('Sign in with glab');
        expect(accessHintTitle('no_gh', repo, 'gitlab')).toBe('Opens Settings to install GitLab CLI');
        expect(accessHintTitle('not_signed_in', repo, 'gitlab')).toBe('Opens Settings to sign in to git.example.com');
    });

    it('shows no hint once glab can read it', () => {
        expect(accessHint('ready', repo, 'gitlab')).toBeUndefined();
        expect(accessHintTitle('ready', repo, 'gitlab')).toBeUndefined();
    });
});
