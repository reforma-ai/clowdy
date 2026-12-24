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
import type { BackendId, BackendUser, WorkspaceCapabilities } from '@clowdy/protocol';

/** `local` is the backend this app starts on this computer; there is exactly one, and it cannot be removed. */
export type BackendConnectionKind = 'local' | 'remote';

/**
 * - `starting`: the local backend is being started, or a connection is being checked
 * - `connected`: the last request succeeded with a client credential
 * - `unreachable`: no answer, a TLS failure or a refused connection; `detail` says which
 * - `unauthorized`: the backend refused the credential, or it is not a member (client) credential
 * - `unavailable`: the local backend cannot run in this build (`detail` says why); nothing was started
 * - `signedOut`: a remote connection with no saved credential, after Sign out; Sign in brings one back
 */
export type BackendConnectionStatus =
    | 'starting'
    | 'connected'
    | 'unreachable'
    | 'unauthorized'
    | 'unavailable'
    | 'signedOut';

export interface BackendSsh {
    host: string;
    user?: string;
    port?: number;
    identityFile?: string;
}

export interface BackendConnection {
    /** Desktop-local id of the connection (`local` for the local one, `cloud` for Clowdy Cloud). Never a backend's own id. */
    id: string;
    kind: BackendConnectionKind;
    /** Built-in connections (`This computer`, `Clowdy Cloud`) are always listed, cannot be removed or renamed, and hide their address. */
    builtin?: boolean;
    ssh?: BackendSsh;
    /** What the person called it; `This computer` for the local one. */
    name: string;
    /** Base URL without a trailing slash: `http://127.0.0.1:<port>` for the local one, `https://…` for a remote one. */
    url: string;
    /** The backend's own id, once it answered `GET /v1/identity`; null before. */
    backendId: BackendId | null;
    /** Verified local process advertisement for remote enrollment; never the private endpoint */
    networkUrl?: string;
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
/**
 * How main starts its refusal of an SSH host that is new to this computer, followed by the fingerprint it saw. The form shows it as
 * the trust step it is, not as a failure, and never fills the field from it: the person checks the fingerprint independently.
 */
export const SSH_FINGERPRINT_PROMPT = 'Verify the SSH host fingerprint independently, then enter it to confirm';

export interface BackendRemoteInput {
    id?: string;
    ssh?: BackendSsh;
    fingerprint?: string;
    name: string;
    url: string;
    token: string;
    /** PEM text of the certificate authority to pin, for a self-signed backend. */
    ca?: string;
}

/**
 * Signing in with the browser: main starts a desktop authorization on the backend, opens its web page in the system browser
 * with only the transaction id and a random state, and polls until the person approves there. The credential never reaches
 * the page. Either a new backend (`name`, `url`, optional `ca`) or a saved remote connection (`connectionId`) to sign in again.
 */
export type BackendSignInInput = { name: string; url: string; ca?: string } | { connectionId: string };

/**
 * The sign-in waiting for the browser, as the page may show it: the code the person types on the backend's consent page, and
 * which backend asked. Never the poll secret, the state or a credential.
 */
export interface BackendSignInPending {
    /** The saved connection it signs in again; null for a new backend. */
    connectionId: string | null;
    /** The backend's origin. */
    url: string;
    /** `XXXX-XXXX`. */
    verificationCode: string;
    /** True when the desktop is listening on a local loopback port, so the user does not need to copy the code. */
    loopback?: boolean;
    /** When the desktop stops waiting, by this computer's clock. */
    expiresAt: number;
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
    binary?: { bytes: ArrayBuffer; mediaType: string };
}

/**
 * The backend's answer. A transport failure (unreachable, TLS, timeout) is `{ ok: false, status: 0, error: 'unreachable' }`.
 * Error bodies of the backend come through as `error` and `message` (`unauthorized`, `forbidden`, `invalid`, `not_found`,
 * `conflict`).
 */
export type BackendResponse<T = unknown> =
    | { ok: true; status: number; body: T }
    | { ok: false; status: number; error: string; message?: string };

export type BackendBinaryResponse =
    | { ok: true; status: number; mediaType: string; bytes: ArrayBuffer }
    | { ok: false; status: number; error: string; message?: string };

export type BackendWorkspaceStatus = 'idle' | 'connecting' | 'connected' | 'offline' | 'revoked' | 'incompatible';

export interface BackendWorkspaceBinding {
    daemonId: string;
    url: string;
    token: string;
    status: BackendWorkspaceStatus;
    backendTunnel?: boolean;
    capabilities?: WorkspaceCapabilities;
    /** Single-flight bearer refresh for direct backend-tunneled sessions (Web). */
    refreshToken?: () => Promise<string | null>;
}

/** `window.desktop.backends`. */
export interface BackendsBridge {
    /** Desktop: reads durable JSON for an account-scoped key; absent entries return null. */
    readCache?: (key: string) => Promise<string | null>;
    /** Desktop: atomically persists JSON for an account-scoped key; null deletes the entry. */
    writeCache?: (key: string, value: string | null) => Promise<void>;
    list: () => Promise<BackendConnection[]>;
    /** Opens only the registered backend origin after checking identity and the requested scope */
    openAdministration: (connectionId: string, scope?: { organizationId: string; spaceId?: string }) => Promise<void>;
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
    readBinary?: (request: Omit<BackendRequest, 'body' | 'binary'>) => Promise<BackendBinaryResponse>;
    /**
     * Signs in with the browser and saves the credential (`BackendSignInInput`). Resolves with the connection once the person
     * approved in the browser; rejects when it is cancelled, expires (five minutes), or the backend's answer does not match the
     * sign-in this app started. One sign-in at a time: starting another cancels the one waiting.
     */
    signIn: (input: BackendSignInInput) => Promise<BackendConnection>;
    /**
     * Cancels the sign-in that is waiting. Resolves true when it was cancelled; false when none was waiting or the browser had
     * already approved it, in which case the sign-in finishes and saves its credential.
     */
    cancelSignIn: () => Promise<boolean>;
    /** The sign-in waiting for the browser, or null. */
    pendingSignIn: () => Promise<BackendSignInPending | null>;
    /** The waiting sign-in changed (its code arrived, or it ended). Returns a function that stops listening. */
    onSignInChange: (listener: (pending: BackendSignInPending | null) => void) => () => void;
    /**
     * Signs a remote connection out: first revokes its credential on the backend (`POST /v1/session/revoke` with that
     * credential), then forgets it on this computer, and the connection stays listed as `signedOut`. A backend that answers
     * 401 no longer knows the credential, which counts as revoked. A backend that cannot be reached, or refuses otherwise,
     * rejects the call and keeps the credential, so Sign out can be tried again. A credential that can no longer be unlocked
     * here cannot be sent, so it is only forgotten. This computer's machine enrollment is not touched. Rejects for the local
     * connection.
     */
    signOut: (id: string) => Promise<BackendConnection>;
    /** Ensures a local loopback proxy for an enrolled machine's daemon exists and returns its random loopback credential. */
    ensureWorkspace?: (input: { connectionId: string; machineId: string }) => Promise<BackendWorkspaceBinding>;
    /** Desktop profile preference for outgoing workspace connections and saved SSH tunnels. */
    remoteDevicesPaused?: () => Promise<boolean>;
    setRemoteDevicesPaused?: (paused: boolean) => Promise<void>;
    onRemoteDevicesPausedChange?: (listener: (paused: boolean) => void) => () => void;
    /** Reports status updates for open enrolled workspace proxies. */
    onWorkspaceStatus?: (listener: (event: { daemonId: string; status: BackendWorkspaceStatus }) => void) => () => void;
    /** The list or a status changed. Returns a function that stops listening. */
    onChange: (listener: (connections: BackendConnection[]) => void) => () => void;
}

export const BACKEND_CHANNELS = {
    readCache: 'desktop:backends-read-cache',
    writeCache: 'desktop:backends-write-cache',
    list: 'desktop:backends-list',
    openAdministration: 'desktop:backends-open-administration',
    addRemote: 'desktop:backends-add-remote',
    rename: 'desktop:backends-rename',
    leave: 'desktop:backends-leave',
    remove: 'desktop:backends-remove',
    retry: 'desktop:backends-retry',
    request: 'desktop:backends-request',
    readBinary: 'desktop:backends-read-binary',
    signIn: 'desktop:backends-sign-in',
    cancelSignIn: 'desktop:backends-cancel-sign-in',
    signOut: 'desktop:backends-sign-out',
    pendingSignIn: 'desktop:backends-pending-sign-in',
    ensureWorkspace: 'desktop:backends-ensure-workspace',
    remoteDevicesPaused: 'desktop:backends-remote-devices-paused',
    setRemoteDevicesPaused: 'desktop:backends-set-remote-devices-paused',
    remoteDevicesPausedChanged: 'desktop:backends-remote-devices-paused-changed',
    /** Main to renderer: an open enrolled workspace proxy status changed. */
    workspaceStatus: 'desktop:backends-workspace-status',
    /** Main to renderer: the `BackendSignInPending | null` changed. */
    signInChanged: 'desktop:backends-sign-in-changed',
    /** Main to renderer: the `BackendConnection[]` changed. */
    changed: 'desktop:backends-changed',
} as const;

/** The local connection's fixed id. */
export const LOCAL_BACKEND_CONNECTION_ID = 'local';

/** The built-in Clowdy Cloud connection's fixed id. */
export const CLOUD_BACKEND_CONNECTION_ID = 'cloud';

/** Display name for the built-in Clowdy Cloud connection. */
export const CLOUD_BACKEND_NAME = 'Clowdy Cloud';

/** Built-in connections (`This computer` and `Clowdy Cloud`) cannot be removed or renamed and hide their address in the UI. */
export const isBuiltinConnection = (connection: Pick<BackendConnection, 'id' | 'kind' | 'builtin'>): boolean =>
    Boolean(connection.builtin) || connection.kind === 'local' || connection.id === CLOUD_BACKEND_CONNECTION_ID;
