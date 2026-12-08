import { randomBytes } from 'node:crypto';

import { BACKEND_TOKEN } from './secrets';

import type { BackendResponse } from '../../shared/backends';
import type { BackendCall, BackendTarget } from './client';

/** How often the desktop asks whether the browser approved. */
export const SIGN_IN_POLL_MS = 2000;
/** The backend keeps a desktop authorization five minutes; the desktop stops waiting a little after. */
export const SIGN_IN_LIMIT_MS = 5 * 60_000 + 10_000;

const TRANSACTION_ID = /^[A-Za-z0-9-]{8,128}$/;
const POLL_SECRET = /^[A-Za-z0-9_-]{20,200}$/;
/** What `start` gives to show: `XXXX-XXXX` without 0/O and 1/I. */
export const VERIFICATION_CODE = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
const LIFETIME_MS = 5 * 60_000;

/**
 * `POST /v1/session/revoke` with the credential itself: `revoked` when the backend dropped it, `gone` when it no longer
 * knew it (401), `failed` when it could not say (offline, TLS, another refusal).
 */
export async function revokeOwnCredential(
    call: (target: BackendTarget, call: BackendCall) => Promise<BackendResponse>,
    target: BackendTarget
): Promise<'revoked' | 'gone' | 'failed'> {
    const response = await call(target, { method: 'POST', path: '/v1/session/revoke', timeoutMs: 8000 }).catch(
        () => undefined
    );

    if (response?.ok) return 'revoked';

    return response?.status === 401 ? 'gone' : 'failed';
}

export type SignInFailure = 'cancelled' | 'expired' | 'refused' | 'unreachable' | 'unsupported' | 'mismatch';

export class SignInError extends Error {
    constructor(
        readonly reason: SignInFailure,
        message: string
    ) {
        super(message);
    }
}

export const isCancelled = (error: unknown): boolean => error instanceof SignInError && error.reason === 'cancelled';

/** What a completed browser sign-in gives: a client credential of `backendId` for `userId`. */
export interface SignedIn {
    backendId: string;
    userId: string;
    token: string;
    /** When the backend stops accepting the credential, in milliseconds since the epoch (the backend's clock). */
    expiresAt: number;
}

export interface DesktopSignInOptions {
    /** The backend's exact origin, as checked by `checkBackendUrl` or saved with the connection. */
    url: string;
    ca: string | null;
    /** Throws when the backend that answered is not the one meant (another backend at a saved address, this computer's own). */
    checkBackend: (backendId: string) => void;
    call: (target: BackendTarget, call: BackendCall) => Promise<BackendResponse>;
    /** Opens the page in the system browser. */
    open: (url: string) => Promise<void>;
    /** The code the person types on the consent page, before the page opens; never the poll secret or the state. */
    onPending?: (pending: { verificationCode: string; expiresAt: number }) => void;
    /** Resolves after `ms`, or early once `signal` aborts. */
    wait?: (ms: number, signal: AbortSignal) => Promise<void>;
    now?: () => number;
}

function waitFor(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
        if (signal.aborted) {
            resolve();

            return;
        }

        const timer = setTimeout(done, ms);

        function done() {
            clearTimeout(timer);
            signal.removeEventListener('abort', done);
            resolve();
        }

        signal.addEventListener('abort', done, { once: true });
    });
}

const record = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;

/** The page of the backend's web surface that asks the person to approve: the root, with only the transaction id and the state. */
export function consentUrl(origin: string, id: string, state: string): string {
    const url = new URL('/', origin);

    url.searchParams.set('desktop', id);
    url.searchParams.set('state', state);

    return url.toString();
}

/**
 * One browser sign-in (`/auth/desktop/*` of `auth-contract.md`): start a transaction with a random state, open the backend's
 * consent page, poll until it completes, and check that the credential is a client one of the backend that started it, for the
 * same state. The poll secret and the credential stay in this object and in its result; neither goes into the URL.
 *
 * Cancel races a poll that may be in flight. A poll that already returned the credential wins: the sign-in completes and
 * `cancel` resolves false, so a credential the backend issued is never thrown away. Otherwise no further poll starts and the
 * backend is told to drop the transaction.
 */
export class DesktopSignIn {
    readonly done: Promise<SignedIn>;
    readonly #options: DesktopSignInOptions;
    readonly #wake = new AbortController();
    readonly #wait: (ms: number, signal: AbortSignal) => Promise<void>;
    readonly #now: () => number;
    #cancelled = false;

