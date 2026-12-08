/** Collaboration authority has an independent version from the execution daemon. */
export const BACKEND_PROTOCOL_VERSION = 1;
export type BackendId = string;
export type BackendUserId = string;
export type BackendTeamId = string;
export type BackendSpaceId = string;
export type BackendFolderId = string;
export type BackendMachineId = string;
export interface BackendScope {
    backendId: BackendId;
    spaceId: BackendSpaceId;
}
export interface BackendExecutionRef extends BackendScope {
    machineId: BackendMachineId;
    chatId: string;
    runId?: string;
}
export interface BackendUser {
    id: BackendUserId;
    name: string;
}
export interface BackendTeam {
    id: BackendTeamId;
    name: string;
}
export interface BackendMembership {
    teamId: BackendTeamId;
    userId: BackendUserId;
    role: 'admin' | 'member';
}
export interface BackendSpace {
    id: BackendSpaceId;
    teamId: BackendTeamId;
    name: string;
}
export type BackendPrincipal =
    | { backendId: BackendId; kind: 'client'; userId: BackendUserId }
    | { backendId: BackendId; kind: 'worker'; machineId: BackendMachineId }
    | { backendId: BackendId; kind: 'admin' };
/** Bearer tokens are returned once, never included in entity lists. */
export interface BackendCredential {
    token: string;
    principal: BackendPrincipal;
}
export interface BackendIdentity {
    backendId: BackendId;
    protocol: typeof BACKEND_PROTOCOL_VERSION;
    principal: BackendPrincipal;
}

/** Operating systems a worker runs on: all three are first-class machine types. */
export type BackendMachinePlatform = 'linux' | 'darwin' | 'windows';
export const BACKEND_MACHINE_PLATFORMS: readonly BackendMachinePlatform[] = ['linux', 'darwin', 'windows'];

/** A machine paired with a backend; it acts for its owner in the Spaces it is granted. */
export interface BackendMachine {
    id: BackendMachineId;
    name: string;
    ownerUserId: BackendUserId;
    platform: BackendMachinePlatform;
    arch: string;
}
/** What the worker reported in its last `hello`. */
export interface BackendMachineCapabilities {
    /** Worker build version. */
    version: string;
    /** Operations the worker executes; always a subset of `BACKEND_MACHINE_OPS`. */
    ops: BackendMachineOp[];
}
/**
 * A machine as a user who may use it sees it. Personal machines (`teamId: null`) are visible to their owner only; a team machine
 * to the team's members, or with `restricted` only to `allowedUserIds`. Anyone else gets `not_found`, never a hint it exists.
 */
export interface BackendMachineView extends BackendMachine {
    teamId: BackendTeamId | null;
    restricted: boolean;
    capabilities: BackendMachineCapabilities | null;
    online: boolean;
    lastSeenAt: number | null;
    /** Owner only: users allowed on a restricted team machine, and the Spaces the worker may act in. */
    allowedUserIds?: BackendUserId[];
    spaceIds?: BackendSpaceId[];
}
/** A one-time code a member gives a worker to pair it; it expires and works once. */
export interface BackendPairing {
    code: string;
    expiresAt: number;
}
/**
 * Remote operations a user may send to a machine through its backend. Nothing outside this list is forwarded or executed.
 * `user` operations are open to every user allowed on the machine; `owner` operations only to its owner, as they may use the
 * owner's personal credentials or files.
 */
export const BACKEND_MACHINE_OPS: Readonly<Record<'machine.ping', { access: 'user' | 'owner' }>> = {
    /** Round trip through the worker; the worker answers with its time and the acting user. */
    'machine.ping': { access: 'user' },
};
export type BackendMachineOp = keyof typeof BACKEND_MACHINE_OPS;

/**
 * Durable request to a machine. `pending` until put on the worker's connection (`delivered`), `accepted` once the worker stored
 * its receipt, then `completed` or `failed`. `expired`: never delivered before `expiresAt`. A worker that restarted while a
 * request ran reports it `failed`, it never runs it again.
 */
export interface BackendMachineRequest {
    /** The requester's idempotency key: the same key with the same content returns the same request. */
    id: string;
    machineId: BackendMachineId;
    requesterUserId: BackendUserId;
    op: BackendMachineOp;
    payload: unknown;
    spaceId: BackendSpaceId | null;
    chatId: string | null;
    runId: string | null;
    state: 'pending' | 'delivered' | 'accepted' | 'completed' | 'failed' | 'expired';
    result?: unknown;
    error?: string;
    createdAt: number;
    updatedAt: number;
    expiresAt: number;
}

