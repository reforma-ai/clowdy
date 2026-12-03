import { describe, expect, it, vi } from 'vitest';

import { cachedBranchListing, clearBranchListing, readBranchListing } from './branchListings';

import type { GitBranches } from '@clowdy/protocol';

const KEY = { projectId: 'project', folderId: 'folder' };
const LISTING: GitBranches = { isRepository: true, local: [{ name: 'main' }], remote: [], recent: [] };
const UPDATED: GitBranches = { ...LISTING, local: [{ name: 'main' }, { name: 'feature' }] };

describe('shared branch listings', () => {
    it('isolates connections and worktrees while retaining the last good read after failure', async () => {
        const transport = { getGitBranches: vi.fn().mockResolvedValue(LISTING) };
        await readBranchListing(transport, KEY);
        transport.getGitBranches.mockRejectedValueOnce(new Error('offline'));
        await expect(readBranchListing(transport, KEY)).rejects.toThrow();
        expect(cachedBranchListing(transport, KEY)).toEqual(LISTING);
        expect(cachedBranchListing(transport, { ...KEY, workspaceId: 'other' })).toBeUndefined();
        expect(cachedBranchListing({ getGitBranches: vi.fn() }, KEY)).toBeUndefined();
    });

    it('keeps the newer answer when overlapping reads finish out of order', async () => {
        const older = Promise.withResolvers<GitBranches>();
        const transport = { getGitBranches: vi.fn().mockReturnValueOnce(older.promise).mockResolvedValue(UPDATED) };
        const first = readBranchListing(transport, KEY);
        await readBranchListing(transport, KEY);
        older.resolve(LISTING);
        await first;
        expect(cachedBranchListing(transport, KEY)).toEqual(UPDATED);
    });

    it('discards an in-flight answer invalidated by a branch write', async () => {
        const reply = Promise.withResolvers<GitBranches>();
        const transport = { getGitBranches: vi.fn().mockReturnValue(reply.promise) };
        const reading = readBranchListing(transport, KEY);
        clearBranchListing(transport, KEY);
        reply.resolve(LISTING);
        await reading;
        expect(cachedBranchListing(transport, KEY)).toBeUndefined();
    });
});
