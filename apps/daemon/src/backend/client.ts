import { hostname } from 'node:os';
import { BACKEND_IDEMPOTENCY_KEY_HEADER, BACKEND_PROTOCOL_VERSION, messageDescriptorSchema } from '@clowdy/protocol';
import { z } from 'zod';

import { CommandError } from '../errors';
import {
    cachedRead,
    cacheMutationEligible,
    optimisticWrite,
    rememberRead,
    type WorkerCacheScope,
} from './worker/cache';
import { type WorkerMembership, WorkerStore, type WorkerWrite } from './worker/store';

import type {
    AutomationChange,
    AutomationDetail,
    AutomationDevice,
    AutomationDocument,
    AutomationListItem,
    AutomationRunDetail,
    AutomationRunFilter,
    AutomationRunListItem,
    AutomationRunsList,
    AutomationVersionDetail,
    AutomationVersionInfo,
    BackendMcpServer,
    BackendRuntimeMcpServer,
    BackendTask,
    BackendTaskAttachment,
    BackendTaskBoard,
    BackendTaskDetail,
    ErrorCode,
    MemoryNote,
    MemoryNoteInput,
    MemoryNoteSummary,
    WorkerPhysicalClientTrustCode,
    WorkerPhysicalClientTrustRequests,
} from '@clowdy/protocol';

/** A daemon project whose tasks live on a collaboration backend Space, reached with this machine's membership there. */
export interface BackendTaskLink {
    projectId: string;
    backendId?: string;
    machineId?: string;
    machineName?: string | null;
    store?: WorkerStore;
    /** `https://…`, or `http://` to a backend on this machine. */
    url: string;
    /** The machine's worker credential on that backend. */
    token: string;
    spaceId: string;
    /** PEM to trust for a backend with its own certificate. */
    ca?: string | null;
}

const stores = new Map<string, WorkerStore>();

/** The worker store of a data folder, opened once per process; `closeWorkerStore` lets it go when the daemon stops. */
export function workerStoreFor(dataDir: string): WorkerStore {
    let store = stores.get(dataDir);
    if (!store) {
        store = new WorkerStore(dataDir);
        stores.set(dataDir, store);
    }
    return store;
}

export function closeWorkerStore(dataDir: string): void {
    stores.get(dataDir)?.close();
    stores.delete(dataDir);
}

/** The backend link of `projectId`, or none. A store that cannot be read fails loudly: tasks must not fall back to the local store. */
export function backendLinkOf(dataDir: string, projectId: string): BackendTaskLink | undefined {
    let link: ReturnType<WorkerStore['linkOf']>;
    try {
        link = workerStoreFor(dataDir).linkOf(projectId);
    } catch {
        throw new CommandError('unavailable', "The machine's backend memberships cannot be read", undefined, {
            key: 'daemon_d009bf82002e',
        });
    }
    if (!link) return undefined;
    const { url, token, ca, machineId, machineName } = link.membership;
    return {
        projectId,
        spaceId: link.spaceId,
        url,
        token,
        ca,
        backendId: link.membership.backendId,
        machineId,
        ...(machineName && { machineName }),
        store: workerStoreFor(dataDir),
    };
}

const CODES: Record<string, ErrorCode> = {
    invalid: 'invalid',
    not_found: 'not_found',
    conflict: 'conflict',
    forbidden: 'unauthorized',
    unauthorized: 'unauthorized',
};

/** The backend no longer accepts this machine's credentials (401), unlike one request it does not allow (403). */
class CredentialsRefused extends CommandError {}

export const MAX_BACKEND_RESPONSE_BYTES = 8 * 1024 * 1024;

/** Read incrementally so neither a declared length nor a streamed body can bypass the cap */
export async function readBackendResponse(response: Response): Promise<unknown> {
    const reader = response.body?.getReader();
    if (!reader) return {};
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        if (Number(response.headers.get('content-length')) > MAX_BACKEND_RESPONSE_BYTES)
            throw new Error('The collaboration backend response is too large');
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > MAX_BACKEND_RESPONSE_BYTES) throw new Error('The collaboration backend response is too large');
            chunks.push(value);
        }
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (error) {
        await reader.cancel().catch(() => undefined);
        throw new CommandError('unavailable', error instanceof Error ? error.message : 'Cannot read backend response');
    } finally {
        reader.releaseLock();
    }
}

/** Worker-side client of one backend Space. Every request names the execution the worker acts for. */
export class BackendTaskClient {
    constructor(
        private readonly link: BackendTaskLink,
        /** As a function it is asked with each request, since what a chat may do can change while it works. */
        private readonly executionOf: BackendExecution | (() => BackendExecution) = {}
    ) {}

    private get execution(): BackendExecution {
        return typeof this.executionOf === 'function' ? this.executionOf() : this.executionOf;
    }

    /** The chat this client acts for as the backend knows it (the backend chat of a routed one). */
    get chatId(): string | undefined {
        return this.execution.chatId;
    }

    async request<T>(method: BackendMethod, path: string, body?: unknown): Promise<T> {
        const { execution } = this;
        const prefix = `/v1/spaces/${encodeURIComponent(this.link.spaceId)}`;
        const cache =
            this.link.store && this.link.backendId
                ? {
                      store: this.link.store,
                      backendId: this.link.backendId,
                      scope: this.link.spaceId,
                      actor: execution.ownerUserId ?? '',
                      prefix,
                  }
                : undefined;
        return cachedBackendRequest<T>(this.link, cache, execution, method, `${prefix}${path}`, body);
    }

