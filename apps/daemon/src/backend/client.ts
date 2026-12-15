import { BACKEND_PROTOCOL_VERSION, messageDescriptorSchema } from '@clowdy/protocol';

import { CommandError } from '../errors';
import { WorkerStore } from './worker/store';

import type { BackendTaskAttachment, ErrorCode } from '@clowdy/protocol';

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
        private readonly execution: { chatId?: string; runId?: string; ownerUserId?: string } = {}
    ) {}

    get spaceId(): string {
        return this.link.spaceId;
    }

    /** The chat this client acts for as the backend knows it (the backend chat of a routed one). */
    get chatId(): string | undefined {
        return this.execution.chatId;
    }

    async request<T>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> {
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
        method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
        path: string,
        options: { contentType: string; payload: string | Uint8Array | undefined }
    ): Promise<T> {
        let response: Response;
        try {
            response = await fetch(`${this.link.url}/v1/spaces/${encodeURIComponent(this.link.spaceId)}${path}`, {
                method,
                redirect: 'error',
                headers: {
                    authorization: `Bearer ${this.link.token}`,
                    'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                    'content-type': options.contentType,
                    ...(this.execution.chatId && { 'x-clowdy-chat': this.execution.chatId }),
                    ...(this.execution.runId && { 'x-clowdy-run': this.execution.runId }),
                    ...(this.execution.ownerUserId && { 'x-clowdy-chat-owner': this.execution.ownerUserId }),
                },
                body: options.payload as BodyInit | undefined,
                signal: AbortSignal.timeout(15_000),
                ...(this.link.ca && { tls: { ca: this.link.ca } }),
            });
        } catch {
            // A timeout can come after the backend committed: say so, the caller reads the task again before retrying.
            throw new CommandError(
                'unavailable',
                'The collaboration backend did not answer; read the task again before retrying a change'
            );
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
}
