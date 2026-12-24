import * as m from '@clowdy/i18n/messages';
import {
    BACKEND_PROTOCOL_VERSION,
    INTERACTIVE_SOCKET_PATH,
    MAX_INTERACTIVE_TIMEOUT_MS,
    PROTOCOL_HEADER,
    PROTOCOL_VERSION,
    ROUTES,
} from '@clowdy/protocol';

import { HttpFileSystem } from './httpFileSystem';
import { interactiveLane, isGitPlaceRead } from './interactiveRoutes';
import { type InteractiveAnswer, InteractiveSocket, type OpenSocket } from './interactiveSocket';
import { type FetchRequest, scheduleMetadataReads } from './requestScheduler';
import { readSse } from './sse';
import { TerminalSocket } from './terminalStream';
import {
    type CommandInput,
    type CommunicationStatus,
    type FeedStatus,
    type GitCloneProgress,
    type GitHubRepositoryAccessMode,
    type GitStashDiff,
    type PageQuery,
    type PlaceRef,
    type ProjectFileSystem,
    type ProjectSnapshotQuery,
    type ResolvedPath,
    type StreamTarget,
    type Transport,
    TransportError,
} from './transport';

import type {
    AgentInfo,
    AgentModels,
    ArchiveRetention,
    ArchiveRetentionPreview,
    ArchiveRetentionSettings,
    Attachment,
    BrowserSettings,
    BrowserSiteAccess,
    ChatId,
    ChatPullRequestItem,
    ChatPullRequestLink,
    ChatReadState,
    ChatReadUpdate,
    ChatWorkspaceRemoval,
    ClowdyEvent,
    CommandResult,
    DatabaseCompactResult,
    DatabaseInfo,
    DirectoryListing,
    DocsTree,
    FolderGit,
    FolderId,
    FolderRemovalPreview,
    FolderWorktrees,
    GitBranchDeleteRequest,
    GitBranchDeleteResult,
    GitBranches,
    GitBranchMergeRequest,
    GitBranchMergeResult,
    GitBranchPullRequests,
    GitBranchPullRequestView,
    GitChanges,
    GitCloneEvent,
    GitCloneRequest,
    GitCloneTarget,
    GitCommitResult,
    GitDiscardRequest,
    GitDiscardResult,
    GitErrorDetails,
    GitFileSides,
    GitHistoryResult,
    GitHubAccountResult,
    GitHubAppDisconnectResult,
    GitHubAppStatus,
    GitHubInstallRequest,
    GitHubRepositoryAccess,
    GitHubRepositoryAccessModeRequest,
    GitHubSetup,
    GitHubToolId,
    GitInitRequest,
    GitInitResult,
    GitLabAccountResult,
    GitLabHostRequest,
    GitLabSetup,
    GitLabSignInRequest,
    GitManagedStash,
    GitMessage,
    GitPublishRequest,
    GitPublishResult,
    GitPullRequestArchiveRequest,
    GitPullRequestInfo,
    GitPushRequest,
    GitRemoteRequest,
    GitRemoteResult,
    GitScope,
    GitStashRequest,
    GitStashResult,
    GitStatus,
    GitSwitchRequest,
    GitSwitchResult,
    GitSyncEvent,
    GitSyncProgress,
    GitSyncRequest,
    GitSyncResult,
    GitSyncTarget,
    GitUpdateRequest,
    GitViewedMark,
    GitViewedSet,
    Health,
    InteractiveLane,
    InteractiveMethod,
    McpCatalog,
    PowerSettings,
    ProjectFileMatch,
    ProjectId,
    ProjectInfo,
    ProjectSnapshot,
    ProjectUiOrder,
    ProjectUiOrderInput,
    RootSnapshot,
    RunId,
    RunPromptSuggestion,
    ServerInfo,
    ServerInputSubmission,
    ServerList,
    ServerStartRequest,
    SkillCatalog,
    SleepMode,
    StreamItem,
    SyncedComposerDraft,
    SyncedComposerDraftInput,
    SyncedNewChatDraft,
    SyncedNewChatDraftInput,
    TaskArchivePage,
    TaskCommentsPage,
    TaskDetail,
    TaskId,
    TerminalCreate,
    TerminalId,
    TerminalInfo,
    WorkerBackendLink,
    WorkerBackendLinkRequest,
    WorkerBackendPairRequest,
    WorkerBackendPairResult,
    WorkerBackendState,
    WorkerPhysicalClientTrustCode,
    WorkerPhysicalClientTrustRequests,
    WorkspaceId,
} from '@clowdy/protocol';
import type { TerminalStream, TerminalStreamHandlers } from './terminalStream';

export interface HttpTransportOptions {
    /** Base URL of the daemon, e.g. `http://127.0.0.1:4310`. */
    url: string;
    token: string;
    /** Whether this daemon runs on this computer (false for SSH/enrolled remote daemons); defaults to true. */
    isLocal?: boolean;
    /** True when requests go through the collaboration backend's `/v1/machines/:id/daemon` tunnel directly. */
    backendTunnel?: boolean;
    /** Optional single-flight bearer refresh when HTTP or WS auth fails with 401 (used by Web sessions). */
    refreshToken?: () => Promise<string | null>;
    /** For tests. */
    fetch?: FetchRequest;
    /** For tests: how long a retry waits. */
    sleep?: (ms: number) => Promise<void>;
    /** For tests: opens the interactive sockets. */
    openSocket?: OpenSocket;
}

/** A background read waits this long at most, as the metadata reads did over HTTP. */
export const BACKGROUND_TIMEOUT_MS = 30_000;
/** Allow serial forge discovery, login, merge request, approval and pipeline reads without extending local Git reads. */
const FORGE_TIMEOUT_MS = 180_000;
/** A request body this close to the socket's frame limit goes over HTTP, as the contract says, with room for the envelope. */
const ENVELOPE_BYTES = 4096;
const COMMAND_ATTEMPTS = 3;
const COMMAND_RETRY_MS = 500;
/** A slow response may still complete: this timer only informs, it never aborts or retries it. */
export const COMMUNICATION_DELAY_MS = 10_000;

const BACKEND_PROTOCOL_HEADER = 'x-clowdy-backend-protocol';

const sleepFor = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

const headersFor = (token: string, backendTunnel = false): Record<string, string> => ({
    authorization: `Bearer ${token}`,
    ...(backendTunnel
        ? { [BACKEND_PROTOCOL_HEADER]: String(BACKEND_PROTOCOL_VERSION) }
        : { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) }),
});

function basePathOf(base: string): string {
    try {
        return new URL(base).pathname.replace(/\/+$/, '');
    } catch {
        return '';
    }
}

function isCommandResult(value: unknown): value is CommandResult {
    return typeof value === 'object' && value !== null && 'ok' in value && 'requestId' in value;
}

/** The query string of a paged read, empty for the first page with the daemon's own size. */
function pageQuery({ limit, cursor }: PageQuery = {}): string {
    const params = new URLSearchParams();

    if (limit !== undefined) params.set('limit', String(limit));

    if (cursor !== undefined) params.set('cursor', cursor);

    return params.size > 0 ? `?${params}` : '';
}

/** The query a read of a place's git is asked with: the folder, the worktree when there is one, and what else the read takes (`undefined` values are left out). */
function placeQuery({ folderId, workspaceId }: PlaceRef, more: Record<string, string | undefined> = {}): string {
    return new URLSearchParams(
        Object.entries({ folderId, workspaceId, ...more }).flatMap(([name, value]) =>
            value === undefined ? [] : [[name, value]]
        )
    ).toString();
}

/** The body of a start or a stop of a server (`ServerStartRequest`): the place's ids and the entry's name. */
const serverRequest = (
    projectId: ProjectId,
    { folderId, workspaceId }: PlaceRef,
    name: string
): ServerStartRequest => ({
    projectId,
    folderId,
    ...(workspaceId !== undefined && { workspaceId }),
    name,
});

/** A refused request as an error: the daemon's own reason when it gave one, else its status. */
async function refusal(response: Response, route: string): Promise<TransportError> {
    const body: unknown = await response.json().catch(() => undefined);
    const envelope = body && typeof body === 'object' ? (body as Record<string, unknown>) : undefined;
    const error =
        envelope?.error && typeof envelope.error === 'object' ? (envelope.error as Record<string, unknown>) : envelope;
    const reason = typeof error?.message === 'string' ? error.message : undefined;
    const details = error?.details as GitErrorDetails | undefined;
    const hint = typeof details?.hint === 'string' ? details.hint : undefined;

    return new TransportError(
        reason ?? `The daemon answered ${response.status} for ${route}`,
        response.status,
        hint,
        details,
        undefined,
        error?.messageDescriptor
    );
}

/** Track only pending reads. A slow consumer is not a stalled connection. */
export function monitorBody(
    response: Response,
    begin: () => void,
    end: (outcome?: 'progress' | 'completed' | 'failed' | 'cancelled') => void
): Response {
    const source = response.body;
    if (!source) return response;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>(
        {
            async pull(controller) {
                try {
                    reader ??= source.getReader();
                    begin();
                    const chunk = await reader.read();
                    if (chunk.done) end('completed');
                    else if (chunk.value.byteLength > 0) end('progress');
                    if (chunk.done) controller.close();
                    else controller.enqueue(chunk.value);
                } catch (error) {
                    end(error instanceof Error && error.name === 'AbortError' ? 'cancelled' : 'failed');
                    controller.error(error);
                }
            },
            async cancel(reason) {
                end('cancelled');
                if (reader) await reader.cancel(reason);
                else await source.cancel(reason);
            },
        },
        { highWaterMark: 0 }
    );
    return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
    });
}