    async uploadAttachment(
        taskRef: string,
        input: { name: string; mediaType: string; bytes: Uint8Array }
    ): Promise<BackendTaskAttachment> {
        let resolved = taskRef;
        if (this.link.store && this.link.backendId) {
            resolved = this.link.store.resolveCachedId(this.link.backendId, taskRef);
            if (resolved.startsWith('pending_')) {
                await flushWorkerOutbox(this.link.store, this.link.backendId);
                resolved = this.link.store.resolveCachedId(this.link.backendId, taskRef);
                if (resolved.startsWith('pending_'))
                    throw new CommandError('unavailable', 'Wait for the task to sync before attaching files');
            }
        }
        const query = new URLSearchParams({ name: input.name });
        return this.#send<BackendTaskAttachment>(
            'POST',
            `/tasks/${encodeURIComponent(resolved)}/attachments?${query}`,
            {
                contentType: input.mediaType || 'application/octet-stream',
                payload: Buffer.from(input.bytes),
            }
        );
    }

    async #send<T>(
        method: BackendMethod,
        path: string,
        options: { contentType: string; payload: string | Uint8Array | undefined }
    ): Promise<T> {
        return backendFetch<T>(
            this.link,
            `/v1/spaces/${encodeURIComponent(this.link.spaceId)}${path}`,
            this.execution,
            {
                method,
                ...options,
                // A timeout can come after the backend committed: say so, the caller reads the task again before retrying.
                unreachable: 'The collaboration backend did not answer; read the task again before retrying a change',
            }
        );
    }
}

type BackendMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** What a request names besides the credential: the execution the worker acts for. */
export interface BackendExecution {
    chatId?: string;
    runId?: string;
    ownerUserId?: string;
    /** The automation run the chat works in, or worked in. */
    automationRunId?: string;
    /** Absent for a chat whose agent has limited permissions. */
    rights?: 'full';
}

/** One request to a backend with this machine's membership there; a refusal is a `CommandError` with the backend's code and message. */
export async function backendFetch<T>(
    target: { url: string; token: string; ca?: string | null },
    path: string,
    execution: BackendExecution,
    options: {
        method: BackendMethod;
        contentType: string;
        payload: string | Uint8Array | undefined;
        unreachable: string;
        timeoutMs?: number;
        idempotencyKey?: string;
    }
): Promise<T> {
    let response: Response;
    try {
        response = await fetch(`${target.url}${path}`, {
            method: options.method,
            redirect: 'error',
            headers: {
                authorization: `Bearer ${target.token}`,
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                'content-type': options.contentType,
                ...(options.idempotencyKey && { [BACKEND_IDEMPOTENCY_KEY_HEADER]: options.idempotencyKey }),
                ...(execution.chatId && { 'x-clowdy-chat': execution.chatId }),
                ...(execution.runId && { 'x-clowdy-run': execution.runId }),
                ...(execution.ownerUserId && { 'x-clowdy-chat-owner': execution.ownerUserId }),
                ...(execution.automationRunId && { 'x-clowdy-automation-run': execution.automationRunId }),
                ...(execution.rights && { 'x-clowdy-chat-rights': execution.rights }),
            },
            body: options.payload as BodyInit | undefined,
            signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
            ...(target.ca && { tls: { ca: target.ca } }),
        });
    } catch {
        throw new CommandError('unavailable', options.unreachable);
    }
    let result: unknown;
    try {
        result = await readBackendResponse(response);
    } catch (error) {
        if (response.status === 401)
            throw new CredentialsRefused('unauthorized', 'The collaboration backend refused the request (401)');
        if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429)
            throw new CommandError(
                response.status === 403 ? 'unauthorized' : response.status === 409 ? 'conflict' : 'invalid',
                `The collaboration backend refused the request (${response.status})`
            );
        throw error;
    }
    if (!response.ok) {
        const body =
            result && typeof result === 'object'
                ? (result as { error?: unknown; message?: unknown; messageDescriptor?: unknown; reason?: unknown })
                : {};
        const nested =
            body.error && typeof body.error === 'object'
                ? (body.error as {
                      code?: unknown;
                      message?: unknown;
                      details?: unknown;
                      messageDescriptor?: unknown;
                  })
                : undefined;
        const rawCode = nested?.code ?? body.error;
        const code = typeof rawCode === 'string' ? rawCode : undefined;
        const message = nested?.message ?? body.message;
        const descriptor = messageDescriptorSchema.safeParse(nested?.messageDescriptor ?? body.messageDescriptor);
        const Refusal = response.status === 401 ? CredentialsRefused : CommandError;
        throw new Refusal(
            code && Object.hasOwn(CODES, code)
                ? CODES[code]!
                : response.status === 409
                  ? 'conflict'
                  : response.status === 401 || response.status === 403
                    ? 'unauthorized'
                    : response.status === 408 ||
                        response.status === 426 ||
                        response.status === 429 ||
                        response.status >= 500
                      ? 'unavailable'
                      : 'invalid',
            typeof message === 'string'
                ? message
                : `The collaboration backend refused the request (${code ?? response.status})`,
            // A refusal with a reason has the rest of what it says beside it.
            nested?.details ?? (typeof body.reason === 'string' ? body : undefined),
            descriptor.success ? descriptor.data : undefined
        );
    }
    return result as T;
}

