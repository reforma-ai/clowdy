import { CommandError } from '../../errors';
import { backendFetch } from '../client';

import type { BackendIdentity } from '@clowdy/protocol';
import type { WorkerMembership, WorkerStore } from './store';

/**
 * Lets go of the linked Spaces that were deleted on their backend. The local project stays with its chats and folders and becomes a local Space, which has no
 * tasks and shares nothing. Called on a timer and by the app when it misses a Space.
 */
export async function releaseDeletedSpaces(store: WorkerStore): Promise<void> {
    const spaces = new Map(
        store
            .projectLinks()
            .map(({ backendId, spaceId }) => [JSON.stringify([backendId, spaceId]), { backendId, spaceId }])
    );

    await Promise.all(
        [...spaces.values()].map(async ({ backendId, spaceId }) => {
            const membership = store.membership(backendId);
            if (!membership || !(await isDeleted(membership, spaceId)) || store.isClosed) return;
            store.releaseSpace(backendId, spaceId);
        })
    );
}

/**
 * Whether the backend itself says there is no such Space. An outage, a refused credential and a Space this machine may no longer enter are not that, and neither is
 * the answer of another backend that took over the address.
 */
async function isDeleted(membership: WorkerMembership, spaceId: string): Promise<boolean> {
    const read = <T>(path: string) =>
        backendFetch<T>(
            membership,
            path,
            {},
            {
                method: 'GET',
                contentType: 'application/json',
                payload: undefined,
                unreachable: 'The collaboration backend did not answer',
            }
        );

    try {
        await read(`/v1/spaces/${encodeURIComponent(spaceId)}/settings/resolved`);

        return false;
    } catch (error) {
        if (!(error instanceof CommandError) || error.code !== 'not_found') return false;
    }

    return read<BackendIdentity>('/v1/identity').then(
        identity => identity.backendId === membership.backendId,
        () => false
    );
}
