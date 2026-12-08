import { BACKEND_PROTOCOL_VERSION, type BackendIdentity, type BackendUser } from '@clowdy/protocol';

import { LOCAL_BACKEND_CONNECTION_ID } from '../../shared/backends';
import { type BackendTarget, callBackend } from './client';
import { newBackendConnectionId } from './ids';
import { BACKEND_TOKEN, type BackendSecrets } from './secrets';
import { type ConnectionStore, type StoredConnection } from './store';

import type {
    BackendConnection,
    BackendConnectionStatus,
    BackendMethod,
    BackendRemoteInput,
    BackendRequest,
    BackendResponse,
    BackendsBridge,
} from '../../shared/backends';
import type { BackendCall } from './client';
import type { DaemonCall, LocalBackendResult } from './localBackend';

export const BACKEND_METHODS: readonly BackendMethod[] = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'];
const MAX_PATH = 2048;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_CA = 64 * 1024;
const LOCAL_NAME = 'This computer';
const REVOCATION_PENDING_DETAIL = 'This computer is disconnected here but still enrolled on the backend';

export class BackendInputError extends Error {}

/** Routes that are not a member's: pairing redeems a code without a credential, and the worker socket is the machines'. */
const REFUSED_PATHS = new Set(['/v1/pair', '/v1/worker/connect']);

/**
 * The path of a request the page asks main to forward: `/v1/…` with an optional query, on the backend the connection names.
 * It must not climb (`..`), double a slash, carry an escaped slash or dot, or name the routes that are not a member's.
 */
export function checkBackendPath(value: unknown): string {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATH) {
        throw new BackendInputError('The request path is not valid');
    }

    // Printable ASCII only, and none of the characters that change where a request goes.
    if (!/^\/v1\/[\x21-\x7e]*$/.test(value) || value.includes('#') || value.includes('\\')) {
        throw new BackendInputError('The request path is not valid');
    }

    const [pathname] = value.split('?') as [string];

    if (
        pathname.includes('//') ||
        /%(2e|2f|5c|00)/i.test(pathname) ||
        pathname.split('/').some(segment => segment === '.' || segment === '..')
    ) {
        throw new BackendInputError('The request path is not valid');
    }

    if (REFUSED_PATHS.has(pathname.replace(/\/+$/, '').toLowerCase())) {
        throw new BackendInputError('That route is not a member route');
    }

    return value;
}

const isLoopbackHost = (host: string) => host === 'localhost' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);

/** The origin of a backend the person typed: https, or http on this computer only; no credentials, path, query or fragment. */
export function checkBackendUrl(value: unknown): string {
    if (typeof value !== 'string' || value.length > 2048) throw new BackendInputError('Enter the backend address');

    let url: URL;

    try {
        url = new URL(value.trim());
    } catch {
        throw new BackendInputError('Enter the backend address');
    }

    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHost(url.hostname))) {
        throw new BackendInputError('Use an https address; http works only for this computer');
    }

    if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
        throw new BackendInputError('Enter only the address, such as https://backend.example:8443');
    }

    return url.origin;
}

interface Entry {
    status: BackendConnectionStatus;
    detail?: string;
    backendId: string | null;
    user: BackendUser | null;
}

export interface BackendServiceDeps {
    store: ConnectionStore;
    secrets: BackendSecrets;
    /** Starts or finds the local backend; resolves with what is there. */
    startLocal: () => Promise<LocalBackendResult>;
    /** This computer's daemon API (its worker memberships), or undefined while no daemon runs. Used to leave a backend. */
    daemon?: () => Promise<DaemonCall | undefined>;
    call?: (target: BackendTarget, call: BackendCall) => Promise<BackendResponse>;
    log?: (message: string) => void;
}

/**
 * The backends this app is connected to: the local one, and the self-hosted ones the person added. It owns every credential;
 * the page names a connection by its id and main adds the bearer (`request`). A status follows what the last request found.
 */
