import { createHash } from 'node:crypto';
import {
    BACKEND_PROTOCOL_VERSION,
    MAX_ATTACHMENT_BYTES,
    MAX_ATTACHMENTS_BYTES_PER_MESSAGE,
    MAX_ATTACHMENTS_PER_MESSAGE,
} from '@clowdy/protocol';

import type { BackendChatUploadRef, Project } from '@clowdy/protocol';
import type { Services } from '../../commands';
import type { WorkerMembership } from './store';

/** One download destination selected solely by an already captured backend membership. */
export async function stageChatUploads(
    services: Pick<Services, 'attachments'>,
    membership: WorkerMembership,
    requestId: string,
    raw: unknown,
    current: () => Project
): Promise<{ ids: string[]; authorize: () => Promise<void>; cleanup: () => void }> {
    if (
        !requestId ||
        requestId.length > 300 ||
        !Array.isArray(raw) ||
        !raw.length ||
        raw.length > MAX_ATTACHMENTS_PER_MESSAGE
    )
        throw new Error('The routed upload references are invalid');
    const refs = raw as BackendChatUploadRef[];
    const seen = new Set<string>();
    let total = 0;
    for (const ref of refs) {
        if (
            !ref ||
            typeof ref !== 'object' ||
            Object.keys(ref).some(key => !['id', 'name', 'mediaType', 'size', 'sha256'].includes(key)) ||
            typeof ref.id !== 'string' ||
            !/^[A-Za-z0-9_-]{1,200}$/.test(ref.id) ||
            seen.has(ref.id) ||
            typeof ref.name !== 'string' ||
            !ref.name.trim() ||
            ref.name.length > 1024 ||
            typeof ref.mediaType !== 'string' ||
            !ref.mediaType ||
            ref.mediaType.length > 255 ||
            /[\r\n\0]/.test(ref.mediaType) ||
            !Number.isSafeInteger(ref.size) ||
            ref.size <= 0 ||
            ref.size > MAX_ATTACHMENT_BYTES ||
            typeof ref.sha256 !== 'string' ||
            !/^[a-f0-9]{64}$/.test(ref.sha256)
        )
            throw new Error('The routed upload reference is invalid');
        seen.add(ref.id);
        total += ref.size;
    }
    if (total > MAX_ATTACHMENTS_BYTES_PER_MESSAGE) throw new Error('The routed uploads exceed the message limit');
    const project = current();
    const ids: string[] = [];
    const cleanup = () => {
        for (const id of ids) {
            // Native removal refuses claimed files. A sent file must survive a response/receipt failure.
            try {
                services.attachments.remove(project.id, id);
            } catch {
                /* Already claimed or removed */
            }
        }
    };
    const request = async (ref: BackendChatUploadRef, method: 'GET' | 'HEAD') => {
        current();
        const response = await fetch(
            `${membership.url}/v1/worker/chat-uploads/${encodeURIComponent(ref.id)}?requestId=${encodeURIComponent(requestId)}`,
            {
                method,
                headers: {
                    'accept-encoding': 'identity',
                    authorization: `Bearer ${membership.token}`,
                    'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                },
                redirect: 'manual',
                signal: AbortSignal.timeout(60_000),
                ...(membership.ca && { tls: { ca: membership.ca } }),
            }
        );
        try {
            current();
            if (!response.ok || response.status !== 200)
                throw new Error(`The routed upload is unavailable (${response.status})`);
            const length = method === 'GET' ? response.headers.get('content-length') : null;
            // HEAD rechecks authorization. Only GET carries bytes for the size and hash checks.
            if (length !== null && (!/^\d+$/.test(length) || Number(length) !== ref.size))
                throw new Error('The routed upload length changed');
            return response;
        } catch (error) {
            await response.body?.cancel().catch(() => undefined);
            throw error;
        }
    };
    try {
        for (const ref of refs) {
            const response = await request(ref, 'GET');
            if (!response.body) throw new Error('The routed upload has no body');
            const reader = response.body.getReader();
            const body = (async function* () {
                const hash = createHash('sha256');
                let size = 0;
                try {
                    while (true) {
                        current();
                        const read = await reader.read();
                        current();
                        if (read.done) break;
                        size += read.value.byteLength;
                        if (size > ref.size) throw new Error('The routed upload exceeded its confirmed length');
                        hash.update(read.value);
                        yield read.value;
                    }
                    if (size !== ref.size || hash.digest('hex') !== ref.sha256)
                        throw new Error('The routed upload content changed');
                } finally {
                    await reader.cancel().catch(() => undefined);
                    reader.releaseLock();
                }
            })();
            try {
                const attachment = await services.attachments.upload(current(), {
                    name: ref.name,
                    contentType: ref.mediaType,
                    declaredLength: ref.size,
                    body,
                });
                ids.push(attachment.id);
                current();
            } finally {
                // Native validation may reject before beginning to iterate the body.
                await reader.cancel().catch(() => undefined);
                try {
                    reader.releaseLock();
                } catch {
                    /* The body iterator already released it */
                }
            }
        }
        return {
            ids,
            cleanup,
            authorize: async () => {
                for (const ref of refs) {
                    const response = await request(ref, 'HEAD');
                    await response.body?.cancel();
                }
                current();
            },
        };
    } catch (error) {
        cleanup();
        throw error;
    }
}