/** The request as the worker receives it. `actor.owner` tells whether the requester owns the machine. */
export interface BackendRequestEnvelope {
    type: 'request';
    id: string;
    op: BackendMachineOp;
    payload: unknown;
    actor: { userId: BackendUserId; owner: boolean };
    scope: { backendId: BackendId; machineId: BackendMachineId; spaceId?: string; chatId?: string; runId?: string };
    expiresAt: number;
}
/** Worker → backend over `GET /v1/worker/connect` (WebSocket). */
export type BackendWorkerMessage =
    | { type: 'hello'; platform: BackendMachinePlatform; arch: string; capabilities: BackendMachineCapabilities }
    /** The worker stored the receipt (`accepted`) or refused the request (`rejected`). Repeated for a redelivered request. */
    | { type: 'ack'; id: string; state: 'accepted' | 'rejected'; reason?: string }
    /** Sent until the backend answers `result-ack`; the worker keeps it in its outbox until then. */
    | { type: 'result'; id: string; ok: true; result: unknown }
    | { type: 'result'; id: string; ok: false; error: string };
/** Backend → worker. */
export type BackendServerMessage =
    | { type: 'welcome'; backendId: BackendId; machineId: BackendMachineId }
    | BackendRequestEnvelope
    | { type: 'result-ack'; id: string };

/** Who wrote a task row: a member through a client, or an agent run on a granted machine. */
export type BackendActor =
    | { kind: 'user'; userId: BackendUserId }
    | { kind: 'agent'; machineId: BackendMachineId; ownerUserId: BackendUserId; chatId?: string; runId?: string };
export type BackendTaskStatusCategory = 'backlog' | 'todo' | 'active' | 'review' | 'done' | 'canceled';
export interface BackendTaskStatus {
    id: string;
    name: string;
    category: BackendTaskStatusCategory;
}
export interface BackendTaskLabel {
    id: string;
    name: string;
    color: string;
}
/** A path relative to a logical Space folder; workers map the folder to a checkout. */
export interface BackendTaskReference {
    folderId: BackendFolderId;
    path: string;
}
/** A machine-qualified place where the task's work lives. */
export interface BackendTaskLocation extends BackendExecutionRef {
    id: string;
    taskId: string;
    path: string;
    prUrl?: string;
}
/**
 * Durable intent to execute a task on one machine. `pending` until the worker accepts it; `failed` keeps the reason. One live
 * (`pending` or `accepted`) claim per task, enforced by the database.
 */
export interface BackendTaskClaim extends BackendExecutionRef {
    id: string;
    taskId: string;
    state: 'pending' | 'accepted' | 'failed' | 'released';
    reason?: string;
    actor: BackendActor;
    createdAt: number;
    updatedAt: number;
}
export interface BackendTask {
    id: string;
    backendId: BackendId;
    spaceId: BackendSpaceId;
    number: number;
    key: string;
    title: string;
    description: string;
    statusId: string;
    parentId: string | null;
    dependsOn: string[];
    labelIds: string[];
    references: BackendTaskReference[];
    /** A member of the Space's team, or null. */
    assigneeUserId: BackendUserId | null;
    createdBy: BackendActor;
    createdAt: number;
    updatedAt: number;
    closedAt: number | null;
    /** Increases on every change of the task; `expectedRevision` on update compares against it. */
    revision: number;
    claim: BackendTaskClaim | null;
    locations: BackendTaskLocation[];
}
export interface BackendTaskComment {
    id: string;
    taskId: string;
    author: BackendActor;
    body: string;
    createdAt: number;
}
export interface BackendTaskBoard {
    space: BackendSpace;
    prefix: string;
    /** Increases on every task write in the Space; a client re-reads when it changes. */
    revision: number;
    statuses: BackendTaskStatus[];
    labels: BackendTaskLabel[];
    tasks: BackendTask[];
}
export interface BackendTaskDetail {
    task: BackendTask;
    comments: BackendTaskComment[];
    children: string[];
    dependents: string[];
}
/**
 * Task fields. `status` is a status id, name or category. Tasks are named by id or key (`CLW-3`). `labels` are names and are
 * created in the Space when missing. `references` are `{ folderId, path }`.
 */
export interface BackendTaskInput {
    title?: string;
    description?: string;
    status?: string;
    parent?: string | null;
    dependsOn?: string[];
    labels?: string[];
    references?: BackendTaskReference[];
    assigneeUserId?: BackendUserId | null;
}
/**
 * Worker requests name the execution they act for in `x-clowdy-chat` and `x-clowdy-run` headers. Error bodies are
 * `{ error: 'unauthorized' | 'forbidden' | 'invalid' | 'not_found' | 'conflict', message? }`.
 */
