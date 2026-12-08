import { readFileSync } from 'node:fs';
import { BACKEND_PROTOCOL_VERSION } from '@clowdy/protocol';

import { CommandError } from '../errors';

import type { ErrorCode } from '@clowdy/protocol';

/**
 * A daemon project whose tasks live on a collaboration backend Space, read from the worker-local links file
 * (`CLOWDY_BACKEND_LINKS`). Stage 3 replaces the file with the machine's persistent backend memberships.
 */
export interface BackendTaskLink {
    projectId: string;
    /** `http://127.0.0.1:<port>`: the backend is loopback-only until authenticated remote transport exists. */
    url: string;
    /** The machine's worker credential. */
    token: string;
    spaceId: string;
}

function isLink(value: unknown): value is BackendTaskLink {
    if (!value || typeof value !== 'object') return false;
    const link = value as Record<string, unknown>;
    return (
        ['projectId', 'url', 'token', 'spaceId'].every(key => typeof link[key] === 'string' && link[key]) &&
        /^http:\/\/127\.0\.0\.1:\d+$/.test(link.url as string)
    );
}

/** The link of `projectId`, or none. A links file that cannot be read or parsed fails loudly: tasks must not fall back to the local store. */
export function backendLinkOf(file: string | undefined, projectId: string): BackendTaskLink | undefined {
    if (!file) return undefined;
    let links: unknown;
    try {
        links = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
        throw new CommandError('unavailable', 'The backend links file cannot be read');
    }
    if (!Array.isArray(links) || !links.every(isLink))
        throw new CommandError('invalid', 'The backend links file must list { projectId, url, token, spaceId }');
    return links.find(link => link.projectId === projectId);
}

const CODES: Record<string, ErrorCode> = {
    invalid: 'invalid',
    not_found: 'not_found',
    conflict: 'conflict',
    forbidden: 'unauthorized',
    unauthorized: 'unauthorized',
};

/** Worker-side client of one backend Space. Every request names the execution the worker acts for. */
export class BackendTaskClient {
    constructor(
        private readonly link: BackendTaskLink,
        private readonly execution: { chatId?: string; runId?: string } = {}
    ) {}

    get spaceId(): string {
        return this.link.spaceId;
    }

    async request<T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> {
        let response: Response;
        try {
            response = await fetch(`${this.link.url}/v1/spaces/${encodeURIComponent(this.link.spaceId)}${path}`, {
                method,
                headers: {
                    authorization: `Bearer ${this.link.token}`,
                    'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                    'content-type': 'application/json',
                    ...(this.execution.chatId && { 'x-clowdy-chat': this.execution.chatId }),
                    ...(this.execution.runId && { 'x-clowdy-run': this.execution.runId }),
                },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: AbortSignal.timeout(15_000),
            });
        } catch {
            // A timeout can come after the backend committed: say so, the caller reads the task again before retrying.
            throw new CommandError(
                'unavailable',
                'The collaboration backend did not answer; read the task again before retrying a change'
            );
        }
        const result = (await response.json().catch(() => ({}))) as { error?: string; message?: string };
        if (!response.ok)
            throw new CommandError(
                CODES[result.error ?? ''] ?? 'unavailable',
                result.message ?? `The collaboration backend refused the request (${result.error ?? response.status})`
            );
        return result as T;
    }
}