/** Short agent read/write deadline; persistent state carries an interrupted request across restarts. */
export const WORKER_BACKEND_TIMEOUT_MS = 1500;
/** Timeout used by background outbox draining and non-queued live mutations such as claims. */
export const WORKER_OUTBOX_DRAIN_TIMEOUT_MS = 15_000;
const flushing = new WeakMap<WorkerStore, Map<string, Promise<Map<string, unknown>>>>();
const unavailableAt = new WeakMap<WorkerStore, Map<string, number>>();
/** The refusal of each backend's credentials, with the token it refused. */
const refusals = new WeakMap<WorkerStore, Map<string, { token: string; error: CredentialsRefused }>>();
const cacheEpochs = new WeakMap<WorkerStore, Map<string, number>>();
const writeListeners = new WeakMap<WorkerStore, Map<string, Set<(value: unknown) => void>>>();
const idRemapHandlers = new WeakMap<
    WorkerStore,
    Map<
        string,
        (event: {
            backendId: string;
            oldId: string;
            newId: string;
            links: { spaceId: string; chatId: string }[];
        }) => void
    >
>();

/** Registers one keyed handler per store+key (for example per project) to forward remapped provisional task IDs. */
export function registerWorkerIdRemapHandler(
    store: WorkerStore,
    key: string,
    handler: (event: {
        backendId: string;
        oldId: string;
        newId: string;
        links: { spaceId: string; chatId: string }[];
    }) => void
): void {
    let handlers = idRemapHandlers.get(store);
    if (!handlers) {
        handlers = new Map();
        idRemapHandlers.set(store, handlers);
    }
    handlers.set(key, handler);
}

function publishWriteResult(store: WorkerStore, backendId: string, key: string, value: unknown): void {
    const listeners = writeListeners.get(store)?.get(JSON.stringify([backendId, key]));
    for (const listener of [...(listeners ?? [])]) listener(value);
}

/** An agent waits for its own acknowledgement for one deadline; the ordered backend flight continues independently. */
function awaitWorkerWrite(
    store: WorkerStore,
    backendId: string,
    key: string,
    timeoutMs = WORKER_BACKEND_TIMEOUT_MS
): Promise<Map<string, unknown>> {
    return new Promise((resolve, reject) => {
        let byWrite = writeListeners.get(store);
        if (!byWrite) {
            byWrite = new Map();
            writeListeners.set(store, byWrite);
        }
        const listenerKey = JSON.stringify([backendId, key]);
        const listeners = byWrite.get(listenerKey) ?? new Set<(value: unknown) => void>();
        byWrite.set(listenerKey, listeners);
        let settled = false;
        let timer: ReturnType<typeof setTimeout>;
        const finish = (result: Map<string, unknown>, error?: unknown) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            listeners.delete(receive);
            if (listeners.size === 0) byWrite.delete(listenerKey);
            if (error !== undefined) reject(error);
            else resolve(result);
        };
        const receive = (value: unknown) => finish(new Map([[key, value]]));
        listeners.add(receive);
        timer = setTimeout(() => finish(new Map()), timeoutMs);
        void flushWorkerOutbox(store, backendId).then(
            result => finish(result),
            error => finish(new Map(), error)
        );
    });
}

function cacheEpoch(store: WorkerStore, scope: string, actor: string, advance = false): number {
    let epochs = cacheEpochs.get(store);
    if (!epochs) {
        epochs = new Map();
        cacheEpochs.set(store, epochs);
    }
    const key = JSON.stringify([scope, actor]);
    const epoch = (epochs.get(key) ?? 0) + Number(advance);
    if (advance) epochs.set(key, epoch);
    return epoch;
}

function backendUnavailable(store: WorkerStore, backendId: string): void {
    let failures = unavailableAt.get(store);
    if (!failures) {
        failures = new Map();
        unavailableAt.set(store, failures);
    }
    failures.set(backendId, Date.now());
    // An outage says nothing about the credentials.
    refusals.get(store)?.delete(backendId);
}

export function workerBackendConnected(store: WorkerStore, backendId: string): void {
    unavailableAt.get(store)?.delete(backendId);
    refusals.get(store)?.delete(backendId);
}

/** Why the backend refused the credentials this machine still has; pairing again or a new connection ends it. */
function credentialsRefusal(store: WorkerStore, backendId: string): CredentialsRefused | undefined {
    const refusal = refusals.get(store)?.get(backendId);
    return refusal && refusal.token === store.membership(backendId)?.token ? refusal.error : undefined;
}

function refuseCredentials(store: WorkerStore, backendId: string, token: string, error: CredentialsRefused): void {
    let byBackend = refusals.get(store);
    if (!byBackend) {
        byBackend = new Map();
        refusals.set(store, byBackend);
    }
    byBackend.set(backendId, { token, error });
}

/** Drops what the caches show of a write that will never reach the backend. */
function discardOptimism(
    store: WorkerStore,
    write: Pick<WorkerWrite, 'backendId' | 'scope' | 'actor' | 'method' | 'path' | 'optimistic'>
): void {
    const { backendId, scope, actor } = write;
    cacheEpoch(store, scope, actor, true);
    // Only invalidate the affected domain cache so an unrelated task/memory cache remains usable.
    store.clearResponses(backendId, scope, actor, write.path.includes('/memory') ? 'memory' : 'tasks');
    const provisional = provisionalId(write.optimistic);
    if (!provisional?.startsWith('pending_') || write.method !== 'POST' || !write.path.endsWith('/tasks')) return;
    store.db.run('DELETE FROM local_task_chats WHERE backendId=? AND spaceId=? AND taskId=?', [
        backendId,
        scope,
        provisional,
    ]);
    store.db.run('DELETE FROM task_cache WHERE backendId=? AND spaceId=? AND id=?', [backendId, scope, provisional]);
}

const provisionalId = (optimistic: unknown): string | undefined =>
    optimistic && typeof optimistic === 'object' ? (optimistic as { id?: string }).id : undefined;

