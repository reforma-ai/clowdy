import { randomBytes } from 'node:crypto';
import { BACKEND_PROTOCOL_VERSION, DEFAULT_CLOUD_BACKEND_URL } from '@clowdy/protocol';

import { pairWithBackend, readCapped } from './pair';
import { validBackendUrl } from './store';

import type { BackendControllerPairing, BackendId, BackendMachineView } from '@clowdy/protocol';
import type { WorkerStore } from './store';

const TRANSACTION_ID = /^[A-Za-z0-9-]{8,128}$/;
const POLL_SECRET = /^[A-Za-z0-9_-]{20,200}$/;
const VERIFICATION_CODE = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
const POLL_INTERVAL_MS = 2000;
const SETUP_LIMIT_MS = 5 * 60_000 + 10_000;
const REQUEST_TIMEOUT_MS = 15_000;

export interface RemotePrompt {
    consentUrl: string;
    verificationCode: string;
    expiresAt: number;
}

export interface RemoteSetupOptions {
    url?: string;
    name?: string;
    ca?: string;
    fetch?: typeof fetch;
    wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
    pollIntervalMs?: number;
    limitMs?: number;
    now?: () => number;
    signal?: AbortSignal;
    onPrompt?: (prompt: RemotePrompt) => void;
}

export interface RemoteSetupResult {
    backendId: BackendId;
    machine: { id: string; name: string };
    code?: string;
    expiresAt?: number;
}

function waitFor(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise(resolve => {
        if (signal?.aborted) {
            resolve();
            return;
        }
        const timer = setTimeout(done, ms);
        function done() {
            clearTimeout(timer);
            signal?.removeEventListener('abort', done);
            resolve();
        }
        signal?.addEventListener('abort', done, { once: true });
    });
}

const record = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;

async function callBackendJson(
    callFetch: typeof fetch,
    baseUrl: string,
    path: string,
    options: {
        method?: 'GET' | 'POST' | 'PATCH';
        body?: unknown;
        token?: string;
        ca?: string;
        signal?: AbortSignal;
    } = {}
): Promise<{ status: number; ok: boolean; body: Record<string, unknown> | undefined }> {
    const headers: Record<string, string> = {
        'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
    };
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    const response = await callFetch(`${baseUrl}${path}`, {
        method: options.method ?? (options.body !== undefined ? 'POST' : 'GET'),
        headers,
        ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
        redirect: 'manual',
        signal,
        ...(options.ca && { tls: { ca: options.ca } }),
    });
    return {
        status: response.status,
        ok: response.ok,
        body: record(await readCapped(response)),
    };
}

function failureMessage(answer: { status: number; body?: Record<string, unknown> }, fallback: string): string {
    const message = answer.body?.message;
    if (typeof message === 'string' && message.length > 0) return message;
    const error = answer.body?.error;
    if (typeof error === 'string' && error.length > 0) return `${fallback} (${error})`;
    return `${fallback} (${answer.status})`;
}

/**
 * Authenticates a headless host via the browser consent flow (`/auth/desktop/*` without loopback), ensures it is paired
 * with the backend with remote controller access enabled, and issues an `XXXX-XXXX` controller pairing code.
 */
