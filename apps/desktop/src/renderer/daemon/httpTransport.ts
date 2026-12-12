import {
    INTERACTIVE_SOCKET_PATH,
    MAX_INTERACTIVE_TIMEOUT_MS,
    PROTOCOL_HEADER,
    PROTOCOL_VERSION,
    ROUTES,
} from '@clowdy/protocol';

import { HttpFileSystem } from './httpFileSystem';
import { interactiveLane, isGitPlaceRead } from './interactiveRoutes';
import { type InteractiveAnswer, InteractiveSocket, type OpenSocket } from './interactiveSocket';
import { scheduleMetadataReads } from './requestScheduler';
import { readSse } from './sse';
import { SseFeed } from './sseFeed';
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
    ChatWorkspaceRemoval,
    ClowdyEvent,
    CommandResult,
    DatabaseCompactResult,
    DatabaseInfo,
    DocsTree,
    FolderGit,
    FolderId,
    FolderWorktrees,
    GitBranchDeleteRequest,
    GitBranchDeleteResult,
    GitBranches,
    GitBranchMergeRequest,
    GitBranchMergeResult,
    GitBranchPullRequests,
    GitChanges,
    GitCloneEvent,
    GitCloneRequest,
    GitCloneTarget,
    GitCommitResult,
    GitDiscardRequest,
    GitDiscardResult,
    GitErrorDetails,
    GitFileSides,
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
    RootSnapshot,
    RunId,
    RunPromptSuggestion,
    ServerInfo,
    ServerList,
    ServerStartRequest,
    SkillCatalog,
    SleepMode,
    StreamItem,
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
    WorkspaceId,
} from '@clowdy/protocol';
import type { TerminalStream, TerminalStreamHandlers } from './terminalStream';

export type RendererTransportMode = 'interactive' | 'enrolled-http-sse';

export interface HttpTransportOptions {
    /** Selected only by trusted main configuration, never URL switches. */
    mode?: RendererTransportMode;
    /** Base URL of the daemon, e.g. `http://127.0.0.1:4310`. */
    url: string;
    token: string;
    /** For tests. */
    fetch?: typeof fetch;
    /** For tests: how long a retry waits. */
    sleep?: (ms: number) => Promise<void>;
    /** For tests: opens the interactive sockets. */
    openSocket?: OpenSocket;
}

/** A background read waits this long at most, as the metadata reads did over HTTP. */
export const BACKGROUND_TIMEOUT_MS = 30_000;
/** A request body this close to the socket's frame limit goes over HTTP, as the contract says, with room for the envelope. */
const ENVELOPE_BYTES = 4096;
const COMMAND_ATTEMPTS = 3;
const COMMAND_RETRY_MS = 500;
/** A slow response may still complete: this timer only informs, it never aborts or retries it. */
export const COMMUNICATION_DELAY_MS = 10_000;

const sleepFor = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