function restingBackend(store: WorkerStore, backendId: string): boolean {
    const failed = unavailableAt.get(store)?.get(backendId);
    return failed !== undefined && Date.now() - failed < 30_000;
}

export async function flushWorkerOutbox(store: WorkerStore, backendId?: string): Promise<Map<string, unknown>> {
    if (store.isClosed) return new Map();
    if (!backendId) {
        const results = await Promise.all(
            store.memberships().map(membership => flushWorkerOutbox(store, membership.backendId))
        );
        return new Map(results.flatMap(result => [...result]));
    }
    let running = flushing.get(store);
    if (!running) {
        running = new Map();
        flushing.set(store, running);
    }
    const current = running.get(backendId);
    if (current) return current;
    const flight = (async () => {
        const results = new Map<string, unknown>();
        const membership = store.membership(backendId);
        if (!membership) return results;
        // Only what this flight meets counts: a write still on its way must not be withdrawn for an older refusal.
        refusals.get(store)?.delete(backendId);
        let cursor = 0;
        for (;;) {
            const write = store.queuedWrites(backendId).find(candidate => candidate.sequence > cursor);
            if (!write) break;
            cursor = write.sequence;
            try {
                const value = await backendFetch<unknown>(membership, write.path, write.execution, {
                    method: write.method,
                    contentType: 'application/json',
                    payload: write.body == null ? undefined : JSON.stringify(write.body),
                    idempotencyKey: write.idempotencyKey,
                    timeoutMs: WORKER_OUTBOX_DRAIN_TIMEOUT_MS,
                    unreachable: 'The collaboration backend did not answer',
                });
                if (store.isClosed) break;
                const current = store.membership(backendId);
                if (
                    !current ||
                    current.token !== membership.token ||
                    current.url !== membership.url ||
                    current.ca !== membership.ca ||
                    current.machineId !== membership.machineId
                )
                    break;
                workerBackendConnected(store, backendId);
                const oldId =
                    write.optimistic && typeof write.optimistic === 'object'
                        ? (write.optimistic as { id?: string }).id
                        : undefined;
                const newId = value && typeof value === 'object' ? (value as { id?: string }).id : undefined;
                let remappedLinks: { spaceId: string; chatId: string }[] = [];
                store.db.transaction(() => {
                    cacheEpoch(store, write.scope, write.actor, true);
                    if (oldId?.startsWith('pending_') && newId) {
                        remappedLinks = store.localChatTaskLinks(backendId, oldId);
                        store.remapCachedId(backendId, oldId, newId);
                    }
                    store.completeWrite(write.sequence);
                    const prefix = write.scope === 'personal' ? '/v1' : `/v1/spaces/${encodeURIComponent(write.scope)}`;
                    const cache = { store, backendId, scope: write.scope, actor: write.actor, prefix };
                    const hasLater = store
                        .queuedWrites(backendId)
                        .some(next => next.scope === write.scope && next.actor === write.actor);
                    const task =
                        value && typeof value === 'object'
                            ? ((value as { task?: BackendTask }).task ??
                              ('statusId' in value ? (value as BackendTask) : undefined))
                            : undefined;
                    if (task) {
                        const board = cachedRead<BackendTaskBoard>(cache, `${prefix}/tasks`);
                        if (board) {
                            const optimisticTask = board.tasks.find(item => item.id === task.id);
                            if (optimisticTask && optimisticTask.key !== task.key)
                                store.remapCachedId(backendId, optimisticTask.key, task.key);
                            const reconciled =
                                hasLater && optimisticTask
                                    ? {
                                          ...optimisticTask,
                                          key: task.key,
                                          number: task.number,
                                          createdAt: task.createdAt,
                                      }
                                    : task;
                            board.tasks = [
                                ...board.tasks.filter(item => item.id !== task.id),
                                ...(reconciled.archivedAt === null ? [reconciled] : []),
                            ];
                            rememberRead(cache, `${prefix}/tasks`, board);
                            if (!hasLater) {
                                for (const ref of [task.id, task.key]) {
                                    const detailPath = `${prefix}/tasks/${encodeURIComponent(ref)}`;
                                    const previous = cachedRead<BackendTaskDetail>(cache, detailPath);
                                    rememberRead(cache, detailPath, {
                                        ...previous,
                                        task,
                                        statusCategory: board.statuses.find(status => status.id === task.statusId)
                                            ?.category,
                                        comments: previous?.comments ?? [],
                                        children: previous?.children ?? [],
                                        dependents: previous?.dependents ?? [],
                                    });
                                }
                            }
                        }
                    } else if (!hasLater) {
                        if (newId && write.path.includes('/memory')) {
                            const indexPath = `${prefix}/memory`;
                            const index = cachedRead<{ notes: MemoryNoteSummary[] }>(cache, indexPath) ?? { notes: [] };
                            index.notes = [...index.notes.filter(note => note.id !== newId), value as MemoryNote];
                            rememberRead(cache, indexPath, index);
                            rememberRead(cache, `${indexPath}/${encodeURIComponent(newId)}`, value);
                        }
                    }
                })();
                if (oldId?.startsWith('pending_') && newId && remappedLinks.length > 0) {
                    const handlers = idRemapHandlers.get(store);
                    if (handlers) {
                        for (const handler of handlers.values()) {
                            handler({ backendId, oldId, newId, links: remappedLinks });
                        }
                    }
                }
                const resultKey = JSON.stringify([write.scope, write.actor, write.idempotencyKey]);
                results.set(resultKey, value);
                publishWriteResult(store, backendId, resultKey, value);
            } catch (error) {
                if (store.isClosed) break;
                if (
                    !(error instanceof CommandError) ||
                    error.code === 'unavailable' ||
                    error.code === 'internal' ||
                    error instanceof CredentialsRefused
                ) {
                    backendUnavailable(store, backendId);
                    // Refused credentials keep the queue: it is sent once the machine is paired again.
                    if (error instanceof CredentialsRefused)
                        refuseCredentials(store, backendId, membership.token, error);
                    break;
                }
                // The machine was paired again meanwhile: what the old credentials may not do, the new ones may.
                if (store.membership(backendId)?.token !== membership.token) break;
                const failedProvisional = provisionalId(write.optimistic);
                const resourceMatch = /^(\/v1(?:\/spaces\/[^/]+)?\/(?:tasks|memory)\/[^/?]+)/.exec(write.path);
                const resourcePrefix = resourceMatch?.[1];
                const isDependent = (next: { path: string; body: unknown; optimistic: unknown }) => {
                    if (
                        failedProvisional?.startsWith('pending_') &&
                        JSON.stringify([next.path, next.body, next.optimistic]).includes(failedProvisional)
                    )
                        return true;
                    if (resourcePrefix && (next.path === resourcePrefix || next.path.startsWith(`${resourcePrefix}/`)))
                        return true;
                    return false;
                };
                store.db.transaction(() => {
                    store.failWrite(write.sequence, error.message);
                    discardOptimism(store, write);
                    for (const next of store.queuedWrites(backendId))
                        if (next.scope === write.scope && next.actor === write.actor && isDependent(next)) {
                            store.failWrite(
                                next.sequence,
                                'An earlier queued change was refused; read the backend before retrying'
                            );
                            results.set(
                                JSON.stringify([next.scope, next.actor, next.idempotencyKey]),
                                new CommandError(
                                    'conflict',
                                    'An earlier queued change was refused; read the backend before retrying'
                                )
                            );
                        }
                    store.pruneFailedWrites(50);
                })();
                const resultKey = JSON.stringify([write.scope, write.actor, write.idempotencyKey]);
                results.set(resultKey, error);
                for (const [key, result] of results) publishWriteResult(store, backendId, key, result);
            }
        }
        return results;
    })();
    running.set(backendId, flight);
    try {
        return await flight;
    } finally {
        running.delete(backendId);
    }
}