/** A socket answer as the `Response` the route would have given over HTTP: its status and its JSON body. */
function socketResponse({ status, body }: InteractiveAnswer): Response {
    const empty = body === null || body === undefined || status === 204 || status === 205 || status === 304;
    return new Response(empty ? null : JSON.stringify(body), {
        status,
        headers: empty ? {} : { 'content-type': 'application/json' },
    });
}

function byteLength(text: string): number {
    return text.length * 3 < 64 * 1024 ? text.length : new TextEncoder().encode(text).byteLength;
}

function browserSettings(value: unknown): BrowserSettings {
    if (typeof value !== 'object' || value === null || !('siteAccess' in value) || !('revision' in value))
        throw new Error('Browser settings could not be read');
    // A daemon from before the switch has no `enabled`: its browser is always on.
    const enabled = 'enabled' in value ? value.enabled : true;
    if (
        (value.siteAccess !== 'ask' && value.siteAccess !== 'allow') ||
        typeof enabled !== 'boolean' ||
        typeof value.revision !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.revision)
    )
        throw new Error('Browser settings could not be read');
    return { siteAccess: value.siteAccess, enabled, revision: value.revision };
}

/**
 * The daemon's API, as described by `@clowdy/protocol`. Interactive JSON routes and the change feed go over three lazy persistent sockets
 * (`interactiveSocket.ts`): one for control and general interactive requests, one for background metadata and the feed, and one for
 * Source Control reads. Local Git and remote provider lookups have separate execution permits on the Git socket. Streams, uploads,
 * downloads and the routes `interactiveRoutes.ts` lists stay on HTTP; terminals and folder watches keep their own sockets.
 */
export class HttpTransport implements Transport {
    #base: string;
    #basePath: string;
    #token: string;
    #headers: Record<string, string>;
    #isLocal: boolean;
    #backendTunnel: boolean;
    readonly #refreshToken?: () => Promise<string | null>;
    #inflightRefresh?: Promise<string | null>;
    readonly #fetch: FetchRequest;
    readonly #sleep: (ms: number) => Promise<void>;
    readonly #bodyTrackers = new WeakMap<
        Response,
        { begin: () => void; end: (outcome?: 'progress' | 'completed' | 'failed' | 'cancelled') => void }
    >();
    readonly #communicationListeners = new Set<(status: CommunicationStatus) => void>();
    readonly #slowRequests = new Map<symbol, CommunicationStatus['requests'][number]>();
    readonly #unavailableWatches = new Set<symbol>();
    readonly #watchTimers = new Map<symbol, ReturnType<typeof setTimeout>>();
    /** The bodies of the shared reads under way, by route (`#shared`). */
    readonly #underWay = new Map<string, Promise<string>>();
    #omitTasksSupported = true;
    readonly #foreground: InteractiveSocket;
    readonly #background: InteractiveSocket;
    readonly #git: InteractiveSocket;

