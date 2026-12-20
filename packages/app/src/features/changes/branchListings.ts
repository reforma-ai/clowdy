import type { GitBranches } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { GitPlaceKey } from './gitFacts';

type BranchReader = Pick<Transport, 'getGitBranches'>;
interface Listing {
    value?: GitBranches;
    round: number;
}

// Keep recent places per connection, never sharing answers between daemons.
const listings = new WeakMap<BranchReader, Map<string, Listing>>();
const keyOf = ({ projectId, folderId, workspaceId }: GitPlaceKey) => `${projectId}/${folderId}/${workspaceId ?? ''}`;

function entry(transport: BranchReader, key: GitPlaceKey): Listing {
    let places = listings.get(transport);
    if (!places) {
        places = new Map();
        listings.set(transport, places);
    }
    const id = keyOf(key);
    const listing = places.get(id) ?? { round: 0 };
    places.delete(id);
    places.set(id, listing);
    if (places.size > 32) places.delete(places.keys().next().value!);
    return listing;
}

export function cachedBranchListing(transport: BranchReader, key: GitPlaceKey): GitBranches | undefined {
    return entry(transport, key).value;
}

export function clearBranchListing(transport: BranchReader, key: GitPlaceKey): void {
    const listing = entry(transport, key);
    listing.round++;
    listing.value = undefined;
}

/** Every opening revalidates; late answers cannot replace a newer read or survive a branch write. */
export async function readBranchListing(transport: BranchReader, key: GitPlaceKey): Promise<GitBranches> {
    const listing = entry(transport, key);
    const round = ++listing.round;
    const { projectId, folderId, workspaceId } = key;
    const result = await transport.getGitBranches(projectId, {
        folderId,
        ...(workspaceId !== undefined && { workspaceId }),
    });
    if (round === listing.round) listing.value = result;
    return result;
}
