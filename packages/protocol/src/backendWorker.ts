import type { BackendId, BackendMachine } from './backend';

/**
 * The execution daemon's own view of the collaboration backends it is paired with (`/v1/backend-worker`). Credentials never
 * leave the daemon: the page sees which backends this computer is a machine of, and which local projects are linked to a Space.
 */
export interface WorkerBackendMembership {
    backendId: BackendId;
    url: string;
    machineId: string;
    /** Whether a certificate authority is pinned for this backend. */
    pinnedCa: boolean;
}

/** A local project that works on a backend Space: its tasks live on that backend. */
export interface WorkerBackendLink {
    projectId: string;
    backendId: BackendId;
    spaceId: string;
}

/**
 * A backend chat this computer executes, and the local chat that runs it. `folderId` is the Space folder (portable id) the chat
 * was created on and `gitIdentity` the GitHub identity chosen for it then; both are null when none was kept.
 */
export interface WorkerBackendChatLink {
    localChatId: string;
    backendId: BackendId;
    chatId: string;
    projectId: string;
    folderId: string | null;
    gitIdentity: 'team' | 'personal' | null;
}

export interface WorkerBackendState {
    memberships: WorkerBackendMembership[];
    links: WorkerBackendLink[];
    /** Absent from a daemon older than the field: read it as no routed chats. */
    chats?: WorkerBackendChatLink[];
}

/** Body of `POST /v1/backend-worker/pair`: redeems a code a member made on the backend. */
export interface WorkerBackendPairRequest {
    url: string;
    code: string;
    name?: string;
    /** PEM of the certificate authority to pin. */
    ca?: string;
}

export interface WorkerBackendPairResult {
    backendId: BackendId;
    machine: BackendMachine;
}

/** Body of `PUT /v1/backend-worker/links/:projectId`. */
export interface WorkerBackendLinkRequest {
    backendId: BackendId;
    spaceId: string;
}
