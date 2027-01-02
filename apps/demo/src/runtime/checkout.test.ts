import { describe, expect, it } from 'vitest';

import { branchFiles, combine, type DemoCheckout, scopeOf, statusOf } from './checkout';
import { lineDiff } from './lineDiff';

const file = (path: string, before: string | null, after: string | null) => ({ path, before, after });
const commit = (sha: string, files: DemoCheckout['uncommitted']) => ({
    sha,
    shortSha: sha.slice(0, 7),
    subject: sha,
    author: 'A',
    authorEmail: 'a@b.example',
    committedAt: 0,
    files,
});

const checkout: DemoCheckout = {
    branch: 'topic',
    commits: [commit('second', [file('a.ts', '1\n', '1\n2\n')]), commit('first', [file('a.ts', null, '1\n')])],
    history: [commit('base', [])],
    uncommitted: [file('a.ts', '1\n2\n', '1\n3\n'), file('b.ts', null, 'new\n')],
};

describe('lineDiff', () => {
    it('counts the lines that came and went', () => {
        expect(lineDiff('a\nb\nc\n', 'a\nx\nc\nd\n')).toEqual({ additions: 2, deletions: 1 });
        expect(lineDiff(null, 'a\nb\n')).toEqual({ additions: 2, deletions: 0 });
        expect(lineDiff('a\n', null)).toEqual({ additions: 0, deletions: 1 });
    });
});

describe('checkout', () => {
    it('takes the changes of a branch as one, from the oldest commit to the newest', () => {
        expect(branchFiles(checkout)).toEqual([file('a.ts', null, '1\n2\n')]);
    });

    it('leaves out a file that came back to what it was', () => {
        expect(combine([file('a', '1', '2'), file('a', '2', '1')])).toEqual([]);
    });

    it('answers each scope with its own files', () => {
        expect(scopeOf(checkout, 'uncommitted')?.files).toHaveLength(2);
        expect(scopeOf(checkout, 'all')?.files.map(({ path, after }) => [path, after])).toEqual([
            ['a.ts', '1\n3\n'],
            ['b.ts', 'new\n'],
        ]);
        expect(scopeOf(checkout, 'commit:first')).toMatchObject({ from: 'base', commit: { sha: 'first' } });
        expect(scopeOf(checkout, 'turn:x:second')?.files[0]?.before).toBe('1\n');
        expect(scopeOf(checkout, 'commit:gone')).toBeUndefined();
    });

    it('says how far the branch is from its base', () => {
        expect(statusOf(checkout, true, 0)).toMatchObject({
            base: { ahead: 2, behind: 0 },
            mainWorktree: { ahead: 2 },
        });
    });
});