async function cachedBackendRequest<T>(
    target: { url: string; token: string; ca?: string | null },
    cache: WorkerCacheScope | undefined,
    execution: BackendExecution,
    method: BackendMethod,
    path: string,
    body?: unknown,
    timeoutMs?: number
): Promise<T> {
    const resolveForCache = () => {
        if (!cache) return;
        const resolve = (value: unknown): unknown => {
            if (typeof value === 'string') return cache.store.resolveCachedId(cache.backendId, value);
            if (Array.isArray(value)) return value.map(resolve);
            if (value && typeof value === 'object')
                return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolve(item)]));
            return value;
        };
        path = path
            .split('/')
            .map(part => {
                const resolved = cache.store.resolveCachedId(cache.backendId, decodeURIComponent(part));
                return resolved === decodeURIComponent(part) ? part : encodeURIComponent(resolved);
            })
            .join('/');
        body = resolve(body);
    };
    if (cache) {
        if (cache.store.isClosed) throw new CommandError('unavailable', 'The backend worker is stopping');
        const membership = cache.store.membership(cache.backendId);
        if (
            !membership ||
            membership.token !== target.token ||
            membership.url !== target.url ||
            membership.ca !== (target.ca ?? null)
        )
            throw new CommandError('unauthorized', 'The backend pairing changed; retry with the current membership');
        resolveForCache();
    }
    const send = (key?: string, overrideTimeoutMs?: number) =>
        backendFetch<T>(target, path, execution, {
            method,
            contentType: 'application/json',
            payload: body === undefined ? undefined : JSON.stringify(body),
            timeoutMs: overrideTimeoutMs ?? timeoutMs ?? WORKER_BACKEND_TIMEOUT_MS,
            idempotencyKey: key,
            unreachable: 'The collaboration backend did not answer',
        });
    if (!cache) return send(undefined, timeoutMs ?? WORKER_OUTBOX_DRAIN_TIMEOUT_MS);
    const { store, backendId, scope, actor, prefix } = cache;
    const pending = () => store.queuedWrites(backendId).some(write => write.scope === scope && write.actor === actor);
    if (method === 'GET') {
        const epoch = cacheEpoch(store, scope, actor);
        const fallback = cachedRead<T>(cache, path);
        if ((pending() || restingBackend(store, backendId)) && fallback !== undefined) {
            if (fallback === null) throw new CommandError('not_found', 'This item was deleted locally');
            return fallback;
        }
        if (restingBackend(store, backendId))
            throw new CommandError('unavailable', 'The collaboration backend is temporarily unreachable');
        try {
            const value = await send();
            if (store.isClosed) throw new CommandError('unavailable', 'The backend worker is stopping');
            workerBackendConnected(store, backendId);
            // A mutation may have arrived while this read was in flight.
            const changed = epoch !== cacheEpoch(store, scope, actor);
            if (!pending() && !changed) rememberRead(cache, path, value);
            const latest = pending() || changed ? cachedRead<T>(cache, path) : value;
            if (latest === null) throw new CommandError('not_found', 'This item was deleted locally');
            return latest ?? value;
        } catch (error) {
            if (store.isClosed) throw error;
            if (error instanceof CommandError && error.code === 'unavailable') {
                backendUnavailable(store, backendId);
                const latest = cachedRead<T>(cache, path);
                if (latest === null) throw new CommandError('not_found', 'This item was deleted locally');
                if (latest !== undefined) return latest;
            }
            throw error;
        }
    }
    if (!cacheMutationEligible(method, path.slice(prefix.length))) {
        if (restingBackend(store, backendId))
            throw new CommandError('unavailable', 'The collaboration backend is temporarily unreachable');
        if (path.includes('pending_') || JSON.stringify(body ?? null).includes('pending_')) {
            await flushWorkerOutbox(store, backendId);
            resolveForCache();
            if (path.includes('pending_'))
                throw new CommandError('unavailable', 'Wait for the task to sync with the backend first');
        }
        return send(undefined, timeoutMs ?? WORKER_OUTBOX_DRAIN_TIMEOUT_MS);
    }
    const supplied =
        body && typeof body === 'object' ? (body as { idempotencyKey?: string }).idempotencyKey : undefined;
    const idempotencyKey = supplied ?? crypto.randomUUID();
    const cleanedBody =
        body && typeof body === 'object' && !Array.isArray(body) && 'idempotencyKey' in body
            ? Object.fromEntries(
                  Object.entries(body as Record<string, unknown>).filter(([k]) => k !== 'idempotencyKey')
              )
            : (body ?? null);
    // Persist before sending: send idempotency key in the HTTP header without altering strict request bodies.
    const write = {
        backendId,
        scope,
        actor,
        method: method as 'POST' | 'PATCH' | 'DELETE',
        path,
        body: JSON.parse(
            JSON.stringify(method === 'DELETE' || path.endsWith('/local-chats') ? (body ?? null) : cleanedBody)
        ),
        idempotencyKey,
        execution,
    };
    const resultKey = JSON.stringify([scope, actor, idempotencyKey]);
    const existing = store
        .queuedWrites(backendId, true)
        .find(item => item.scope === scope && item.actor === actor && item.idempotencyKey === idempotencyKey);
    if (existing) {
        const canonical = (value: unknown): string =>
            JSON.stringify(value, (_key, item) =>
                item && typeof item === 'object' && !Array.isArray(item)
                    ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right)))
                    : item
            );
        if (
            existing.method !== write.method ||
            existing.path !== write.path ||
            canonical(existing.body) !== canonical(write.body ?? null)
        )
            throw new CommandError('conflict', 'This idempotency key already identifies a different queued change');
        if (existing.state === 'failed')
            throw new CommandError('conflict', existing.error ?? 'This queued change was refused');
        const waitMs =
            existing.optimistic !== null ? (timeoutMs ?? WORKER_BACKEND_TIMEOUT_MS) : WORKER_OUTBOX_DRAIN_TIMEOUT_MS;
        const results = restingBackend(store, backendId)
            ? new Map<string, unknown>()
            : await awaitWorkerWrite(store, backendId, resultKey, waitMs);
        const result = results.get(resultKey);
        if (result instanceof Error) throw result;
        if (results.has(resultKey)) return result as T;
        const refusal = credentialsRefusal(store, backendId);
        // The call that queued this write withdrew it.
        if (refusal && !store.queuedWrites(backendId).some(item => item.sequence === existing.sequence)) throw refusal;
        if (existing.optimistic !== null) return existing.optimistic as T;
        throw new CommandError('conflict', 'The write may still be pending on the backend; read before retrying');
    }
    // Being refused is not being offline: the caller must know that nothing was written.
    const known = restingBackend(store, backendId) ? credentialsRefusal(store, backendId) : undefined;
    if (known) throw known;
    let optimistic: unknown;
    let optimisticError: unknown;
    try {
        optimistic = optimisticWrite(cache, write);
    } catch (error) {
        optimisticError = error;
    }
    if (optimistic === undefined && restingBackend(store, backendId)) {
        throw optimisticError instanceof Error
            ? optimisticError
            : new CommandError('unavailable', 'The collaboration backend is temporarily unreachable');
    }
    store.db.transaction(() => {
        store.enqueueWrite({ ...write, optimistic: optimistic ?? null });
        cacheEpoch(store, scope, actor, true);
    })();
    const waitMs = optimistic !== undefined ? (timeoutMs ?? WORKER_BACKEND_TIMEOUT_MS) : WORKER_OUTBOX_DRAIN_TIMEOUT_MS;
    const results = restingBackend(store, backendId)
        ? new Map<string, unknown>()
        : await awaitWorkerWrite(store, backendId, resultKey, waitMs);
    const result = results.get(resultKey);
    if (result instanceof Error) throw result;
    if (results.has(resultKey)) return result as T;
    const refusal = credentialsRefusal(store, backendId);
    const unsent =
        refusal &&
        store
            .queuedWrites(backendId)
            .find(item => item.scope === scope && item.actor === actor && item.idempotencyKey === idempotencyKey);
    if (refusal && unsent) {
        store.db.transaction(() => {
            store.completeWrite(unsent.sequence);
            // The record of a local chat changes no cache, so what the caches show stays.
            if (!unsent.path.endsWith('/local-chats')) discardOptimism(store, unsent);
        })();
        throw refusal;
    }
    if (optimistic === undefined) {
        // Keep uncertain writes durable without encouraging callers to duplicate them.
        throw new CommandError(
            'conflict',
            `The write may still be pending on the backend; read before retrying${optimisticError instanceof Error ? `: ${optimisticError.message}` : ''}`
        );
    }
    return optimistic as T;
}

