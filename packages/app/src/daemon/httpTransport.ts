import * as m from '@clowdy/i18n/messages';
import {
    deviceBrowserTabReplySchema,
    deviceBrowserTabRequestSchema,
    deviceBrowserTabsSchema,
    formatQuotesPrompt,
    hostedBrowserReplySchema,
    hostedBrowserTargetReplySchema,
    INTERACTIVE_SOCKET_PATH,
    MAX_INTERACTIVE_TIMEOUT_MS,
    memberRequestRevision,
    ROUTES,
    remoteBrowserTurnOf,
    workspaceCommandRevision,
} from '@clowdy/protocol';

import { type ChannelConfig, resolveChannelConfig } from './channelConfig';
import { HostedBrowserSocket, type HostedBrowserStreamHandlers } from './hostedBrowserStream';
import { HttpFileSystem } from './httpFileSystem';
import { interactiveLane, isGitPlaceRead } from './interactiveRoutes';
import { InteractiveSocket, type OpenSocket, type SocketLike } from './interactiveSocket';
import { type FetchRequest, scheduleMetadataReads } from './requestScheduler';
import { readSse } from './sse';
import { TerminalSocket } from './terminalStream';
import {
    type CommandInput,
    type CommunicationStatus,
    type FeedStatusListener,
    type GitCloneProgress,
    type GitHubRepositoryAccessMode,
    type GitStashDiff,
    isUnknownRequest,
    type PlaceRef,
    type ProjectFileSystem,
    type ProjectSnapshotQuery,
    type ResolvedPath,
    type StreamTarget,
    type Transport,
    TransportError,
} from './transport';

import type {
    AgentIsolationPolicy,
    AgentIsolationSettings,
    AgentModels,
    ArchiveRetention,
    ArchiveRetentionPreview,
    ArchiveRetentionSettings,
    Attachment,
    BrowserSettings,
    BrowserSiteAccess,
    ChatCiRun,
    ChatId,
    ChatImageOutput,
    ChatOutput,
    ChatPullRequestItem,
    ChatPullRequestLink,
    ChatReadState,
    ChatReadUpdate,
    ChatWorkspaceRemoval,
    CiRun,
    ClowdyEvent,
    CommandResult,
    DeviceToolId,
    DeviceToolIgnoreRequest,
    DeviceToolInstallRequest,
    DirectoryListing,
    DocsTree,
    ErrorCode,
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
    GitCloneSpace,
    GitCloneTarget,
    GitCommitResult,
    GitDiscardRequest,
    GitDiscardResult,
    GitErrorDetails,
    GitFileSides,
    GitHistoryResult,
    GitHubInstallRequest,
    GitHubRepositoryAccess,
    GitHubRepositoryAccessModeRequest,
    GitHubToolId,
    GitIdentity,
    GitIdentitySetup,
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
    GitPullRequestCreateTarget,
    GitPullRequestInfo,
    GitPushRequest,
    GitRemoteRequest,
    GitRemoteResult,
    GitSaveStashRequest,
    GitScope,
    GitSmartModeSettings,
    GitSmartModeUpdate,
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
    InteractiveMethod,
    McpCatalog,
    PowerSettings,
    ProjectFileMatch,
    ProjectId,
    ProjectInfo,
    ProjectSnapshot,
    ProjectUiOrder,
    ProjectUiOrderInput,
    ReleaseChannel,
    RunId,
    RunPromptSuggestion,
    ServerInfo,
    ServerInputSubmission,
    ServerList,
    ServerReleaseChannel,
    ServerStartRequest,
    SkillCatalog,
    SleepMode,
    SshKeyRequest,
    SshKeyRotation,
    SshKeySetup,
    SshKeyType,
    StreamItem,
    SudoApprovalAnswer,
    SudoApprovalRequest,
    SyncedComposerDraft,
    SyncedComposerDraftInput,
    SyncedNewChatDraft,
    SyncedNewChatDraftInput,
    TerminalCreate,
    TerminalId,
    TerminalInfo,
    UsageStatistics,
    WorkerBackendLink,
    WorkerBackendLinkRequest,
    WorkerBackendPairRequest,
    WorkerBackendPairResult,
    WorkerPhysicalClientTrustCode,
    WorkerPhysicalClientTrustRequests,
    WorkerSpaceFolderAttachRequest,
    WorkerSpaceFolderAttachResult,
    WorkerSpaceFolderDiscoveryRequest,
    WorkerSpaceFolderDiscoveryResult,
    WorkerSpaceFolderPlaceRequest,
    WorkerSpaceFolderPlaceResult,
    WorkerSpaceFolderResetRequest,
    WorkerSpaceFolderResetResult,
    WorkspaceId,
    WorktreeCleanupDelay,
    WorktreeCleanupSettings,
    WorktreeNamesDocument,
    WorktreeNamesUpdate,
} from '@clowdy/protocol';
import type { TerminalStream, TerminalStreamHandlers } from './terminalStream';

