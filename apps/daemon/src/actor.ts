import { AsyncLocalStorage } from 'node:async_hooks';

import { notFound, unauthorized } from './errors';

import type { Database } from 'bun:sqlite';
import type { AutomationCaller, MessageAuthor } from '@clowdy/protocol';

/** Backend + user identity of a non-owner chat creator. Machine-owner chats use `undefined` (`NULL, NULL`). */
export interface ChatOwner {
    readonly backendId: string;
    readonly userId: string;
    /**
     * The Space the Automations account made the chat for. The account works in every Space of an Organization, so its chats are told apart by this one too: a project
     * that passes to another Space takes no access to them along. Absent for a person, and on chats of the account that never said their Space, which nobody opens.
     */
    readonly spaceId?: string;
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
    /** `ChatOwner.spaceId` of the chats it makes and opens. */
    readonly spaceId?: string;
    readonly visibleProjectIds?: ReadonlySet<string>;
    /** Sees the chats it may open and nothing else of the device: no settings, and no events that are not of such a chat. */
    readonly chatsOnly?: true;
    /**
     * Set for a request on a connection that acts as the Automations account, or as the only member of a Personal organization: several callers then share
     * one identity, so this says which of them it is.
     */
    readonly automation?: {
        readonly caller: AutomationCaller;
        /** The one Space the connection reaches. */
        readonly spaceId: string;
        /** The person, for a `member`. */
        readonly person?: MessageAuthor;
    };
    /** Present for machine owners connecting through an enrolled worker. */
    readonly workerScope?: {
        readonly backendId: string;
        readonly machineId: string;
        readonly spaceIds: ReadonlySet<string>;
        readonly enrollmentId?: string;
    };
}

export const LOCAL_OWNER_ACTOR: ActorContext = { owner: true };

const whoseWork = new AsyncLocalStorage<{ owner: boolean; member?: ChatOwner; chatId?: string }>();

/**
 * Runs `work`, and what it starts, for the machine's owner or for somebody else (a member whose chat or request it is, `member` when it is known who). `chatId` is the chat an
 * agent works in.
 */
export function actingFor<T>(owner: boolean, work: () => T, member?: ChatOwner, chatId?: string): T {
    return whoseWork.run({ owner, ...(!owner && member && { member }), ...(chatId && { chatId }) }, work);
}

/** Whether what runs now is known to be the owner's. False for work nobody asked for, so what only the owner may use stays out of it. */
export const isOwnersWork = (): boolean => whoseWork.getStore()?.owner === true;

/** Whether what runs now is known to be for somebody other than the owner, also when it is not known for whom. */
export const isSomeoneElsesWork = (): boolean => whoseWork.getStore()?.owner === false;

/** The member what runs now is for. Nothing for the owner's work and for work nobody asked for. */
export const actingMember = (): ChatOwner | undefined => whoseWork.getStore()?.member;

/** The chat of the agent what runs now is for. Nothing when no agent asked for it. */
export const actingChat = (): string | undefined => whoseWork.getStore()?.chatId;

/** Whether a chat is one of the Automations account of an Organization. Only its chats name their Space. */
export const isAutomationAccount = (owner: ChatOwner | undefined): owner is ChatOwner & { spaceId: string } =>
    owner?.spaceId !== undefined;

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

/** Whoever owns a chat, at work in one project: what an agent of the chat may see and do. */
export function actorOfOwner(owner: ChatOwner | undefined, projectId: string): ActorContext {
    if (!owner) return LOCAL_OWNER_ACTOR;
    const member = memberActor(owner.backendId, owner.userId, new Set([projectId]));

    return owner.spaceId === undefined ? member : { ...member, spaceId: owner.spaceId };
}

/** Stable key isolating per-actor daemon state (command idempotency cache, terminals, servers). */
export function actorKey(actor: ActorContext = LOCAL_OWNER_ACTOR): string {
    if (actor.owner) return 'owner';
    if (!actor.backendId || !actor.userId) return 'anonymous';

    return `${actor.backendId}\0${actor.userId}`;
}

/** Whose request IDs a command belongs to. Callers who share one identity have IDs of their own, so nobody is answered with the result of another. */
export function commandKey(actor: ActorContext = LOCAL_OWNER_ACTOR): string {
    const { automation } = actor;
    if (!automation) return actorKey(actor);

    return [
        actorKey(actor),
        automation.caller,
        automation.spaceId,
        ...(automation.person ? [automation.person.userId] : []),
    ].join('\0');
}

/** The owner of what is stored under an `actorKey`, as `actorChatOwner` says it for the actor itself. */
export function chatOwnerOfActorKey(key: string): ChatOwner | undefined {
    const [backendId, userId] = key.split('\0');
    return backendId && userId ? { backendId, userId } : undefined;
}

export function actorChatOwner(actor: ActorContext = LOCAL_OWNER_ACTOR): ChatOwner | undefined {
    if (actor.owner || !actor.backendId || !actor.userId) return undefined;

    return {
        backendId: actor.backendId,
        userId: actor.userId,
        ...(actor.spaceId !== undefined && { spaceId: actor.spaceId }),
    };
}

