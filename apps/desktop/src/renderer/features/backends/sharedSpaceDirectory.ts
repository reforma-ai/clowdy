import { backends } from './backendsStore';

import type { BackendSpace } from '@clowdy/protocol';
import type { BackendConnection } from '../../../shared/backends';

export interface SharedSpace {
    connection: BackendConnection;
    space: BackendSpace;
}

export async function readSharedSpaces(store = backends): Promise<{ spaces: SharedSpace[]; warning: string }> {
    const results = await Promise.allSettled(
        store.connected
            .filter(
                connection =>
                    connection.kind !== 'local' &&
                    store.connectionOfBackend(connection.backendId!)?.id === connection.id
            )
            .map(async connection => {
                const spaces = await store.request<BackendSpace[]>(connection.id, 'GET', '/v1/spaces');
                const current = store.connectionOf(connection.id);
                if (
                    current?.backendId !== connection.backendId ||
                    current?.user?.id !== connection.user?.id ||
                    !store.connected.includes(current)
                )
                    return [];
                return spaces
                    .filter(space => !space.archivedAt)
                    .filter(
                        space =>
                            !store.worker.links.some(
                                link => link.backendId === connection.backendId && link.spaceId === space.id
                            )
                    )
                    .map(space => ({ connection, space }));
            })
    );
    return {
        spaces: results.flatMap(result => (result.status === 'fulfilled' ? result.value : [])),
        warning: results.some(result => result.status === 'rejected') ? "Couldn't read spaces from every backend" : '',
    };
}

export const keyOf = ({ connection, space }: SharedSpace) =>
    JSON.stringify([connection.id, connection.backendId, connection.user?.id, space.id]);