const headersFor = (token: string): Record<string, string> => ({
    authorization: `Bearer ${token}`,
    [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
});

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
    const body = (await response.json().catch(() => undefined)) as
        | { error?: { message?: unknown; details?: GitErrorDetails } }
        | undefined;
    const reason = typeof body?.error?.message === 'string' ? body.error.message : undefined;
    const hint = typeof body?.error?.details?.hint === 'string' ? body.error.details.hint : undefined;

    return new TransportError(
        reason ?? `The daemon answered ${response.status} for ${route}`,
        response.status,
        hint,
        body?.error?.details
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
    #token: string;
    #headers: Record<string, string>;
    readonly #fetch: typeof fetch;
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
    readonly #mode: RendererTransportMode;
    readonly #feed: SseFeed;
    readonly #foreground: InteractiveSocket;
    readonly #background: InteractiveSocket;
    readonly #git: InteractiveSocket;

    constructor({
        url,
        token,
        fetch: fetchImpl = (...args) => fetch(...args),
        sleep = sleepFor,
        openSocket,
        mode = 'interactive',
    }: HttpTransportOptions) {
        this.#mode = mode;
        this.#base = url.replace(/\/+$/, '');
        this.#token = token;
        this.#headers = headersFor(token);
        const address = () => ({ url: this.#base, token: this.#token });
        const diagnose = async () => {
            const response = await fetchImpl(this.#base + INTERACTIVE_SOCKET_PATH, {
                headers: this.#headers,
                redirect: 'error',
            });
            void response.body?.cancel().catch(() => undefined);
            return response.status;
        };
        this.#foreground = new InteractiveSocket({
            name: 'fg',
            lanes: ['control', 'interactive'],
            address,
            diagnose,
            ...(openSocket && { open: openSocket }),
        });
        this.#background = new InteractiveSocket({
            name: 'bg',
            lanes: ['background'],
            address,
            diagnose,
            ...(openSocket && { open: openSocket }),
        });
        this.#git = new InteractiveSocket({
            name: 'git',
            lanes: ['interactive', 'background'],
            address,
            diagnose,
            ...(openSocket && { open: openSocket }),
        });
        // A daemon can redirect to another loopback listener. Never forward its bearer there,
        // including for uploads, event streams and the file system transport.
        const http: typeof fetch = (input, init) => fetchImpl(input, { ...init, redirect: 'error' });
        const tracked =
            (
                send: (
                    input: RequestInfo | URL,
                    init?: RequestInit,
                    onState?: (state: 'sent' | 'queued' | 'started' | 'http') => void
                ) => Promise<Response>,
                native = false
            ): typeof fetch =>
            (input, init) => {
                const url = new URL(String(input));
                const method = init?.method ?? 'GET';
                const kind = url.pathname.includes('/git')
                    ? 'git'
                    : url.pathname.includes('/attachments') ||
                        /^\/v1\/runs\/[^/]+\/items\/[^/]+\/images\/[^/]+$/.test(url.pathname)
                      ? 'attachment'
                      : url.pathname === ROUTES.commands || url.pathname.includes('/messages')
                        ? 'message'
                        : url.pathname.includes('/fs/')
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
                            ? url.pathname.endsWith('/git/status')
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
            const method = init?.method ?? 'GET';
            const accept = new Headers(init?.headers).get('accept');
            // A read asked after a change is made after it: it does not join one that started before (`#shared`).
            if (method !== 'GET') this.#underWay.clear();
            // Streams (clone and sync progress) are expected to stay open. Their connection status has its own indicator.
            if (accept === 'text/event-stream') return http(input, init);
            return this.#mode === 'interactive' && interactiveLane(method, url.pathname, accept)
                ? overSocket(input, init)
                : overHttp(input, init);
        };
        this.#sleep = sleep;
        this.#feed = new SseFeed(() => ({ url: this.#base + ROUTES.events, headers: this.#headers }), http, sleep);
    }

    /**
     * One request on the socket of its lane, answered as the `Response` HTTP would have given. A body that is not JSON or would not fit the
     * socket's frame goes over HTTP, as does the repeat of a read whose answer was too large for the socket (`completed`): both by the contract.
     * Every other socket failure is the caller's error, with its outcome; nothing is sent twice.
     */
    async #overSocket(
        input: RequestInfo | URL,
        init: RequestInit | undefined,
        http: typeof fetch,
        onState?: (state: 'sent' | 'queued' | 'started' | 'http') => void
    ): Promise<Response> {
        const url = new URL(String(input));
        const method = (init?.method ?? 'GET') as InteractiveMethod;
        const lane = interactiveLane(method, url.pathname) as InteractiveLane;
        const gitRead = isGitPlaceRead(method, url.pathname);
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
                    path: url.pathname + url.search,
                    ...(body !== undefined && { body }),
                    timeoutMs: gitRead || lane === 'background' ? BACKGROUND_TIMEOUT_MS : MAX_INTERACTIVE_TIMEOUT_MS,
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

    #observeRequest<T>(
        request: CommunicationStatus['requests'][number],
        run: (progress: () => void) => Promise<T>
    ): Promise<T> {
        const tracker = this.#tracker(request);
        tracker.begin('bridge');
        let active = true;
        let result: Promise<T>;
        try {
            // Register IPC reads before a synchronous disposal can cancel them.
            result = Promise.resolve(
                run(() => {
                    if (!active) return;
                    tracker.end('progress');
                    tracker.begin('bridge');
                })
            );
        } catch (error) {
            result = Promise.reject(error);
        }
        return result.then(
            value => {
                active = false;
                tracker.end('completed');
                return value;
            },
            error => {
                active = false;
                tracker.end('failed');
                throw error;
            }
        );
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
    setAddress({ url, token }: { url: string; token: string }): void {
        this.#base = url.replace(/\/+$/, '');
        this.#token = token;
        this.#headers = headersFor(token);
        this.#feed.reset();
        // A refresh must never share a read that belonged to the previous daemon address.
        this.#underWay.clear();
        this.#foreground.reset();
        this.#background.reset();
        this.#git.reset();
    }

    /** Closes all sockets for good: the window or the target goes away. */
    close(): void {
        this.#feed.close();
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

    getFolderGit(projectId: ProjectId, folderId: FolderId): Promise<FolderGit> {
        // The daemon says why it cannot read a folder (git is not there, the folder is gone) and the new-chat page tells the person.
        return this.#shared(`${ROUTES.projectGit(projectId)}?folderId=${encodeURIComponent(folderId)}`, true);
    }

    async chatStashInspect(
        spaceId: string,
        chatId: string,
        request: import('@clowdy/protocol').BackendChatStashInspect
    ): Promise<GitStashResult> {
        return this.#chatStash(spaceId, chatId, 'inspect', request);
    }

    async chatStashMutate(
        spaceId: string,
        chatId: string,
        action: 'restore' | 'delete',
        request: import('@clowdy/protocol').BackendChatStashMutation
    ): Promise<void> {
        await this.#chatStash(spaceId, chatId, action, request);
    }

    async #chatStash(
        spaceId: string,
        chatId: string,
        action: 'inspect' | 'restore' | 'delete',
        request: unknown
    ): Promise<GitStashResult> {
        const route = `/v1/spaces/${encodeURIComponent(spaceId)}/chats/${encodeURIComponent(chatId)}/git/stash-${action}`;
        const response = await this.#fetch(this.#base + route, {
            method: 'POST',
            headers: { ...this.#headers, 'content-type': 'application/json' },
            body: JSON.stringify(request),
        });
        if (!response.ok) throw await refusal(this.#body(response), route);
        return (await this.#body(response).json()) as GitStashResult;
    }

    chatWorktreeRemoval(spaceId: string, chatId: string): ReturnType<NonNullable<Transport['chatWorktreeRemoval']>> {
        const base = `/v1/spaces/${encodeURIComponent(spaceId)}/chats/${encodeURIComponent(chatId)}/worktree`;
        const request = async <T>(method: 'GET' | 'POST', route: string, body?: unknown): Promise<T> => {
            const response = await this.#fetch(this.#base + route, {
                method,
                headers: { ...this.#headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
                ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
            });
            if (!response.ok) throw await refusal(this.#body(response), route);
            return (await this.#body(response).json()) as T;
        };
        return {
            preview: (expectedPlace, mode) =>
                request('POST', `${base}/removal-${mode ? `${mode}-` : ''}preview`, {
                    expectedPlace,
                }),
            confirm: body => request('POST', `${base}/removals`, body),
            status: operationId => request('GET', `/v1/worktree-removals/${encodeURIComponent(operationId)}`),
        };
    }

    async chatComparisonBase(
        spaceId: string,
        chatId: string,
        request: import('@clowdy/protocol').BackendChatComparisonBase
    ): Promise<CommandResult> {
        const route = `/v1/spaces/${encodeURIComponent(spaceId)}/chats/${encodeURIComponent(chatId)}/worktree/comparison-base`;
        const response = await this.#fetch(this.#base + route, {
            method: 'POST',
            headers: { ...this.#headers, 'content-type': 'application/json' },
            body: JSON.stringify(request),
        });
        if (!response.ok) throw await refusal(this.#body(response), route);
        return (await this.#body(response).json()) as CommandResult;
    }

    async chatSwitchDirty(
        spaceId: string,
        chatId: string,
        request: import('@clowdy/protocol').BackendChatSwitchDirty
    ): Promise<import('@clowdy/protocol').GitSwitchResult> {
        const route = `/v1/spaces/${encodeURIComponent(spaceId)}/chats/${encodeURIComponent(chatId)}/git/switch-dirty`;
        const response = await this.#fetch(this.#base + route, {
            method: 'POST',
            headers: { ...this.#headers, 'content-type': 'application/json' },
            body: JSON.stringify(request),
        });
        if (!response.ok) throw await refusal(this.#body(response), route);
        return (await this.#body(response).json()) as import('@clowdy/protocol').GitSwitchResult;
    }

    async chatSwitchLocal(
        spaceId: string,
        chatId: string,
        request: import('@clowdy/protocol').BackendChatSwitchLocal
    ): Promise<import('@clowdy/protocol').GitSwitchResult> {
        const route = `/v1/spaces/${encodeURIComponent(spaceId)}/chats/${encodeURIComponent(chatId)}/git/switch-local`;
        const response = await this.#fetch(this.#base + route, {
            method: 'POST',
            headers: { ...this.#headers, 'content-type': 'application/json' },
            body: JSON.stringify(request),
        });
        if (!response.ok) throw await refusal(this.#body(response), route);
        return (await this.#body(response).json()) as import('@clowdy/protocol').GitSwitchResult;
    }

    chatBranchWrites(
        spaceId: string,
        chatId: string,
        place: import('@clowdy/protocol').BackendChatExpectedPlace,
        expectedHead: string
    ): ReturnType<NonNullable<Transport['chatBranchWrites']>> {
        const expectedPlace = {
            projectId: place.projectId,
            chatId: place.chatId,
            folderId: place.folderId,
            workspaceId: place.workspaceId,
        };
        const base = `/v1/spaces/${encodeURIComponent(spaceId)}/chats/${encodeURIComponent(chatId)}/git`;
        const post = async <T>(name: string, body: unknown): Promise<T> => {
            const route = `${base}/${name}`;
            const response = await this.#fetch(this.#base + route, {
                method: 'POST',
                headers: { ...this.#headers, 'content-type': 'application/json' },
                body: JSON.stringify(body),
            });
            if (!response.ok) throw await refusal(this.#body(response), route);
            return (await this.#body(response).json()) as T;
        };
        return {
            createGitBranch: (_project, _place, branch, create) =>
                post('branch-create', { expectedPlace, expectedHead, branch, create }),
            deleteGitBranch: (_project, _place, request) => {
                if (
                    ('remote' in request && request.remote) ||
                    ('originCommit' in request && request.originCommit) ||
                    ('switchTo' in request && request.switchTo) ||
                    ('originUnmerged' in request && request.originUnmerged)
                )
                    return Promise.reject(new Error('Only local branch deletion is available'));
                if (request.action === 'preview')
                    return post('branch-delete-preview', { expectedPlace, branch: request.branch });
                return post('branch-delete', {
                    expectedPlace,
                    branch: request.branch,
                    localCommit: request.localCommit,
                    ...(request.localUnmerged && { localUnmerged: true }),
                });
            },
        };
    }

    chatServers(
        spaceId: string,
        chatId: string,
        place: import('@clowdy/protocol').BackendChatExpectedPlace
    ): ReturnType<NonNullable<Transport['chatServers']>> {
        const expectedPlace = {
            projectId: place.projectId,
            chatId: place.chatId,
            folderId: place.folderId,
            workspaceId: place.workspaceId,
        };
        const base = `/v1/spaces/${encodeURIComponent(spaceId)}/chats/${encodeURIComponent(chatId)}/servers`;
        const mutate = async (action: 'start' | 'stop', name: string): Promise<ServerInfo> => {
            const route = `${base}/${action}`;
            const response = await this.#fetch(this.#base + route, {
                method: 'POST',
                headers: { ...this.#headers, 'content-type': 'application/json' },
                body: JSON.stringify({ expectedPlace, name }),
            });
            if (!response.ok) throw await refusal(this.#body(response), route);
            return (await this.#body(response).json()) as ServerInfo;
        };
        return {
            listServers: () => this.#read(base),
            startServer: (_project, _place, name) => mutate('start', name),
            stopServer: (_project, _place, name) => mutate('stop', name),
        };
    }

    chatGitSelectedWrites(
        spaceId: string,
        chatId: string,
        place: import('@clowdy/protocol').BackendChatExpectedPlace
    ): ReturnType<NonNullable<Transport['chatGitSelectedWrites']>> {
        const expectedPlace = {
            projectId: place.projectId,
            chatId: place.chatId,
            folderId: place.folderId,
            workspaceId: place.workspaceId,
        };
        const base = `/v1/spaces/${encodeURIComponent(spaceId)}/chats/${encodeURIComponent(chatId)}/git`;
        const write = async <T>(name: 'commit' | 'discard', body: unknown): Promise<T> => {
            const route = `${base}/${name}`;
            const response = await this.#fetch(this.#base + route, {
                method: 'POST',
                headers: { ...this.#headers, 'content-type': 'application/json' },
                body: JSON.stringify(body),
            });
            if (!response.ok) throw await refusal(this.#body(response), route);
            return (await this.#body(response).json()) as T;
        };
        return {
            commitGit: (_project, _place, paths, message, options) => {
                if (options?.conclude) return Promise.reject(new Error('Completing a merge is unavailable'));
                return write('commit', { expectedPlace, paths: [...paths], message });
            },
            discardGit: (_project, _place, paths) => write('discard', { expectedPlace, paths: [...paths] }),
        };
    }

    chatGitViewedWrites(
        spaceId: string,
        chatId: string,
        place: import('@clowdy/protocol').BackendChatExpectedPlace
    ): ReturnType<NonNullable<Transport['chatGitViewedWrites']>> {
        const expectedPlace = {
            projectId: place.projectId,
            chatId: place.chatId,
            folderId: place.folderId,
            workspaceId: place.workspaceId,
        };
        const route = `/v1/spaces/${encodeURIComponent(spaceId)}/chats/${encodeURIComponent(chatId)}/git/viewed`;
        const write = async <T>(method: 'POST' | 'DELETE', body: unknown): Promise<T> => {
            const response = await this.#fetch(this.#base + route, {
                method,
                headers: { ...this.#headers, 'content-type': 'application/json' },
                body: JSON.stringify(body),
            });
            if (!response.ok) throw await refusal(this.#body(response), route);
            return (method === 'DELETE' ? undefined : await this.#body(response).json()) as T;
        };
        return {
            setGitViewed: (_project, _place, scope, path, revision) =>
                write('POST', { expectedPlace, scope, path, revision }),
            clearGitViewed: (_project, _place, scope, path) => write('DELETE', { expectedPlace, scope, path }),
        };
    }

    chatGitReads(spaceId: string, chatId: string): ReturnType<NonNullable<Transport['chatGitReads']>> {
        const base = `/v1/spaces/${encodeURIComponent(spaceId)}/chats/${encodeURIComponent(chatId)}/git`;
        const read = <T>(suffix: string, values: Record<string, string | undefined> = {}): Promise<T> => {
            const query = new URLSearchParams();
            for (const [key, value] of Object.entries(values)) if (value !== undefined) query.set(key, value);
            return this.#read(`${base}/${suffix}${query.size ? `?${query}` : ''}`);
        };
        return {
            getGitHead: () => read('head'),
            getGitStatus: () => read('status'),
            getGitChanges: (_project, _place, scope) => read('changes', { scope }),
            getGitBranches: () => read('branches'),
            getGitFile: (_project, _place, scope, path, oldPath, from) => read('file', { scope, path, oldPath, from }),
            getGitViewed: (_project, _place, scope) => read('viewed', { scope }),
        };
    }

    getGitHead(projectId: ProjectId, place: PlaceRef): Promise<{ branch?: string; detached?: boolean }> {
        return this.#shared(`${ROUTES.projectGitHead(projectId)}?${placeQuery(place)}`, true);
    }

    getGitStatus(projectId: ProjectId, place: PlaceRef): Promise<GitStatus> {
        return this.#read(`${ROUTES.projectGitStatus(projectId)}?${placeQuery(place)}`);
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

    getGitBranchPullRequests(projectId: ProjectId, folderId: FolderId, branch: string): Promise<GitBranchPullRequests> {
        return this.#read(`${ROUTES.projectGitPullRequests(projectId)}?${placeQuery({ folderId }, { branch })}`);
    }

    setGitPullRequestArchived(
        projectId: ProjectId,
        request: GitPullRequestArchiveRequest
    ): Promise<GitBranchPullRequests> {
        return this.#write(ROUTES.projectGitPullRequestArchive(projectId), request);
    }

    getChatWorkspaceRemoval(chatId: ChatId): Promise<ChatWorkspaceRemoval> {
        return this.#get(ROUTES.chatWorkspace(chatId));
    }

    getProjectSnapshot(projectId: ProjectId): Promise<ProjectSnapshot> {
        return this.#shared(ROUTES.projectSnapshot(projectId));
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
            watchTransport: this.#mode === 'enrolled-http-sse' ? 'sse' : 'socket',
            watchStatus: (id, status) => this.#watchStatus(id, status),
            observeRead: run =>
                this.#observeRequest({ kind: 'files', method: 'GET', operation: 'file-read', background: false }, run),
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

    async unlinkProjectFromBackend(projectId: string): Promise<void> {
        const route = ROUTES.backendWorkerLink(projectId);
        const response = await this.#fetch(this.#base + route, { method: 'DELETE', headers: this.#headers });
        if (!response.ok) throw await refusal(this.#body(response), route);
    }

    getDatabaseInfo(): Promise<DatabaseInfo> {
        return this.#get(ROUTES.database);
    }

    compactDatabase(): Promise<DatabaseCompactResult> {
        return this.#write(ROUTES.databaseCompact, {});
    }

    getHealth(signal?: AbortSignal): Promise<Health> {
        // Sent bare, as `main` probes it: a daemon of another protocol major refuses a request that names its own, and then the version of the daemon that most needs reading could not be read.
        return this.#get(ROUTES.health, {}, signal);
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

    startServer(projectId: ProjectId, place: PlaceRef, name: string): Promise<ServerInfo> {
        return this.#write(ROUTES.serversStart, serverRequest(projectId, place, name));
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
        const body = JSON.stringify({ ...command, requestId: command.requestId ?? crypto.randomUUID() });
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

                // The daemon refused the command (400, 404, 409 ...) with a result; that is an answer, not a failure.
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
        return this.#mode === 'enrolled-http-sse'
            ? this.#feed.subscribe(cursor, onEvent, onStatus)
            : this.#background.subscribe(cursor, onEvent, onStatus);
    }

    /** `#get` for a read whose refusal the app tells the person (git is not there, the folder is gone): the error carries the daemon's own reason. */
    async #read<T>(route: string, signal?: AbortSignal): Promise<T> {
        if (!signal) return this.#shared<T>(route, true);
        const response = await this.#fetch(this.#base + route, { headers: this.#headers, signal });

        if (!response.ok) throw await refusal(this.#body(response), route);

        return (await this.#body(response).json()) as T;
    }

    /**
     * `#get` (`#read` with `refuse`) for a read several views ask for at the same focus or event: one asked while the same route is under way gets that request's answer, each its
     * own parsed copy, so a burst of asks is one request and holds one of the window's few connections. Any write forgets the reads under way (`#fetch`).
     */
    #shared<T>(route: string, refuse = false): Promise<T> {
        let body = this.#underWay.get(route);

        if (!body) {
            const read = (async () => {
                const response = await this.#fetch(this.#base + route, { headers: this.#headers });

                if (!response.ok) {
                    if (refuse) throw await refusal(this.#body(response), route);
                    throw new TransportError(`The daemon answered ${response.status} for ${route}`, response.status);
                }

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

        if (!response.ok)
            throw new TransportError(`The daemon answered ${response.status} for ${route}`, response.status);

        return (await this.#body(response).json()) as T;
    }
}