const physicalClientTrustRequests = z.object({
    available: z.boolean().optional(),
    requests: z.array(
        z.object({
            id: z.string(),
            clientId: z.string(),
            name: z.string(),
            expiresAt: z.number().int(),
            codeRevision: z.string().optional(),
        })
    ),
});
const physicalClientTrustCode = z.object({
    code: z.string().regex(/^[A-Za-z0-9-]+$/),
    expiresAt: z.number().int(),
    codeRevision: z.string().optional(),
});

/** Shared by the native daemon and the command run on the enrolled host. */
export class BackendPhysicalClientTrust {
    constructor(
        private readonly store: WorkerStore,
        private readonly backendId: string
    ) {}

    list(): Promise<WorkerPhysicalClientTrustRequests> {
        return this.#send(physicalClientTrustRequests, '/v1/client-trust/physical-requests');
    }

    showCode(requestId: string, ifUnissued?: boolean): Promise<WorkerPhysicalClientTrustCode> {
        return this.#send(physicalClientTrustCode, '/v1/client-trust/physical-code', {
            requestId,
            ...(ifUnissued && { ifUnissued }),
        });
    }

    async confirmDesktop(input: {
        backendUrl: string;
        backendCa: string | null;
        machineId: string;
        desktopToken: string;
    }): Promise<{ confirmed: boolean }> {
        const membership = this.store.membership(this.backendId);
        // Send the desktop credential only to the same saved, directly reachable backend.
        if (
            !membership ||
            membership.machineId !== input.machineId ||
            membership.url !== input.backendUrl ||
            membership.ca !== input.backendCa
        )
            return { confirmed: false };

        return this.#send(
            z.object({ confirmed: z.boolean() }),
            '/v1/client-trust/physical-confirm-desktop',
            { desktopToken: input.desktopToken, name: hostname() },
            membership
        );
    }

    async #send<S extends z.ZodType>(
        schema: S,
        path: string,
        body?: Record<string, string | boolean>,
        membership: WorkerMembership | null = this.store.membership(this.backendId)
    ): Promise<z.output<S>> {
        if (!membership) throw new CommandError('invalid', 'This computer is not paired with that backend');

        const result = await backendFetch<unknown>(
            membership,
            path,
            {},
            {
                method: body === undefined ? 'GET' : 'POST',
                contentType: 'application/json',
                payload: body === undefined ? undefined : JSON.stringify(body),
                unreachable: 'The collaboration backend did not answer',
            }
        );
        const parsed = schema.safeParse(result);
        if (!parsed.success)
            throw new CommandError('unavailable', 'The backend returned an invalid confirmation response');
        return parsed.data;
    }
}