export interface HttpTransportOptions {
    channel?: ChannelConfig;
    workspaceOperations?: readonly string[];
    /** The contract revision of the device behind the relay (`WorkspaceCapabilities.revision`). */
    workspaceRevision?: number;
    /** True only when main's WorkspaceConnection supports HTTP turn pinning and `x-clowdy-turn-attempt`. */
    workspaceTurnPinning?: boolean;
    /** Base URL of the daemon, e.g. `http://127.0.0.1:4310`. */
    url: string;
    token: string;
    /** Whether this daemon runs on this computer (false for SSH/enrolled remote daemons); defaults to true. */
    isLocal?: boolean;
    /** True when requests go through the collaboration backend's `/v1/machines/:id/daemon` tunnel directly. */
    backendTunnel?: boolean;
    /** Optional single-flight bearer refresh when HTTP or WS auth fails with 401 (used by Web sessions). */
    refreshToken?: () => Promise<string | null>;
    /** Sends every HTTP request, instead of the browser's. */
    fetch?: FetchRequest;
    /** Opens every socket, instead of the browser's: the interactive ones, terminals, the hosted browser and file watches. */
    WebSocket?: typeof WebSocket;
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
/** Internal desktop-proxy retry counter consumed exclusively by main's WorkspaceConnection. */
const DESKTOP_PROXY_TURN_ATTEMPT_HEADER = 'x-clowdy-turn-attempt';
/** A slow response may still complete: this timer only informs, it never aborts or retries it. */
export const COMMUNICATION_DELAY_MS = 10_000;

/** Direct connections discover run concurrency in the snapshot. A relay must advertise that it accepts the command. */
const withRevision = (channel: ChannelConfig, revision: number | undefined): ChannelConfig => ({
    ...channel,
    capabilities: {
        ...channel.capabilities,
        ...(revision !== undefined && {
            setupRetry: revision >= workspaceCommandRevision({ type: 'chat.retrySetup' }),
        }),
        ciDismiss:
            revision === undefined && channel.kind !== 'cloud-web'
                ? undefined
                : (revision ?? 0) >= workspaceCommandRevision({ type: 'chat.dismissCi' }),
        runConcurrencySettings:
            revision === undefined && channel.kind !== 'cloud-web'
                ? undefined
                : (revision ?? 0) >= workspaceCommandRevision({ type: 'settings.setRunConcurrency' }),
    },
});

const takesAgentIsolation = (operations: readonly string[] | undefined): boolean | undefined =>
    operations?.includes('agent-isolation-get') && operations.includes('agent-isolation-set');

/** A connection that lists its operations says whether the device has the tools. A direct one lists none and may ask: an older daemon answers that it has no such route. */
const takesDeviceTools = (channel: ChannelConfig, operations: readonly string[] | undefined): boolean =>
    operations
        ? ['tools-get', 'tools-install', 'tools-ignore'].every(operation => operations.includes(operation))
        : channel.kind !== 'cloud-web';

const takesPathFile = (channel: ChannelConfig, operations: readonly string[] | undefined): boolean =>
    operations ? operations.includes('path-file') : channel.capabilities.localFilesystem;

const takesFilePreview = (channel: ChannelConfig, operations: readonly string[] | undefined): boolean =>
    operations
        ? operations.includes('fs-preview')
        : channel.capabilities.localFilesystem || channel.kind !== 'cloud-web';

const takesStashSave = (channel: ChannelConfig, operations: readonly string[] | undefined): boolean =>
    operations ? operations.includes('git-stash-save') : channel.kind !== 'cloud-web';

const sleepFor = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

const headersFor = (token: string, channel: ChannelConfig): Record<string, string> => ({
    authorization: `Bearer ${token}`,
    [channel.capabilities.protocolHeader]: String(channel.capabilities.protocolVersion),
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

/** Only retry a schema refusal made before dispatch, when no other part of the policy was rejected. */
function rejectsNewAutopilotOptions(error: Record<string, unknown> | null): boolean {
    if (error?.code !== 'invalid' || error.message !== 'The command is not valid') return false;
    if (!Array.isArray(error.details) || error.details.length !== 1) return false;

    const issue = error.details[0] as { path?: unknown; message?: unknown } | undefined;
    if (issue?.path !== 'autopilotPolicy' || typeof issue.message !== 'string') return false;

    const keys = /^Unrecognized keys?: (.+)$/.exec(issue.message)?.[1];
    return keys?.split(', ').every(key => key === '"continueTasks"' || key === '"ciWake"') ?? false;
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
async function refusal(response: Response, route: string, isLocal = true): Promise<TransportError> {
    const body: unknown = await response.json().catch(() => undefined);
    return refusalBody(body, response.status, route, isLocal);
}

function refusalBody(body: unknown, status: number, route: string, isLocal = true): TransportError {
    const envelope = body && typeof body === 'object' ? (body as Record<string, unknown>) : undefined;
    const error =
        envelope?.error && typeof envelope.error === 'object' ? (envelope.error as Record<string, unknown>) : envelope;
    const reason = typeof error?.message === 'string' ? error.message : undefined;
    const details = error?.details as GitErrorDetails | undefined;
    const hint = typeof details?.hint === 'string' ? details.hint : undefined;

    const candidate = new TransportError(
        reason ?? `The daemon answered ${status} for ${route}`,
        status,
        hint,
        details,
        undefined,
        error?.messageDescriptor
    );
    if (!isLocal && isUnknownRequest(candidate)) {
        return new TransportError(
            m.desktop_daemon_update_device_required(),
            status,
            hint,
            { ...(details && typeof details === 'object' ? details : {}), reason: 'unsupported' },
            undefined,
            error?.messageDescriptor
        );
    }
    return candidate;
}

function commandErrorCodeFor(status: number, error: Record<string, unknown>): ErrorCode {
    const candidate = typeof error.code === 'string' ? error.code : typeof error.error === 'string' ? error.error : '';
    switch (candidate) {
        case 'invalid':
        case 'not_found':
        case 'conflict':
        case 'already_running':
        case 'unavailable':
        case 'unauthorized':
        case 'internal':
            return candidate;
        case 'forbidden':
            return 'unauthorized';
        default:
            if (status === 401 || status === 403) return 'unauthorized';
            if (status === 404) return 'not_found';
            if (status === 409) return 'conflict';
            if (status === 400 || status === 413) return 'invalid';
            return 'unavailable';
    }
}

/**
 * Space snapshots a transport reads over HTTP at once. Each takes one of the 16 requests Cloud lets an account have open on a device
 * (`MAX_ACTOR_REQUESTS`), which the sockets and terminals of all its windows share, and a reload asks for every loaded Space together.
 */
export const HTTP_SNAPSHOTS_AT_ONCE = 3;
/** A snapshot over HTTP that brings nothing for this long hangs on a dead connection. Bytes that arrive slowly are not a stall. */
export const HTTP_SNAPSHOT_STALL_MS = 30_000;

/** Runs up to `limit` jobs at once, the others in the order they came. */
function takeTurns(limit: number): <T>(job: () => Promise<T>) => Promise<T> {
    const waiting: Array<() => void> = [];
    let running = 0;
    return async job => {
        // A job that ends hands its place to the next one, so `running` stays as it is then.
        if (running >= limit) await new Promise<void>(resolve => waiting.push(resolve));
        else running++;
        try {
            return await job();
        } finally {
            const next = waiting.shift();
            if (next) next();
            else running--;
        }
    };
}

/** Its `signal` aborts once a wait between `begin` and `end` takes longer than `ms`. */
function stallGuard(ms: number): { signal: AbortSignal; begin: () => void; end: () => void } {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = () => clearTimeout(timer);
    return {
        signal: controller.signal,
        begin: () => {
            end();
            timer = setTimeout(
                () => controller.abort(new TransportError('The answer of the daemon stopped arriving', 504)),
                ms
            );
        },
        end,
    };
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

/** Simple endpoints share one typed route strategy; stateful and parameterized operations remain explicit. */
const ENDPOINTS = {
    getRootSnapshot: { method: 'GET', path: ROUTES.snapshot },
    getGitHubAccount: { method: 'GET', path: ROUTES.gitHubAccount, shared: true },
    getGitHubAppStatus: { method: 'GET', path: ROUTES.githubApp, shared: true },
    disconnectGitHubApp: { method: 'POST', path: ROUTES.githubAppDisconnect },
    getGitHubSetup: { method: 'GET', path: ROUTES.github, shared: true },
    getGitLabSetup: { method: 'GET', path: ROUTES.gitlab, shared: true },
    getDeviceTools: { method: 'GET', path: ROUTES.tools, shared: true },
    getPowerSettings: { method: 'GET', path: ROUTES.power },
    getGitAutoSync: { method: 'GET', path: ROUTES.gitAutoSync },
    getGitSmartMode: { method: 'GET', path: ROUTES.gitSmartMode },
    getWorktreeCleanup: { method: 'GET', path: ROUTES.worktreeCleanup },
    getPullRequestAttribution: { method: 'GET', path: ROUTES.pullRequestAttribution },
    getServerReleaseChannel: { method: 'GET', path: ROUTES.serverReleaseChannel },
    getArchiveRetention: { method: 'GET', path: ROUTES.archiveRetention },
    getBackendWorker: { method: 'GET', path: ROUTES.backendWorker, shared: true },
    verifyBackendWorkerLinks: { method: 'POST', path: ROUTES.backendWorkerLinksVerify },
    getDatabaseInfo: { method: 'GET', path: ROUTES.database },
    compactDatabase: { method: 'POST', path: ROUTES.databaseCompact },
    getAgents: { method: 'GET', path: ROUTES.agents },
} as const satisfies Partial<Record<keyof Transport, { method: InteractiveMethod; path: string; shared?: boolean }>>;

/**
 * The daemon's API, as described by `@clowdy/protocol`. Interactive JSON routes and the change feed go over two lazy persistent sockets
 * (`interactiveSocket.ts`): one for control and general interactive requests, one for background metadata, the feed and Source Control reads. Local Git and remote provider lookups have separate execution permits on the background socket. Streams, uploads,
 * downloads and the routes `interactiveRoutes.ts` lists stay on HTTP; terminals and folder watches keep their own sockets.
 */
export class HttpTransport implements Transport {
    #base: string;
    #basePath: string;
    #token: string;
    #headers: Record<string, string>;
    #channel: ChannelConfig;
    #workspaceTurnPinning: boolean;
    #workspaceRevision?: number;
    readonly #refreshToken?: () => Promise<string | null>;
    #inflightRefresh?: Promise<string | null>;
    readonly #fetch: FetchRequest;
    readonly #WebSocket: typeof WebSocket | undefined;
    readonly #socketFetch: FetchRequest;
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
    readonly #underWay = new Map<string, { answer: Promise<unknown>; taken: boolean }>();
    #snapshotQuerySupported = true;
    readonly #snapshotTurn = takeTurns(HTTP_SNAPSHOTS_AT_ONCE);
    readonly #foreground: InteractiveSocket;
    readonly #background: InteractiveSocket;
    readonly #files = new Set<WeakRef<HttpFileSystem>>();
    #hostedGeneration = 0;
    readonly #hosted = new Set<WeakRef<HostedBrowserSocket>>();
    readonly #terminals = new Set<WeakRef<TerminalSocket>>();
    readonly #diagnose: () => Promise<number | undefined>;
    readonly #refreshSocketToken?: () => Promise<boolean>;

    constructor({
        url,
        token,
        channel,
        workspaceOperations,
        workspaceRevision,
        workspaceTurnPinning = false,
        isLocal = true,
        backendTunnel = false,
        refreshToken,
        fetch: fetchImpl = (...args) => fetch(...args),
        sleep = sleepFor,
        WebSocket: Socket,
        openSocket = Socket && ((url, protocols) => new Socket(url, protocols) as unknown as SocketLike),
    }: HttpTransportOptions) {
        this.#WebSocket = Socket;
        this.#base = url.replace(/\/+$/, '');
        this.#basePath = basePathOf(this.#base);
        this.#token = token;
        this.#workspaceTurnPinning = workspaceTurnPinning;
        this.#workspaceRevision = workspaceRevision;
        this.#channel = resolveChannelConfig({ channel, isLocal, backendTunnel });
        this.#channel = {
            ...this.#channel,
            capabilities: {
                ...this.#channel.capabilities,
                deviceTools: takesDeviceTools(this.#channel, workspaceOperations),
                sshKeyRotation: workspaceOperations?.includes('ssh-key-rotate'),
                pathFile: takesPathFile(this.#channel, workspaceOperations),
                filePreview: takesFilePreview(this.#channel, workspaceOperations),
                gitStashSave: takesStashSave(this.#channel, workspaceOperations),
                gitStashSelection:
                    workspaceOperations?.includes('git-stash-save-selected') ?? this.#channel.kind !== 'cloud-web',
                agentIsolation: takesAgentIsolation(workspaceOperations),
            },
        };
        if (workspaceOperations)
            this.#channel = {
                ...this.#channel,
                capabilities: {
                    ...this.#channel.capabilities,
                    spaceCloneTarget: workspaceOperations.includes('git-space-clone-target'),
                    spaceFolderReset: workspaceOperations.includes('space-folder-reset'),
                    deviceBrowserTabs: ['device-browser-tabs', 'device-browser-tab', 'hosted-browser-stream'].every(
                        operation => workspaceOperations.includes(operation)
                    ),
                    hostedBrowserStream: workspaceOperations.includes('hosted-browser-stream'),
                    hostedBrowserTargets:
                        workspaceOperations.includes('hosted-browser-target') &&
                        workspaceOperations.includes('hosted-browser-stream'),
                },
            };
        this.#channel = withRevision(this.#channel, workspaceRevision);
        this.#headers = headersFor(token, this.#channel);
        this.#refreshToken = refreshToken;
        this.#socketFetch = fetchImpl;
        const address = () => ({ url: this.#base, token: this.#token });
        const diagnose = async () => {
            const response = await fetchImpl(this.#base + INTERACTIVE_SOCKET_PATH, {
                headers: this.#headers,
                redirect: 'error',
            });
            void response.body?.cancel().catch(() => undefined);
            return response.status;
        };
        this.#diagnose = diagnose;
        const refreshSocketToken = refreshToken ? async () => Boolean(await this.#refreshBearer()) : undefined;
        this.#refreshSocketToken = refreshSocketToken;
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
            lanes: ['interactive', 'background'],
            address,
            diagnose,
            ...(refreshSocketToken && { refreshToken: refreshSocketToken }),
            ...(openSocket && { open: openSocket }),
        });
        // A daemon can redirect to another loopback listener. Never forward its bearer there,
        // including for uploads, event streams and the file system transport.
        const http: FetchRequest = async (input, init) => {
            const headers = new Headers(init?.headers);
            const sentAuth = headers.get('authorization');
            const usedToken = /^Bearer (.*)$/i.exec(sentAuth ?? '')?.[1] ?? this.#token;
            const response = await fetchImpl(input, { ...init, redirect: 'error' });
            if (response.status !== 401 || !this.#refreshToken) return response;
            const nextToken =
                this.#token && this.#token !== usedToken ? this.#token : await this.#refreshBearer(usedToken);
            if (!nextToken || nextToken === usedToken) return response;
            void response.body?.cancel().catch(() => undefined);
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
        this.#fetch = (input, init) => {
            if ((init?.method ?? 'GET') !== 'GET') this.#underWay.clear();
            return new Headers(init?.headers).get('accept') === 'text/event-stream'
                ? http(input, init)
                : overHttp(input, init);
        };
        this.#sleep = sleep;
    }

    #routePath(pathname: string): string {
        if (this.#basePath && (pathname === this.#basePath || pathname.startsWith(`${this.#basePath}/`))) {
            return pathname.slice(this.#basePath.length) || '/';
        }
        return pathname;
    }

    /** JSON requests use their decoded socket answer directly; only contract-approved overflow uses HTTP. */
    async #answer(
        method: InteractiveMethod,
        path: string,
        options: {
            body?: unknown;
            signal?: AbortSignal;
            headers?: Record<string, string>;
            httpOnly?: boolean;
            /** Over HTTP, gives up once nothing arrived for this long. */
            stallMs?: number;
        } = {}
    ): Promise<{ status: number; body: unknown }> {
        if (method !== 'GET') this.#underWay.clear();
        const routePath = path.split('?')[0]!;
        const lane = interactiveLane(method, routePath);
        const gitRead = isGitPlaceRead(method, routePath);
        const socket = gitRead || lane === 'background' ? this.#background : this.#foreground;
        const serialized = options.body === undefined ? undefined : JSON.stringify(options.body);
        const http = async () => {
            const stall = options.stallMs === undefined ? undefined : stallGuard(options.stallMs);
            const signal = stall?.signal ?? options.signal;
            stall?.begin();
            const response = await this.#fetch(this.#base + path, {
                ...(method !== 'GET' && { method }),
                headers: {
                    ...(options.headers ?? this.#headers),
                    ...(serialized !== undefined && { 'content-type': 'application/json' }),
                },
                ...(serialized !== undefined && { body: serialized }),
                ...(signal && { signal }),
            }).finally(stall?.end);
            const body = this.#body(response);
            const decoded = (stall ? monitorBody(body, stall.begin, stall.end) : body).json();
            const tolerant =
                response.status >= 400 ||
                response.status === 204 ||
                response.status === 205 ||
                path === ROUTES.commands;
            return {
                status: response.status,
                body: (await (tolerant ? decoded.catch(() => undefined) : decoded)) as unknown,
            };
        };
        if (
            options.httpOnly ||
            !lane ||
            (serialized !== undefined && byteLength(serialized) > socket.limits.maxRequestBytes - ENVELOPE_BYTES)
        )
            return http();
        const forgeRead =
            (gitRead && /\/pull-request(?:s|-title)?$/.test(routePath)) ||
            (method === 'GET' &&
                (routePath === ROUTES.gitlab ||
                    routePath === ROUTES.gitLabAccount ||
                    /^\/v1\/projects\/[^/]+\/chats\/[^/]+\/pull-requests$/.test(routePath)));
        const kind = routePath.includes('/git')
            ? 'git'
            : routePath === ROUTES.commands || routePath.includes('/messages')
              ? 'message'
              : routePath.includes('/fs/')
                ? 'files'
                : 'other';
        const tracker = this.#tracker({
            kind,
            method,
            background: false,
            operation:
                kind === 'git'
                    ? routePath.endsWith('/git/status')
                        ? 'git-status'
                        : 'git-operation'
                    : kind === 'message'
                      ? 'command'
                      : kind === 'files'
                        ? method === 'GET'
                            ? 'file-read'
                            : 'file-write'
                        : 'other',
        });
        tracker.begin('client-queue');
        try {
            const answer = await socket.request({
                lane,
                method,
                path,
                ...(options.body !== undefined && { body: options.body }),
                timeoutMs: forgeRead
                    ? FORGE_TIMEOUT_MS
                    : gitRead || lane === 'background'
                      ? BACKGROUND_TIMEOUT_MS
                      : MAX_INTERACTIVE_TIMEOUT_MS,
                ...(options.signal && { signal: options.signal }),
                onState: state => {
                    tracker.end('progress');
                    if (state !== 'started') tracker.begin(state === 'sent' ? 'admission' : 'server-queue');
                },
            });
            tracker.end('progress');
            return answer;
        } catch (error) {
            tracker.end(options.signal?.aborted ? 'cancelled' : 'failed');
            if (
                method === 'GET' &&
                error instanceof TransportError &&
                error.outcome === 'completed' &&
                error.code === 'response_too_large'
            )
                return http();
            throw error;
        }
    }

    async #rpc<T>(
        method: InteractiveMethod,
        path: string,
        options: {
            body?: unknown;
            signal?: AbortSignal;
            headers?: Record<string, string>;
            httpOnly?: boolean;
            /** Over HTTP, gives up once nothing arrived for this long. */
            stallMs?: number;
        } = {}
    ): Promise<T> {
        const answer = await this.#answer(method, path, options);
        if (answer.status >= 400) {
            const refused = refusalBody(answer.body, answer.status, path, this.isLocal);
            throw this.#isFromBeforeMembers(refused, method, path)
                ? new TransportError(m.desktop_daemon_update_device_required(), refused.status, undefined, {
                      reason: 'unsupported',
                  })
                : refused;
        }
        return answer.body as T;
    }

    /** An older device says of what members may do since then that only its owner may. The relay says it better, but it does not see what goes over the socket. */
    #isFromBeforeMembers({ status }: TransportError, method: InteractiveMethod, path: string): boolean {
        return (
            status === 403 &&
            this.#workspaceRevision !== undefined &&
            this.#workspaceRevision < memberRequestRevision(method, path)
        );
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
        return this.#channel.kind === 'local';
    }

    get capabilities() {
        return this.#channel.capabilities;
    }

    get hostedBrowserGeneration(): number {
        return this.#hostedGeneration;
    }

    setAddress({
        url,
        token,
        isLocal,
        backendTunnel,
        workspaceOperations,
        workspaceRevision,
        workspaceTurnPinning,
    }: {
        url: string;
        token: string;
        isLocal?: boolean;
        backendTunnel?: boolean;
        workspaceOperations?: readonly string[];
        workspaceRevision?: number;
        workspaceTurnPinning?: boolean;
    }): void {
        this.#workspaceRevision = workspaceRevision;
        this.#hostedGeneration++;
        for (const reference of this.#hosted) reference.deref()?.invalidate();
        this.#hosted.clear();
        this.#base = url.replace(/\/+$/, '');
        this.#basePath = basePathOf(this.#base);
        this.#token = token;
        if (workspaceTurnPinning !== undefined) this.#workspaceTurnPinning = workspaceTurnPinning;
        if (isLocal !== undefined || backendTunnel !== undefined)
            this.#channel = resolveChannelConfig({
                isLocal: isLocal ?? this.isLocal,
                backendTunnel: backendTunnel ?? this.#channel.kind === 'cloud-web',
            });
        this.#headers = headersFor(token, this.#channel);
        this.#channel = {
            ...this.#channel,
            capabilities: {
                ...this.#channel.capabilities,
                spaceCloneTarget: workspaceOperations?.includes('git-space-clone-target'),
                spaceFolderReset: workspaceOperations?.includes('space-folder-reset'),
                sshKeyRotation: workspaceOperations?.includes('ssh-key-rotate'),
                deviceTools: takesDeviceTools(this.#channel, workspaceOperations),
                agentIsolation: takesAgentIsolation(workspaceOperations),
                deviceBrowserTabs: ['device-browser-tabs', 'device-browser-tab', 'hosted-browser-stream'].every(
                    operation => workspaceOperations?.includes(operation)
                ),
                hostedBrowserStream: workspaceOperations?.includes('hosted-browser-stream') ?? false,
                hostedBrowserTargets:
                    !!workspaceOperations?.includes('hosted-browser-target') &&
                    !!workspaceOperations?.includes('hosted-browser-stream'),
                pathFile: takesPathFile(this.#channel, workspaceOperations),
                filePreview: takesFilePreview(this.#channel, workspaceOperations),
                gitStashSave: takesStashSave(this.#channel, workspaceOperations),
                gitStashSelection:
                    workspaceOperations?.includes('git-stash-save-selected') ?? this.#channel.kind !== 'cloud-web',
            },
        };
        this.#channel = withRevision(this.#channel, workspaceRevision);
        // A refresh must never share a read that belonged to the previous daemon address.
        this.#underWay.clear();
        this.#snapshotQuerySupported = true;
        this.#foreground.reset();
        this.#background.reset();
    }

    /** Updates the bearer token without changing the target URL (e.g. a refreshed browser session token). */
    setToken(token: string): void {
        if (this.#token === token) return;
        this.#token = token;
        this.#headers = headersFor(token, this.#channel);
        this.#underWay.clear();
        this.#snapshotQuerySupported = true;
        // Keep already-open sockets and streamed pages connected; only revive sockets that stopped after a 401 refusal.
        this.#foreground.reviveAuth();
        this.#background.reviveAuth();
        this.#visitSockets('setToken');
    }

    async #refreshBearer(staleToken?: string): Promise<string | null> {
        if (!this.#refreshToken) return null;
        if (staleToken !== undefined && this.#token && this.#token !== staleToken) return this.#token;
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
        this.#visitSockets('wake');
    }

    get feedStopped(): boolean {
        return this.#background.stopped;
    }

    #visitSockets(action: 'wake' | 'setToken' | 'close'): void {
        for (const sockets of [this.#files, this.#terminals]) {
            for (const reference of sockets) {
                const socket = reference.deref();
                if (socket) socket[action]();
                else sockets.delete(reference as WeakRef<HttpFileSystem> & WeakRef<TerminalSocket>);
            }
        }
    }

    /** Closes all sockets for good: the window or the target goes away. */
    close(): void {
        this.#foreground.close();
        this.#background.close();
        this.#visitSockets('close');
        this.#files.clear();
        this.#terminals.clear();
        this.#hostedGeneration++;
        for (const reference of this.#hosted) reference.deref()?.invalidate();
        this.#hosted.clear();
        for (const timer of this.#watchTimers.values()) clearTimeout(timer);
        this.#watchTimers.clear();
    }

    getRootSnapshot: Transport['getRootSnapshot'] = this.#endpoint('getRootSnapshot');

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

        if (!response.ok) throw await refusal(this.#body(response), route, this.isLocal);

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
        return this.#rpc('POST', route, { body: { ...place, scope, path, revision } satisfies GitViewedSet });
    }

    async clearGitViewed(projectId: ProjectId, place: PlaceRef, scope: GitScope, path: string): Promise<void> {
        const route = `${ROUTES.projectGitViewed(projectId)}?${placeQuery(place, { scope, path })}`;
        await this.#rpc('DELETE', route);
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
        target: GitPullRequestCreateTarget,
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

    getGitHubAccount: Transport['getGitHubAccount'] = this.#endpoint('getGitHubAccount');

    getGitHubAppStatus: Transport['getGitHubAppStatus'] = this.#endpoint('getGitHubAppStatus');

    async startGitHubAppAuthorization(): Promise<void> {
        await this.#write(ROUTES.githubAppAuthorize, {});
    }

    async cancelGitHubAppAuthorization(): Promise<void> {
        await this.#write(ROUTES.githubAppAuthorizeCancel, {});
    }

    disconnectGitHubApp: Transport['disconnectGitHubApp'] = this.#endpoint('disconnectGitHubApp');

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

    getGitHubSetup: Transport['getGitHubSetup'] = this.#endpoint('getGitHubSetup');

    async installGitHubTool(tool: GitHubToolId): Promise<void> {
        await this.#write(ROUTES.githubInstall, { tool } satisfies GitHubInstallRequest);
    }

    async startGitHubSignIn(): Promise<void> {
        await this.#write(ROUTES.githubSignIn, {});
    }

    async cancelGitHubSignIn(): Promise<void> {
        await this.#write(ROUTES.githubSignInCancel, {});
    }

    getGitLabSetup: Transport['getGitLabSetup'] = this.#endpoint('getGitLabSetup');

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
        return this.#rpc('DELETE', route);
    }

    getDeviceTools: Transport['getDeviceTools'] = this.#endpoint('getDeviceTools');

    async installDeviceTool(tool: DeviceToolId, licenseAccepted?: boolean): Promise<void> {
        const body: DeviceToolInstallRequest = { tool, ...(licenseAccepted && { licenseAccepted: true }) };
        await this.#write(ROUTES.toolsInstall, body);
    }

    async ignoreDeviceTool(tool: DeviceToolId, ignored: boolean): Promise<void> {
        await this.#write(ROUTES.toolsIgnore, { tool, ignored } satisfies DeviceToolIgnoreRequest);
    }

    getGitIdentity(): Promise<GitIdentitySetup> {
        return this.#read(ROUTES.gitIdentity);
    }

    saveGitIdentity(identity: GitIdentity): Promise<GitIdentitySetup> {
        return this.#write(ROUTES.gitIdentity, identity);
    }

    getSshKey(type?: SshKeyType): Promise<SshKeySetup> {
        const path = type ? `${ROUTES.sshKey}?${new URLSearchParams({ type })}` : ROUTES.sshKey;
        return this.#rpc('GET', path);
    }

    createSshKey(type?: SshKeyType): Promise<SshKeySetup> {
        return this.#write(ROUTES.sshKey, { ...(type && { type }) } satisfies SshKeyRequest);
    }

    rotateSshKey(request: SshKeyRotation): Promise<SshKeySetup> {
        return this.#write(ROUTES.sshKeyRotate, request);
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

    async getGitCloneTarget(
        url: string,
        folder?: string,
        signal?: AbortSignal,
        space?: GitCloneSpace
    ): Promise<GitCloneTarget> {
        if (!folder && space && this.capabilities.spaceCloneTarget !== false) {
            const { backendId, spaceId } = space;
            const spaceName =
                space.spaceName
                    .replace(/\p{Cc}/gu, ' ')
                    .trim()
                    .slice(0, 200) || 'Space';
            const query = new URLSearchParams({ url, spaceId, spaceName, ...(backendId ? { backendId } : {}) });
            try {
                return await this.#read(`${ROUTES.gitSpaceCloneTarget}?${query}`, signal);
            } catch (error) {
                if (!isUnknownRequest(error) && !(error instanceof TransportError && error.status === 404)) throw error;
            }
        }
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

        if (!response.ok) throw await refusal(this.#body(response), route, this.isLocal);

        if (response.body) {
            for await (const frame of readSse(response.body)) {
                const event = JSON.parse(frame.data) as GitCloneEvent;

                if (event.type === 'progress') {
                    const { type: _, ...progress } = event;
                    onProgress?.(progress);
                }
                if (event.type === 'result') return event.path;
                if (event.type === 'error')
                    throw new TransportError(event.message, event.status, event.hint, event.details);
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

        if (!response.ok) throw await refusal(this.#body(response), route, this.isLocal);

        if (response.body) {
            for await (const frame of readSse(response.body)) {
                const event = JSON.parse(frame.data) as GitSyncEvent;

                if (event.type === 'phase') {
                    const { type: _, ...progress } = event;
                    onProgress?.(progress);
                }
                if (event.type === 'result') return event.result;
                if (event.type === 'error')
                    throw new TransportError(
                        event.message,
                        event.status,
                        event.hint,
                        event.details,
                        undefined,
                        event.messageDescriptor
                    );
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
        expectedHead?: GitPushRequest['expectedHead'],
        expectedRepository?: GitPushRequest['expectedRepository']
    ): Promise<GitRemoteResult> {
        return this.#write(ROUTES.projectGitRemote(projectId, 'push'), {
            ...place,
            expectedHead,
            expectedRepository,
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
        const result = await this.#stash(projectId, {
            ...place,
            action: 'file',
            branch: stash.branch,
            oid: stash.oid,
            path,
        });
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

    saveGitStash(projectId: ProjectId, request: GitSaveStashRequest): Promise<GitManagedStash> {
        const route = request.paths ? ROUTES.projectGitStashSaveSelected : ROUTES.projectGitStashSave;
        return this.#write(route(projectId), request);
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

    getGitPullRequest(
        projectId: ProjectId,
        place: PlaceRef,
        destination?: string,
        destinationFresh?: boolean
    ): Promise<GitPullRequestInfo> {
        const query = placeQuery(place, { destination, destinationFresh: destinationFresh ? '1' : undefined });
        return this.#read(`${ROUTES.projectGitPullRequest(projectId)}?${query}`);
    }

    getPullRequestTitle(projectId: ProjectId, url: string): Promise<{ title?: string }> {
        return this.#read(`${ROUTES.projectGitPullRequestTitle(projectId)}?url=${encodeURIComponent(url)}`);
    }

    getPullRequestCi(projectId: ProjectId, url: string): Promise<{ ci?: CiRun }> {
        return this.#read(`${ROUTES.projectGitPullRequestCi(projectId)}?url=${encodeURIComponent(url)}`);
    }

    async rerunPullRequestCi(projectId: ProjectId, url: string): Promise<void> {
        await this.#rpc('POST', ROUTES.projectGitPullRequestCiRerun(projectId), { body: { url } });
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
        return this.#rpc('DELETE', route);
    }

    getChatOutputs(
        projectId: ProjectId,
        chatId: ChatId
    ): Promise<{ outputs: ChatOutput[]; images?: ChatImageOutput[] }> {
        return this.#get(ROUTES.projectChatOutputs(projectId, chatId));
    }

    removeChatOutput(projectId: ProjectId, chatId: ChatId, outputId: string): Promise<{ removed: boolean }> {
        return this.#rpc(
            'DELETE',
            `${ROUTES.projectChatOutputs(projectId, chatId)}?id=${encodeURIComponent(outputId)}`
        );
    }

    getChatCi(projectId: ProjectId, chatId: ChatId): Promise<{ runs: ChatCiRun[] }> {
        return this.#get(ROUTES.projectChatCi(projectId, chatId));
    }

    async rerunChatCi(projectId: ProjectId, chatId: ChatId, id: string): Promise<void> {
        await this.#rpc('POST', ROUTES.projectChatCiRerun(projectId, chatId), { body: { id } });
    }

    getChatWorkspaceRemoval(chatId: ChatId): Promise<ChatWorkspaceRemoval> {
        return this.#get(ROUTES.chatWorkspace(chatId));
    }

    async getProjectSnapshot(projectId: ProjectId, query?: ProjectSnapshotQuery): Promise<ProjectSnapshot> {
        const route = ROUTES.projectSnapshot(projectId);
        // The one answer that grows with a device's whole history: Cloud compresses it over HTTP, and on the socket it would hold back the feed and the
        // answers that show the connection lives.
        const read = (path: string): Promise<ProjectSnapshot> =>
            this.#channel.kind === 'cloud-web'
                ? this.#shared(path, () =>
                      this.#snapshotTurn(() =>
                          this.#rpc('GET', path, { httpOnly: true, stallMs: HTTP_SNAPSHOT_STALL_MS })
                      )
                  )
                : this.#shared(path);
        const params = Object.entries(query ?? {}).flatMap(([name, value]) => (value ? [`${name}=1`] : []));
        if (params.length === 0 || !this.#snapshotQuerySupported) return read(route);
        try {
            return await read(`${route}?${params.join('&')}`);
        } catch (error) {
            if (isUnknownRequest(error)) {
                this.#snapshotQuerySupported = false;
                return read(route);
            }
            throw error;
        }
    }

    getChildResults(runId: RunId): Promise<Record<RunId, string>> {
        return this.#get(ROUTES.runChildResults(runId));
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

    async #getPathBlob(
        projectId: ProjectId,
        place: PlaceRef,
        endpoint: 'image' | 'file',
        path: string,
        signal?: AbortSignal
    ): Promise<Blob> {
        const route = `/v1/projects/${encodeURIComponent(projectId)}/path/${endpoint}?${placeQuery(place, { path })}`;
        const response = await this.#fetch(this.#base + route, { headers: this.#headers, ...(signal && { signal }) });

        if (!response.ok) throw await refusal(this.#body(response), route, this.isLocal);

        return await this.#body(response).blob();
    }

    getImageAtPath(projectId: ProjectId, place: PlaceRef, path: string, signal?: AbortSignal): Promise<Blob> {
        return this.#getPathBlob(projectId, place, 'image', path, signal);
    }

    getFileAtPath(projectId: ProjectId, place: PlaceRef, path: string, signal?: AbortSignal): Promise<Blob> {
        return this.#getPathBlob(projectId, place, 'file', path, signal);
    }

    createFilePreview(projectId: ProjectId, place: PlaceRef, path: string): Promise<{ url: string }> {
        return this.#rpc('POST', `/v1/projects/${encodeURIComponent(projectId)}/fs/preview`, {
            body: { ...place, path },
        });
    }

    fileSystem(projectId: ProjectId, folderId: FolderId, workspaceId?: WorkspaceId): ProjectFileSystem {
        const files = new HttpFileSystem({
            rpc: (method, path, body, signal) =>
                this.#rpc(method as InteractiveMethod, path, { body, ...(signal && { signal }) }),
            diagnose: this.#diagnose,
            ...(this.#refreshSocketToken && { refreshToken: this.#refreshSocketToken }),
            target: () => ({ base: this.#base, headers: this.#headers }),
            fetch: this.#fetch,
            ...(this.#WebSocket && { WebSocket: this.#WebSocket }),
            route: ROUTES.projectFs(projectId),
            folderId,
            ...(workspaceId !== undefined && { workspaceId }),
            sleep: this.#sleep,
            watchStatus: (id, status) => this.#watchStatus(id, status),
            observeResponse: response => this.#body(response),
        });
        this.#files.add(new WeakRef(files));
        return files;
    }

    async uploadAttachment(projectId: ProjectId, file: File): Promise<Attachment> {
        const route = `${ROUTES.projectAttachments(projectId)}?name=${encodeURIComponent(file.name)}`;
        const response = await this.#fetch(this.#base + route, {
            method: 'POST',
            headers: { ...this.#headers, 'content-type': file.type || 'application/octet-stream' },
            body: file,
        });

        if (!response.ok) throw await refusal(this.#body(response), route, this.isLocal);

        return (await this.#body(response).json()) as Attachment;
    }

    async getAttachment(projectId: ProjectId, attachmentId: string, signal?: AbortSignal): Promise<Blob> {
        const route = ROUTES.projectAttachment(projectId, attachmentId);
        const response = await this.#fetch(this.#base + route, { headers: this.#headers, ...(signal && { signal }) });

        if (!response.ok) throw await refusal(this.#body(response), route, this.isLocal);

        return await this.#body(response).blob();
    }

    async getToolImage(runId: RunId, itemId: string, imageId: string, signal?: AbortSignal): Promise<Blob> {
        const route = ROUTES.toolImage(runId, itemId, imageId);
        const response = await this.#fetch(this.#base + route, { headers: this.#headers, ...(signal && { signal }) });

        if (!response.ok) throw await refusal(this.#body(response), route, this.isLocal);

        return await this.#body(response).blob();
    }

    async getProjectIcon(projectId: ProjectId): Promise<Blob | undefined> {
        const route = ROUTES.projectIcon(projectId);
        const response = await this.#fetch(this.#base + route, { headers: this.#headers });

        // The daemon's answer for a folder without an icon, and for the personal space.
        if (response.status === 404) return undefined;

        if (!response.ok) throw await refusal(this.#body(response), route, this.isLocal);

        return await this.#body(response).blob();
    }

    async deleteAttachment(projectId: ProjectId, attachmentId: string): Promise<void> {
        const route = ROUTES.projectAttachment(projectId, attachmentId);
        await this.#rpc('DELETE', route);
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
        return this.#rpc('PUT', route, { body: state });
    }

    async deleteAnnotationDraft(projectId: ProjectId, draftId: string): Promise<void> {
        const route = `${ROUTES.projectAnnotationDrafts(projectId)}?draftId=${encodeURIComponent(draftId)}`;
        await this.#rpc('DELETE', route);
    }

    getAnnotationDraft(projectId: ProjectId, draftId: string): Promise<import('./transport').AnnotationDraftStatus> {
        return this.#get(`${ROUTES.projectAnnotationDrafts(projectId)}?draftId=${encodeURIComponent(draftId)}`);
    }

    async acquireAnnotationCapture(projectId: ProjectId, draftId: string, pinId: string): Promise<void> {
        const route = `${ROUTES.projectAnnotationCapturePin(projectId, pinId)}?draftId=${encodeURIComponent(draftId)}`;
        await this.#rpc('PUT', route);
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
        await this.#rpc('DELETE', route);
    }

    async cancelAnnotationCapture(projectId: ProjectId, draftId: string, pinId: string): Promise<void> {
        const route = `${ROUTES.projectAnnotationCapturePin(projectId, pinId)}?draftId=${encodeURIComponent(draftId)}&onlyEmpty=1`;
        await this.#rpc('DELETE', route);
    }

    async uploadAnnotationImage(projectId: ProjectId, draftId: string, pinId: string, file: File): Promise<Attachment> {
        const params = new URLSearchParams({ draftId, pinId, name: file.name });
        const route = `${ROUTES.projectAnnotationImages(projectId)}?${params}`;
        const response = await this.#fetch(this.#base + route, {
            method: 'POST',
            headers: { ...this.#headers, 'content-type': file.type || 'application/octet-stream' },
            body: file,
        });
        if (!response.ok) throw await refusal(this.#body(response), route, this.isLocal);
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
        if (!response.ok) throw await refusal(this.#body(response), route, this.isLocal);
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

    getPowerSettings: Transport['getPowerSettings'] = this.#endpoint('getPowerSettings');

    getAgentIsolationSettings(signal?: AbortSignal): Promise<AgentIsolationSettings> {
        return this.#read(ROUTES.agentIsolation, signal);
    }

    setAgentIsolationPolicy(policy: AgentIsolationPolicy): Promise<AgentIsolationSettings> {
        return this.#write(ROUTES.agentIsolation, policy);
    }

    async getBrowserSettings(): Promise<BrowserSettings> {
        return browserSettings(await this.#get(ROUTES.browserSettings));
    }
    openHostedBrowserStream(projectId: ProjectId, sessionId: string, handlers: HostedBrowserStreamHandlers) {
        if (!this.capabilities.hostedBrowserStream) throw new Error('Hosted browser streaming is not advertised');
        const path = `/v1/projects/${encodeURIComponent(projectId)}/browser-preview/stream?${new URLSearchParams({ sessionId, version: '1' })}`;
        const stream = new HostedBrowserSocket({
            address: () => ({ url: this.#base.replace(/^http/, 'ws') + path, token: this.#token }),
            handlers,
            ...(this.#WebSocket && { WebSocket: this.#WebSocket }),
            diagnose: async () => {
                const response = await this.#socketFetch(this.#base + path, {
                    headers: this.#headers,
                    redirect: 'error',
                });
                void response.body?.cancel().catch(() => undefined);
                return response.status;
            },
            ...(this.#refreshSocketToken && { refreshToken: this.#refreshSocketToken }),
        });
        for (const reference of this.#hosted) {
            const previous = reference.deref();
            if (!previous || previous.closed) this.#hosted.delete(reference);
        }
        this.#hosted.add(new WeakRef(stream));
        return stream;
    }

    async resolveHostedRunTarget(
        projectId: ProjectId,
        request: import('@clowdy/protocol').HostedBrowserRunTargetRequest,
        signal?: AbortSignal
    ) {
        const reply = await this.#hostedTarget(projectId, { action: 'resolve-run', ...request }, signal);
        if (!('target' in reply)) throw new Error('Hosted target is unavailable');
        return reply.target;
    }
    async openHostedBrowserTarget(
        projectId: ProjectId,
        request: { sessionId: string; url: string; place: import('./transport').PlaceRef },
        signal?: AbortSignal
    ) {
        const reply = await this.#hostedTarget(projectId, { action: 'open-manual', ...request }, signal);
        if (!('target' in reply)) throw new Error('Hosted target is unavailable');
        return reply.target;
    }
    async selectHostedBrowserTarget(
        projectId: ProjectId,
        request: { sessionId: string; tabId: string; place: import('./transport').PlaceRef },
        signal?: AbortSignal
    ) {
        const reply = await this.#hostedTarget(projectId, { action: 'select', ...request }, signal);
        if (!('generation' in reply)) throw new Error('Hosted selection is unavailable');
        return reply;
    }
    async #hostedTarget(
        projectId: ProjectId,
        request: import('@clowdy/protocol').HostedBrowserTargetRequest,
        signal?: AbortSignal
    ) {
        if (!this.capabilities.hostedBrowserTargets) throw new Error('Hosted target resolution is not advertised');
        return hostedBrowserTargetReplySchema.parse(
            await this.#write(`/v1/projects/${encodeURIComponent(projectId)}/browser-target`, request, signal)
        );
    }

    async getDeviceBrowserTabs(projectId: ProjectId, signal?: AbortSignal) {
        if (!this.capabilities.deviceBrowserTabs) throw new Error('Device browser tabs are not advertised');
        return deviceBrowserTabsSchema.parse(await this.#get(ROUTES.deviceBrowserTabs(projectId), undefined, signal));
    }

    async deviceBrowserTab(
        projectId: ProjectId,
        request: import('@clowdy/protocol').DeviceBrowserTabRequest,
        signal?: AbortSignal
    ) {
        if (!this.capabilities.deviceBrowserTabs) throw new Error('Device browser tabs are not advertised');
        return deviceBrowserTabReplySchema.parse(
            await this.#write(ROUTES.deviceBrowserTabs(projectId), deviceBrowserTabRequestSchema.parse(request), signal)
        );
    }

    async hostedBrowser(
        projectId: ProjectId,
        request: import('@clowdy/protocol').HostedBrowserRequest,
        signal?: AbortSignal
    ): Promise<import('@clowdy/protocol').HostedBrowserReply> {
        return hostedBrowserReplySchema.parse(await this.#write(ROUTES.hostedBrowser(projectId), request, signal));
    }
    getHostedBrowserSetup(signal?: AbortSignal): Promise<import('@clowdy/protocol').HostedBrowserSetup> {
        return this.#get(ROUTES.hostedBrowserSetup, undefined, signal);
    }

    installHostedBrowser(signal?: AbortSignal): Promise<import('@clowdy/protocol').HostedBrowserSetup> {
        return this.#rpc('POST', ROUTES.hostedBrowserSetup, { signal });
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

    getGitAutoSync: Transport['getGitAutoSync'] = this.#endpoint('getGitAutoSync');

    setGitAutoSync(enabled: boolean, migrate = false): Promise<{ enabled: boolean }> {
        return this.#write(ROUTES.gitAutoSync, { enabled, migrate });
    }

    getGitSmartMode: Transport['getGitSmartMode'] = this.#endpoint('getGitSmartMode');

    setGitSmartMode(update: GitSmartModeUpdate): Promise<GitSmartModeSettings> {
        return this.#write(ROUTES.gitSmartMode, update);
    }

    getWorktreeCleanup: Transport['getWorktreeCleanup'] = this.#endpoint('getWorktreeCleanup');

    setWorktreeCleanup(delay: WorktreeCleanupDelay): Promise<WorktreeCleanupSettings> {
        return this.#write(ROUTES.worktreeCleanup, { delay });
    }

    getPullRequestAttribution: Transport['getPullRequestAttribution'] = this.#endpoint('getPullRequestAttribution');

    setPullRequestAttribution(enabled: boolean, migrate = false): Promise<{ enabled: boolean }> {
        return this.#write(ROUTES.pullRequestAttribution, { enabled, migrate });
    }

    getServerReleaseChannel: Transport['getServerReleaseChannel'] = this.#endpoint('getServerReleaseChannel');

    setServerReleaseChannel(channel: ReleaseChannel): Promise<ServerReleaseChannel | null> {
        return this.#write(ROUTES.serverReleaseChannel, { channel });
    }

    getArchiveRetention: Transport['getArchiveRetention'] = this.#endpoint('getArchiveRetention');

    setArchiveRetention(value: ArchiveRetention): Promise<ArchiveRetentionSettings> {
        return this.#write(ROUTES.archiveRetention, { value });
    }

    previewArchiveRetention(value: ArchiveRetention): Promise<ArchiveRetentionPreview> {
        return this.#get(ROUTES.archiveRetentionPreview(value));
    }

    discoverSpaceFolders(
        request: WorkerSpaceFolderDiscoveryRequest,
        signal?: AbortSignal
    ): Promise<WorkerSpaceFolderDiscoveryResult> {
        return this.#write(ROUTES.backendWorkerSpaceFoldersDiscover, request, signal);
    }

    attachSpaceFolders(request: WorkerSpaceFolderAttachRequest): Promise<WorkerSpaceFolderAttachResult> {
        return this.#write(ROUTES.backendWorkerSpaceFoldersAttach, request);
    }

    resetSpaceFolder(request: WorkerSpaceFolderResetRequest): Promise<WorkerSpaceFolderResetResult> {
        return this.#write(ROUTES.backendWorkerSpaceFolderReset, request);
    }

    placeSpaceFolders(request: WorkerSpaceFolderPlaceRequest): Promise<WorkerSpaceFolderPlaceResult> {
        return this.#write(ROUTES.backendWorkerSpaceFoldersPlace, request);
    }

    getBackendWorker: Transport['getBackendWorker'] = this.#endpoint('getBackendWorker');
    verifyBackendWorkerLinks: Transport['verifyBackendWorkerLinks'] = this.#endpoint('verifyBackendWorkerLinks');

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
        if (!this.capabilities.localClientTrust) {
            throw new TransportError('Open Clowdy on the enrolled machine to confirm this client', 403);
        }
    }

    pairBackendWorker(request: WorkerBackendPairRequest): Promise<WorkerBackendPairResult> {
        return this.#write(ROUTES.backendWorkerPair, request);
    }

    async leaveBackendWorker(backendId: string): Promise<void> {
        const route = ROUTES.backendWorkerMembership(backendId);
        await this.#rpc('DELETE', route);
    }

    async linkProjectToBackend(projectId: string, request: WorkerBackendLinkRequest): Promise<WorkerBackendLink> {
        const route = ROUTES.backendWorkerLink(projectId);
        return this.#rpc('PUT', route, { body: request });
    }

    async updateChatReadState(projectId: ProjectId, update: ChatReadUpdate): Promise<ChatReadState> {
        const route = ROUTES.projectChatRead(projectId);
        return this.#rpc('PUT', route, { body: update });
    }

    async upsertComposerDraft(
        projectId: ProjectId,
        draftKey: string,
        body: SyncedComposerDraftInput
    ): Promise<SyncedComposerDraft> {
        const route = ROUTES.projectComposerDraft(projectId, draftKey);
        return this.#rpc('PUT', route, { body: body });
    }

    async deleteComposerDraft(projectId: ProjectId, draftKey: string): Promise<void> {
        const route = ROUTES.projectComposerDraft(projectId, draftKey);
        await this.#rpc('DELETE', route);
    }

    async upsertNewChatDraft(
        projectId: ProjectId,
        draftId: string,
        body: SyncedNewChatDraftInput
    ): Promise<SyncedNewChatDraft> {
        const route = ROUTES.projectNewChatDraft(projectId, draftId);
        return this.#rpc('PUT', route, { body });
    }

    async deleteNewChatDraft(projectId: ProjectId, draftId: string): Promise<void> {
        const route = ROUTES.projectNewChatDraft(projectId, draftId);
        await this.#rpc('DELETE', route);
    }

    async saveProjectUiOrder(projectId: ProjectId, order: ProjectUiOrderInput): Promise<ProjectUiOrder> {
        const route = ROUTES.projectUiOrder(projectId);
        return this.#rpc('PUT', route, { body: order });
    }

    async saveProjectWorktreeNames(projectId: ProjectId, update: WorktreeNamesUpdate): Promise<WorktreeNamesDocument> {
        return this.#rpc('PUT', ROUTES.projectWorktreeNames(projectId), { body: update });
    }

    getUsage(): Promise<UsageStatistics> {
        return this.#get(ROUTES.usageCounts);
    }

    getDatabaseInfo: Transport['getDatabaseInfo'] = this.#endpoint('getDatabaseInfo');

    compactDatabase: Transport['compactDatabase'] = this.#endpoint('compactDatabase');

    getHealth(signal?: AbortSignal): Promise<Health> {
        // Sent bare directly to a local daemon so another protocol major can report itself; tunneled requests authenticate with the backend first.
        return this.#get(ROUTES.health, this.capabilities.healthRequiresAuth ? this.#headers : {}, signal);
    }

    getAgents: Transport['getAgents'] = this.#endpoint('getAgents');

    async sudoRequests(): Promise<SudoApprovalRequest[]> {
        try {
            return await this.#get<SudoApprovalRequest[]>(ROUTES.sudoRequests);
        } catch (error) {
            // A device from before the questions has none.
            if (isUnknownRequest(error) || (error instanceof TransportError && error.status === 404)) return [];
            throw error;
        }
    }

    async answerSudoRequest(id: string, answer: SudoApprovalAnswer): Promise<void> {
        await this.#rpc('POST', ROUTES.sudoAnswer(id), { body: answer });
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
        return this.#rpc('POST', ROUTES.terminals, { body: request });
    }

    async createSignInTerminal(agentId: string, size: { cols: number; rows: number }): Promise<TerminalInfo> {
        const route = ROUTES.agentSignInTerminal(agentId);
        return this.#rpc('POST', route, { body: size });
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
        const answer = await this.#answer('DELETE', route);
        // Closed from elsewhere already: the wish is met.
        if (answer.status >= 400 && answer.status !== 404)
            throw refusalBody(answer.body, answer.status, route, this.isLocal);
    }

    openTerminal(terminalId: TerminalId, handlers: TerminalStreamHandlers): TerminalStream {
        const terminal = new TerminalSocket({
            diagnose: this.#diagnose,
            ...(this.#refreshSocketToken && { refreshToken: this.#refreshSocketToken }),
            handlers,
            ...(this.#WebSocket && { WebSocket: this.#WebSocket }),
            address: () => ({
                url: `${this.#base.replace(/^http/, 'ws')}${ROUTES.terminalStream(terminalId)}`,
                token: this.#token,
            }),
            exists: async () => {
                try {
                    return (await this.#get<TerminalInfo[]>(ROUTES.terminals)).some(
                        terminal => terminal.id === terminalId
                    );
                } catch {
                    return undefined;
                }
            },
        });
        this.#terminals.add(new WeakRef(terminal));
        return terminal;
    }

    async command(command: CommandInput): Promise<CommandResult> {
        // One id for the whole user action: a retry after a lost response must not act twice.
        const requestId = command.requestId ?? crypto.randomUUID();
        const body = { ...command, requestId };
        const create = command.type === 'chat.create' ? command : undefined;
        const send = command.type === 'chat.send' ? command : undefined;
        const edit = command.type === 'chat.edit' ? command : undefined;
        let failure: unknown;

        const attempts = command.type === 'workspace.remove' && command.expectedOrigin ? 1 : COMMAND_ATTEMPTS;
        for (let attempt = 1; attempt <= attempts; attempt++) {
            if (attempt > 1) await this.#sleep(COMMAND_RETRY_MS * (attempt - 1));

            try {
                // Linked Space creation needs fresh per-request Space authorization on HTTP (the interactive socket holds the grants from when it opened).
                // Current desktop-proxy bindings advertise workspaceTurnPinning so main's WorkspaceConnection can pin SSH vs Cloud and attach any turn reservation.
                const isDesktopProxyTurn =
                    this.#channel.kind === 'desktop-proxy' &&
                    this.#workspaceTurnPinning &&
                    remoteBrowserTurnOf(body) !== undefined;
                const httpOnly =
                    (command.type === 'project.add' && command.backend !== undefined) || isDesktopProxyTurn;
                const headers =
                    isDesktopProxyTurn && attempt > 1
                        ? { ...this.#headers, [DESKTOP_PROXY_TURN_ATTEMPT_HEADER]: String(attempt) }
                        : undefined;
                const { status, body: result } = await this.#answer('POST', ROUTES.commands, {
                    body,
                    httpOnly,
                    ...(headers && { headers }),
                });

                const errorRecord =
                    result && typeof result === 'object' && 'error' in result && typeof result.error === 'object'
                        ? (result.error as Record<string, unknown> | null)
                        : result && typeof result === 'object'
                          ? (result as Record<string, unknown>)
                          : null;
                const errorMessage = typeof errorRecord?.message === 'string' ? errorRecord.message : undefined;
                const unsupportedBody =
                    (status === 400 || status === 403 || status === 501) &&
                    errorMessage !== undefined &&
                    isUnknownRequest(new TransportError(errorMessage, status, undefined, errorRecord?.details));

                // Older workspace gateways and workers can reject these fields before delivering the message.
                const invalidUnsupportedBody =
                    status === 400 &&
                    errorRecord &&
                    ('code' in errorRecord
                        ? errorRecord.code === 'invalid'
                        : 'error' in errorRecord && errorRecord.error === 'invalid') &&
                    errorMessage === 'This daemon request body is not supported';

                const rejectedAutopilotOptions =
                    status === 400 && create?.autopilotPolicy !== undefined && rejectsNewAutopilotOptions(errorRecord);

                if (rejectedAutopilotOptions && create?.autopilotPolicy) {
                    const { continueTasks, ciWake, ...legacy } = create.autopilotPolicy;
                    // Older daemons continue open tasks and wake on PR checks in active modes. They can also wake on
                    // push failures in Manual, so a Manual policy with CI wakes off cannot be represented there.
                    if (
                        (continueTasks !== undefined || ciWake !== undefined) &&
                        legacy.level !== 'off' &&
                        continueTasks !== false &&
                        (ciWake === undefined || ciWake === 'all')
                    ) {
                        return this.command({ ...create, requestId, autopilotPolicy: legacy });
                    }
                }

                if (invalidUnsupportedBody && edit?.quotes?.length) {
                    const fallbackText = [edit.text.trim(), formatQuotesPrompt(edit.quotes)]
                        .filter(Boolean)
                        .join('\n\n');
                    return this.command({ ...edit, requestId, text: fallbackText, quotes: undefined });
                }

                if (
                    send &&
                    (send.quotes?.length ||
                        send.mode === 'handoff' ||
                        send.queueAfter !== undefined ||
                        send.idleContextThreshold !== undefined) &&
                    invalidUnsupportedBody
                ) {
                    // The newest field goes first: a gateway that refuses it may still know the other.
                    if (send.quotes?.length) {
                        const fallbackText = [send.text.trim(), formatQuotesPrompt(send.quotes)]
                            .filter(Boolean)
                            .join('\n\n');
                        return this.command({ ...send, requestId, text: fallbackText, quotes: undefined });
                    }
                    if (send.queueAfter !== undefined) {
                        return this.command({ ...send, requestId, queueAfter: undefined });
                    }
                    if (send.mode !== 'handoff') {
                        return this.command({ ...send, requestId, idleContextThreshold: undefined });
                    }
                    return {
                        ok: false,
                        requestId,
                        error: { code: 'unavailable', message: m.desktop_conversation_update_remote_session_handoff() },
                    };
                }

                // Mixed-version relay or worker refused a command it does not yet understand: tell the user to update the device without retrying.
                if (unsupportedBody || rejectedAutopilotOptions) {
                    return {
                        ok: false,
                        requestId,
                        error: {
                            code: 'unavailable',
                            message: m.desktop_daemon_update_device_required(),
                            details: { reason: 'unsupported' },
                        },
                    };
                }

                // A structured refusal from the daemon, worker, or relay is a command result and must not be resent.
                if (isCommandResult(result)) return result;

                // An older relay or proxy can return a 4xx JSON refusal without `requestId`; treat it as a terminal answer rather than resending.
                if (status >= 400 && status < 500 && status !== 408 && status !== 429 && errorRecord && errorMessage) {
                    return {
                        ok: false,
                        requestId,
                        error: { code: commandErrorCodeFor(status, errorRecord), message: errorMessage },
                    };
                }

                failure = new TransportError(`The daemon answered ${status}`, status);
            } catch (error) {
                failure = error;
            }
        }

        throw failure;
    }

    subscribe(cursor: number, onEvent: (event: ClowdyEvent) => void, onStatus: FeedStatusListener): () => void {
        return this.#background.subscribe(cursor, onEvent, onStatus);
    }

    #endpoint<K extends keyof typeof ENDPOINTS>(name: K): Transport[K] {
        const spec: { method: InteractiveMethod; path: string; shared?: boolean } = ENDPOINTS[name];
        return (() =>
            spec.shared
                ? this.#shared(spec.path)
                : this.#rpc(spec.method, spec.path, spec.method === 'POST' ? { body: {} } : {})) as Transport[K];
    }

    #read<T>(route: string, signal?: AbortSignal): Promise<T> {
        return signal ? this.#rpc('GET', route, { signal }) : this.#shared(route);
    }

    /** Share in-flight reads, giving each caller its own mutable decoded copy. The copy is only made for the second caller on: a big answer takes longer to copy than to parse. */
    #shared<T>(route: string, request = () => this.#rpc<unknown>('GET', route)): Promise<T> {
        let read = this.#underWay.get(route);
        if (!read) {
            const pending = { answer: request(), taken: false };
            read = pending;
            this.#underWay.set(route, pending);
            const forget = () => {
                if (this.#underWay.get(route) === pending) this.#underWay.delete(route);
            };
            void pending.answer.then(forget, forget);
        }
        const shared = read;
        return shared.answer.then(body => {
            // Everyone who joined is answered before any of them goes on, so the one that takes the original cannot change it under a copy.
            if (shared.taken) return structuredClone(body) as T;
            shared.taken = true;
            return body as T;
        });
    }

    #write<T>(route: string, body: unknown, signal?: AbortSignal): Promise<T> {
        return this.#rpc('POST', route, { body, ...(signal && { signal }) });
    }

    #get<T>(route: string, headers: Record<string, string> = this.#headers, signal?: AbortSignal): Promise<T> {
        return this.#rpc('GET', route, { headers, ...(signal && { signal }) });
    }
}

const NON_ASYNC_TRANSPORT_MEMBERS = new Set([
    'constructor',
    'isLocal',
    'capabilities',
    'subscribe',
    'subscribeCommunication',
    'fileSystem',
    'openTerminal',
    'openHostedBrowserStream',
    'close',
    'wake',
    'setToken',
    'setAddress',
]);

/** Known async `Transport` RPC methods, derived from `HttpTransport` so proxy stubs ignore meta/reflection lookups. */
export const ASYNC_TRANSPORT_METHODS: ReadonlySet<string> = new Set([
    ...Object.keys(ENDPOINTS),
    ...Object.getOwnPropertyNames(HttpTransport.prototype).filter(
        name =>
            !NON_ASYNC_TRANSPORT_MEMBERS.has(name) &&
            typeof Object.getOwnPropertyDescriptor(HttpTransport.prototype, name)?.value === 'function'
    ),
]);
