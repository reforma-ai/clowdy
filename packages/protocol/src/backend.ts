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
}
