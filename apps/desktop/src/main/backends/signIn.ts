import { randomBytes } from 'node:crypto';
import { createServer, type Server, type ServerResponse } from 'node:http';

import { BACKEND_TOKEN } from './secrets';

import type { BackendResponse } from '../../shared/backends';
import type { BackendCall, BackendTarget } from './client';

/** How often the desktop asks whether the browser approved. */
export const SIGN_IN_POLL_MS = 2000;
/** The backend keeps a desktop authorization five minutes; the desktop stops waiting a little after. */
export const SIGN_IN_LIMIT_MS = 5 * 60_000 + 10_000;

const TRANSACTION_ID = /^[A-Za-z0-9-]{8,128}$/;
const POLL_SECRET = /^[A-Za-z0-9_-]{20,200}$/;
const GRANT = /^[A-Za-z0-9_-]{16,256}$/;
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
    /** The code the person types on the consent page (or loopback flag when no manual code is needed), before the page opens; never the poll secret or the state. */
    onPending?: (pending: { verificationCode: string; expiresAt: number; loopback?: boolean }) => void;
    /** Listen on an ephemeral localhost port for an automatic browser callback (default true). */
    loopback?: boolean;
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

/** The page of the backend's web surface that asks the person to approve: the root, with transaction id, state, and optional loopback port. */
export function consentUrl(origin: string, id: string, state: string, port?: number): string {
    const url = new URL('/', origin);

    url.searchParams.set('desktop', id);
    url.searchParams.set('state', state);
    if (port !== undefined) url.searchParams.set('port', String(port));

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
        const loopback =
            this.#options.loopback === false ? undefined : await startLoopbackServer(state).catch(() => undefined);
        let loopbackOutcome: Promise<SignedIn> | undefined;
        let resolveLoopback:
            | ((value: { kind: 'done'; signed: SignedIn } | { kind: 'error'; error: unknown }) => void)
            | undefined;
        const loopbackDone = loopback
            ? new Promise<{ kind: 'done'; signed: SignedIn } | { kind: 'error'; error: unknown }>(resolve => {
                  resolveLoopback = resolve;
              })
            : undefined;

        loopback?.onCallback((grant, response) => {
            if (loopbackOutcome) {
                void loopbackOutcome.then(
                    () => sendLoopbackHtml(response, 200, LOOPBACK_SUCCESS_HTML),
                    () => sendLoopbackHtml(response, 409, LOOPBACK_ERROR_HTML)
                );
                return;
            }

            const attempt = this.#options
                .call(this.#target(), {
                    method: 'POST',
                    path: '/auth/desktop/poll',
                    body: { ...proof, grant },
                    timeoutMs: 8000,
                })
                .then(polled => {
                    if (!polled.ok) {
                        if (polled.status === 401 || polled.status === 409) {
                            throw new SignInError('refused', 'The sign-in expired or was refused. Try again');
                        }
                        throw new SignInError('refused', 'The backend refused the sign-in');
                    }
                    const answer = record(polled.body);
                    if (answer?.status !== 'complete') {
                        throw new SignInError(
                            'mismatch',
                            'The backend answered the sign-in in a way this app does not know'
                        );
                    }
                    return completion(answer, backendId, state);
                });

            loopbackOutcome = attempt;
            void attempt.then(
                signed => {
                    sendLoopbackHtml(response, 200, LOOPBACK_SUCCESS_HTML);
                    resolveLoopback?.({ kind: 'done', signed });
                    this.#wake.abort();
                },
                error => {
                    sendLoopbackHtml(response, 409, LOOPBACK_ERROR_HTML);
                    resolveLoopback?.({ kind: 'error', error });
                    this.#wake.abort();
                }
            );
        });

        try {
            // A backend without the code predates the consent check that needs it: do not open a page that cannot finish.
            if (typeof verificationCode !== 'string' || !VERIFICATION_CODE.test(verificationCode)) {
                throw new SignInError('unsupported', 'Update this backend to sign in with the browser');
            }

            this.#options.checkBackend(backendId);

            if (this.#cancelled) throw cancelled();

            this.#options.onPending?.({
                verificationCode,
                expiresAt: this.#now() + LIFETIME_MS,
                ...(loopback && { loopback: true }),
            });

            await this.#options.open(consentUrl(this.#options.url, id, state, loopback?.port));
        } catch (error) {
            await loopback?.close();
            await this.#drop(proof);

            throw error;
        }

        const deadline = this.#now() + SIGN_IN_LIMIT_MS;

        try {
            for (;;) {
                const waitOutcome = await (loopbackDone
                    ? Promise.race([
                          this.#wait(SIGN_IN_POLL_MS, this.#wake.signal).then(() => ({ kind: 'tick' as const })),
                          loopbackDone,
                      ])
                    : this.#wait(SIGN_IN_POLL_MS, this.#wake.signal).then(() => ({ kind: 'tick' as const })));

                if (waitOutcome.kind === 'done') return waitOutcome.signed;
                if (waitOutcome.kind === 'error') throw waitOutcome.error;

                if (this.#cancelled) {
                    if (loopbackOutcome) return await loopbackOutcome;
                    await this.#drop(proof);

                    throw cancelled();
                }

                if (this.#now() > deadline) {
                    if (loopbackOutcome) return await loopbackOutcome;
                    await this.#drop(proof);

                    throw new SignInError('expired', 'The sign-in expired. Try again');
                }

                if (loopbackOutcome) return await loopbackOutcome;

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
                    if (loopbackOutcome) return await loopbackOutcome;
                    // The transaction is gone: it expired, was cancelled elsewhere, or the account cannot sign in now.
                    throw new SignInError('refused', 'The sign-in expired or was refused. Try again');
                } else if (polled.status !== 0 && polled.status < 500) {
                    await this.#drop(proof);

                    throw new SignInError('refused', 'The backend refused the sign-in');
                }
                // No answer or a server error: keep waiting until the deadline.
            }
        } finally {
            await loopback?.close();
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

const LOOPBACK_SUCCESS_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Clowdy desktop is signed in</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f8f7f5; color: #1b1c1d; }
  @media (prefers-color-scheme: dark) { body { background: #171718; color: #f8f7f5; } .card { background: #202022; border-color: rgba(255,255,255,0.1); } .muted { color: rgba(248,247,245,0.68); } }
  .card { max-width: 24rem; padding: 2rem; border-radius: 0.75rem; border: 1px solid rgba(27,28,29,0.1); background: #fff; text-align: center; }
  h1 { margin: 0 0 0.5rem; font-size: 1.125rem; font-weight: 500; }
  .muted { margin: 0; font-size: 0.875rem; color: rgba(27,28,29,0.65); }
</style>
</head>
<body>
  <main class="card">
    <h1>Clowdy desktop is signed in</h1>
    <p class="muted">You can close this page and return to Clowdy</p>
  </main>
</body>
</html>`;

const LOOPBACK_ERROR_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign-in could not be completed</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f8f7f5; color: #1b1c1d; }
  @media (prefers-color-scheme: dark) { body { background: #171718; color: #f8f7f5; } .card { background: #202022; border-color: rgba(255,255,255,0.1); } .muted { color: rgba(248,247,245,0.68); } }
  .card { max-width: 24rem; padding: 2rem; border-radius: 0.75rem; border: 1px solid rgba(27,28,29,0.1); background: #fff; text-align: center; }
  h1 { margin: 0 0 0.5rem; font-size: 1.125rem; font-weight: 500; }
  .muted { margin: 0; font-size: 0.875rem; color: rgba(27,28,29,0.65); }
</style>
</head>
<body>
  <main class="card">
    <h1>Sign-in could not be completed</h1>
    <p class="muted">Return to Clowdy and try again</p>
  </main>
</body>
</html>`;

function sendLoopbackHtml(response: ServerResponse, status: number, body: string): void {
    if (response.writableEnded) return;
    response.writeHead(status, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
    });
    response.end(body);
}

interface LoopbackListener {
    port: number;
    onCallback: (handler: (grant: string, response: ServerResponse) => void) => void;
    close: () => Promise<void>;
}

async function startLoopbackServer(expectedState: string): Promise<LoopbackListener> {
    let handler: ((grant: string, response: ServerResponse) => void) | undefined;
    const server: Server = createServer((request, response) => {
        if (request.method !== 'GET') {
            response.writeHead(404);
            response.end();
            return;
        }
        const url = new URL(request.url ?? '/', 'http://127.0.0.1');
        if (url.pathname !== '/callback') {
            response.writeHead(404);
            response.end();
            return;
        }
        const state = url.searchParams.get('state');
        const grant = url.searchParams.get('grant');
        if (state !== expectedState || !grant || !GRANT.test(grant) || !handler) {
            sendLoopbackHtml(response, 400, LOOPBACK_ERROR_HTML);
            return;
        }
        handler(grant, response);
    });

    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            server.off('error', reject);
            resolve();
        });
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
        await new Promise(resolve => server.close(resolve));
        throw new Error('Could not determine loopback port');
    }

    let closed = false;
    return {
        port: address.port,
        onCallback(next) {
            handler = next;
        },
        close() {
            if (closed) return Promise.resolve();
            closed = true;
            server.closeAllConnections?.();
            return new Promise<void>(resolve => server.close(() => resolve()));
        },
    };
}
