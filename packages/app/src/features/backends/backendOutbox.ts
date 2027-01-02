import * as m from '@clowdy/i18n/messages';
import { makeAutoObservable, observable, observableRef, reaction, runInAction } from 'mobx';

import { type BackendAccount, BackendCache, OUTBOX_PART } from './backendCache';
import { BackendRequestError, type Backends } from './backendsStore';
import { isConnected } from './backendsView';
import { settleBoard, type TaskEffect } from './taskProjection';

import type { BackendTask, BackendTaskBoard } from '@clowdy/protocol';

export const CHANGED_MEANWHILE = 'This task changed meanwhile, so the change was not saved';

export type OutboxKind =
    | 'task.create'
    | 'task.update'
    | 'task.archive'
    | 'task.archiveBatch'
    | 'task.unarchive'
    | 'task.delete'
    | 'comment.add'
    | 'comment.edit'
    | 'comment.delete'
    | 'label.create'
    | 'label.update'
    | 'label.delete';

/** A change the person made to the tasks of a Space that its backend has not answered yet. Plain data: it is saved as it is. */
export interface OutboxOp {
    /** Its idempotency key: sent again after a lost answer, the backend does it once. */
    id: string;
    spaceId: string;
    kind: OutboxKind;
    method: 'POST' | 'PATCH' | 'DELETE';
    /** The segments of the path under the Space. */
    path: string[];
    body?: Record<string, unknown>;
    effect: TaskEffect;
    /** The task the change is about. */
    taskId?: string;
    /** The id the window gave to what the change makes, until the backend gives its own. */
    provisionalId?: string;
    /** The revision of the task the person changed; without it the update is not compared. */
    expectedRevision?: number;
    /** What a failure calls it. */
    subject: string;
    /** The words the person wrote, which a failure offers back. */
    text?: string;
    /** The window that sends it, while several share one storage. */
    owner?: string;
}

export interface OutboxFailure {
    op: OutboxOp;
    message: string;
    status: number;
    /** The later changes that could not be made without this one. */
    dropped: OutboxOp[];
}

export interface OutboxListener {
    /** The changes of the Space moved: what shows them applies them again. */
    changed: () => void;
    committed: (op: OutboxOp, reply: unknown) => void;
    failed: (failure: OutboxFailure) => void;
    /** The board was read to follow the revisions of the changes still waiting. */
    boardRead: (board: BackendTaskBoard) => void;
}

const PROVISIONAL_PREFIX = 'tmp_';
const FIRST_RETRY_MS = 1000;
const LAST_RETRY_MS = 30_000;
/** A backend that breaks on the same change every time is not asked for ever: other failures mean it is away, and those are waited out. */
const MAX_SERVER_ERRORS = 10;
const OWNER = crypto.randomUUID();
const OWNER_LOCK_PREFIX = 'clowdy-outbox:';

/** The real ids of what this window made, by the ids it gave first: whatever still holds one of those (an undo, the history) is understood. */
const realIds = observable.map<string, string>({}, { deep: false });
const provisionalByRealId = new Map<string, string>();
const renameListeners = new Set<(provisionalId: string, id: string) => void>();
const failureListeners = new Set<(failure: OutboxFailure) => void>();

export const newProvisionalId = (): string => `${PROVISIONAL_PREFIX}${crypto.randomUUID()}`;

export const isProvisionalId = (id: string): boolean => id.startsWith(PROVISIONAL_PREFIX);

/** The backend's id for one this window gave, once it is known; any other id as it is. */
export const resolveId = (id: string): string => realIds.get(id) ?? id;

/** A stable React key for a task across provisional-to-server ID reconciliation. */
export const stableTaskKey = (id: string): string => provisionalByRealId.get(id) ?? id;

const PROVISIONAL_IDS = new RegExp(`${PROVISIONAL_PREFIX}[0-9a-f-]{36}`, 'g');

/** The value with every id this window gave replaced by the backend's, where it is known. */
export function resolveIds<T>(value: T): T {
    const text = JSON.stringify(value);

    return text.includes(PROVISIONAL_PREFIX) ? (JSON.parse(text.replace(PROVISIONAL_IDS, resolveId)) as T) : value;
}

/** Tells when something this window made got its id from the backend. */
export function onProvisionalRenamed(listener: (provisionalId: string, id: string) => void): () => void {
    renameListeners.add(listener);

    return () => renameListeners.delete(listener);
}

