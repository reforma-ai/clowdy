import { notFound, unauthorized } from './errors';

import type { Database } from 'bun:sqlite';

/** Backend + user identity of a non-owner chat creator. Machine-owner chats use `undefined` (`NULL, NULL`). */
export interface ChatOwner {
    readonly backendId: string;
    readonly userId: string;
}

/**
 * Caller identity entering daemon commands, snapshots, streams, terminals, and servers.
 * Local app and internal callers run as `LOCAL_OWNER_ACTOR`; tunnelled non-owner callers bind a backend user
 * and the projects linked to an authorized space in that backend.
 */
export interface ActorContext {
    readonly owner: boolean;
    readonly backendId?: string;
    readonly userId?: string;
    readonly visibleProjectIds?: ReadonlySet<string>;
    /** Present for machine owners connecting through an enrolled worker. */
    readonly workerScope?: {
        readonly backendId: string;
        readonly machineId: string;
        readonly spaceIds: ReadonlySet<string>;
        readonly enrollmentId?: string;
    };
}

export const LOCAL_OWNER_ACTOR: ActorContext = { owner: true };

export function requestActor(context: { actorOf?(request: Request): ActorContext }, request: Request): ActorContext {
    return context.actorOf?.(request) ?? LOCAL_OWNER_ACTOR;
}

export function memberActor(
    backendId: string,
    userId: string,
    visibleProjectIds: ReadonlySet<string> = new Set()
): ActorContext {
    return { owner: false, backendId, userId, visibleProjectIds };
}

/** Stable key isolating per-actor daemon state (command idempotency cache, terminals, servers). */
export function actorKey(actor: ActorContext = LOCAL_OWNER_ACTOR): string {
    if (actor.owner) return 'owner';
    if (!actor.backendId || !actor.userId) return 'anonymous';

    return `${actor.backendId}\0${actor.userId}`;
}

export function actorChatOwner(actor: ActorContext = LOCAL_OWNER_ACTOR): ChatOwner | undefined {
    if (actor.owner || !actor.backendId || !actor.userId) return undefined;

    return { backendId: actor.backendId, userId: actor.userId };
}

export function sameChatOwner(a?: ChatOwner, b?: ChatOwner): boolean {
    if (!a && !b) return true;
    if (!a || !b) return false;

    return a.backendId === b.backendId && a.userId === b.userId;
}

export function isOwnerVisible(owner: ChatOwner | undefined, actor: ActorContext = LOCAL_OWNER_ACTOR): boolean {
    return sameChatOwner(owner, actorChatOwner(actor));
}

export function canAccessProject(actor: ActorContext = LOCAL_OWNER_ACTOR, projectId: string): boolean {
    if (actor.owner) return true;

    return Boolean(actor.visibleProjectIds?.has(projectId));
}

export function assertProjectAccess(actor: ActorContext = LOCAL_OWNER_ACTOR, projectId: string): void {
    if (!canAccessProject(actor, projectId)) {
        throw notFound('Project', projectId);
    }
}

export function assertMachineOwner(actor: ActorContext = LOCAL_OWNER_ACTOR, message: string): void {
    if (!actor.owner) {
        throw unauthorized(message);
    }
}

export function sqlChatOwnerCondition(
    actor: ActorContext = LOCAL_OWNER_ACTOR,
    alias = 'chats'
): { sql: string; params: string[] } {
    if (actor.owner) {
        return { sql: `(${alias}.owner_backend_id IS NULL AND ${alias}.owner_user_id IS NULL)`, params: [] };
    }

    if (actor.backendId && actor.userId) {
        return {
            sql: `(${alias}.owner_backend_id = ? AND ${alias}.owner_user_id = ?)`,
            params: [actor.backendId, actor.userId],
        };
    }

    return { sql: '0', params: [] };
}

interface OwnerRow {
    owner_backend_id: string | null;
    owner_user_id: string | null;
}

function toChatOwner(row: OwnerRow | null): ChatOwner | undefined {
    if (!row || row.owner_backend_id === null || row.owner_user_id === null) return undefined;

    return { backendId: row.owner_backend_id, userId: row.owner_user_id };
}

export function getChatOwner(db: Database, chatId: string): ChatOwner | undefined {
    const row = db
        .query('SELECT owner_backend_id, owner_user_id FROM chats WHERE id = ?')
        .get(chatId) as OwnerRow | null;

    return toChatOwner(row);
}

export function getRunOwner(db: Database, runId: string): ChatOwner | undefined {
    const row = db
        .query(`
        SELECT c.owner_backend_id, c.owner_user_id
        FROM runs r
        LEFT JOIN runs root ON root.id = r.root_run_id
        JOIN chats c ON c.id = COALESCE(r.chat_id, root.chat_id)
        WHERE r.id = ?
    `)
        .get(runId) as OwnerRow | null;

    return toChatOwner(row);
}

export function getWorkflowRunOwner(db: Database, workflowRunId: string): ChatOwner | undefined {
    const row = db
        .query(`
        SELECT c.owner_backend_id, c.owner_user_id
        FROM workflow_runs w
        JOIN chats c ON c.id = w.origin_chat_id
        WHERE w.id = ?
    `)
        .get(workflowRunId) as OwnerRow | null;

    return toChatOwner(row);
}

export function getWorkspaceOwner(db: Database, workspaceId: string): ChatOwner | undefined {
    const chatRow = db
        .query(
            'SELECT owner_backend_id, owner_user_id FROM chats WHERE workspace_id = ? ORDER BY created_at, id LIMIT 1'
        )
        .get(workspaceId) as OwnerRow | null;
    if (chatRow) return toChatOwner(chatRow);

    const row = db
        .query('SELECT owner_backend_id, owner_user_id FROM workspaces WHERE id = ?')
        .get(workspaceId) as OwnerRow | null;

    return toChatOwner(row);
}

export function isWorkspaceVisible(
    db: Database,
    workspaceId: string,
    actor: ActorContext = LOCAL_OWNER_ACTOR
): boolean {
    const chatRows = db
        .query('SELECT owner_backend_id, owner_user_id FROM chats WHERE workspace_id = ?')
        .all(workspaceId) as OwnerRow[];

    if (chatRows.length > 0) {
        return chatRows.every(row => isOwnerVisible(toChatOwner(row), actor));
    }

    const row = db
        .query('SELECT owner_backend_id, owner_user_id FROM workspaces WHERE id = ?')
        .get(workspaceId) as OwnerRow | null;

    return row !== null && isOwnerVisible(toChatOwner(row), actor);
}

/** Server-private proof, registered only at the authenticated worker boundary; fields alone confer no authority. */
export interface AuthenticatedWorkerAuthority {
    readonly backendId: string;
    readonly machineId: string;
    readonly userId: string;
    readonly enrollmentId: string;
    assertCurrent(projectId: string): void;
    subscribe(projectId: string, onLoss: () => void): () => void;
}
const workerAuthorities = new WeakMap<ActorContext, AuthenticatedWorkerAuthority>();
export function registerAuthenticatedWorkerAuthority(
    actor: ActorContext,
    authority: AuthenticatedWorkerAuthority
): void {
    workerAuthorities.set(actor, authority);
}
export function authenticatedWorkerAuthority(actor: ActorContext): AuthenticatedWorkerAuthority | undefined {
    return workerAuthorities.get(actor);
}