    constructor({
        url,
        token,
        isLocal = true,
        backendTunnel = false,
        refreshToken,
        fetch: fetchImpl = (...args) => fetch(...args),
        sleep = sleepFor,
        openSocket,
    }: HttpTransportOptions) {
        this.#base = url.replace(/\/+$/, '');
        this.#basePath = basePathOf(this.#base);
        this.#token = token;
        this.#backendTunnel = backendTunnel;
        this.#headers = headersFor(token, backendTunnel);
        this.#isLocal = isLocal;
        this.#refreshToken = refreshToken;
        const address = () => ({ url: this.#base, token: this.#token });
        const diagnose = async () => {
            const response = await fetchImpl(this.#base + INTERACTIVE_SOCKET_PATH, {
                headers: this.#headers,
                redirect: 'error',
            });
            void response.body?.cancel().catch(() => undefined);
            return response.status;
        };
        const refreshSocketToken = refreshToken ? async () => Boolean(await this.#refreshBearer()) : undefined;
        this.#foreground = new InteractiveSocket({
            name: 'fg',
            lanes: ['control', 'interactive'],
            address,
            diagnose,
            ...(refreshSocketToken && { refreshToken: refreshSocketToken }),
            ...(openSocket && { open: openSocket }),
        });
        this.#background = new InteractiveSocket({
            name: 'bg',
            lanes: ['background'],
            address,
            diagnose,
            ...(refreshSocketToken && { refreshToken: refreshSocketToken }),
            ...(openSocket && { open: openSocket }),
        });
        this.#git = new InteractiveSocket({
            name: 'git',
            lanes: ['interactive', 'background'],
            address,
            diagnose,
            ...(refreshSocketToken && { refreshToken: refreshSocketToken }),
            ...(openSocket && { open: openSocket }),
        });
        // A daemon can redirect to another loopback listener. Never forward its bearer there,
        // including for uploads, event streams and the file system transport.
        const http: FetchRequest = async (input, init) => {
            const response = await fetchImpl(input, { ...init, redirect: 'error' });
            if (response.status !== 401 || !this.#refreshToken) return response;
            const nextToken = await this.#refreshBearer();
            if (!nextToken) return response;
            void response.body?.cancel().catch(() => undefined);
            const headers = new Headers(init?.headers);
            headers.set('authorization', `Bearer ${nextToken}`);
            return fetchImpl(input, { ...init, headers, redirect: 'error' });
        };
        const tracked =
            (
                send: (
                    input: RequestInfo | URL,
                    init?: RequestInit,
                    onState?: (state: 'sent' | 'queued' | 'started' | 'http') => void
                ) => Promise<Response>,
                native = false
            ): FetchRequest =>
            (input, init) => {
                const routePath = this.#routePath(new URL(String(input)).pathname);
                const method = init?.method ?? 'GET';
                const kind = routePath.includes('/git')
                    ? 'git'
                    : routePath.includes('/attachments') ||
                        /^\/v1\/runs\/[^/]+\/items\/[^/]+\/images\/[^/]+$/.test(routePath)
                      ? 'attachment'
                      : routePath === ROUTES.commands || routePath.includes('/messages')
                        ? 'message'
                        : routePath.includes('/fs/')
                          ? 'files'
                          : 'other';
                const operation =
                    kind === 'attachment'
                        ? method === 'POST'
                            ? 'upload'
                            : 'download'
                        : kind === 'message'
                          ? 'command'
                          : kind === 'git'
                            ? routePath.endsWith('/git/status')
                                ? 'git-status'
                                : 'git-operation'
                            : kind === 'files'
                              ? method === 'GET'
                                  ? 'file-read'
                                  : 'file-write'
                              : 'other';
                const tracker = this.#tracker({
                    kind,
                    method,
                    operation,
                    background: kind === 'attachment' && method === 'GET' && !!init?.signal,
                });
                tracker.begin(native ? 'client-queue' : 'headers');
                return (async () => {
                    try {
                        const response = await send(input, init, state => {
                            tracker.end('progress');
                            if (state !== 'started')
                                tracker.begin(
                                    state === 'http' ? 'headers' : state === 'sent' ? 'admission' : 'server-queue'
                                );
                        });
                        tracker.end('progress');
                        this.#bodyTrackers.set(response, tracker);
                        return response;
                    } catch (error) {
                        tracker.end(init?.signal?.aborted ? 'cancelled' : 'failed');
                        throw error;
                    }
                })();
            };
        // Only HTTP requests are scheduled here now (downloads and uploads): the sockets bound their own requests.
        const overHttp = scheduleMetadataReads(tracked(http), 30_000, response => this.#body(response));
        const overSocket = tracked((input, init, state) => this.#overSocket(input, init, http, state), true);
        this.#fetch = (input, init) => {
            const url = new URL(String(input));
            const routePath = this.#routePath(url.pathname);
            const method = init?.method ?? 'GET';
            const accept = new Headers(init?.headers).get('accept');
            // A read asked after a change is made after it: it does not join one that started before (`#shared`).
            if (method !== 'GET') this.#underWay.clear();
            // Streams (clone and sync progress) are expected to stay open. Their connection status has its own indicator.
            if (accept === 'text/event-stream') return http(input, init);
            return interactiveLane(method, routePath, accept) ? overSocket(input, init) : overHttp(input, init);
        };
        this.#sleep = sleep;
    }

    #routePath(pathname: string): string {
        if (this.#basePath && (pathname === this.#basePath || pathname.startsWith(`${this.#basePath}/`))) {
            return pathname.slice(this.#basePath.length) || '/';
        }
        return pathname;
    }

    /**
     * One request on the socket of its lane, answered as the `Response` HTTP would have given. A body that is not JSON or would not fit the
     * socket's frame goes over HTTP, as does the repeat of a read whose answer was too large for the socket (`completed`): both by the contract.
     * Every other socket failure is the caller's error, with its outcome; nothing is sent twice.
     */
    async #overSocket(
        input: RequestInfo | URL,
        init: RequestInit | undefined,
        http: FetchRequest,
        onState?: (state: 'sent' | 'queued' | 'started' | 'http') => void
    ): Promise<Response> {
        const url = new URL(String(input));
        const routePath = this.#routePath(url.pathname);
        const method = (init?.method ?? 'GET') as InteractiveMethod;
        const lane = interactiveLane(method, routePath) as InteractiveLane;
        const gitRead = isGitPlaceRead(method, routePath);
        const forgeRead =
            (gitRead && /\/pull-requests?$/.test(routePath)) ||
            (method === 'GET' &&
                (routePath === ROUTES.gitlab ||
                    routePath === ROUTES.gitLabAccount ||
                    /^\/v1\/projects\/[^/]+\/chats\/[^/]+\/pull-requests$/.test(routePath)));
        const socket = gitRead ? this.#git : lane === 'background' ? this.#background : this.#foreground;
        let body: unknown;
        if (init?.body !== undefined && init.body !== null) {
            const json = new Headers(init.headers).get('content-type')?.startsWith('application/json');
            if (
                typeof init.body !== 'string' ||
                !json ||
                byteLength(init.body) > socket.limits.maxRequestBytes - ENVELOPE_BYTES
            ) {
                onState?.('http');
                return http(input, init);
            }
            body = JSON.parse(init.body);
        }
        try {
            return socketResponse(
                await socket.request({
                    lane,
                    onState,
                    method,
                    path: routePath + url.search,
                    ...(body !== undefined && { body }),
                    timeoutMs: forgeRead
                        ? FORGE_TIMEOUT_MS
                        : gitRead || lane === 'background'
                          ? BACKGROUND_TIMEOUT_MS
                          : MAX_INTERACTIVE_TIMEOUT_MS,
                    ...(init?.signal && { signal: init.signal }),
                })
            );
        } catch (error) {
            if (method === 'GET' && error instanceof TransportError && error.outcome === 'completed') {
                onState?.('http');
                return http(input, init);
            }
            throw error;
        }
    }

    /** The original response remains native; only the body consumption is observed. */
    #body(response: Response): Response {
        const tracker = this.#bodyTrackers.get(response);
        return tracker ? monitorBody(response, tracker.begin, tracker.end) : response;
    }

    #tracker(request: CommunicationStatus['requests'][number]): {
        begin: (phase?: 'headers' | 'body' | 'bridge' | 'admission' | 'server-queue' | 'client-queue') => void;
        end: (outcome?: 'progress' | 'completed' | 'failed' | 'cancelled') => void;
    } {
        const id = Symbol();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let started = 0;
        let phase: 'headers' | 'body' | 'bridge' | 'admission' | 'server-queue' | 'client-queue' = 'body';
        return {
            begin: (nextPhase = 'body') => {
                if (timer !== undefined) return;
                started = Date.now();
                phase = nextPhase;
                timer = setTimeout(() => {
                    this.#slowRequests.set(id, { ...request, phase, elapsedMs: Date.now() - started });
                    this.#publishCommunication();
                }, COMMUNICATION_DELAY_MS);
            },
            end: (outcome = 'progress') => {
                clearTimeout(timer);
                timer = undefined;
                if (this.#slowRequests.delete(id))
                    this.#publishCommunication([{ ...request, phase, elapsedMs: Date.now() - started, outcome }]);
            },
        };
    }

    subscribeCommunication(listener: (status: CommunicationStatus) => void): () => void {
        this.#communicationListeners.add(listener);
        listener(this.#communicationStatus());
        return () => this.#communicationListeners.delete(listener);
    }

    #communicationStatus(): CommunicationStatus {
        return { requests: [...this.#slowRequests.values()], unavailableWatches: this.#unavailableWatches.size };
    }

    #publishCommunication(resolved?: CommunicationStatus['resolved']): void {
        const status = { ...this.#communicationStatus(), ...(resolved && { resolved }) };
        for (const listener of this.#communicationListeners) {
            try {
                listener(status);
            } catch (error) {
                console.error('Could not update communication status', error);
            }
        }
    }

    #watchStatus(id: symbol, status: 'connected' | 'unavailable' | 'stopped'): void {
        if (status === 'unavailable') {
            if (this.#watchTimers.has(id) || this.#unavailableWatches.has(id)) return;
            this.#watchTimers.set(
                id,
                setTimeout(() => {
                    this.#watchTimers.delete(id);
                    this.#unavailableWatches.add(id);
                    this.#publishCommunication();
                }, COMMUNICATION_DELAY_MS)
            );
            return;
        }
        clearTimeout(this.#watchTimers.get(id));
        this.#watchTimers.delete(id);
        if (this.#unavailableWatches.delete(id)) this.#publishCommunication();
    }

    /**
     * The daemon was replaced and listens elsewhere now. Requests made from here on go there. The sockets close (what they carried ends
     * `unknown`) and open again to the new address; the event feed resumes from its cursor.
     */
    get isLocal(): boolean {
        return this.#isLocal;
    }

    setAddress({
        url,
        token,
        isLocal,
        backendTunnel,
    }: {
        url: string;
        token: string;
        isLocal?: boolean;
        backendTunnel?: boolean;
    }): void {
        this.#base = url.replace(/\/+$/, '');
        this.#basePath = basePathOf(this.#base);
        this.#token = token;
        if (backendTunnel !== undefined) this.#backendTunnel = backendTunnel;
        this.#headers = headersFor(token, this.#backendTunnel);
        if (isLocal !== undefined) this.#isLocal = isLocal;
        // A refresh must never share a read that belonged to the previous daemon address.
        this.#underWay.clear();
        this.#omitTasksSupported = true;
        this.#foreground.reset();
        this.#background.reset();
        this.#git.reset();
    }

    /** Updates the bearer token without changing the target URL (e.g. a refreshed browser session token). */
    setToken(token: string): void {
        if (this.#token === token) return;
        this.#token = token;
        this.#headers = headersFor(token, this.#backendTunnel);
        this.#underWay.clear();
        this.#omitTasksSupported = true;
        // Keep already-open sockets connected; only revive sockets that stopped after a 401 refusal.
        this.#foreground.reviveAuth();
        this.#background.reviveAuth();
        this.#git.reviveAuth();
    }

    async #refreshBearer(): Promise<string | null> {
        if (!this.#refreshToken) return null;
        if (this.#inflightRefresh) return this.#inflightRefresh;
        const run = this.#refreshToken()
            .then(next => {
                if (next) this.setToken(next);
                return next;
            })
            .catch(() => null)
            .finally(() => {
                if (this.#inflightRefresh === run) this.#inflightRefresh = undefined;
            });
        this.#inflightRefresh = run;
        return run;
    }

    /** Reconnects dropped sockets and probes active ones after sleep or a network change. The window's `RootStore.wake` calls it. */
    wake(): void {
        this.#foreground.wake();
        this.#background.wake();
        this.#git.wake();
    }

    /** Closes all sockets for good: the window or the target goes away. */
    close(): void {
        this.#foreground.close();
        this.#background.close();
        this.#git.close();
    }

    getRootSnapshot(): Promise<RootSnapshot> {
        return this.#get(ROUTES.snapshot);
    }

    getProjectsInfo(projectId?: ProjectId): Promise<ProjectInfo[]> {
        return this.#shared(
            projectId === undefined
                ? ROUTES.projectsInfo
                : `${ROUTES.projectsInfo}?project=${encodeURIComponent(projectId)}`
        );
    }

    getFolderRemovalPreview(projectId: ProjectId, folderId: FolderId): Promise<FolderRemovalPreview> {
        return this.#get(ROUTES.folderRemovalPreview(projectId, folderId));
    }

    getFolderGit(projectId: ProjectId, folderId: FolderId): Promise<FolderGit> {
        // The daemon says why it cannot read a folder (git is not there, the folder is gone) and the new-chat page tells the person.
        return this.#shared(`${ROUTES.projectGit(projectId)}?folderId=${encodeURIComponent(folderId)}`);
    }

    getGitHead(
        projectId: ProjectId,
        place: PlaceRef,
        signal?: AbortSignal
    ): Promise<{ branch?: string; detached?: boolean }> {
        return this.#read(`${ROUTES.projectGitHead(projectId)}?${placeQuery(place)}`, signal);
    }

    getGitStatus(projectId: ProjectId, place: PlaceRef): Promise<GitStatus> {
        return this.#read(`${ROUTES.projectGitStatus(projectId)}?${placeQuery(place)}`);
    }

    getGitHistory(
        projectId: ProjectId,
        place: PlaceRef,
        options?: { ref?: string; offset?: number; limit?: number; query?: string }
    ): Promise<GitHistoryResult> {
        return this.#read(
            `${ROUTES.projectGitHistory(projectId)}?${placeQuery(place, {
                ...(options?.ref !== undefined && { ref: options.ref }),
                ...(options?.offset !== undefined && { offset: String(options.offset) }),
                ...(options?.limit !== undefined && { limit: String(options.limit) }),
                ...(options?.query !== undefined && options.query !== '' && { query: options.query }),
            })}`
        );
    }

    async getGitAvatar(email: string): Promise<Blob | undefined> {
        const route = `${ROUTES.gitAvatar}?email=${encodeURIComponent(email)}`;
        const response = await this.#fetch(this.#base + route, { headers: this.#headers });

        if (response.status === 404) return undefined;

        if (!response.ok) throw await refusal(this.#body(response), route);

        return await this.#body(response).blob();
    }

    getGitChanges(projectId: ProjectId, place: PlaceRef, scope: GitScope): Promise<GitChanges> {
        return this.#read(`${ROUTES.projectGitChanges(projectId)}?${placeQuery(place, { scope })}`);
    }

    getGitFile(
        projectId: ProjectId,
        place: PlaceRef,
        scope: GitScope,
        path: string,
        oldPath?: string,
        from?: string
    ): Promise<GitFileSides> {
        return this.#read(`${ROUTES.projectGitFile(projectId)}?${placeQuery(place, { scope, path, oldPath, from })}`);
    }

    getGitViewed(projectId: ProjectId, place: PlaceRef, scope: GitScope): Promise<GitViewedMark[]> {
        return this.#read(`${ROUTES.projectGitViewed(projectId)}?${placeQuery(place, { scope })}`);
    }

    async setGitViewed(
        projectId: ProjectId,
        place: PlaceRef,
        scope: GitScope,
        path: string,
        revision: string
    ): Promise<GitViewedMark> {
        const route = ROUTES.projectGitViewed(projectId);
        const response = await this.#fetch(this.#base + route, {
            method: 'POST',
            headers: { ...this.#headers, 'content-type': 'application/json' },
            body: JSON.stringify({ ...place, scope, path, revision } satisfies GitViewedSet),
        });

        if (!response.ok) throw await refusal(this.#body(response), route);

        return (await this.#body(response).json()) as GitViewedMark;
    }

    async clearGitViewed(projectId: ProjectId, place: PlaceRef, scope: GitScope, path: string): Promise<void> {
        const route = `${ROUTES.projectGitViewed(projectId)}?${placeQuery(place, { scope, path })}`;
        const response = await this.#fetch(this.#base + route, { method: 'DELETE', headers: this.#headers });

        if (!response.ok) throw await refusal(this.#body(response), route);
    }

    commitGit(
        projectId: ProjectId,
        place: PlaceRef,
        paths: string[],
        message: string,
        options?: { conclude?: true }
    ): Promise<GitCommitResult> {
        return this.#write(ROUTES.projectGitCommit(projectId), {
            ...place,
            paths,
            message,
            ...(options?.conclude && { conclude: true as const }),
        });
    }

    generateGitMessage(
        projectId: ProjectId,
        place: PlaceRef,
        paths: string[],
        signal?: AbortSignal
    ): Promise<GitMessage> {
        return this.#write(ROUTES.projectGitMessage(projectId), { ...place, paths }, signal);
    }

    createGitPullRequest(
        projectId: ProjectId,
        place: PlaceRef,
        target: { branch: string; commit: string; base: { name: string; commit: string }; attribution?: boolean },
        signal?: AbortSignal
    ): Promise<{ url: string }> {
        return this.#write(ROUTES.projectGitPullRequestCreate(projectId), { ...place, ...target }, signal);
    }

    discardGit(projectId: ProjectId, place: PlaceRef, paths: string[]): Promise<GitDiscardResult> {
        return this.#write(ROUTES.projectGitDiscard(projectId), { ...place, paths } satisfies GitDiscardRequest);
    }

    initGit(projectId: ProjectId, place: PlaceRef): Promise<GitInitResult> {
        return this.#write(ROUTES.projectGitInit(projectId), { ...place } satisfies GitInitRequest);
    }

    getGitHubAccount(): Promise<GitHubAccountResult> {
        return this.#read(ROUTES.gitHubAccount);
    }

    getGitHubAppStatus(): Promise<GitHubAppStatus> {
        return this.#read(ROUTES.githubApp);
    }

    async startGitHubAppAuthorization(): Promise<void> {
        await this.#write(ROUTES.githubAppAuthorize, {});
    }

    async cancelGitHubAppAuthorization(): Promise<void> {
        await this.#write(ROUTES.githubAppAuthorizeCancel, {});
    }

    disconnectGitHubApp(): Promise<GitHubAppDisconnectResult> {
        return this.#write(ROUTES.githubAppDisconnect, {});
    }

    getGitHubRepositoryAccess(projectId: ProjectId, place: PlaceRef): Promise<GitHubRepositoryAccess> {
        return this.#read(`${ROUTES.projectGitGitHubAccess(projectId)}?${placeQuery(place)}`);
    }

    setGitHubRepositoryAccessMode(
        projectId: ProjectId,
        place: PlaceRef,
        mode: GitHubRepositoryAccessMode,
        repository: { owner: string; name: string }
    ): Promise<GitHubRepositoryAccess> {
        return this.#write(ROUTES.projectGitGitHubAccess(projectId), {
            ...place,
            mode,
            repository,
        } satisfies GitHubRepositoryAccessModeRequest);
    }

    getGitHubSetup(): Promise<GitHubSetup> {
        return this.#read(ROUTES.github);
    }

    async installGitHubTool(tool: GitHubToolId): Promise<void> {
        await this.#write(ROUTES.githubInstall, { tool } satisfies GitHubInstallRequest);
    }

    async startGitHubSignIn(): Promise<void> {
        await this.#write(ROUTES.githubSignIn, {});
    }

    async cancelGitHubSignIn(): Promise<void> {
        await this.#write(ROUTES.githubSignInCancel, {});
    }

    getGitLabSetup(): Promise<GitLabSetup> {
        return this.#read(ROUTES.gitlab);
    }

    async installGitLab(): Promise<void> {
        await this.#write(ROUTES.gitlabInstall, {});
    }

    async startGitLabSignIn(host: string): Promise<void> {
        await this.#write(ROUTES.gitlabSignIn, { host } satisfies GitLabSignInRequest);
    }

    async cancelGitLabSignIn(): Promise<void> {
        await this.#write(ROUTES.gitlabSignInCancel, {});
    }

    addGitLabHost(host: string): Promise<GitLabSetup> {
        return this.#write(ROUTES.gitlabHosts, { host } satisfies GitLabHostRequest);
    }

    async removeGitLabHost(host: string): Promise<GitLabSetup> {
        const route = `${ROUTES.gitlabHosts}?${new URLSearchParams({ host })}`;
        const response = await this.#fetch(this.#base + route, { method: 'DELETE', headers: this.#headers });

        if (!response.ok) throw await refusal(this.#body(response), route);

        return (await this.#body(response).json()) as GitLabSetup;
    }

    getGitLabAccount(host: string): Promise<GitLabAccountResult> {
        return this.#read(`${ROUTES.gitLabAccount}?${new URLSearchParams({ host })}`);
    }

    publishGit(
        projectId: ProjectId,
        place: PlaceRef,
        request: Omit<GitPublishRequest, 'folderId' | 'workspaceId'>
    ): Promise<GitPublishResult> {
        return this.#write(ROUTES.projectGitPublish(projectId), { ...place, ...request } satisfies GitPublishRequest);
    }

    fetchGit(projectId: ProjectId, place: PlaceRef): Promise<GitRemoteResult> {
        return this.#write(ROUTES.projectGitRemote(projectId, 'fetch'), { ...place } satisfies GitRemoteRequest);
    }

    getGitCloneTarget(url: string, folder?: string, signal?: AbortSignal): Promise<GitCloneTarget> {
        const query = new URLSearchParams({ url, ...(folder !== undefined && { folder }) });

        return this.#read(`${ROUTES.gitCloneTarget}?${query}`, signal);
    }

    listDirectories(path?: string, signal?: AbortSignal): Promise<DirectoryListing> {
        const query = path ? new URLSearchParams({ path }).toString() : '';

        return this.#read(`${ROUTES.fsDirectories}${query ? `?${query}` : ''}`, signal);
    }

    async cloneGit(
        request: GitCloneRequest,
        onProgress?: (progress: GitCloneProgress) => void,
        signal?: AbortSignal
    ): Promise<string> {
        const route = ROUTES.gitClone;
        const response = await this.#fetch(this.#base + route, {
            method: 'POST',
            headers: { ...this.#headers, 'content-type': 'application/json', accept: 'text/event-stream' },
            body: JSON.stringify(request),
            signal,
        });

        if (!response.ok) throw await refusal(this.#body(response), route);

        if (response.body) {
            for await (const frame of readSse(response.body)) {
                const event = JSON.parse(frame.data) as GitCloneEvent;

                if (event.type === 'progress') {
                    const { type: _, ...progress } = event;
                    onProgress?.(progress);
                }
                if (event.type === 'result') return event.path;
                if (event.type === 'error') throw new TransportError(event.message, event.status, event.hint);
            }
        }

        throw new TransportError("Couldn't confirm that the clone finished", 503);
    }

    async syncGit(
        projectId: ProjectId,
        place: PlaceRef,
        target: GitSyncTarget,
        onProgress?: (progress: GitSyncProgress) => void
    ): Promise<GitSyncResult> {
        const route = ROUTES.projectGitSync(projectId);
        const response = await this.#fetch(this.#base + route, {
            method: 'POST',
            headers: { ...this.#headers, 'content-type': 'application/json', accept: 'text/event-stream' },
            body: JSON.stringify({ ...place, ...target } satisfies GitSyncRequest),
        });

        if (!response.ok) throw await refusal(this.#body(response), route);

        if (response.body) {
            for await (const frame of readSse(response.body)) {
                const event = JSON.parse(frame.data) as GitSyncEvent;

                if (event.type === 'phase') {
                    const { type: _, ...progress } = event;
                    onProgress?.(progress);
                }
                if (event.type === 'result') return event.result;
                if (event.type === 'error') throw new TransportError(event.message, event.status, event.hint);
            }
        }

        throw new TransportError("Couldn't confirm that sync finished", 503);
    }

    pullGit(projectId: ProjectId, place: PlaceRef): Promise<GitRemoteResult> {
        return this.#write(ROUTES.projectGitRemote(projectId, 'pull'), { ...place } satisfies GitRemoteRequest);
    }

    pushGit(
        projectId: ProjectId,
        place: PlaceRef,
        expectedHead?: GitPushRequest['expectedHead']
    ): Promise<GitRemoteResult> {
        return this.#write(ROUTES.projectGitRemote(projectId, 'push'), {
            ...place,
            expectedHead,
        } satisfies GitPushRequest);
    }

    updateGit(projectId: ProjectId, place: PlaceRef, syncBase?: boolean): Promise<GitRemoteResult> {
        return this.#write(ROUTES.projectGitRemote(projectId, 'update'), {
            ...place,
            syncBase,
        } satisfies GitUpdateRequest);
    }

    abortGit(projectId: ProjectId, place: PlaceRef): Promise<GitRemoteResult> {
        return this.#write(ROUTES.projectGitRemote(projectId, 'abort'), { ...place } satisfies GitRemoteRequest);
    }

    getGitBranches(projectId: ProjectId, place: PlaceRef): Promise<GitBranches> {
        return this.#read(`${ROUTES.projectGitBranches(projectId)}?${placeQuery(place)}`);
    }

    deleteGitBranch(
        projectId: ProjectId,
        place: PlaceRef,
        request: GitBranchDeleteRequest
    ): Promise<GitBranchDeleteResult> {
        return this.#write(ROUTES.projectGitBranchDelete(projectId), { ...place, ...request });
    }

    switchGitBranch(
        projectId: ProjectId,
        place: PlaceRef,
        branch: string,
        create?: GitSwitchRequest['create'],
        dirtyPolicy?: GitSwitchRequest['dirtyPolicy']
    ): Promise<GitSwitchResult> {
        return this.#write(ROUTES.projectGitSwitch(projectId), {
            ...place,
            branch,
            ...(create && { create }),
            ...(dirtyPolicy && { dirtyPolicy }),
        } satisfies GitSwitchRequest);
    }

    async listGitStashes(projectId: ProjectId, place: PlaceRef): Promise<GitManagedStash[]> {
        const result = await this.#stash(projectId, { ...place, action: 'list' });

        if (!('stashes' in result)) throw new TransportError('The daemon answered no stashes', 502);

        return result.stashes;
    }

    async getGitStashFile(
        projectId: ProjectId,
        place: PlaceRef,
        stash: GitManagedStash,
        path: string
    ): Promise<GitFileSides> {
        const result = await this.#stash(projectId, { ...place, action: 'file', ...stash, path });
        if (!('sides' in result)) throw new TransportError('The daemon answered no file', 502);
        return result.sides;
    }

    async getGitStashDiff(projectId: ProjectId, place: PlaceRef, stash: GitManagedStash): Promise<GitStashDiff> {
        const result = await this.#stash(projectId, {
            ...place,
            action: 'files',
            branch: stash.branch,
            oid: stash.oid,
        });

        if (!('diff' in result)) throw new TransportError('The daemon answered no diff', 502);

        return result;
    }

    async restoreGitStash(projectId: ProjectId, place: PlaceRef, stash: GitManagedStash): Promise<void> {
        await this.#stash(projectId, { ...place, action: 'restore', branch: stash.branch, oid: stash.oid });
    }

    async deleteGitStash(projectId: ProjectId, place: PlaceRef, stash: GitManagedStash): Promise<void> {
        await this.#stash(projectId, { ...place, action: 'delete', branch: stash.branch, oid: stash.oid });
    }

    #stash(projectId: ProjectId, request: GitStashRequest): Promise<GitStashResult> {
        return this.#write(ROUTES.projectGitStash(projectId), request);
    }

    createGitBranch(
        projectId: ProjectId,
        place: PlaceRef,
        branch: string,
        create: NonNullable<GitSwitchRequest['create']>
    ): Promise<GitSwitchResult> {
        return this.#write(ROUTES.projectGitBranchCreate(projectId), {
            ...place,
            branch,
            create,
        } satisfies GitSwitchRequest);
    }

    branchMergeGit(
        projectId: ProjectId,
        place: PlaceRef,
        request: GitBranchMergeRequest
    ): Promise<GitBranchMergeResult> {
        return this.#write(ROUTES.projectGitMerge(projectId), { ...place, ...request });
    }

    getWorktreeRemovalStatus(projectId: ProjectId, operationId: string): Promise<unknown> {
        return this.#get(
            `/v1/projects/${encodeURIComponent(projectId)}/worktree-removal-operations/${encodeURIComponent(operationId)}`
        );
    }

    getWorktreeRemovalOptions(
        projectId: ProjectId,
        folderId: FolderId,
        workspaceId: string,
        tidy?: boolean
    ): ReturnType<NonNullable<Transport['getWorktreeRemovalOptions']>> {
        const query = new URLSearchParams({ folderId, workspaceId, ...(tidy && { tidy: 'true' }) });
        return this.#get(`/v1/projects/${encodeURIComponent(projectId)}/worktree-removal-options?${query}`);
    }

    getProjectWorktrees(
        projectId: ProjectId,
        options: { fresh?: boolean; folderId?: FolderId; path?: string; workspaceId?: string } = {}
    ): Promise<FolderWorktrees[]> {
        // A fresh read is one a removal acts on: never one that was under way before it was asked.
        const query = new URLSearchParams();
        if (options.fresh) query.set('fresh', '1');
        if (options.folderId !== undefined) query.set('folderId', options.folderId);
        if (options.path !== undefined) query.set('path', options.path);
        if (options.workspaceId !== undefined) query.set('workspaceId', options.workspaceId);
        if (query.size) return this.#get(`${ROUTES.projectWorktrees(projectId)}?${query}`);
        return this.#shared(ROUTES.projectWorktrees(projectId));
    }

    getGitPullRequest(projectId: ProjectId, place: PlaceRef): Promise<GitPullRequestInfo> {
        return this.#read(`${ROUTES.projectGitPullRequest(projectId)}?${placeQuery(place)}`);
    }

    getGitBranchPullRequests(
        projectId: ProjectId,
        folderId: FolderId,
        branch: string,
        view?: GitBranchPullRequestView
    ): Promise<GitBranchPullRequests> {
        const query = placeQuery({ folderId }, { branch, ...(view === 'badge' && { view }) });
        return this.#read(`${ROUTES.projectGitPullRequests(projectId)}?${query}`);
    }

    setGitPullRequestArchived(
        projectId: ProjectId,
        request: GitPullRequestArchiveRequest
    ): Promise<GitBranchPullRequests> {
        return this.#write(ROUTES.projectGitPullRequestArchive(projectId), request);
    }

    getChatPullRequests(projectId: ProjectId, chatId: ChatId): Promise<{ items: ChatPullRequestItem[] }> {
        // The chat cache shares reads by link revision. A read after a link change must not reuse an older snapshot.
        return this.#get(ROUTES.projectChatPullRequests(projectId, chatId));
    }

    linkChatPullRequest(
        projectId: ProjectId,
        chatId: ChatId,
        url: string,
        branch?: string
    ): Promise<{ link: ChatPullRequestLink }> {
        return this.#write(ROUTES.projectChatPullRequests(projectId, chatId), {
            url,
            ...(branch && { branch }),
        });
    }

    async unlinkChatPullRequest(projectId: ProjectId, chatId: ChatId, url: string): Promise<{ removed: boolean }> {
        const route = `${ROUTES.projectChatPullRequests(projectId, chatId)}?url=${encodeURIComponent(url)}`;
        const response = await this.#fetch(this.#base + route, { method: 'DELETE', headers: this.#headers });
        if (!response.ok) throw await refusal(this.#body(response), route);
        return (await this.#body(response).json()) as { removed: boolean };
    }

    getChatWorkspaceRemoval(chatId: ChatId): Promise<ChatWorkspaceRemoval> {
        return this.#get(ROUTES.chatWorkspace(chatId));
    }

    async getProjectSnapshot(projectId: ProjectId, query?: ProjectSnapshotQuery): Promise<ProjectSnapshot> {
        const route = ROUTES.projectSnapshot(projectId);
        if (!query?.omitTasks || !this.#omitTasksSupported) return this.#shared(route);
        try {
            return await this.#shared(`${route}?omitTasks=1`);
        } catch (error) {
            if (
                error instanceof TransportError &&
                (error.status === 400 || error.status === 403) &&
                /not supported/i.test(error.message)
            ) {
                this.#omitTasksSupported = false;
                return this.#shared(route);
            }
            throw error;
        }
    }

    getPromptSuggestion(runId: string): Promise<RunPromptSuggestion | null> {
        return this.#get(ROUTES.runPromptSuggestion(runId));
    }

    async getHistory(
        runId: string,
        before?: number,
        signal?: AbortSignal
    ): Promise<import('@clowdy/protocol').HistoryPage> {
        return this.#get<import('@clowdy/protocol').HistoryPage>(
            `${ROUTES.runItems(runId)}?history=page${before === undefined ? '' : `&before=${before}`}`,
            this.#headers,
            signal
        );
    }

    getHistoryChanges(
        runId: string,
        cursor?: string,
        signal?: AbortSignal
    ): Promise<import('@clowdy/protocol').HistoryChanges> {
        return this.#get(
            `${ROUTES.runItems(runId)}?history=changes${cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`}`,
            this.#headers,
            signal
        );
    }

    getItems(target: StreamTarget, afterSeq = 0, signal?: AbortSignal): Promise<StreamItem[]> {
        const route = 'runId' in target ? ROUTES.runItems(target.runId) : ROUTES.chatItems(target.chatId);

        return this.#get(`${route}?after=${afterSeq}`, this.#headers, signal);
    }

    getTaskDetail(taskId: TaskId): Promise<TaskDetail> {
        return this.#get(ROUTES.taskDetail(taskId));
    }

    getTaskDetailByKey(projectId: ProjectId, key: string): Promise<TaskDetail> {
        return this.#get(ROUTES.projectTaskDetail(projectId, key));
    }

    getTaskComments(taskId: TaskId, page?: PageQuery): Promise<TaskCommentsPage> {
        return this.#get(`${ROUTES.taskComments(taskId)}${pageQuery(page)}`);
    }

    getArchivedTasks(projectId: ProjectId, page?: PageQuery): Promise<TaskArchivePage> {
        return this.#get(`${ROUTES.projectArchivedTasks(projectId)}${pageQuery(page)}`);
    }

    getDocsTree(projectId: ProjectId, workspaceId?: WorkspaceId): Promise<DocsTree> {
        return this.#get(
            workspaceId === undefined
                ? ROUTES.docsTree(projectId)
                : `${ROUTES.docsTree(projectId)}?${new URLSearchParams({ workspaceId })}`
        );
    }

    getProjectFiles(
        projectId: ProjectId,
        query: string,
        limit?: number,
        workspaceId?: WorkspaceId
    ): Promise<ProjectFileMatch[]> {
        const params = new URLSearchParams({ query });

        if (limit !== undefined) params.set('limit', String(limit));

        if (workspaceId !== undefined) params.set('workspaceId', workspaceId);

        return this.#get(`${ROUTES.projectFiles(projectId)}?${params}`);
    }

    resolvePath(projectId: ProjectId, place: PlaceRef, path: string, signal?: AbortSignal): Promise<ResolvedPath> {
        return this.#read(
            `/v1/projects/${encodeURIComponent(projectId)}/path/resolve?${placeQuery(place, { path })}`,
            signal
        );
    }

    fileSystem(projectId: ProjectId, folderId: FolderId, workspaceId?: WorkspaceId): ProjectFileSystem {
        return new HttpFileSystem({
            target: () => ({ base: this.#base, headers: this.#headers }),
            fetch: this.#fetch,
            route: ROUTES.projectFs(projectId),
            folderId,
            ...(workspaceId !== undefined && { workspaceId }),
            sleep: this.#sleep,
            watchStatus: (id, status) => this.#watchStatus(id, status),
            observeResponse: response => this.#body(response),
        });
    }

    async uploadTaskAttachment(taskId: TaskId, file: File): Promise<import('@clowdy/protocol').TaskAttachment> {
        const route = `${ROUTES.taskAttachments(taskId)}?name=${encodeURIComponent(file.name)}`;
        const response = await this.#fetch(this.#base + route, {
            method: 'POST',
            headers: { ...this.#headers, 'content-type': file.type || 'application/octet-stream' },
            body: file,
        });
        if (!response.ok) throw await refusal(this.#body(response), route);
        return await this.#body(response).json();
    }

    async getTaskAttachment(taskId: TaskId, attachmentId: string, signal?: AbortSignal): Promise<Blob> {
        const route = ROUTES.taskAttachment(taskId, attachmentId);
        const response = await this.#fetch(this.#base + route, { headers: this.#headers, signal });
        if (!response.ok) throw await refusal(this.#body(response), route);
        return await this.#body(response).blob();
    }

    async uploadAttachment(projectId: ProjectId, file: File): Promise<Attachment> {
        const route = `${ROUTES.projectAttachments(projectId)}?name=${encodeURIComponent(file.name)}`;
        const response = await this.#fetch(this.#base + route, {
            method: 'POST',
            headers: { ...this.#headers, 'content-type': file.type || 'application/octet-stream' },
            body: file,
        });

        if (!response.ok) throw await refusal(this.#body(response), route);

        return (await this.#body(response).json()) as Attachment;
    }

    async getAttachment(projectId: ProjectId, attachmentId: string, signal?: AbortSignal): Promise<Blob> {
        const route = ROUTES.projectAttachment(projectId, attachmentId);
        const response = await this.#fetch(this.#base + route, { headers: this.#headers, ...(signal && { signal }) });

        if (!response.ok) throw await refusal(this.#body(response), route);

        return await this.#body(response).blob();
    }

    async getToolImage(runId: RunId, itemId: string, imageId: string, signal?: AbortSignal): Promise<Blob> {
        const route = ROUTES.toolImage(runId, itemId, imageId);
        const response = await this.#fetch(this.#base + route, { headers: this.#headers, ...(signal && { signal }) });

        if (!response.ok) throw await refusal(this.#body(response), route);

        return await this.#body(response).blob();
    }

    async getProjectIcon(projectId: ProjectId): Promise<Blob | undefined> {
        const route = ROUTES.projectIcon(projectId);
        const response = await this.#fetch(this.#base + route, { headers: this.#headers });

        // The daemon's answer for a folder without an icon, and for the personal space.
        if (response.status === 404) return undefined;

        if (!response.ok) throw await refusal(this.#body(response), route);

        return await this.#body(response).blob();
    }

    async deleteAttachment(projectId: ProjectId, attachmentId: string): Promise<void> {
        const route = ROUTES.projectAttachment(projectId, attachmentId);
        const response = await this.#fetch(this.#base + route, { method: 'DELETE', headers: this.#headers });

        if (!response.ok) throw await refusal(this.#body(response), route);
    }

    getAnnotationDraftState(
        projectId: ProjectId,
        draftId: string
    ): Promise<import('./transport').AnnotationDraftState> {
        return this.#get(`${ROUTES.projectAnnotationDraftState(projectId)}?draftId=${encodeURIComponent(draftId)}`);
    }

    async replaceAnnotationDraftState(
        projectId: ProjectId,
        draftId: string,
        state: import('./transport').AnnotationDraftState
    ): Promise<import('./transport').AnnotationDraftState> {
        const route = `${ROUTES.projectAnnotationDraftState(projectId)}?draftId=${encodeURIComponent(draftId)}`;
        const response = await this.#fetch(this.#base + route, {
            method: 'PUT',
            headers: { ...this.#headers, 'content-type': 'application/json' },
            body: JSON.stringify(state),
        });
        if (!response.ok) throw await refusal(this.#body(response), route);
        return response.json();
    }

    async deleteAnnotationDraft(projectId: ProjectId, draftId: string): Promise<void> {
        const route = `${ROUTES.projectAnnotationDrafts(projectId)}?draftId=${encodeURIComponent(draftId)}`;
        const response = await this.#fetch(this.#base + route, { method: 'DELETE', headers: this.#headers });
        if (!response.ok) throw await refusal(this.#body(response), route);
    }

    getAnnotationDraft(projectId: ProjectId, draftId: string): Promise<import('./transport').AnnotationDraftStatus> {
        return this.#get(`${ROUTES.projectAnnotationDrafts(projectId)}?draftId=${encodeURIComponent(draftId)}`);
    }

    async acquireAnnotationCapture(projectId: ProjectId, draftId: string, pinId: string): Promise<void> {
        const route = `${ROUTES.projectAnnotationCapturePin(projectId, pinId)}?draftId=${encodeURIComponent(draftId)}`;
        const response = await this.#fetch(this.#base + route, { method: 'PUT', headers: this.#headers });
        if (!response.ok) throw await refusal(this.#body(response), route);
    }

    async getAnnotationCaptureStatus(
        projectId: ProjectId,
        draftId: string,
        pinId: string
    ): Promise<'active' | 'inactive' | 'missing'> {
        const route = `${ROUTES.projectAnnotationCapturePin(projectId, pinId)}?draftId=${encodeURIComponent(draftId)}&status=1`;
        return (await this.#get<{ status: 'active' | 'inactive' | 'missing' }>(route)).status;
    }

    async getAnnotationCapture(projectId: ProjectId, draftId: string, pinId: string): Promise<Attachment | null> {
        const route = `${ROUTES.projectAnnotationCapturePin(projectId, pinId)}?draftId=${encodeURIComponent(draftId)}`;
        const result = await this.#get<{ image: Attachment | null }>(route);
        return result.image;
    }

    async releaseAnnotationCapture(
        projectId: ProjectId,
        draftId: string,
        pinId: string,
        discard = false
    ): Promise<void> {
        const route = `${ROUTES.projectAnnotationCapturePin(projectId, pinId)}?draftId=${encodeURIComponent(draftId)}${discard ? '&discard=1' : ''}`;
        const response = await this.#fetch(this.#base + route, { method: 'DELETE', headers: this.#headers });
        if (!response.ok) throw await refusal(this.#body(response), route);
    }

    async cancelAnnotationCapture(projectId: ProjectId, draftId: string, pinId: string): Promise<void> {
        const route = `${ROUTES.projectAnnotationCapturePin(projectId, pinId)}?draftId=${encodeURIComponent(draftId)}&onlyEmpty=1`;
        const response = await this.#fetch(this.#base + route, { method: 'DELETE', headers: this.#headers });
        if (!response.ok) throw await refusal(this.#body(response), route);
    }

    async uploadAnnotationImage(projectId: ProjectId, draftId: string, pinId: string, file: File): Promise<Attachment> {
        const params = new URLSearchParams({ draftId, pinId, name: file.name });
        const route = `${ROUTES.projectAnnotationImages(projectId)}?${params}`;
        const response = await this.#fetch(this.#base + route, {
            method: 'POST',
            headers: { ...this.#headers, 'content-type': file.type || 'application/octet-stream' },
            body: file,
        });
        if (!response.ok) throw await refusal(this.#body(response), route);
        return (await this.#body(response).json()) as Attachment;
    }

    async getAnnotationImage(
        projectId: ProjectId,
        draftId: string,
        imageId: string,
        signal?: AbortSignal
    ): Promise<Blob> {
        const route = `${ROUTES.projectAnnotationImage(projectId, imageId)}?draftId=${encodeURIComponent(draftId)}`;
        const response = await this.#fetch(this.#base + route, { headers: this.#headers, signal });
        if (!response.ok) throw await refusal(this.#body(response), route);
        return this.#body(response).blob();
    }

    getSkills(projectId?: ProjectId): Promise<SkillCatalog> {
        return this.#get(
            projectId === undefined ? ROUTES.skills : `${ROUTES.skills}?projectId=${encodeURIComponent(projectId)}`
        );
    }

    getMcp(projectId?: ProjectId): Promise<McpCatalog> {
        return this.#get(
            projectId === undefined ? ROUTES.mcp : `${ROUTES.mcp}?projectId=${encodeURIComponent(projectId)}`
        );
    }

    createMcpProviderConfig(input: {
        providerId: string;
        projectId?: ProjectId;
        folderId?: string;
    }): Promise<{ path: string }> {
        return this.#write(ROUTES.mcpProviderConfig, input);
    }

    probeMcp(input: import('@clowdy/protocol').McpProbeInput): Promise<import('@clowdy/protocol').McpAuthResult> {
        return this.#write(ROUTES.mcpProbe, input);
    }

    startMcpOAuth(
        input: import('@clowdy/protocol').McpOAuthStartInput
    ): Promise<import('@clowdy/protocol').McpOAuthStartResult> {
        return this.#write(ROUTES.mcpOauthStart, input);
    }

    finishMcpOAuth(
        input: import('@clowdy/protocol').McpOAuthFinishInput
    ): Promise<import('@clowdy/protocol').McpAuthResult> {
        return this.#write(ROUTES.mcpOauthFinish, input);
    }

    signOutMcp(
        input: import('@clowdy/protocol').McpOAuthSignOutInput
    ): Promise<import('@clowdy/protocol').McpAuthResult> {
        return this.#write(ROUTES.mcpOauthSignOut, input);
    }

    getBriefbackStatus(): Promise<import('@clowdy/protocol').BriefbackStatus> {
        return this.#read(ROUTES.briefback);
    }

    checkBriefbackUpdate(fingerprint: string): Promise<import('@clowdy/protocol').BriefbackUpdateStatus> {
        return this.#read(`${ROUTES.briefbackUpdate}?fingerprint=${encodeURIComponent(fingerprint)}`);
    }

    installBriefback(fingerprint: string): Promise<import('@clowdy/protocol').BriefbackStatus> {
        return this.#write(ROUTES.briefback, { fingerprint });
    }

    getPowerSettings(): Promise<PowerSettings> {
        return this.#get(ROUTES.power);
    }

    async getBrowserSettings(): Promise<BrowserSettings> {
        return browserSettings(await this.#get(ROUTES.browserSettings));
    }
    async setBrowserSiteAccess(siteAccess: BrowserSiteAccess, revision: string): Promise<BrowserSettings> {
        return browserSettings(await this.#write(ROUTES.browserSettings, { siteAccess, revision }));
    }
    async setBrowserEnabled(enabled: boolean, revision: string): Promise<BrowserSettings> {
        return browserSettings(await this.#write(ROUTES.browserSettings, { enabled, revision }));
    }

    setSleepMode(sleepMode: SleepMode): Promise<PowerSettings> {
        return this.#write(ROUTES.power, { sleepMode });
    }

    getGitAutoSync(): Promise<{ enabled: boolean }> {
        return this.#get(ROUTES.gitAutoSync);
    }

    setGitAutoSync(enabled: boolean, migrate = false): Promise<{ enabled: boolean }> {
        return this.#write(ROUTES.gitAutoSync, { enabled, migrate });
    }

    getPullRequestAttribution(): Promise<{ enabled: boolean }> {
        return this.#get(ROUTES.pullRequestAttribution);
    }

    setPullRequestAttribution(enabled: boolean, migrate = false): Promise<{ enabled: boolean }> {
        return this.#write(ROUTES.pullRequestAttribution, { enabled, migrate });
    }

    getArchiveRetention(): Promise<ArchiveRetentionSettings> {
        return this.#get(ROUTES.archiveRetention);
    }

    setArchiveRetention(value: ArchiveRetention): Promise<ArchiveRetentionSettings> {
        return this.#write(ROUTES.archiveRetention, { value });
    }

    previewArchiveRetention(value: ArchiveRetention): Promise<ArchiveRetentionPreview> {
        return this.#get(ROUTES.archiveRetentionPreview(value));
    }

    getBackendWorker(): Promise<WorkerBackendState> {
        return this.#read(ROUTES.backendWorker);
    }

    async listPhysicalClientTrustRequests(backendId: string): Promise<WorkerPhysicalClientTrustRequests> {
        this.#requireLocalClientTrust();
        return this.#read(ROUTES.backendWorkerClientTrust(backendId));
    }

    async showPhysicalClientTrustCode(
        backendId: string,
        requestId: string,
        ifUnissued?: boolean
    ): Promise<WorkerPhysicalClientTrustCode> {
        this.#requireLocalClientTrust();
        return this.#write(ROUTES.backendWorkerClientTrustCode(backendId), {
            requestId,
            ...(ifUnissued && { ifUnissued }),
        });
    }

    #requireLocalClientTrust(): void {
        if (!this.#isLocal || this.#backendTunnel) {
            throw new TransportError('Open Clowdy on the enrolled machine to confirm this client', 403);
        }
    }

    pairBackendWorker(request: WorkerBackendPairRequest): Promise<WorkerBackendPairResult> {
        return this.#write(ROUTES.backendWorkerPair, request);
    }

    async leaveBackendWorker(backendId: string): Promise<void> {
        const route = ROUTES.backendWorkerMembership(backendId);
        const response = await this.#fetch(this.#base + route, { method: 'DELETE', headers: this.#headers });
        if (!response.ok) throw await refusal(this.#body(response), route);
    }

    async linkProjectToBackend(projectId: string, request: WorkerBackendLinkRequest): Promise<WorkerBackendLink> {
        const route = ROUTES.backendWorkerLink(projectId);
        const response = await this.#fetch(this.#base + route, {
            method: 'PUT',
            headers: { ...this.#headers, 'content-type': 'application/json' },
            body: JSON.stringify(request),
        });
        if (!response.ok) throw await refusal(this.#body(response), route);
        return (await this.#body(response).json()) as WorkerBackendLink;
    }

    async updateChatReadState(projectId: ProjectId, update: ChatReadUpdate): Promise<ChatReadState> {
        const route = ROUTES.projectChatRead(projectId);
        const response = await this.#fetch(this.#base + route, {
            method: 'PUT',
            headers: { ...this.#headers, 'content-type': 'application/json' },
            body: JSON.stringify(update),
        });
        if (!response.ok) throw await refusal(this.#body(response), route);
        return (await this.#body(response).json()) as ChatReadState;
    }

    async upsertComposerDraft(
        projectId: ProjectId,
        draftKey: string,
        body: SyncedComposerDraftInput
    ): Promise<SyncedComposerDraft> {
        const route = ROUTES.projectComposerDraft(projectId, draftKey);
        const response = await this.#fetch(this.#base + route, {
            method: 'PUT',
            headers: { ...this.#headers, 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
        if (!response.ok) throw await refusal(this.#body(response), route);
        return (await this.#body(response).json()) as SyncedComposerDraft;
    }

    async deleteComposerDraft(projectId: ProjectId, draftKey: string): Promise<void> {
        const route = ROUTES.projectComposerDraft(projectId, draftKey);
        const response = await this.#fetch(this.#base + route, { method: 'DELETE', headers: this.#headers });
        if (!response.ok) throw await refusal(this.#body(response), route);
    }

    async upsertNewChatDraft(
        projectId: ProjectId,
        draftId: string,
        body: SyncedNewChatDraftInput
    ): Promise<SyncedNewChatDraft> {
        const route = ROUTES.projectNewChatDraft(projectId, draftId);
        const response = await this.#fetch(this.#base + route, {
            method: 'PUT',
            headers: { ...this.#headers, 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
        if (!response.ok) throw await refusal(this.#body(response), route);
        return (await this.#body(response).json()) as SyncedNewChatDraft;
    }

    async deleteNewChatDraft(projectId: ProjectId, draftId: string): Promise<void> {
        const route = ROUTES.projectNewChatDraft(projectId, draftId);
        const response = await this.#fetch(this.#base + route, { method: 'DELETE', headers: this.#headers });
        if (!response.ok) throw await refusal(this.#body(response), route);
    }

    async saveProjectUiOrder(projectId: ProjectId, order: ProjectUiOrderInput): Promise<ProjectUiOrder> {
        const route = ROUTES.projectUiOrder(projectId);
        const response = await this.#fetch(this.#base + route, {
            method: 'PUT',
            headers: { ...this.#headers, 'content-type': 'application/json' },
            body: JSON.stringify(order),
        });
        if (!response.ok) throw await refusal(this.#body(response), route);
        return (await this.#body(response).json()) as ProjectUiOrder;
    }

    getDatabaseInfo(): Promise<DatabaseInfo> {
        return this.#get(ROUTES.database);
    }

    compactDatabase(): Promise<DatabaseCompactResult> {
        return this.#write(ROUTES.databaseCompact, {});
    }

    getHealth(signal?: AbortSignal): Promise<Health> {
        // Sent bare directly to a local daemon so another protocol major can report itself; tunneled requests authenticate with the backend first.
        return this.#get(ROUTES.health, this.#backendTunnel ? this.#headers : {}, signal);
    }

    getAgents(): Promise<AgentInfo[]> {
        return this.#get(ROUTES.agents);
    }

    getAgentModels(agentId: string, probe = false): Promise<AgentModels> {
        return this.#get(`${ROUTES.agentModels(agentId)}${probe ? '?probe=1' : ''}`);
    }

    listTerminals(projectId?: ProjectId): Promise<TerminalInfo[]> {
        return this.#get(
            projectId === undefined
                ? ROUTES.terminals
                : `${ROUTES.terminals}?projectId=${encodeURIComponent(projectId)}`
        );
    }

    async createTerminal(request: TerminalCreate): Promise<TerminalInfo> {
        const response = await this.#fetch(this.#base + ROUTES.terminals, {
            method: 'POST',
            headers: { ...this.#headers, 'content-type': 'application/json' },
            body: JSON.stringify(request),
        });

        if (!response.ok) throw await refusal(this.#body(response), ROUTES.terminals);

        return (await this.#body(response).json()) as TerminalInfo;
    }

    async createSignInTerminal(agentId: string, size: { cols: number; rows: number }): Promise<TerminalInfo> {
        const route = ROUTES.agentSignInTerminal(agentId);
        const response = await this.#fetch(this.#base + route, {
            method: 'POST',
            headers: { ...this.#headers, 'content-type': 'application/json' },
            body: JSON.stringify(size),
        });

        if (!response.ok) throw await refusal(this.#body(response), route);

        return (await this.#body(response).json()) as TerminalInfo;
    }

    listServers(projectId: ProjectId, place: PlaceRef): Promise<ServerList> {
        return this.#read(`${ROUTES.servers}?${placeQuery(place, { projectId })}`);
    }

    startServer(
        projectId: ProjectId,
        place: PlaceRef,
        name: string,
        input?: ServerInputSubmission
    ): Promise<ServerInfo> {
        return this.#write(ROUTES.serversStart, { ...serverRequest(projectId, place, name), ...(input && { input }) });
    }

    stopServer(projectId: ProjectId, place: PlaceRef, name: string): Promise<ServerInfo> {
        return this.#write(ROUTES.serversStop, serverRequest(projectId, place, name));
    }

    async closeTerminal(terminalId: TerminalId): Promise<void> {
        const route = ROUTES.terminal(terminalId);
        const response = await this.#fetch(this.#base + route, { method: 'DELETE', headers: this.#headers });

        // Closed from elsewhere already: the wish is met.
        if (!response.ok && response.status !== 404) throw await refusal(this.#body(response), route);
    }

    openTerminal(terminalId: TerminalId, handlers: TerminalStreamHandlers): TerminalStream {
        return new TerminalSocket({
            handlers,
            address: () => ({
                url: `${this.#base.replace(/^http/, 'ws')}${ROUTES.terminalStream(terminalId)}`,
                token: this.#token,
            }),
            exists: async () => {
                try {
                    const response = await this.#fetch(this.#base + ROUTES.terminals, { headers: this.#headers });

                    return response.ok
                        ? ((await this.#body(response).json()) as TerminalInfo[]).some(
                              terminal => terminal.id === terminalId
                          )
                        : undefined;
                } catch {
                    return undefined;
                }
            },
        });
    }

    async command(command: CommandInput): Promise<CommandResult> {
        // One id for the whole user action: a retry after a lost response must not act twice.
        const requestId = command.requestId ?? crypto.randomUUID();
        const body = JSON.stringify({ ...command, requestId });
        const send = command.type === 'chat.send' ? command : undefined;
        let failure: unknown;

        const attempts = command.type === 'workspace.remove' && command.expectedOrigin ? 1 : COMMAND_ATTEMPTS;
        for (let attempt = 1; attempt <= attempts; attempt++) {
            if (attempt > 1) await this.#sleep(COMMAND_RETRY_MS * (attempt - 1));

            try {
                const response = await this.#fetch(this.#base + ROUTES.commands, {
                    method: 'POST',
                    headers: { ...this.#headers, 'content-type': 'application/json' },
                    body,
                });
                const result: unknown = await this.#body(response)
                    .json()
                    .catch(() => undefined);

                const error =
                    result && typeof result === 'object' && 'error' in result && typeof result.error === 'object'
                        ? result.error
                        : result;

                // Older workspace gateways and workers can reject these fields before delivering the message.
                if (
                    send &&
                    (send.mode === 'handoff' || send.idleContextThreshold !== undefined) &&
                    response.status === 400 &&
                    error &&
                    typeof error === 'object' &&
                    ('code' in error ? error.code === 'invalid' : 'error' in error && error.error === 'invalid') &&
                    'message' in error &&
                    error.message === 'This daemon request body is not supported'
                ) {
                    if (send.mode !== 'handoff') {
                        return this.command({ ...send, requestId, idleContextThreshold: undefined });
                    }
                    return {
                        ok: false,
                        requestId,
                        error: { code: 'unavailable', message: m.desktop_conversation_update_remote_session_handoff() },
                    };
                }

                // A structured refusal from the daemon is a command result.
                if (isCommandResult(result)) return result;

                failure = new TransportError(`The daemon answered ${response.status}`, response.status);
            } catch (error) {
                failure = error;
            }
        }

        throw failure;
    }

    subscribe(
        cursor: number,
        onEvent: (event: ClowdyEvent) => void,
        onStatus: (status: FeedStatus) => void
    ): () => void {
        return this.#background.subscribe(cursor, onEvent, onStatus);
    }

    /** `#get` for a read whose refusal the app tells the person (git is not there, the folder is gone): the error carries the daemon's own reason. */
    async #read<T>(route: string, signal?: AbortSignal): Promise<T> {
        if (!signal) return this.#shared<T>(route);
        const response = await this.#fetch(this.#base + route, { headers: this.#headers, signal });

        if (!response.ok) throw await refusal(this.#body(response), route);

        return (await this.#body(response).json()) as T;
    }

    /**
     * For a read several views ask for at the same focus or event: one asked while the same route is under way gets that request's answer, each its
     * own parsed copy, so a burst of asks is one request and holds one of the window's few connections. Any write forgets the reads under way (`#fetch`).
     */
    #shared<T>(route: string): Promise<T> {
        let body = this.#underWay.get(route);

        if (!body) {
            const read = (async () => {
                const response = await this.#fetch(this.#base + route, { headers: this.#headers });

                if (!response.ok) throw await refusal(this.#body(response), route);

                return this.#body(response).text();
            })();

            body = read;
            this.#underWay.set(route, read);
            read.then(
                () => this.#forgetRead(route, read),
                () => this.#forgetRead(route, read)
            );
        }

        return body.then(text => JSON.parse(text) as T);
    }

    #forgetRead(route: string, read: Promise<string>): void {
        if (this.#underWay.get(route) === read) this.#underWay.delete(route);
    }

    /** A write the daemon makes for a person (a commit, a fetch, a pull, a push) or a run it makes for one (a message), as JSON. Sent once, never retried: the daemon's reason is the error. */
    async #write<T>(route: string, body: unknown, signal?: AbortSignal): Promise<T> {
        const response = await this.#fetch(this.#base + route, {
            method: 'POST',
            headers: { ...this.#headers, 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal,
        });

        if (!response.ok) throw await refusal(this.#body(response), route);

        return (await this.#body(response).json()) as T;
    }

    async #get<T>(route: string, headers: Record<string, string> = this.#headers, signal?: AbortSignal): Promise<T> {
        const response = await this.#fetch(this.#base + route, { headers, signal });

        if (!response.ok) throw await refusal(this.#body(response), route);

        return (await this.#body(response).json()) as T;
    }
}