/** Tells of every change a backend refused for good. */
export function onOutboxFailure(listener: (failure: OutboxFailure) => void): () => void {
    failureListeners.add(listener);

    return () => failureListeners.delete(listener);
}

/** The backend is away or busy, and may take the same request later. */
export const isTransientFailure = (error: unknown): boolean =>
    !(error instanceof BackendRequestError) ||
    error.status === 0 ||
    error.status === 408 ||
    error.status === 425 ||
    error.status === 429 ||
    error.status >= 500;

const isMissingBatchArchiveRoute = (error: BackendRequestError): boolean =>
    error.status === 405 || (error.status === 404 && !/^Task .+ not found$/i.test(error.message));

const rename = <T>(value: T, from: string, to: string): T =>
    JSON.parse(JSON.stringify(value).replaceAll(from, to)) as T;

const mentions = (op: OutboxOp, id: string): boolean => JSON.stringify(op).includes(id);

let ownerLock: Promise<unknown> | undefined;

/** Holds a lock for as long as the window lives, so another tab on the same storage leaves its changes to it. */
function holdOwnerLock(): void {
    if (ownerLock || typeof window === 'undefined' || !globalThis.navigator?.locks) return;

    ownerLock = navigator.locks
        .request(OWNER_LOCK_PREFIX + OWNER, () => new Promise(() => undefined))
        .catch(() => undefined);
}

async function liveOwners(): Promise<Set<string>> {
    try {
        const { held } = (await globalThis.navigator?.locks?.query()) ?? {};

        return new Set(held?.map(lock => lock.name?.slice(OWNER_LOCK_PREFIX.length) ?? ''));
    } catch {
        return new Set();
    }
}

/** Says who to add and take off and nothing else, so it goes through whatever others changed in the task. */
const isAssigneesOnly = ({ kind, body }: OutboxOp): boolean =>
    kind === 'task.update' &&
    Object.keys(body ?? {}).length > 0 &&
    Object.keys(body ?? {}).every(key => key === 'addAssignees' || key === 'removeAssignees');

/**
 * The changes of one account on one backend that wait to be sent. A change is taken in at once and shows on the board at once (`TaskEffect`); it goes to the
 * backend in the order it was made within its Space while the account is connected, and waits, saved, while it is not. A change refused for good leaves with
 * the ones that need it, and is told to `onOutboxFailure`.
 */
export class BackendOutbox {
    ops: readonly OutboxOp[] = [];
    /** The changes saved before are in. */
    ready = false;
    readonly loaded: Promise<void>;
    readonly #listeners = new Map<string, Set<OutboxListener>>();
    readonly #sending = new Set<string>();
    readonly #retries = new Map<string, { attempts: number; timer?: ReturnType<typeof setTimeout> }>();
    /** The Spaces whose tasks a sent change moved beside its own: the revisions of the changes behind it are read again first. */
    readonly #moved = new Set<string>();
    readonly #waiters = new Map<string, Set<{ resolve: (id: string) => void; reject: (error: Error) => void }>>();
    /** Every change this window has held: a saved one that is not here belongs to another window. */
    readonly #known = new Set<string>();
    #unsaved = false;
    #saving: Promise<void> | undefined;

    constructor(
        readonly account: BackendAccount,
        private readonly backends: Backends,
        private readonly cache: BackendCache
    ) {
        makeAutoObservable<BackendOutbox, 'backends' | 'cache'>(this, {
            account: false,
            backends: false,
            cache: false,
            loaded: false,
            ops: observableRef,
        });
        this.loaded = this.#load();
        reaction(
            () => this.ready && this.isOnline,
            online => {
                if (online) this.flush();
            }
        );
    }

