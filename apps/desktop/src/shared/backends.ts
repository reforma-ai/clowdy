/**
 * Collaboration backends the desktop is connected to, all at once (Stage 7 of `.briefback/distributed-backend/plan.md`).
 *
 * Main owns the list and every credential: the page names a connection only by its `id`, and main adds the bearer and the
 * protocol header to each request it forwards (`BackendsBridge.request`). The local backend is started by main on this
 * computer, with its own lifecycle: it keeps running when the app quits, like the daemon. A self-hosted backend is added
 * with its URL and a member credential, which main keeps encrypted with the system keychain. Removing a connection forgets
 * it on this computer only: data on the backend stays where it is. Leaving revokes this computer's machine on the backend
 * first (`leave`); Remove does that too when this computer is enrolled there.
 */
import type { BackendId, BackendUser } from '@clowdy/protocol';

/** `local` is the backend this app starts on this computer; there is exactly one, and it cannot be removed. */
export type BackendConnectionKind = 'local' | 'remote';

/**
 * - `starting`: the local backend is being started, or a connection is being checked
 * - `connected`: the last request succeeded with a client credential
 * - `unreachable`: no answer, a TLS failure or a refused connection; `detail` says which
 * - `unauthorized`: the backend refused the credential, or it is not a member (client) credential
 * - `unavailable`: the local backend cannot run in this build (`detail` says why); nothing was started
 */
export type BackendConnectionStatus = 'starting' | 'connected' | 'unreachable' | 'unauthorized' | 'unavailable';

export interface BackendConnection {
    /** Desktop-local id of the connection (`local` for the local one). Never a backend's own id. */
    id: string;
    kind: BackendConnectionKind;
    /** What the person called it; `This computer` for the local one. */
    name: string;
    /** Base URL without a trailing slash: `http://127.0.0.1:<port>` for the local one, `https://…` for a remote one. */
    url: string;
    /** The backend's own id, once it answered `GET /v1/identity`; null before. */
    backendId: BackendId | null;
    /** The member this computer acts as on that backend; null before the first answer. */
    user: BackendUser | null;
    /** PEM of a pinned self-signed certificate authority, when the person gave one. Not a secret. */
    ca: string | null;
    status: BackendConnectionStatus;
    /** Why it is not connected, as a sentence for the page (no trailing period). */
    detail?: string;
    /**
     * Set when this computer left the backend here but the backend has not confirmed the revocation of its machine: the
     * worker no longer connects, yet the machine stays enrolled there until a later `retry` or `remove` revokes it. Never set
     * when the backend confirmed (or already did not know the machine). Kept in `connections.json`, never with a credential.
     */
    revocationPending?: { machineId: string };
}

/** Adding a self-hosted backend. The token is a member credential printed by `admin.ts user-create`. */
export interface BackendRemoteInput {
    name: string;
    url: string;
    token: string;
    /** PEM text of the certificate authority to pin, for a self-signed backend. */
    ca?: string;
}

export type BackendMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

/**
 * One request to a backend route, sent by main with the connection's credential. `path` starts with `/v1/` and may carry a
 * query; `/v1/pair` and `/v1/worker/connect` are refused (they are not client routes).
 */
export interface BackendRequest {
    connectionId: string;
    method: BackendMethod;
    path: string;
    body?: unknown;
}

/**
 * The backend's answer. A transport failure (unreachable, TLS, timeout) is `{ ok: false, status: 0, error: 'unreachable' }`.
 * Error bodies of the backend come through as `error` and `message` (`unauthorized`, `forbidden`, `invalid`, `not_found`,
 * `conflict`).
 */
export type BackendResponse<T = unknown> =
    | { ok: true; status: number; body: T }
    | { ok: false; status: number; error: string; message?: string };

/** `window.desktop.backends`. */
export interface BackendsBridge {
    list: () => Promise<BackendConnection[]>;
    /** Checks the URL and the credential (`GET /v1/identity` must name a client), then saves the connection. Rejects with a message. */
    addRemote: (input: BackendRemoteInput) => Promise<BackendConnection>;
    rename: (id: string, name: string) => Promise<BackendConnection>;
    /**
     * Revokes this computer's machine on that backend (`DELETE /v1/machines/:id` with the member credential) and drops this
     * computer's worker membership, so it stops connecting. Resolves with the connection: when the backend could not confirm
     * (offline, refused), the membership is dropped anyway and `revocationPending` is set, to be retried on the next start or
     * `retry`. Rejects for the local connection (this computer is always paired with its own backend), or when the daemon
     * cannot say whether this computer is enrolled.
     */
    leave: (id: string) => Promise<BackendConnection>;
    /**
     * Forgets a remote connection and its credential on this computer. The local one cannot be removed. When this computer is
     * enrolled on that backend (or a revocation is pending) it leaves first, and the connection is forgotten only once the
     * revocation succeeded: otherwise it stays listed with `revocationPending` and this rejects, so Remove can be tried again.
     */
    remove: (id: string) => Promise<void>;
    /** Checks the connection again; for the local one, starts the backend when it is not running. */
    retry: (id: string) => Promise<BackendConnection>;
    request: <T = unknown>(request: BackendRequest) => Promise<BackendResponse<T>>;
    /** The list or a status changed. Returns a function that stops listening. */
    onChange: (listener: (connections: BackendConnection[]) => void) => () => void;
}

export const BACKEND_CHANNELS = {
    list: 'desktop:backends-list',
    addRemote: 'desktop:backends-add-remote',
    rename: 'desktop:backends-rename',
    leave: 'desktop:backends-leave',
    remove: 'desktop:backends-remove',
    retry: 'desktop:backends-retry',
    request: 'desktop:backends-request',
    /** Main to renderer: the `BackendConnection[]` changed. */
    changed: 'desktop:backends-changed',
} as const;

/** The local connection's fixed id. */
export const LOCAL_BACKEND_CONNECTION_ID = 'local';
