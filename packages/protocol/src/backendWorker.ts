import type { BackendId, BackendMachine, BackendRoutes } from './backend';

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

/** The local owner's view of pending requests from the enrolled machine. */
export type WorkerPhysicalClientTrustRequests = BackendRoutes['GET /v1/client-trust/physical-requests']['response'];

/** The confirmation code shown only after the local owner selects a request. */
export type WorkerPhysicalClientTrustCode = BackendRoutes['POST /v1/client-trust/physical-code']['response'];

/** Body of `POST /v1/backend-worker/pair`: redeems a code a member made on the backend. */
export interface WorkerBackendPairRequest {
    url: string;
    code: string;
    name?: string;
    /** PEM of the certificate authority to pin. */
    ca?: string;
    /** Enables full workspace remote access (`controllerRequired`) during pairing. */
    remoteAccess?: boolean;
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

/** Machine-owner local discovery; Git metadata and physical paths never leave this daemon. */
export interface WorkerSpaceFolderDiscoveryRequest {
    backendId: string;
    spaceId: string;
    folders: { id: string; git: { url: string } | null }[];
}

export interface WorkerSpaceFolderDiscoveryResult {
    folders: { folderId: string; linkedPath?: string; candidates: string[] }[];
}

/** Explicitly selected existing paths. This operation never clones or changes the cloud folder catalog. */
export interface WorkerSpaceFolderAttachRequest {
    backendId: string;
    spaceId: string;
    spaceName: string;
    folders: { id: string; name: string; git: { url: string } | null; path: string }[];
}

export interface WorkerSpaceFolderAttachResult {
    projectId: string;
}