    get #connection() {
        return this.backends.connections.find(
            connection => connection.backendId === this.account.backendId && connection.user?.id === this.account.userId
        );
    }

    get isOnline(): boolean {
        const connection = this.#connection;

        return connection !== undefined && isConnected(connection);
    }

    opsOf(spaceId: string): OutboxOp[] {
        return this.ops.filter(op => op.spaceId === spaceId);
    }

    subscribe(spaceId: string, listener: OutboxListener): () => void {
        const listeners = this.#listeners.get(spaceId) ?? new Set();

        listeners.add(listener);
        this.#listeners.set(spaceId, listeners);

        return () => {
            listeners.delete(listener);
        };
    }

    enqueue(ops: OutboxOp[]): void {
        this.ops = [...this.ops, ...ops.map(op => ({ ...op, owner: OWNER }))];

        for (const op of ops) this.#known.add(op.id);

        this.#save();

        for (const spaceId of new Set(ops.map(op => op.spaceId))) {
            this.#tell(spaceId, listener => listener.changed());
            void this.#send(spaceId);
        }
    }

    /** Sends what waits now, without the pause a failure put before the next try. */
    flush(): void {
        for (const retry of this.#retries.values()) clearTimeout(retry.timer);

        this.#retries.clear();

        for (const spaceId of new Set(this.ops.map(op => op.spaceId))) void this.#send(spaceId);
    }

    /** The backend's id of something this window made, once it is there. Rejects when the backend is away or refuses to make it. */
    settled(provisionalId: string): Promise<string> {
        const id = resolveId(provisionalId);

        if (id !== provisionalId || !isProvisionalId(id)) return Promise.resolve(id);

        if (!this.isOnline || !this.ops.some(op => op.provisionalId === id))
            return Promise.reject(new BackendRequestError(m.desktop_connections_waits_for_sync(), 0));

        return new Promise((resolve, reject) => {
            const waiters = this.#waiters.get(id) ?? new Set();

            waiters.add({ resolve, reject });
            this.#waiters.set(id, waiters);
        });
    }

    async #load(): Promise<void> {
        holdOwnerLock();

        const [saved, live] = await Promise.all([this.cache.read<OutboxOp[]>(this.account, OUTBOX_PART), liveOwners()]);
        const adopted = (Array.isArray(saved) ? saved : [])
            .filter(op => !this.#known.has(op.id) && !(op.owner && op.owner !== OWNER && live.has(op.owner)))
            .map(op => ({ ...op, owner: OWNER }));

        runInAction(() => {
            for (const op of adopted) this.#known.add(op.id);

            // What was made while the saved ones were read comes after them.
            this.ops = [...adopted, ...this.ops];
            this.ready = true;

            if (adopted.length > 0) {
                this.#save();
                for (const spaceId of new Set(adopted.map(op => op.spaceId)))
                    this.#tell(spaceId, listener => listener.changed());
            }
        });
        this.flush();
    }

    #tell(spaceId: string, say: (listener: OutboxListener) => void): void {
        this.#listeners.get(spaceId)?.forEach(say);
    }

    #save(): void {
        this.#unsaved = true;
        this.#saving ??= this.#write().finally(() => {
            this.#saving = undefined;
        });
    }

    async #write(): Promise<void> {
        await Promise.resolve();
        // Before the saved ones are read there is nothing to write over them.
        if (!this.ready) await this.loaded;

        while (this.#unsaved) {
            this.#unsaved = false;

            const saved = await this.cache.read<OutboxOp[]>(this.account, OUTBOX_PART);
            const others = (Array.isArray(saved) ? saved : []).filter(op => !this.#known.has(op.id));

            try {
                await this.cache.write(this.account, OUTBOX_PART, [...others, ...this.ops]);
            } catch (error) {
                // The changes are still sent while the window lives.
                console.warn('Could not save the changes that wait to be sent', error);
            }
        }
    }

    async #send(spaceId: string): Promise<void> {
        if (!this.ready || this.#sending.has(spaceId) || this.#retries.get(spaceId)?.timer) return;

        this.#sending.add(spaceId);

        try {
            for (;;) {
                const op = this.ops.find(candidate => candidate.spaceId === spaceId);
                const connection = this.#connection;

                if (!op || !connection || !isConnected(connection)) return;

                const base = `/v1/spaces/${encodeURIComponent(spaceId)}`;

                if (this.#moved.has(spaceId)) {
                    try {
                        const board = await this.backends.request<BackendTaskBoard>(
                            connection.id,
                            'GET',
                            `${base}/tasks`
                        );

                        runInAction(() => this.#followRevisions(spaceId, board));
                    } catch (error) {
                        if (isTransientFailure(error)) return this.#retryLater(spaceId);
                    }
                    this.#moved.delete(spaceId);
                    continue;
                }

                try {
                    const reply = await this.backends.request(
                        connection.id,
                        op.method,
                        `${base}/${op.path.map(encodeURIComponent).join('/')}`,
                        op.method === 'DELETE'
                            ? undefined
                            : {
                                  ...op.body,
                                  ...(op.expectedRevision !== undefined && { expectedRevision: op.expectedRevision }),
                                  idempotencyKey: op.id,
                              }
                    );

                    this.#retries.delete(spaceId);
                    runInAction(() => this.#commit(op, reply));
                } catch (error) {
                    const isOver = runInAction(() => this.#refused(op, error));

                    if (!isOver) return;
                }
            }
        } finally {
            this.#sending.delete(spaceId);
        }
    }

    #retryLater(spaceId: string): void {
        const attempts = (this.#retries.get(spaceId)?.attempts ?? 0) + 1;

        this.#retries.set(spaceId, {
            attempts,
            timer: setTimeout(
                () => {
                    this.#retries.set(spaceId, { attempts });
                    void this.#send(spaceId);
                },
                Math.min(FIRST_RETRY_MS * 2 ** (attempts - 1), LAST_RETRY_MS)
            ),
        });
    }

    /** Whether the change is over with, so the next one may go. */
    #refused(op: OutboxOp, error: unknown): boolean {
        const status = error instanceof BackendRequestError ? error.status : 0;
        const attempts = this.#retries.get(op.spaceId)?.attempts ?? 0;

        // A refused credential is not a refused change: it waits for the person to sign in again.
        if (status === 401 || (isTransientFailure(error) && !(status === 500 && attempts >= MAX_SERVER_ERRORS))) {
            this.#retryLater(op.spaceId);

            return false;
        }

        this.#retries.delete(op.spaceId);

        // Gone already: an earlier try got through, or someone else deleted it.
        if (op.method === 'DELETE' && status === 404) {
            this.#commit(op, {});

            return true;
        }

        if (op.kind === 'task.archiveBatch' && isMissingBatchArchiveRoute(error as BackendRequestError)) {
            this.#splitArchive(op);

            return true;
        }

        this.#fail(op, error as BackendRequestError);

        return true;
    }

    /** An older backend archives one task at a time. */
    #splitArchive(op: OutboxOp): void {
        const { taskIds, cancel } = op.body as { taskIds: string[]; cancel?: boolean };
        const archivedAt = op.effect.type === 'task.archive' ? op.effect.archivedAt : Date.now();
        const single = taskIds.map(
            (taskId): OutboxOp => ({
                id: crypto.randomUUID(),
                spaceId: op.spaceId,
                kind: 'task.archive',
                method: 'POST',
                path: ['tasks', taskId, 'archive'],
                body: cancel ? { cancel } : {},
                effect: { type: 'task.archive', taskIds: [taskId], archivedAt },
                taskId,
                subject: op.subject,
                owner: OWNER,
            })
        );

        for (const { id } of single) this.#known.add(id);

        this.ops = this.ops.flatMap(held => (held.id === op.id ? single : [held]));
        this.#save();
    }

    #commit(op: OutboxOp, reply: unknown): void {
        const answer = (reply && typeof reply === 'object' ? reply : {}) as { id?: string; task?: BackendTask };
        const { provisionalId, spaceId } = op;
        let ops = this.ops.filter(held => held.id !== op.id);

        if (provisionalId && answer.id) {
            ops = rename(ops, provisionalId, answer.id);
            realIds.set(provisionalId, answer.id);
            provisionalByRealId.set(answer.id, provisionalId);
        }

        const task = op.kind === 'task.create' || op.kind === 'task.update' ? (reply as BackendTask) : answer.task;

        // The person made the later changes over this one, so they follow the revision it gave the task.
        if (task?.revision !== undefined)
            ops = ops.map(held =>
                held.kind === 'task.update' &&
                held.taskId === task.id &&
                !isAssigneesOnly(held) &&
                // A change of the assignees goes through over the changes of others, which the later ones were not made over.
                (!isAssigneesOnly(op) || held.expectedRevision === task.revision - 1)
                    ? { ...held, expectedRevision: task.revision }
                    : held
            );

        this.ops = ops;

        if (
            (op.kind === 'label.delete' || op.kind === 'task.delete') &&
            ops.some(held => held.spaceId === spaceId && held.expectedRevision !== undefined)
        )
            this.#moved.add(spaceId);

        this.#save();

        if (this.#listeners.get(spaceId)?.size) this.#tell(spaceId, listener => listener.committed(op, reply));
        else void this.#settleSaved(op, reply);

        if (provisionalId && answer.id) {
            const { id } = answer;

            this.#waiters.get(provisionalId)?.forEach(({ resolve }) => resolve(id));
            this.#waiters.delete(provisionalId);
            renameListeners.forEach(listener => listener(provisionalId, id));
        }

        this.#tell(spaceId, listener => listener.changed());
    }

    #fail(op: OutboxOp, error: BackendRequestError): void {
        const { provisionalId, spaceId } = op;
        const later = this.ops.filter(held => held.id !== op.id && held.spaceId === spaceId);
        const dropped = later.filter(
            held =>
                (op.kind !== 'label.create' && provisionalId !== undefined && mentions(held, provisionalId)) ||
                (error.status === 409 &&
                    op.kind === 'task.update' &&
                    held.kind === 'task.update' &&
                    !isAssigneesOnly(held) &&
                    held.taskId === op.taskId)
        );
        const gone = new Set([op.id, ...dropped.map(held => held.id)]);
        let ops = this.ops.filter(held => !gone.has(held.id));

        // A task keeps its other labels when one of them could not be made.
        if (op.kind === 'label.create')
            ops = ops.flatMap(held => {
                if (!provisionalId) return [held];
                if (held.path.includes(provisionalId)) return [];
                const labels = held.body?.labels as string[] | undefined;
                return labels?.includes(op.subject)
                    ? [{ ...held, body: { ...held.body, labels: labels.filter(name => name !== op.subject) } }]
                    : [held];
            });

        // The label keeps its name, so the changes made after say the old one.
        const newName = op.kind === 'label.update' ? op.body?.name : undefined;

        if (newName !== undefined)
            ops = ops.map(held => {
                const labels = held.body?.labels as string[] | undefined;

                return labels?.includes(newName as string)
                    ? { ...held, body: { ...held.body, labels: labels.map(n => (n === newName ? op.subject : n)) } }
                    : held;
            });

        this.ops = ops;
        this.#save();

        const failure: OutboxFailure = {
            op,
            status: error.status,
            message:
                error.status === 409 && op.kind === 'task.update' ? m.desktop_task_changed_meanwhile() : error.message,
            dropped,
        };

        const remaining = new Set(ops.map(held => held.id));
        for (const failedOp of [op, ...dropped, ...later.filter(held => !remaining.has(held.id))]) {
            if (!failedOp.provisionalId) continue;
            this.#waiters.get(failedOp.provisionalId)?.forEach(({ reject }) => reject(error));
            this.#waiters.delete(failedOp.provisionalId);
        }

        this.#tell(spaceId, listener => listener.failed(failure));
        this.#tell(spaceId, listener => listener.changed());
        failureListeners.forEach(listener => listener(failure));
    }

    /**
     * A deleted task or label moves the tasks beside it by one revision, and the changes behind it follow. A task that moved further was changed by someone
     * else too: its revision stays as the person saw it, and the backend refuses the change.
     */
    #followRevisions(spaceId: string, board: BackendTaskBoard): void {
        const revisions = new Map(board.tasks.map(task => [task.id, task.revision]));

        this.ops = this.ops.map(op => {
            const revision = op.spaceId === spaceId && op.taskId ? revisions.get(op.taskId) : undefined;

            return revision !== undefined && op.expectedRevision === revision - 1
                ? { ...op, expectedRevision: revision }
                : op;
        });
        this.#save();
        this.#tell(spaceId, listener => listener.boardRead(board));
    }

    /** No view of the Space is open: the board saved for the next one takes the change in. */
    async #settleSaved(op: OutboxOp, reply: unknown): Promise<void> {
        const part = boardPart(op.spaceId);
        const board = await this.cache.read<BackendTaskBoard>(this.account, part);

        if (board) this.cache.save(this.account, part, settleBoard(board, op.effect, reply).board);
    }
}

export const boardPart = (spaceId: string): string => `space:${spaceId}:board`;

const outboxes = new WeakMap<BackendCache, Map<string, BackendOutbox>>();

/** The one outbox of an account in this window. */
export function outboxOf(backends: Backends, account: BackendAccount): BackendOutbox {
    const { cache } = backends;
    let held = outboxes.get(cache);

    if (!held) {
        held = new Map();
        outboxes.set(cache, held);
    }

    const key = `${account.backendId}:${account.userId}`;
    let outbox = held.get(key);

    if (!outbox) {
        outbox = new BackendOutbox(account, backends, cache);
        held.set(key, outbox);
    }

    return outbox;
}

/** Sends what waits for every account that is connected, also for Spaces nobody has opened. Returns the function that stops it. */
export function watchOutboxes(backends: Backends): () => void {
    return reaction(
        () =>
            backends.connected.flatMap(({ backendId, user }) =>
                backendId && user ? [JSON.stringify({ backendId, userId: user.id })] : []
            ),
        accounts => accounts.forEach(account => void outboxOf(backends, JSON.parse(account) as BackendAccount)),
        { fireImmediately: true, equals: (a, b) => a.join() === b.join() }
    );
}
