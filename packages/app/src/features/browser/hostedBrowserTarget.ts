import { useEffect, useReducer } from 'react';

import type { HostedBrowserTarget } from '@clowdy/protocol';
import type { PlaceRef, Transport } from '../../daemon/transport';

const targets = new WeakMap<Transport, Map<string, HostedBrowserTarget>>();
const listeners = new Set<() => void>();
const keyOf = (transport: Transport, projectId: string, place: PlaceRef) =>
    JSON.stringify([transport.hostedBrowserGeneration ?? 0, projectId, place.folderId, place.workspaceId]);

/** A panel destination, never a browser grant. Passive hiding leaves the target on its daemon. */
export function revealHostedBrowserTarget(
    transport: Transport,
    projectId: string,
    place: PlaceRef,
    target: HostedBrowserTarget
) {
    const entries = targets.get(transport) ?? new Map();
    targets.set(transport, entries);
    const key = keyOf(transport, projectId, place);
    if (!entries.has(key) && entries.size >= 8) entries.delete(entries.keys().next().value!);
    entries.set(key, Object.freeze({ ...target }));
    for (const listener of listeners) listener();
}
export function clearHostedBrowserTarget(transport: Transport, projectId: string, place: PlaceRef) {
    targets.get(transport)?.delete(keyOf(transport, projectId, place));
    for (const listener of listeners) listener();
}
export function useHostedBrowserTarget(transport?: Transport, projectId?: string, place?: PlaceRef) {
    const [, update] = useReducer(value => value + 1, 0);
    useEffect(() => {
        listeners.add(update);
        return () => {
            listeners.delete(update);
        };
    }, []);
    return transport && projectId && place
        ? targets.get(transport)?.get(keyOf(transport, projectId, place))
        : undefined;
}
