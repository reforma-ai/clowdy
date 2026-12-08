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

/** A machine registered with a backend; it acts for its owner in the Spaces it is granted. */
export interface BackendMachine {
    id: BackendMachineId;
    name: string;
    ownerUserId: BackendUserId;
}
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
    /** Admin: a worker credential for a machine owned by a user, returned once. */
    'POST /v1/machines': {
        body: { name: string; ownerUserId: BackendUserId };
        response: { machine: BackendMachine; credential: BackendCredential };
    };
    /** Admin: grant or revoke a machine's access to a Space. The owner must still be a member of the Space's team. */
    'POST /v1/machine-grants': {
        body: { machineId: BackendMachineId; spaceId: BackendSpaceId; granted: boolean };
        response: { ok: true };
    };
}
