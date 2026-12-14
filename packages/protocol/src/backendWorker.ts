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

export interface WorkerBackendState {
    memberships: WorkerBackendMembership[];
    links: WorkerBackendLink[];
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

/** Body of `POST /v1/backend-worker/map-folder`. */
export interface WorkerMapFolderRequest {
    backendId: BackendId;
    spaceId: string;
    folderId: string;
    rootPath: string;
}
