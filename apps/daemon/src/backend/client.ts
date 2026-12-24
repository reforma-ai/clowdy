import { hostname } from 'node:os';
import { BACKEND_PROTOCOL_VERSION, messageDescriptorSchema } from '@clowdy/protocol';
import { z } from 'zod';

import { CommandError } from '../errors';
import { type WorkerMembership, WorkerStore } from './worker/store';

import type {
    BackendTaskAttachment,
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
    const { url, token, ca } = link.membership;
    return { projectId, spaceId: link.spaceId, url, token, ca };
}

const CODES: Record<string, ErrorCode> = {
    invalid: 'invalid',
    not_found: 'not_found',
    conflict: 'conflict',
    forbidden: 'unauthorized',
    unauthorized: 'unauthorized',
};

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
        private readonly execution: BackendExecution = {}
    ) {}

    get spaceId(): string {
        return this.link.spaceId;
    }

    /** The chat this client acts for as the backend knows it (the backend chat of a routed one). */
    get chatId(): string | undefined {
        return this.execution.chatId;
    }

    async request<T>(method: BackendMethod, path: string, body?: unknown): Promise<T> {
        return this.#send<T>(method, path, {
            contentType: 'application/json',
            payload: body === undefined ? undefined : JSON.stringify(body),
        });
    }

    async uploadAttachment(
        taskRef: string,
        input: { name: string; mediaType: string; bytes: Uint8Array }
    ): Promise<BackendTaskAttachment> {
        const query = new URLSearchParams({ name: input.name });
        return this.#send<BackendTaskAttachment>('POST', `/tasks/${encodeURIComponent(taskRef)}/attachments?${query}`, {
            contentType: input.mediaType || 'application/octet-stream',
            payload: Buffer.from(input.bytes),
        });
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
interface BackendExecution {
    chatId?: string;
    runId?: string;
    ownerUserId?: string;
}

/** One request to a backend with this machine's membership there; a refusal is a `CommandError` with the backend's code and message. */
async function backendFetch<T>(
    target: { url: string; token: string; ca?: string | null },
    path: string,
    execution: BackendExecution,
    options: {
        method: BackendMethod;
        contentType: string;
        payload: string | Uint8Array | undefined;
        unreachable: string;
        timeoutMs?: number;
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
                ...(execution.chatId && { 'x-clowdy-chat': execution.chatId }),
                ...(execution.runId && { 'x-clowdy-run': execution.runId }),
                ...(execution.ownerUserId && { 'x-clowdy-chat-owner': execution.ownerUserId }),
            },
            body: options.payload as BodyInit | undefined,
            signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
            ...(target.ca && { tls: { ca: target.ca } }),
        });
    } catch {
        throw new CommandError('unavailable', options.unreachable);
    }
    const result = await readBackendResponse(response);
    if (!response.ok) {
        const body =
            result && typeof result === 'object'
                ? (result as { error?: unknown; message?: unknown; messageDescriptor?: unknown })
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
        throw new CommandError(
            code && Object.hasOwn(CODES, code) ? CODES[code]! : 'unavailable',
            typeof message === 'string'
                ? message
                : `The collaboration backend refused the request (${code ?? response.status})`,
            nested?.details,
            descriptor.success ? descriptor.data : undefined
        );
    }
    return result as T;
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
        private readonly execution: BackendExecution
    ) {}

    static space(link: BackendTaskLink, execution: BackendExecution = {}): BackendMemoryClient {
        return new BackendMemoryClient(link, `/v1/spaces/${encodeURIComponent(link.spaceId)}/memory`, execution);
    }

    static personal(
        membership: { url: string; token: string; ca?: string | null },
        execution: BackendExecution = {}
    ): BackendMemoryClient {
        return new BackendMemoryClient(membership, '/v1/memory', execution);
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
        return backendFetch<T>(this.target, `${this.prefix}${path}`, this.execution, {
            method,
            contentType: 'application/json',
            payload: body === undefined ? undefined : JSON.stringify(body),
            unreachable: 'The collaboration backend did not answer; list the notes again before retrying a change',
            ...(timeoutMs !== undefined && { timeoutMs }),
        });
    }
}