export interface BackendTaskRoutes {
    'GET /v1/spaces': { response: BackendSpace[] };
    'GET /v1/spaces/:space/assignees': { response: BackendUser[] };
    'GET /v1/spaces/:space/revision': { response: { revision: number } };
    'GET /v1/spaces/:space/tasks': { response: BackendTaskBoard };
    'POST /v1/spaces/:space/tasks': { body: BackendTaskInput & { title: string }; response: BackendTask };
    'GET /v1/spaces/:space/tasks/:task': { response: BackendTaskDetail };
    'PATCH /v1/spaces/:space/tasks/:task': {
        body: BackendTaskInput & { expectedRevision?: number };
        response: BackendTask;
    };
    'POST /v1/spaces/:space/tasks/:task/comments': { body: { body: string }; response: BackendTaskComment };
    /** Worker only. Idempotent for the same execution; `conflict` while another execution holds a live claim. */
    'POST /v1/spaces/:space/tasks/:task/claims': { response: BackendTaskClaim };
    /** Worker of the claiming machine: pending → accepted | failed | released; accepted → failed | released. */
    'POST /v1/spaces/:space/claims/:claim': {
        body: { state: 'accepted' | 'failed' | 'released'; reason?: string };
        response: BackendTaskClaim;
    };
    /** Worker only: the machine and execution come from the credential and headers. */
    'POST /v1/spaces/:space/tasks/:task/locations': {
        body: { path: string; prUrl?: string };
        response: BackendTaskLocation;
    };
    'DELETE /v1/spaces/:space/tasks/:task/locations/:location': { response: { ok: true } };
}

/** All routes require Bearer auth and x-clowdy-backend-protocol: 1. */
export interface BackendRoutes {
    'GET /v1/identity': { response: BackendIdentity };
    'GET /v1/users': { query: { teamId?: BackendTeamId }; response: BackendUser[] };
    'POST /v1/users': { body: { name: string }; response: { user: BackendUser; credential: BackendCredential } };
    'GET /v1/teams': { response: BackendTeam[] };
    'POST /v1/teams': { body: { name: string }; response: BackendTeam };
    'GET /v1/memberships': { query: { teamId: BackendTeamId }; response: BackendMembership[] };
    'POST /v1/memberships': {
        body: BackendMembership | { teamId: BackendTeamId; userId: BackendUserId; role: null };
        response: { ok: true };
    };
    'POST /v1/spaces': { body: { teamId: BackendTeamId; name: string }; response: BackendSpace };
    'GET /v1/spaces/:id': { response: BackendSpace };
    /** Client: a pairing code for a machine of the caller. Admin: for the user named in `ownerUserId`. */
    'POST /v1/pairings': { body: { ownerUserId?: BackendUserId }; response: BackendPairing };
    /**
     * No bearer: the code is the credential. Redeems the code for a worker credential, returned once. The same `machineKey`
     * re-paired by its owner keeps the machine and rotates its credential; an active machine of another owner is a `conflict`.
     */
    'POST /v1/pair': {
        body: { code: string; machineKey: string; name: string; platform: BackendMachinePlatform; arch: string };
        response: { backendId: BackendId; machine: BackendMachine; credential: BackendCredential };
    };
    /** Machines the caller may use. */
    'GET /v1/machines': { response: BackendMachineView[] };
    'GET /v1/machines/:id': { response: BackendMachineView };
    /** Owner: rename, share with one of the owner's teams (`null`: personal), restrict to listed team members (`null`: all). */
    'PATCH /v1/machines/:id': {
        body: { name?: string; teamId?: BackendTeamId | null; allowedUserIds?: BackendUserId[] | null };
        response: BackendMachineView;
    };
    /** Owner or admin: unpair. The credential stops working, the connection closes, live claims and requests fail. */
    'DELETE /v1/machines/:id': { response: { ok: true } };
    /** Owner (a member of the Space's team) or admin: let the worker act in a Space for its owner, or stop it. */
    'POST /v1/machines/:id/spaces': { body: { spaceId: BackendSpaceId; granted: boolean }; response: { ok: true } };
    /** A user allowed on the machine; a request in a Space also needs the Space's team membership and the machine's grant. */
    'POST /v1/machines/:id/requests': {
        body: {
            requestId: string;
            op: BackendMachineOp;
            payload?: unknown;
            spaceId?: BackendSpaceId;
            chatId?: string;
            runId?: string;
            /** How long the request may wait for the machine; 1 s to 1 h, 5 min by default. */
            ttlMs?: number;
        };
        response: BackendMachineRequest;
    };
    /** The requester only. */
    'GET /v1/machines/:id/requests/:requestId': { response: BackendMachineRequest };
    /** Worker credential; upgrades to the WebSocket that carries `BackendWorkerMessage` and `BackendServerMessage`. */
    'GET /v1/worker/connect': { response: never };
}
