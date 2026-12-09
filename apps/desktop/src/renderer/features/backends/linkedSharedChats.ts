import { makeAutoObservable } from 'mobx';

import { backends } from './backendsStore';
import { keyOf } from './sharedSpaceDirectory';

import type { Backends } from './backendsStore';
import type { SharedSpace } from './sharedSpaceDirectory';

/**
 * The backend Space a local project is linked to, as the shared chat screen reads it: the connection signed in to the link's
 * backend, or nothing while it is not. Chats there go through the backend's own chat routes; the local project and its chats
 * are not touched.
 */
export function linkedSpaceChoice(
    projectId: string,
    name: string,
    store: Backends = backends
): SharedSpace | undefined {
    const link = store.linkOf(projectId);
    if (!link) return undefined;
    const connection = store.connectionOfBackend(link.backendId);
    if (!connection?.user || !store.connected.includes(connection)) return undefined;
    // Only the Space's id is used by the shared chat screen; its team stays the backend's business.
    return { connection, space: { id: link.spaceId, name, teamId: '' } };
}

/**
 * Which linked projects show their Space's shared chats in place of the local ones, and the machine a new chat starts on. An
 * entry belongs to the account and Space it was opened for: after a sign-out, an account switch or a changed link it is not
 * shown again, and the next shared view is opened by an explicit press.
 */
class LinkedSharedChats {
    // Public so MobX observes it (private fields are not made observable).
    entries = new Map<string, { key: string; machineId?: string; at: number }>();

    constructor() {
        makeAutoObservable(this);
    }

    /** The view state of the project, while it still belongs to this signed-in account and Space. */
    of(projectId: string, choice: SharedSpace | undefined): { machineId?: string; at: number } | undefined {
        const entry = this.entries.get(projectId);
        return entry && choice && entry.key === keyOf(choice) ? entry : undefined;
    }

    /** Shows the shared chats; with `machineId`, the new-chat form on that machine. */
    show(projectId: string, choice: SharedSpace, machineId?: string): void {
        this.entries.set(projectId, { key: keyOf(choice), ...(machineId && { machineId }), at: Date.now() });
    }

    hide(projectId: string): void {
        this.entries.delete(projectId);
    }
}

export const linkedSharedChats = new LinkedSharedChats();