export function sameChatOwner(a?: ChatOwner, b?: ChatOwner): boolean {
    if (!a && !b) return true;
    if (!a || !b) return false;

    return a.backendId === b.backendId && a.userId === b.userId && a.spaceId === b.spaceId;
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
): { sql: string; params: (string | null)[] } {
    if (actor.owner) {
        return { sql: `(${alias}.owner_backend_id IS NULL AND ${alias}.owner_user_id IS NULL)`, params: [] };
    }

    if (actor.backendId && actor.userId) {
        return {
            sql: `(${alias}.owner_backend_id = ? AND ${alias}.owner_user_id = ? AND ${alias}.owner_space_id IS ?)`,
            params: [actor.backendId, actor.userId, actor.spaceId ?? null],
        };
    }

    return { sql: '0', params: [] };
}

/** The columns that say whose a chat, or what belongs to one, is. */
export interface OwnerRow {
    owner_backend_id: string | null;
    owner_user_id: string | null;
    owner_space_id: string | null;
}

export function toChatOwner(row: OwnerRow | null): ChatOwner | undefined {
    if (!row || row.owner_backend_id === null || row.owner_user_id === null) return undefined;

    return {
        backendId: row.owner_backend_id,
        userId: row.owner_user_id,
        ...(row.owner_space_id !== null && { spaceId: row.owner_space_id }),
    };
}

export function getChatOwner(db: Database, chatId: string): ChatOwner | undefined {
    const row = db
        .query('SELECT owner_backend_id, owner_user_id, owner_space_id FROM chats WHERE id = ?')
        .get(chatId) as OwnerRow | null;

    return toChatOwner(row);
}

export function getRunOwner(db: Database, runId: string): ChatOwner | undefined {
    const row = db
        .query(`
        SELECT c.owner_backend_id, c.owner_user_id, c.owner_space_id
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
        SELECT c.owner_backend_id, c.owner_user_id, c.owner_space_id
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
            'SELECT owner_backend_id, owner_user_id, owner_space_id FROM chats WHERE workspace_id = ? ORDER BY created_at, id LIMIT 1'
        )
        .get(workspaceId) as OwnerRow | null;
    if (chatRow) return toChatOwner(chatRow);

    const row = db
        .query('SELECT owner_backend_id, owner_user_id, owner_space_id FROM workspaces WHERE id = ?')
        .get(workspaceId) as OwnerRow | null;

    return toChatOwner(row);
}

export function isWorkspaceVisible(
    db: Database,
    workspaceId: string,
    actor: ActorContext = LOCAL_OWNER_ACTOR
): boolean {
    const chatRows = db
        .query('SELECT owner_backend_id, owner_user_id, owner_space_id FROM chats WHERE workspace_id = ?')
        .all(workspaceId) as OwnerRow[];

    if (chatRows.length > 0) {
        return chatRows.every(row => isOwnerVisible(toChatOwner(row), actor));
    }

    const row = db
        .query('SELECT owner_backend_id, owner_user_id, owner_space_id FROM workspaces WHERE id = ?')
        .get(workspaceId) as OwnerRow | null;

    return row !== null && isOwnerVisible(toChatOwner(row), actor);
}

/**
 * Revocable server-side authority for one hosted agent execution or retained session.
 * Credentials and client trust proofs remain private to the backend; the worker holds only an opaque
 * grant handle, backend-derived opaque `clientId`, push revocation signal, and live backend check.
 */
export interface CloudExecutionGrant {
    readonly grantId: string;
    readonly backendId: string;
    readonly machineId: string;
    readonly userId: string;
    readonly clientId: string;
    readonly enrollmentId: string;
    readonly projectId: string;
    readonly spaceId: string;
    readonly expiresAt: number;
    /** Aborts immediately on push revocation, peer close/replacement, enrollment/link loss, expiry, or release. */
    readonly signal: AbortSignal;
    /** Synchronous local validation of grant liveness, expiry, enrollment generation, and project Space link. */
    assertCurrent(): void;
    /** Unconditional live backend validation plus local checks; aborts this grant fail-closed on denial. */
    verify(signal?: AbortSignal): Promise<void>;
    /** Registers a loss callback (invoked immediately if already lost); returns an unsubscribe function. */
    subscribe(onLoss: () => void): () => void;
    /** Releases the grant locally and notifies the backend to delete it. */
    release(): void;
}

/** Server-private proof, registered only at the authenticated worker boundary; fields alone confer no authority. */
export interface AuthenticatedWorkerAuthority {
    readonly backendId: string;
    readonly machineId: string;
    readonly userId: string;
    readonly enrollmentId: string;
    /** Backend-derived opaque originating client identity (`cli_<32-hex>`), present when negotiated. */
    readonly clientId?: string;
    assertCurrent(projectId: string): void;
    subscribe(projectId: string, onLoss: () => void): () => void;
    /**
     * Acquires a revocable backend-owned execution grant bound to the originating authenticated client,
     * owner, backend, machine, Space of `projectId`, enrollment generation, and exact worker peer.
     * Must be invoked while the originating tunnel request is live; the returned lease outlives that
     * request and any viewer socket until released, expired, or revoked.
     */
    acquireExecutionGrant?(
        projectId: string,
        options?: { ttlMs?: number; signal?: AbortSignal }
    ): Promise<CloudExecutionGrant>;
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
