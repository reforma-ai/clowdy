import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BACKEND_PROTOCOL_VERSION } from '@clowdy/protocol';

import type { BackendMethod, BackendResponse } from '../../shared/backends';

export const BACKEND_TIMEOUT_MS = 15_000;
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export interface BackendTarget {
    url: string;
    signal?: AbortSignal;
    /** The bearer; absent for the desktop authorization routes, which carry their own proof in the body. */
    token?: string;
    /** PEM of the certificate authority to trust, for a self-signed backend. */
    ca?: string | null;
}

export interface BackendCall {
    method: BackendMethod;
    /** Starts with `/v1/` (may carry a query), or is one of the native `/auth/desktop/*` routes. */
    path: string;
    body?: unknown;
    timeoutMs?: number;
}

const unreachable = (message: string): BackendResponse<never> => ({
    ok: false,
    status: 0,
    error: 'unreachable',
    message,
});

function parse(text: string): unknown {
    if (text === '') return null;

    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

/**
 * One request to a backend: bearer and protocol header, a JSON body, a timeout, the certificate authority the person pinned
 * and no redirect followed (a redirect would carry the credential somewhere else). A transport failure is `status: 0`.
 */
export function callBackend(
    { url, token, ca, signal }: BackendTarget,
    { method, path, body, timeoutMs = BACKEND_TIMEOUT_MS }: BackendCall
): Promise<BackendResponse> {
    return new Promise(resolve => {
        let target: URL;

        try {
            target = new URL(path, `${url.replace(/\/+$/, '')}/`);
        } catch {
            resolve(unreachable('The backend address is not valid'));

            return;
        }

        const secure = target.protocol === 'https:';
        const payload = body === undefined ? undefined : JSON.stringify(body);
        let settled = false;
        const finish = (value: BackendResponse) => {
            if (settled) return;

            settled = true;
            resolve(value);
        };
        const send = secure ? httpsRequest : httpRequest;
        const req = send(
            {
                protocol: target.protocol,
                hostname: target.hostname.replace(/^\[|\]$/g, ''),
                port: target.port || undefined,
                path: `${target.pathname}${target.search}`,
                method,
                agent: false,
                headers: {
                    ...(token !== undefined && { authorization: `Bearer ${token}` }),
                    'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                    accept: 'application/json',
                    ...(payload !== undefined && {
                        'content-type': 'application/json',
                        'content-length': Buffer.byteLength(payload),
                    }),
                },
                ...(secure && ca && { ca }),
                signal: signal
                    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
                    : AbortSignal.timeout(timeoutMs),
            },
            response => {
                const status = response.statusCode ?? 0;
                const chunks: Buffer[] = [];
                let size = 0;

                response.on('data', (chunk: Buffer) => {
                    size += chunk.length;

                    if (size > MAX_RESPONSE_BYTES) {
                        finish(unreachable('The backend answer is too large'));
                        req.destroy();

                        return;
                    }

                    chunks.push(chunk);
                });
                response.on('end', () => {
                    const parsed = parse(Buffer.concat(chunks).toString('utf8'));

                    if (status >= 300 && status < 400) {
                        finish({ ok: false, status, error: 'redirect', message: 'The backend redirected the request' });
                    } else if (status >= 200 && status < 300 && parsed !== undefined) {
                        finish({ ok: true, status, body: parsed });
                    } else {
                        const record = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<
                            string,
                            unknown
                        >;

                        finish({
                            ok: false,
                            status,
                            error: typeof record.error === 'string' ? record.error : 'invalid',
                            ...(typeof record.message === 'string' && { message: record.message }),
                        });
                    }
                });
                response.on('error', error => finish(unreachable(error.message)));
                response.on('close', () => finish(unreachable('The connection closed early')));
            }
        );

        req.on('error', error => finish(unreachable(error.message)));
        req.end(payload);
    });
}