export async function setupRemoteAccess(
    store: WorkerStore,
    options: RemoteSetupOptions = {}
): Promise<RemoteSetupResult> {
    const url = (options.url ?? DEFAULT_CLOUD_BACKEND_URL).replace(/\/+$/, '');
    if (!validBackendUrl(url)) throw new Error('A backend URL is https, or http on this machine only');

    const callFetch = options.fetch ?? fetch;
    const wait = options.wait ?? waitFor;
    const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
    const limitMs = options.limitMs ?? SETUP_LIMIT_MS;
    const now = options.now ?? Date.now;

    if (options.signal?.aborted) throw new Error('Remote setup was cancelled');

    const state = randomBytes(32).toString('base64url');
    const started = await callBackendJson(callFetch, url, '/auth/desktop/start', {
        body: { state },
        ca: options.ca,
        signal: options.signal,
    });
    if (!started.ok) {
        if (started.status === 429 || started.status === 409)
            throw new Error('The backend is busy. Try again in a few minutes');
        if (started.status === 426) throw new Error('This backend runs another version of Clowdy');
        throw new Error(failureMessage(started, 'This backend does not offer browser sign-in'));
    }

    const id = started.body?.id;
    const pollSecret = started.body?.pollSecret;
    const backendId = started.body?.backendId;
    const verificationCode = started.body?.verificationCode;
    const expiresAt = typeof started.body?.expiresAt === 'number' ? started.body.expiresAt : now() + 5 * 60_000;

    if (
        typeof id !== 'string' ||
        !TRANSACTION_ID.test(id) ||
        typeof pollSecret !== 'string' ||
        !POLL_SECRET.test(pollSecret) ||
        started.body?.state !== state ||
        typeof backendId !== 'string' ||
        backendId.length === 0 ||
        backendId.length > 200 ||
        typeof verificationCode !== 'string' ||
        !VERIFICATION_CODE.test(verificationCode)
    ) {
        throw new Error('This backend does not offer headless browser sign-in');
    }

    const proof = { id, pollSecret, state };
    const drop = () =>
        callBackendJson(callFetch, url, '/auth/desktop/cancel', {
            body: proof,
            ca: options.ca,
        }).catch(() => undefined);

    const consent = new URL('/', url);
    consent.searchParams.set('desktop', id);
    consent.searchParams.set('state', state);
    options.onPrompt?.({ consentUrl: consent.toString(), verificationCode, expiresAt });

    const deadline = now() + limitMs;
    let clientToken: string | undefined;
    let clientUserId: string | undefined;

    while (!clientToken) {
        await wait(pollIntervalMs, options.signal);
        if (options.signal?.aborted) {
            await drop();
            throw new Error('Remote setup was cancelled');
        }
        if (now() > deadline) {
            await drop();
            throw new Error('The sign-in expired. Try again');
        }

        let polled: { status: number; ok: boolean; body: Record<string, unknown> | undefined };
        try {
            polled = await callBackendJson(callFetch, url, '/auth/desktop/poll', {
                body: proof,
                ca: options.ca,
                signal: options.signal,
            });
        } catch (error) {
            if (options.signal?.aborted) {
                await drop();
                throw new Error('Remote setup was cancelled');
            }
            // Retry transient network errors while waiting for approval.
            if (now() > deadline) throw error;
            continue;
        }

        if (polled.ok) {
            const answer = polled.body;
            if (answer?.status === 'complete') {
                const credential = record(answer.credential);
                const principal = record(credential?.principal);
                const token = credential?.token;
                const userId = principal?.userId;
                if (
                    answer.backendId !== backendId ||
                    answer.state !== state ||
                    typeof token !== 'string' ||
                    token.length === 0 ||
                    principal?.kind !== 'client' ||
                    principal.backendId !== backendId ||
                    typeof userId !== 'string' ||
                    userId.length === 0
                ) {
                    if (typeof token === 'string' && token.length > 0) {
                        await callBackendJson(callFetch, url, '/v1/session/revoke', {
                            method: 'POST',
                            token,
                            ca: options.ca,
                        }).catch(() => undefined);
                    }
                    throw new Error('The backend answered with a credential for another sign-in');
                }
                clientToken = token;
                clientUserId = userId;
                break;
            }
            if (answer?.status === 'cancelled') throw new Error('The sign-in was cancelled');
            if (answer?.status !== 'pending') {
                throw new Error('The backend answered the sign-in in a way this CLI does not know');
            }
        } else if (polled.status === 401) {
            throw new Error('The sign-in expired or was refused. Try again');
        } else if (polled.status !== 0 && polled.status < 500) {
            await drop();
            throw new Error(failureMessage(polled, 'The backend refused the sign-in'));
        }
    }

    try {
        let machine: { id: string; name: string } | undefined;
        let controllerRequired = false;

        const existing = store.membership(backendId);
        if (existing && existing.url === url && (existing.ca ?? null) === (options.ca ?? null)) {
            const current = await callBackendJson(
                callFetch,
                url,
                `/v1/machines/${encodeURIComponent(existing.machineId)}`,
                { method: 'GET', token: clientToken, ca: options.ca, signal: options.signal }
            );
            if (current.ok && current.body) {
                const view = current.body as unknown as BackendMachineView;
                if (view.ownerUserId === clientUserId && typeof view.id === 'string' && typeof view.name === 'string') {
                    machine = { id: view.id, name: view.name };
                    controllerRequired = Boolean(view.controllerRequired);
                }
            }
        }

        if (!machine) {
            const pairing = await callBackendJson(callFetch, url, '/v1/pairings', {
                body: {},
                token: clientToken,
                ca: options.ca,
                signal: options.signal,
            });
            const workerCode = pairing.body?.code;
            if (!pairing.ok || typeof workerCode !== 'string' || !workerCode) {
                throw new Error(failureMessage(pairing, 'Could not create a pairing code for this machine'));
            }
            const paired = await pairWithBackend(store, {
                url,
                code: workerCode,
                name: options.name,
                ca: options.ca,
                fetch: callFetch,
            });
            machine = { id: paired.machine.id, name: paired.machine.name };
            controllerRequired = false;
        }

        const renameNeeded = options.name !== undefined && options.name !== machine.name;
        if (!controllerRequired || renameNeeded) {
            const updated = await callBackendJson(callFetch, url, `/v1/machines/${encodeURIComponent(machine.id)}`, {
                method: 'PATCH',
                body: {
                    controllerRequired: true,
                    ...(renameNeeded && { name: options.name }),
                },
                token: clientToken,
                ca: options.ca,
                signal: options.signal,
            });
            if (!updated.ok || !updated.body) {
                throw new Error(failureMessage(updated, 'Could not enable remote access for this machine'));
            }
            if (typeof updated.body.name === 'string') machine = { id: machine.id, name: updated.body.name };
        }

        const trust = await callBackendJson(callFetch, url, '/v1/client-trust', {
            method: 'GET',
            token: clientToken,
            ca: options.ca,
            signal: options.signal,
        });
        if (trust.ok) return { backendId, machine };
        if (trust.status !== 404) throw new Error(failureMessage(trust, 'Could not check remote access'));

        const created = await callBackendJson(
            callFetch,
            url,
            `/v1/machines/${encodeURIComponent(machine.id)}/controller-pairings`,
            { method: 'POST', body: {}, token: clientToken, ca: options.ca, signal: options.signal }
        );
        const controllerPairing = created.body as unknown as Partial<BackendControllerPairing> | undefined;
        if (
            !created.ok ||
            typeof controllerPairing?.code !== 'string' ||
            typeof controllerPairing.expiresAt !== 'number'
        ) {
            throw new Error(failureMessage(created, 'Could not generate a controller pairing code'));
        }

        return {
            backendId,
            machine,
            code: controllerPairing.code,
            expiresAt: controllerPairing.expiresAt,
        };
    } finally {
        await callBackendJson(callFetch, url, '/v1/session/revoke', {
            method: 'POST',
            token: clientToken,
            ca: options.ca,
        }).catch(() => undefined);
    }
}
