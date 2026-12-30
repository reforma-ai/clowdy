import { z } from 'zod';

import { type BackendId, type BackendMachine, type BackendRoutes, MAX_PREVIOUS_FOLDER_ADDRESSES } from './backend';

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

const spaceFolderScope = {
    backendId: z.string().min(1).max(200),
    spaceId: z.string().min(1).max(200),
};
const spaceFolder = z.strictObject({
    id: z.string().min(1).max(200),
    git: z.strictObject({ url: z.string().min(1).max(2000) }).nullable(),
});
export const workerSpaceFolderDiscoverySchema = z.strictObject({
    ...spaceFolderScope,
    folders: z.array(spaceFolder).max(500),
});

/** Machine-owner discovery of checkout paths on the daemon; it never changes the cloud folder catalog. */
export type WorkerSpaceFolderDiscoveryRequest = z.infer<typeof workerSpaceFolderDiscoverySchema>;

export interface WorkerSpaceFolderDiscoveryResult {
    folders: { folderId: string; linkedPath?: string; candidates: string[] }[];
}

const movedSpaceFolder = spaceFolder.extend({
    name: z.string().min(1).max(200),
    git: z
        .strictObject({
            url: z.string().min(1).max(2000),
            // Only for a device of contract revision 5 (`PREVIOUS_ADDRESSES_REVISION`): an older one refuses the request.
            previous: z.array(z.string().min(1).max(2000)).max(MAX_PREVIOUS_FOLDER_ADDRESSES).optional(),
        })
        .nullable(),
});

export const workerSpaceFolderAttachSchema = z.strictObject({
    ...spaceFolderScope,
    spaceName: z.string().trim().min(1).max(200),
    folders: z
        .array(
            movedSpaceFolder.extend({
                path: z.string().min(1).max(4096),
                // The current path registered in this Space's project when explicitly relinking it.
                previousPath: z.string().min(1).max(4096).optional(),
                // The folder has no files here yet: a path that is missing or empty is made and becomes its place, to clone into.
                create: z.literal(true).optional(),
            })
        )
        .min(1)
        .max(500),
});

/** Explicitly selected paths. This operation never clones or changes the cloud folder catalog. A clone of one of the `previous` addresses is taken too, and placing switches it. */
export type WorkerSpaceFolderAttachRequest = z.infer<typeof workerSpaceFolderAttachSchema>;

/** `details.reason` of the conflict when a folder chosen for a Space folder holds another repository, or none. */
export const DIFFERENT_REPOSITORY = 'different_repository';

export interface WorkerSpaceFolderAttachResult {
    projectId: string;
}

export const workerSpaceFolderResetSchema = z.strictObject({
    ...spaceFolderScope,
    spaceName: z.string().trim().min(1).max(200),
    folders: z.tuple([movedSpaceFolder.extend({ previousPath: z.string().min(1).max(4096) })]),
});

/** Pins one attached folder to this device's default. The previous checkout stays on disk. */
export type WorkerSpaceFolderResetRequest = z.infer<typeof workerSpaceFolderResetSchema>;

export interface WorkerSpaceFolderResetResult extends WorkerSpaceFolderAttachResult {
    path: string;
}

export const workerSpaceFolderPlaceSchema = z.strictObject({
    ...spaceFolderScope,
    spaceName: z.string().trim().min(1).max(200),
    folders: z.array(movedSpaceFolder).max(500),
});

/**
 * Gives every folder of the Space a place on the machine, so the Space can be worked in at once: the checkout of the repository when the machine has exactly one, else an empty
 * folder in the projects folder. It never clones, and moves only an empty folder it made itself. A clone whose `origin` is one of the `previous` addresses gets the present one.
 */
export type WorkerSpaceFolderPlaceRequest = z.infer<typeof workerSpaceFolderPlaceSchema>;

export interface WorkerSpaceFolderPlace {
    folderId: string;
    /** Absent for a folder the user took out of the Space on this machine: it stays out until they locate it. */
    path?: string;
    /** `found`: the checkout was on the disk. `placed`: an empty folder made for it. Absent once the user chose the path. */
    origin?: 'found' | 'placed';
    /** The checkouts of the repository, when each is in use by another Space and the user has to choose. */
    candidates?: string[];
    /** The `origin` of its clone was a former address of the repository and is the present one now. */
    switched?: true;
    /** The `origin` of its clone is still a former address: it could not be changed, and the next placing tries again. */
    switchFailed?: true;
}

export interface WorkerSpaceFolderPlaceResult {
    /** Absent for a Space with no folders. */
    projectId?: string;
    folders: WorkerSpaceFolderPlace[];
}
