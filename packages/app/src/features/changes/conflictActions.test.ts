import { describe, expect, it } from 'vitest';

import { resolveConflictsRequest } from './conflictActions';

import type { GitStatus } from '@clowdy/protocol';

const repoStatus = (overrides: Partial<Extract<GitStatus, { isRepository: true }>> = {}): GitStatus => ({
    isRepository: true,
    head: { kind: 'branch', name: 'feat', commit: 'abc1234' },
    origin: true,
    entries: [],
    base: { state: 'no_base' },
    ...overrides,
});

describe('resolveConflictsRequest', () => {
    it('falls back to a generic prompt when status is missing or has no conflicted entries', () => {
        expect(resolveConflictsRequest()).toBe('Resolve the merge conflicts');
        expect(resolveConflictsRequest({ isRepository: false })).toBe('Resolve the merge conflicts');
        expect(resolveConflictsRequest(repoStatus({ merging: { conflicts: 2 } }))).toBe('Resolve the merge conflicts');
    });

    it('uses singular wording and lists the conflicted file when there is one conflict', () => {
        expect(
            resolveConflictsRequest(
                repoStatus({
                    merging: { conflicts: 1 },
                    entries: [
                        { path: 'packages/app/src/a.ts', unstaged: 'conflicted' },
                        { path: 'packages/app/src/other.ts', unstaged: 'modified' },
                    ],
                })
            )
        ).toBe('Resolve the merge conflict:\n- packages/app/src/a.ts');
    });

    it('includes the merge subject when present', () => {
        expect(
            resolveConflictsRequest(
                repoStatus({
                    merging: { conflicts: 2, subject: "Merge branch 'next' into feat" },
                    entries: [
                        { path: 'src/a.ts', unstaged: 'conflicted' },
                        { path: 'src/b.ts', unstaged: 'conflicted' },
                    ],
                })
            )
        ).toBe("Resolve the merge conflicts (Merge branch 'next' into feat):\n- src/a.ts\n- src/b.ts");
    });

    it('caps the file list and reports remaining conflicts when truncated or over the limit', () => {
        const entries = Array.from({ length: 32 }, (_, index) => ({
            path: `src/file-${index + 1}.ts`,
            unstaged: 'conflicted' as const,
        }));
        const text = resolveConflictsRequest(repoStatus({ merging: { conflicts: 35 }, entries, truncated: true }));
        const lines = text.split('\n');

        expect(lines[0]).toBe('Resolve the merge conflicts:');
        expect(lines).toHaveLength(32);
        expect(lines[1]).toBe('- src/file-1.ts');
        expect(lines[30]).toBe('- src/file-30.ts');
        expect(lines[31]).toBe('- and 5 more');
    });
});