/**
 * Agent memory of one scope on one backend: a Space's notes through the Space's link, or the user's personal notes through the membership
 * of their personal home. Every request names the execution, so a worker writes personal notes for the chat's owner and Space notes as an agent.
 */
export class BackendMemoryClient {
    private constructor(
        private readonly target: { url: string; token: string; ca?: string | null },
        private readonly prefix: string,
        private readonly execution: BackendExecution,
        private readonly cache?: WorkerCacheScope
    ) {}

    static space(link: BackendTaskLink, execution: BackendExecution = {}): BackendMemoryClient {
        const prefix = `/v1/spaces/${encodeURIComponent(link.spaceId)}`;
        return new BackendMemoryClient(
            link,
            `${prefix}/memory`,
            execution,
            link.store && link.backendId
                ? {
                      store: link.store,
                      backendId: link.backendId,
                      scope: link.spaceId,
                      actor: execution.ownerUserId ?? '',
                      prefix,
                  }
                : undefined
        );
    }

    static personal(
        membership: { url: string; token: string; ca?: string | null },
        execution: BackendExecution = {},
        store?: WorkerStore,
        backendId?: string
    ): BackendMemoryClient {
        return new BackendMemoryClient(
            membership,
            '/v1/memory',
            execution,
            store && backendId
                ? {
                      store,
                      backendId,
                      scope: 'personal',
                      actor: execution.ownerUserId ?? '',
                      prefix: '/v1',
                  }
                : undefined
        );
    }

    cachedList(): { notes: MemoryNoteSummary[] } | undefined {
        return this.cache ? cachedRead(this.cache, this.prefix) : undefined;
    }

    rememberIndex(notes: MemoryNoteSummary[]): void {
        if (this.cache) rememberRead(this.cache, this.prefix, { notes });
    }

    list(timeoutMs?: number): Promise<{ notes: MemoryNoteSummary[] }> {
        return this.#send('GET', '', undefined, timeoutMs);
    }

    read(noteId: string): Promise<MemoryNote> {
        return this.#send('GET', `/${encodeURIComponent(noteId)}`);
    }

    create(input: MemoryNoteInput): Promise<MemoryNote> {
        return this.#send('POST', '', input);
    }

    update(noteId: string, patch: Partial<MemoryNoteInput> & { expectedRevision?: number }): Promise<MemoryNote> {
        return this.#send('PATCH', `/${encodeURIComponent(noteId)}`, patch);
    }

    remove(noteId: string): Promise<{ noteId: string }> {
        return this.#send('DELETE', `/${encodeURIComponent(noteId)}`);
    }

    #send<T>(method: BackendMethod, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
        return cachedBackendRequest<T>(
            this.target,
            this.cache,
            this.execution,
            method,
            `${this.prefix}${path}`,
            body,
            timeoutMs
        );
    }
}

/** Shared MCP reads use live authorization and keep decrypted runtime secrets out of the persistent worker cache. */
export class BackendMcpClient {
    constructor(
        private readonly link: BackendTaskLink,
        private readonly execution: BackendExecution = {}
    ) {}