    constructor(options: DesktopSignInOptions) {
        this.#options = options;
        this.#wait = options.wait ?? waitFor;
        this.#now = options.now ?? Date.now;
        // Once cancelled, a failure is reported as the cancel it follows from; a completed sign-in still completes.
        this.done = this.#run().catch((error: unknown) => {
            throw this.#cancelled && !(error instanceof SignInError && error.reason === 'mismatch')
                ? cancelled()
                : error;
        });
        // The owner awaits `done`; this keeps an unobserved rejection from surfacing while nobody listens yet.
        this.done.catch(() => undefined);
    }

    /** Resolves true when this sign-in ended cancelled, false when it completed or failed some other way first. */
    cancel(): Promise<boolean> {
        this.#cancelled = true;
        this.#wake.abort();

        return this.done.then(
            () => false,
            error => isCancelled(error)
        );
    }

    #target(): BackendTarget {
        return { url: this.#options.url, ca: this.#options.ca };
    }

    async #run(): Promise<SignedIn> {
        const state = randomBytes(32).toString('base64url');
        const started = await this.#options.call(this.#target(), {
            method: 'POST',
            path: '/auth/desktop/start',
            body: { state },
            timeoutMs: 8000,
        });

        if (!started.ok) throw startFailure(started);

        const body = record(started.body);
        const id = body?.id;
        const pollSecret = body?.pollSecret;
        const backendId = body?.backendId;
        const verificationCode = body?.verificationCode;

        if (
            typeof id !== 'string' ||
            !TRANSACTION_ID.test(id) ||
            typeof pollSecret !== 'string' ||
            !POLL_SECRET.test(pollSecret) ||
            body?.state !== state ||
            typeof backendId !== 'string' ||
            backendId.length === 0 ||
            backendId.length > 200
        ) {
            throw new SignInError('unsupported', 'This backend does not offer browser sign-in');
        }

        const proof = { id, pollSecret, state };

        try {
            // A backend without the code predates the consent check that needs it: do not open a page that cannot finish.
            if (typeof verificationCode !== 'string' || !VERIFICATION_CODE.test(verificationCode)) {
                throw new SignInError('unsupported', 'Update this backend to sign in with the browser');
            }

            this.#options.checkBackend(backendId);

            if (this.#cancelled) throw cancelled();

            this.#options.onPending?.({ verificationCode, expiresAt: this.#now() + LIFETIME_MS });

            await this.#options.open(consentUrl(this.#options.url, id, state));
        } catch (error) {
            await this.#drop(proof);

            throw error;
        }

        const deadline = this.#now() + SIGN_IN_LIMIT_MS;

        for (;;) {
            if (!this.#cancelled) await this.#wait(SIGN_IN_POLL_MS, this.#wake.signal);

            if (this.#cancelled) {
                await this.#drop(proof);

                throw cancelled();
            }

            if (this.#now() > deadline) {
                await this.#drop(proof);

                throw new SignInError('expired', 'The sign-in expired. Try again');
            }

            const polled = await this.#options.call(this.#target(), {
                method: 'POST',
                path: '/auth/desktop/poll',
                body: proof,
                timeoutMs: 8000,
            });

            if (polled.ok) {
                const answer = record(polled.body);

                // A credential the backend issued completes the sign-in, even when cancel came while the poll was out.
                if (answer?.status === 'complete') {
                    try {
                        return completion(answer, backendId, state);
                    } catch (error) {
                        // A credential the backend issued but this sign-in refuses is revoked, not left valid.
                        const token = record(answer.credential)?.token;

                        if (typeof token === 'string' && BACKEND_TOKEN.test(token)) {
                            await revokeOwnCredential(this.#options.call, { ...this.#target(), token });
                        }

                        throw error;
                    }
                }

                if (answer?.status === 'cancelled') throw cancelled();

                if (answer?.status !== 'pending') {
                    throw new SignInError(
                        'mismatch',
                        'The backend answered the sign-in in a way this app does not know'
                    );
                }
            } else if (polled.status === 401) {
                // The transaction is gone: it expired, was cancelled elsewhere, or the account cannot sign in now.
                throw new SignInError('refused', 'The sign-in expired or was refused. Try again');
            } else if (polled.status !== 0 && polled.status < 500) {
                await this.#drop(proof);

                throw new SignInError('refused', 'The backend refused the sign-in');
            }
            // No answer or a server error: keep waiting until the deadline.
        }
    }

    /** Best effort: asks the backend to drop the transaction. A transaction already completed or expired answers 401. */
    async #drop(proof: { id: string; pollSecret: string; state: string }): Promise<void> {
        await this.#options
            .call(this.#target(), { method: 'POST', path: '/auth/desktop/cancel', body: proof, timeoutMs: 8000 })
            .catch(() => undefined);
    }
}

const cancelled = () => new SignInError('cancelled', 'The sign-in was cancelled');

function startFailure(response: Extract<BackendResponse, { ok: false }>): SignInError {
    if (response.status === 0) {
        return new SignInError(
            'unreachable',
            response.message ? `No answer from the backend (${response.message})` : 'No answer from the backend'
        );
    }

    if (response.status === 429 || response.status === 409)
        return new SignInError('refused', 'The backend is busy. Try again in a few minutes');

    if (response.status === 426) return new SignInError('unsupported', 'This backend runs another version of Clowdy');

    return new SignInError('unsupported', 'This backend does not offer browser sign-in');
}

/** The credential of a completed poll, accepted only for the backend and the state this sign-in started with. */
function completion(answer: Record<string, unknown>, backendId: string, state: string): SignedIn {
    const credential = record(answer.credential);
    const principal = record(credential?.principal);
    const token = credential?.token;
    const userId = principal?.userId;

    if (
        answer.backendId !== backendId ||
        answer.state !== state ||
        typeof token !== 'string' ||
        !BACKEND_TOKEN.test(token) ||
        principal?.kind !== 'client' ||
        principal.backendId !== backendId ||
        typeof userId !== 'string' ||
        userId.length === 0 ||
        userId.length > 200
    ) {
        throw new SignInError('mismatch', 'The backend answered with a credential for another sign-in');
    }

    return {
        backendId,
        userId,
        token,
        expiresAt: typeof answer.expiresAt === 'number' ? answer.expiresAt : 0,
    };
}
