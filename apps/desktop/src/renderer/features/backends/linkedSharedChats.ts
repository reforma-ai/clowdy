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

/**
 * A shared chat another screen asked to open (a task's Chats section), by project: the shared chat screen selects it once it
 * shows that project, then clears the request. The backend still decides whether the member reads the chat.
 */
class SharedChatRequests {
    // Public so MobX observes it.
    pending = new Map<string, string>();

    constructor() {
        makeAutoObservable(this);
    }

    of(projectId: string): string | undefined {
        return this.pending.get(projectId);
    }

    request(projectId: string, chatId: string): void {
        this.pending.set(projectId, chatId);
    }

    clear(projectId: string, chatId: string): void {
        if (this.pending.get(projectId) === chatId) this.pending.delete(projectId);
    }
}

export const sharedChatRequests = new SharedChatRequests();

/**
 * Opens a shared chat of the project's Space: a Space without a local folder shows its shared chats already; a linked project
 * switches to them while its backend account is signed in. Returns false when the shared chats cannot be shown.
 */
export function openSharedChat(
    project: { id: string; name: string; backendOnly: boolean },
    chatId: string,
    store: Backends = backends
): boolean {
    if (!showSharedChats(project, store)) return false;
    sharedChatRequests.request(project.id, chatId);
    return true;
}

/** A task a new shared chat was asked for. */
export interface SharedStartTask {
    id: string;
    key: string;
    title: string;
}

/** A new shared chat another screen asked for (Start on a shared task), by project: the shared chat screen opens its form for the task. */
class SharedStartRequests {
    // Public so MobX observes it.
    pending = new Map<string, SharedStartTask>();

    constructor() {
        makeAutoObservable(this);
    }

    of(projectId: string): SharedStartTask | undefined {
        return this.pending.get(projectId);
    }

    request(projectId: string, task: SharedStartTask): void {
        this.pending.set(projectId, task);
    }

    clear(projectId: string, taskId: string): void {
        if (this.pending.get(projectId)?.id === taskId) this.pending.delete(projectId);
    }
}

export const sharedStartRequests = new SharedStartRequests();

/** Opens the new-chat form of the project's Space for a task; false when the shared chats cannot be shown (not signed in). */
export function requestStart(
    project: { id: string; name: string; backendOnly: boolean },
    task: SharedStartTask,
    store: Backends = backends
): boolean {
    if (!showSharedChats(project, store)) return false;
    sharedStartRequests.request(project.id, task);
    return true;
}

function showSharedChats(project: { id: string; name: string; backendOnly: boolean }, store: Backends): boolean {
    if (project.backendOnly) return true;
    const choice = linkedSpaceChoice(project.id, project.name, store);
    if (!choice) return false;
    if (!linkedSharedChats.of(project.id, choice)) linkedSharedChats.show(project.id, choice);
    return true;
}