    catalog(timeoutMs = WORKER_BACKEND_TIMEOUT_MS): Promise<{ servers: BackendMcpServer[]; teamName: string }> {
        return this.read('', timeoutMs);
    }

    runtime(timeoutMs = WORKER_BACKEND_TIMEOUT_MS): Promise<{ servers: BackendRuntimeMcpServer[] }> {
        return this.read('/runtime', timeoutMs);
    }

    private read<T>(suffix: string, timeoutMs: number): Promise<T> {
        return backendFetch<T>(
            this.link,
            `/v1/spaces/${encodeURIComponent(this.link.spaceId)}/mcp${suffix}`,
            this.execution,
            {
                method: 'GET',
                contentType: 'application/json',
                payload: undefined,
                unreachable: 'Shared MCP servers are not reachable',
                timeoutMs,
            }
        );
    }
}

/** Devices are asked while the request waits, so it waits longer than any other. */
const AUTOMATION_DEVICES_TIMEOUT_MS = 150_000;

export class BackendAutomationClient {
    constructor(
        private readonly link: BackendTaskLink,
        private readonly execution: BackendExecution = {}
    ) {}

    /** A request to `AutomationStoreRoutes`, the path being the part after the Space. Cloud decides what the agent of this chat may do. */
    private ask<T>(method: BackendMethod, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
        return backendFetch<T>(
            this.link,
            `/v1/spaces/${encodeURIComponent(this.link.spaceId)}/${path}`,
            this.execution,
            {
                method,
                contentType: 'application/json',
                payload: body === undefined ? undefined : JSON.stringify(body),
                unreachable: 'The automations of this Space are not reachable',
                ...(timeoutMs !== undefined && { timeoutMs }),
            }
        );
    }

    async list(): Promise<AutomationListItem[]> {
        return (await this.ask<{ automations: AutomationListItem[] }>('GET', 'automations')).automations;
    }

    get(id: string): Promise<AutomationDetail> {
        return this.ask('GET', `automations/${encodeURIComponent(id)}`);
    }

    version(id: string, version: number): Promise<AutomationVersionDetail> {
        return this.ask('GET', `automations/${encodeURIComponent(id)}/versions/${version}`);
    }

    versions(id: string, before?: number): Promise<{ versions: AutomationVersionInfo[]; nextBefore: number | null }> {
        const query = before === undefined ? '' : `?before=${before}`;
        return this.ask('GET', `automations/${encodeURIComponent(id)}/versions${query}`);
    }

    async changes(id: string, from: number, to: number): Promise<AutomationChange[]> {
        const path = `automations/${encodeURIComponent(id)}/changes?from=${from}&to=${to}`;
        return (await this.ask<{ changes: AutomationChange[] }>('GET', path)).changes;
    }

    create(document: AutomationDocument): Promise<AutomationDetail> {
        return this.ask('POST', 'automations', { document });
    }

    save(
        id: string,
        save: ({ document: AutomationDocument } | { fromVersion: number }) & { baseVersion: number }
    ): Promise<AutomationDetail> {
        return this.ask('PUT', `automations/${encodeURIComponent(id)}`, save);
    }

    enable(id: string, enabled: boolean): Promise<AutomationDetail & { endedRuns?: number }> {
        return this.ask('PUT', `automations/${encodeURIComponent(id)}/enabled`, { enabled });
    }

    remove(id: string): Promise<{ automationId: string }> {
        return this.ask('DELETE', `automations/${encodeURIComponent(id)}`);
    }

    /** Posts where the run of this chat came from. Cloud knows the place. */
    reply(runId: string, text: string): Promise<{ to: string; url?: string }> {
        return this.ask('POST', `automation-runs/${encodeURIComponent(runId)}/reply`, { text }, 30_000);
    }

    start(id: string, task?: string): Promise<AutomationRunListItem> {
        return this.ask('POST', `automations/${encodeURIComponent(id)}/runs`, { ...(task && { task }) });
    }

    runs(query: {
        automation?: string;
        task?: string;
        filter?: AutomationRunFilter;
        cursor?: string;
        limit?: number;
    }): Promise<AutomationRunsList> {
        const given = Object.entries(query).flatMap(([name, value]) =>
            value === undefined ? [] : [[name, String(value)]]
        );
        return this.ask('GET', `automation-runs?${new URLSearchParams(given)}`);
    }

    run(id: string): Promise<AutomationRunDetail> {
        return this.ask('GET', `automation-runs/${encodeURIComponent(id)}`);
    }

    /** A retry waits for the device. */
    act(id: string, what: 'cancel' | 'retry' | 'again'): Promise<AutomationRunListItem> {
        return this.ask('POST', `automation-runs/${encodeURIComponent(id)}/${what}`, {}, 60_000);
    }

    devices({ machineId, folder, agents }: { machineId?: string; folder?: string; agents?: string[] }): Promise<{
        devices: AutomationDevice[];
    }> {
        const query = new URLSearchParams({
            ...(machineId && { machineId }),
            ...(folder !== undefined && { folder }),
            ...(agents && { agents: agents.join(',') }),
        });
        return backendFetch(
            this.link,
            `/v1/spaces/${encodeURIComponent(this.link.spaceId)}/automation-devices?${query}`,
            this.execution,
            {
                method: 'GET',
                contentType: 'application/json',
                payload: undefined,
                unreachable: 'The devices of the Organization are not reachable',
                timeoutMs: AUTOMATION_DEVICES_TIMEOUT_MS,
            }
        );
    }
}
