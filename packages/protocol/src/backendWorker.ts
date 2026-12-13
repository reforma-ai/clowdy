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

/** Complete local task/folder export for one unlinked local project (`GET /v1/backend-worker/unlinked-spaces`). */
export interface WorkerUnlinkedSpaceExport {
    project: {
        id: string;
        name: string;
        taskPrefix: string;
        nextNumber: number;
        personal?: boolean;
        aiMembers: import('./domain').AiMember[];
        folders: { id: string; name: string; path: string; gitUrl: string | null }[];
    };
    statuses: { id: string; name: string; category: import('./domain').TaskStatusCategory; position: number }[];
    labels: { id: string; name: string; color: string }[];
    tasks: {
        id: string;
        number: number;
        title: string;
        description: string;
        statusId: string;
        priority: import('./domain').TaskPriority | null;
        estimate: import('./domain').TaskEstimate | null;
        parentId: string | null;
        createdAt: number;
        updatedAt: number;
        closedAt: number | null;
        archivedAt: number | null;
        labelIds: string[];
        dependsOn: string[];
        references: { folderId: string; path: string }[];
    }[];
    comments: { id: string; taskId: string; body: string; createdAt: number; editedAt?: number }[];
    locations: { id: string; taskId: string; chatId: string; path: string; prUrl?: string }[];
    localChats: { taskId: string; localChatId: string; createdAt: number; updatedAt: number }[];
    attachments: { id: string; taskId: string; name: string; mediaType: string; size: number; createdAt: number }[];
}