export class BackendService implements BackendsBridge {
    readonly #store: ConnectionStore;
    readonly #secrets: BackendSecrets;
    readonly #startLocal: () => Promise<LocalBackendResult>;
    readonly #call: NonNullable<BackendServiceDeps['call']>;
    readonly #daemon: NonNullable<BackendServiceDeps['daemon']>;
    readonly #log: (message: string) => void;
    readonly #listeners = new Set<(connections: BackendConnection[]) => void>();
    readonly #entries = new Map<string, Entry>();
    readonly #tokens = new Map<string, string>();
    readonly #checks = new Map<string, Promise<void>>();
    #local: Entry & { url: string; token: string | null } = {
        status: 'starting',
        backendId: null,
        user: null,
        url: '',
        token: null,
    };
    #localRun: Promise<void> | undefined;

    constructor({
        store,
        secrets,
        startLocal,
        daemon = async () => undefined,
        call = callBackend,
        log = () => undefined,
    }: BackendServiceDeps) {
        this.#store = store;
        this.#secrets = secrets;
        this.#startLocal = startLocal;
        this.#call = call;
        this.#daemon = daemon;
        this.#log = log;
    }

    /** Starts the local backend and checks every saved connection, in the background. Never rejects. */
    start(): Promise<void> {
        const remotes = this.#store.list().map(c => this.#check(c.id));

        return Promise.all([this.#runLocal(), ...remotes]).then(() => undefined);
    }

    list(): Promise<BackendConnection[]> {
        return Promise.resolve(this.#connections());
    }

    onChange(listener: (connections: BackendConnection[]) => void): () => void {
        this.#listeners.add(listener);

        return () => void this.#listeners.delete(listener);
    }

    async addRemote(input: BackendRemoteInput): Promise<BackendConnection> {
        if (typeof input !== 'object' || input === null) throw new BackendInputError('Enter the backend details');

        const name = typeof input.name === 'string' ? input.name.trim() : '';

        if (name.length < 1 || name.length > 80)
            throw new BackendInputError('Name the backend with 1 to 80 characters');

        const url = checkBackendUrl(input.url);
        const token = typeof input.token === 'string' ? input.token.trim() : '';

        if (!BACKEND_TOKEN.test(token)) throw new BackendInputError('Enter the member credential');

        let ca: string | null = null;

        if (input.ca !== undefined && input.ca !== null) {
            const pem = typeof input.ca === 'string' ? input.ca.trim() : '';

            if (
                pem.length > MAX_CA ||
                (pem !== '' && !pem.includes('-----BEGIN CERTIFICATE-----')) ||
                typeof input.ca !== 'string'
            ) {
                throw new BackendInputError('The certificate authority is not a PEM certificate');
            }

            ca = pem || null;
        }

        const target: BackendTarget = { url, token, ca };
        const identity = await this.#identity(target);

        if (identity.backendId === this.#local.backendId) {
            throw new BackendInputError("That is this computer's own backend");
        }

        const userId = (identity.principal as { userId: string }).userId;

        if (this.#store.list().some(c => c.backendId === identity.backendId && c.userId === userId)) {
            throw new BackendInputError('This backend is already connected with that member');
        }

        const userName = await this.#userName(target, userId);
        const id = newBackendConnectionId(candidate => this.#store.get(candidate) !== undefined);
        const stored: StoredConnection = { id, name, url, ca, backendId: identity.backendId, userId, userName };

        await this.#secrets.save(id, token);

        try {
            await this.#store.save(stored);
        } catch (error) {
            await this.#secrets.remove(id).catch(() => undefined);

            throw error;
        }

        this.#tokens.set(id, token);
        this.#entries.set(id, {
            status: 'connected',
            backendId: identity.backendId,
            user: { id: userId, name: userName },
        });
        this.#emit();

        return this.#connection(stored);
    }

    async rename(id: string, name: string): Promise<BackendConnection> {
        const stored = this.#remote(id);
        const trimmed = typeof name === 'string' ? name.trim() : '';

        if (trimmed.length < 1 || trimmed.length > 80)
            throw new BackendInputError('Name the backend with 1 to 80 characters');

        const next = { ...stored, name: trimmed };

        await this.#store.save(next);
        this.#emit();

        return this.#connection(next);
    }

    async remove(id: string): Promise<void> {
        if (id === LOCAL_BACKEND_CONNECTION_ID)
            throw new BackendInputError('The backend of this computer cannot be removed');

        const stored = this.#remote(id);

        // This computer is a machine of that backend, or was and the backend has not confirmed it: revoke before forgetting.
        const enrolled = stored.revocationPending !== undefined || (await this.#membership(stored)) !== undefined;

        if (enrolled) {
            const left = await this.#leave(stored);

            if (left.revocationPending) {
                throw new BackendInputError(
                    'This computer could not be removed from the backend yet; try Remove again once it answers'
                );
            }
        }

        await this.#store.remove(id);
        await this.#secrets.remove(id);
        this.#tokens.delete(id);
        this.#entries.delete(id);
        this.#emit();
    }

    async leave(id: string): Promise<BackendConnection> {
        if (id === LOCAL_BACKEND_CONNECTION_ID) {
            throw new BackendInputError('This computer is always paired with its own backend');
        }

        return this.#leave(this.#remote(id));
    }

    async retry(id: string): Promise<BackendConnection> {
        if (id === LOCAL_BACKEND_CONNECTION_ID) {
            this.#local = { ...this.#local, status: 'starting', detail: undefined };
            this.#emit();
            await this.#runLocal();

            return this.#localConnection();
        }

        const stored = this.#remote(id);

        this.#entries.set(id, { ...this.#entry(id), status: 'starting', detail: undefined });
        this.#emit();
        await this.#check(id);

        return this.#connection(this.#store.get(id) ?? stored);
    }

    async request<T = unknown>(request: BackendRequest): Promise<BackendResponse<T>> {
        if (typeof request !== 'object' || request === null) throw new BackendInputError('The request is not valid');

        const { connectionId, method, body } = request;
        const path = checkBackendPath(request.path);

        if (!BACKEND_METHODS.includes(method)) throw new BackendInputError('The request method is not valid');

        if (body !== undefined && JSON.stringify(body)?.length > MAX_BODY_BYTES) {
            throw new BackendInputError('The request body is too large');
        }

        if (typeof connectionId !== 'string') throw new BackendInputError('The connection is not valid');

        const resolved = await this.#target(connectionId);

        if ('failure' in resolved) return resolved.failure as BackendResponse<T>;

        const response = await this.#call(resolved.target, { method, path, body });

        this.#observe(connectionId, response);

        return response as BackendResponse<T>;
    }

    // ---- state

    #connections(): BackendConnection[] {
        return [this.#localConnection(), ...this.#store.list().map(stored => this.#connection(stored))];
    }

    #localConnection(): BackendConnection {
        const { status, detail, backendId, user, url } = this.#local;

        return {
            id: LOCAL_BACKEND_CONNECTION_ID,
            kind: 'local',
            name: LOCAL_NAME,
            url,
            backendId,
            user,
            ca: null,
            status,
            ...(detail && { detail }),
        };
    }

    #connection(stored: StoredConnection): BackendConnection {
        const entry = this.#entry(stored.id);
        const detail = stored.revocationPending ? REVOCATION_PENDING_DETAIL : entry.detail;

        return {
            id: stored.id,
            kind: 'remote',
            name: stored.name,
            url: stored.url,
            backendId: entry.backendId ?? stored.backendId,
            user: entry.user ?? { id: stored.userId, name: stored.userName ?? stored.userId },
            ca: stored.ca,
            status: entry.status,
            ...(detail && { detail }),
            ...(stored.revocationPending && { revocationPending: { ...stored.revocationPending } }),
        };
    }

    #entry(id: string): Entry {
        return this.#entries.get(id) ?? { status: 'starting', backendId: null, user: null };
    }

    #remote(id: unknown): StoredConnection {
        const stored = typeof id === 'string' ? this.#store.get(id) : undefined;

        if (!stored) throw new BackendInputError('That connection does not exist');

        return stored;
    }

    #emit(): void {
        const connections = this.#connections();

        for (const listener of this.#listeners) {
            try {
                listener(connections);
            } catch (error) {
                this.#log(`A change listener failed: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }

    #set(id: string, next: { status: BackendConnectionStatus; detail?: string }): void {
        const local = id === LOCAL_BACKEND_CONNECTION_ID;
        const current = local ? this.#local : this.#entry(id);

        if (current.status === next.status && current.detail === next.detail) return;

        if (local) this.#local = { ...this.#local, ...next };
        else this.#entries.set(id, { ...current, ...next });

        this.#emit();
    }

    /** What a response says about the connection: an answer connects, a refusal of the credential does not, silence is unreachable. */
    #observe(id: string, response: BackendResponse): void {
        if (response.ok) this.#set(id, { status: 'connected' });
        else if (response.status === 401)
            this.#set(id, { status: 'unauthorized', detail: 'The backend refused the credential' });
        else if (response.status === 0)
            this.#set(id, { status: 'unreachable', detail: describeSilence(response.message) });
    }

    async #target(id: string): Promise<{ target: BackendTarget } | { failure: BackendResponse }> {
        if (id === LOCAL_BACKEND_CONNECTION_ID) {
            const { status, token, url, detail } = this.#local;

            if (status === 'unavailable') {
                return { failure: { ok: false, status: 0, error: 'unavailable', message: detail } };
            }

            if (!token || !url) {
                return {
                    failure: {
                        ok: false,
                        status: 0,
                        error: 'unreachable',
                        message: detail ?? 'The local backend is not running',
                    },
                };
            }

            return { target: { url, token } };
        }

        const stored = this.#remote(id);
        let token = this.#tokens.get(id);

        if (!token) {
            try {
                token = await this.#secrets.get(id);
            } catch (error) {
                this.#set(id, {
                    status: 'unauthorized',
                    detail: error instanceof Error ? error.message : 'The credential cannot be read',
                });

                return {
                    failure: {
                        ok: false,
                        status: 401,
                        error: 'unauthorized',
                        message: 'The credential cannot be read',
                    },
                };
            }

            if (!token) {
                this.#set(id, { status: 'unauthorized', detail: 'The credential is missing' });

                return {
                    failure: { ok: false, status: 401, error: 'unauthorized', message: 'The credential is missing' },
                };
            }

            this.#tokens.set(id, token);
        }

        return { target: { url: stored.url, token, ca: stored.ca } };
    }

    // ---- leaving

    /** This computer's membership of the connection's backend in the daemon's worker, if any. Throws when the daemon cannot say. */
    async #membership(stored: StoredConnection): Promise<{ machineId: string } | undefined> {
        const daemon = await this.#daemon();
        const unknown = () =>
            new BackendInputError('Start the daemon first: it tells whether this computer is enrolled on the backend');

        if (!daemon) throw unknown();

        let state: { status: number; body: unknown };

        try {
            state = await daemon('GET', '/v1/backend-worker');
        } catch {
            throw unknown();
        }

        const memberships = (state.body as { memberships?: { backendId?: unknown; machineId?: unknown }[] } | null)
            ?.memberships;

        if (state.status !== 200 || !Array.isArray(memberships)) throw unknown();

        const found = memberships.find(m => m.backendId === stored.backendId);

        return typeof found?.machineId === 'string' ? { machineId: found.machineId } : undefined;
    }

    /** `DELETE /v1/machines/:id` with the member credential: true once the backend no longer has the machine (2xx or 404). */
    async #revoke(id: string, machineId: string): Promise<boolean> {
        const resolved = await this.#target(id);

        if ('failure' in resolved) return false;

        const response = await this.#call(resolved.target, {
            method: 'DELETE',
            path: `/v1/machines/${encodeURIComponent(machineId)}`,
        });

        this.#observe(id, response);

        return response.ok || response.status === 404;
    }

    /**
     * Revokes this computer on the backend, then drops its membership in the daemon. A backend that cannot confirm does not
     * keep this computer connected: the membership goes anyway and the revocation stays pending, so nothing claims it done.
     */
    async #leave(stored: StoredConnection): Promise<BackendConnection> {
        const membership = await this.#membership(stored);
        const machineId = stored.revocationPending?.machineId ?? membership?.machineId;

        if (machineId === undefined) return this.#connection(stored);

        const revoked = await this.#revoke(stored.id, machineId);
        const { revocationPending: _previous, ...rest } = stored;
        const next: StoredConnection = revoked ? rest : { ...rest, revocationPending: { machineId } };

        await this.#store.save(next);

        this.#emit();

        if (membership) {
            const daemon = await this.#daemon();
            const dropped = await daemon?.(
                'DELETE',
                `/v1/backend-worker/memberships/${encodeURIComponent(stored.backendId)}`
            )
                .then(result => result.status === 200)
                .catch(() => false);

            if (!dropped) {
                throw new BackendInputError('This computer could not be disconnected from the backend; try again');
            }
        }

        return this.#connection(next);
    }

    /** A saved revocation is tried again once the backend answers. */
    async #retryRevocation(stored: StoredConnection): Promise<void> {
        if (!stored.revocationPending) return;

        // Pairing again keeps the machine's id: a computer that is a member again was enrolled on purpose, and revoking now
        // would cut that new pairing. The daemon that cannot say waits for the next check.
        const membership = await this.#membership(stored).catch(() => null);

        if (membership === null) return;

        if (membership === undefined && !(await this.#revoke(stored.id, stored.revocationPending.machineId))) return;

        const { revocationPending: _done, ...rest } = stored;

        await this.#store.save(rest);
        this.#emit();
    }

    // ---- checks

    #runLocal(): Promise<void> {
        this.#localRun ??= this.#startLocal()
            .then(result => {
                if (result.kind === 'running') {
                    const { endpoint, credentials } = result;

                    this.#local = {
                        status: 'connected',
                        backendId: endpoint.backendId,
                        user: { id: credentials.userId, name: credentials.userName ?? credentials.userId },
                        url: endpoint.url,
                        token: credentials.token,
                    };
                } else {
                    this.#local = {
                        status: result.kind === 'unavailable' ? 'unavailable' : 'unreachable',
                        detail: result.detail,
                        backendId: null,
                        user: null,
                        url: '',
                        token: null,
                    };
                }
            })
            .catch((error: unknown) => {
                this.#local = {
                    status: 'unreachable',
                    detail: error instanceof Error ? error.message : 'The local backend could not be started',
                    backendId: null,
                    user: null,
                    url: '',
                    token: null,
                };
            })
            .finally(() => {
                this.#localRun = undefined;
                this.#emit();
            });

        return this.#localRun;
    }

    #check(id: string): Promise<void> {
        let running = this.#checks.get(id);

        if (!running) {
            running = this.#checkNow(id).finally(() => this.#checks.delete(id));
            this.#checks.set(id, running);
        }

        return running;
    }

    async #checkNow(id: string): Promise<void> {
        const resolved = await this.#target(id);

        if ('failure' in resolved) return;

        try {
            const identity = await this.#identity(resolved.target);
            const stored = this.#store.get(id);

            if (!stored) return;

            if (identity.backendId !== stored.backendId) {
                this.#set(id, { status: 'unauthorized', detail: 'This address now answers as another backend' });

                return;
            }

            const userId = (identity.principal as { userId: string }).userId;

            this.#entries.set(id, {
                ...this.#entry(id),
                backendId: identity.backendId,
                user: { id: userId, name: stored.userName ?? userId },
            });
            this.#set(id, { status: 'connected' });
            this.#emit();
            await this.#retryRevocation(stored).catch(error =>
                this.#log(`A pending revocation failed: ${error instanceof Error ? error.message : String(error)}`)
            );
        } catch (error) {
            const { status, detail } = failureOf(error);

            this.#set(id, { status, detail });
        }
    }

    /** `GET /v1/identity`: the credential must be a member's. Throws a `BackendCheckError` that says what to show. */
    async #identity(target: BackendTarget): Promise<BackendIdentity> {
        const response = await this.#call(target, { method: 'GET', path: '/v1/identity', timeoutMs: 8000 });

        if (!response.ok) {
            if (response.status === 0) throw new BackendCheckError('unreachable', describeSilence(response.message));

            if (response.status === 401 || response.status === 403) {
                throw new BackendCheckError('unauthorized', 'The backend refused the credential');
            }

            throw new BackendCheckError('unreachable', 'The address does not answer as a Clowdy backend');
        }

        const identity = response.body as Partial<BackendIdentity> | null;

        if (
            !identity ||
            typeof identity.backendId !== 'string' ||
            identity.protocol !== BACKEND_PROTOCOL_VERSION ||
            typeof identity.principal !== 'object' ||
            identity.principal === null
        ) {
            throw new BackendCheckError('unreachable', 'The address does not answer as a Clowdy backend');
        }

        if (identity.principal.kind !== 'client' || typeof identity.principal.userId !== 'string') {
            throw new BackendCheckError('unauthorized', 'This is not a member credential');
        }

        return identity as BackendIdentity;
    }

    async #userName(target: BackendTarget, userId: string): Promise<string> {
        const response = await this.#call(target, { method: 'GET', path: '/v1/users', timeoutMs: 8000 });

        if (response.ok && Array.isArray(response.body)) {
            const found = (response.body as Partial<BackendUser>[]).find(user => user.id === userId);

            if (typeof found?.name === 'string' && found.name) return found.name;
        }

        return userId;
    }
}

class BackendCheckError extends Error {
    constructor(
        readonly status: BackendConnectionStatus,
        message: string
    ) {
        super(message);
    }
}

function failureOf(error: unknown): { status: BackendConnectionStatus; detail: string } {
    return error instanceof BackendCheckError
        ? { status: error.status, detail: error.message }
        : { status: 'unreachable', detail: 'The backend could not be checked' };
}

function describeSilence(message: string | undefined): string {
    return message ? `No answer from the backend (${message})` : 'No answer from the backend';
}
