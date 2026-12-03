import { PROTOCOL_HEADER, PROTOCOL_VERSION, ROUTES, SSE_EVENT } from '@clowdy/protocol';

import { HttpFileSystem } from './httpFileSystem';
import { readSse } from './sse';
import { TerminalSocket } from './terminalStream';
import {
    type CommandInput,
    type FeedStatus,
    type GitCloneProgress,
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
    Attachment,
    ChatId,
    ChatWorkspaceRemoval,
    ClowdyEvent,
    CommandResult,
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
    GitMessage,
    GitPullRequestArchiveRequest,
    GitPullRequestInfo,
    GitPushRequest,
    GitRemoteRequest,
    GitRemoteResult,
    GitScope,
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
    PowerSettings,
    ProjectFileMatch,
    ProjectId,
    ProjectInfo,
    ProjectSnapshot,
    RootSnapshot,
    RunId,
    RunPromptSuggestion,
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
    WorkspaceId,
} from '@clowdy/protocol';
import type { TerminalStream, TerminalStreamHandlers } from './terminalStream';

export interface HttpTransportOptions {
    /** Base URL of the daemon, e.g. `http://127.0.0.1:4310`. */
    url: string;
    token: string;
    /** For tests. */
    fetch?: typeof fetch;
    /** For tests: how long a retry waits. */
    sleep?: (ms: number) => Promise<void>;
}

export const RECONNECT_MIN_MS = 500;
export const RECONNECT_MAX_MS = 10_000;
/** Twice the daemon's heartbeat (15 s): a feed silent for this long is taken as hung and connected again. */
export const FEED_IDLE_MS = 30_000;
const COMMAND_ATTEMPTS = 3;
const COMMAND_RETRY_MS = 500;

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

/** A refused request as an error: the daemon's own reason when it gave one, else its status. */
async function refusal(response: Response, route: string): Promise<TransportError> {
    const body = (await response.json().catch(() => undefined)) as
        | { error?: { message?: unknown; details?: GitErrorDetails } }
        | undefined;
    const reason = typeof body?.error?.message === 'string' ? body.error.message : undefined;
    const hint = typeof body?.error?.details?.hint === 'string' ? body.error.details.hint : undefined;

    return new TransportError(reason ?? `The daemon answered ${response.status} for ${route}`, response.status, hint);
}

/** The daemon's HTTP + SSE API, as described by `@clowdy/protocol`. */
export class HttpTransport implements Transport {
    #base: string;
    #token: string;
    #headers: Record<string, string>;
    readonly #fetch: typeof fetch;
    readonly #sleep: (ms: number) => Promise<void>;

    constructor({
        url,
        token,
        fetch: fetchImpl = (...args) => fetch(...args),
        sleep = sleepFor,
    }: HttpTransportOptions) {
        this.#base = url.replace(/\/+$/, '');
        this.#token = token;
        this.#headers = headersFor(token);
        // A daemon can redirect to another loopback listener. Never forward its bearer there,
        // including for uploads, event streams and the file system transport.
        this.#fetch = (input, init) => fetchImpl(input, { ...init, redirect: 'error' });
        this.#sleep = sleep;
    }

    /**
     * The daemon was replaced and listens elsewhere now. Requests made from here on go there, and the event feed,
     * which retries until it connects, picks the new address up on its next attempt and resumes from its cursor.
     */
    setAddress({ url, token }: { url: string; token: string }): void {
        this.#base = url.replace(/\/+$/, '');
        this.#token = token;
        this.#headers = headersFor(token);
    }

    getRootSnapshot(): Promise<RootSnapshot> {
        return this.#get(ROUTES.snapshot);
    }

    getProjectsInfo(projectId?: ProjectId): Promise<ProjectInfo[]> {
        return this.#get(
            projectId === undefined
                ? ROUTES.projectsInfo
                : `${ROUTES.projectsInfo}?project=${encodeURIComponent(projectId)}`
        );
    }

    getFolderGit(projectId: ProjectId, folderId: FolderId): Promise<FolderGit> {
        // The daemon says why it cannot read a folder (git is not there, the folder is gone) and the new-chat page tells the person.
        return this.#read(`${ROUTES.projectGit(projectId)}?folderId=${encodeURIComponent(folderId)}`);
    }

    getGitHead(projectId: ProjectId, place: PlaceRef): Promise<{ branch?: string; detached?: boolean }> {
        return this.#read(`${ROUTES.projectGitHead(projectId)}?${placeQuery(place)}`);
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

        if (!response.ok) throw await refusal(response, route);

        return (await response.json()) as GitViewedMark;
    }

    async clearGitViewed(projectId: ProjectId, place: PlaceRef, scope: GitScope, path: string): Promise<void> {
        const route = `${ROUTES.projectGitViewed(projectId)}?${placeQuery(place, { scope, path })}`;
        const response = await this.#fetch(this.#base + route, { method: 'DELETE', headers: this.#headers });

        if (!response.ok) throw await refusal(response, route);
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

        if (!response.ok) throw await refusal(response, route);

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

        if (!response.ok) throw await refusal(response, route);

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
        create?: GitSwitchRequest['create']
    ): Promise<GitSwitchResult> {
        return this.#write(ROUTES.projectGitSwitch(projectId), {
            ...place,
            branch,
            ...(create && { create }),
        } satisfies GitSwitchRequest);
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

    getProjectWorktrees(projectId: ProjectId): Promise<FolderWorktrees[]> {
        return this.#get(ROUTES.projectWorktrees(projectId));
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
        return this.#get(ROUTES.projectSnapshot(projectId));
    }

    getPromptSuggestion(runId: string): Promise<RunPromptSuggestion | null> {
        return this.#get(ROUTES.runPromptSuggestion(runId));
    }

    getItems(target: StreamTarget, afterSeq = 0): Promise<StreamItem[]> {
        const route = 'runId' in target ? ROUTES.runItems(target.runId) : ROUTES.chatItems(target.chatId);

        return this.#get(`${route}?after=${afterSeq}`);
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
        });
    }

    async uploadAttachment(projectId: ProjectId, file: File): Promise<Attachment> {
        const route = `${ROUTES.projectAttachments(projectId)}?name=${encodeURIComponent(file.name)}`;
        const response = await this.#fetch(this.#base + route, {
            method: 'POST',
            headers: { ...this.#headers, 'content-type': file.type || 'application/octet-stream' },
            body: file,
        });

        if (!response.ok) throw await refusal(response, route);

        return (await response.json()) as Attachment;
    }

    async getAttachment(projectId: ProjectId, attachmentId: string): Promise<Blob> {
        const route = ROUTES.projectAttachment(projectId, attachmentId);
        const response = await this.#fetch(this.#base + route, { headers: this.#headers });

        if (!response.ok) throw await refusal(response, route);

        return await response.blob();
    }

    async getToolImage(runId: RunId, itemId: string, imageId: string): Promise<Blob> {
        const route = ROUTES.toolImage(runId, itemId, imageId);
        const response = await this.#fetch(this.#base + route, { headers: this.#headers });

        if (!response.ok) throw await refusal(response, route);

        return await response.blob();
    }

    async getProjectIcon(projectId: ProjectId): Promise<Blob | undefined> {
        const route = ROUTES.projectIcon(projectId);
        const response = await this.#fetch(this.#base + route, { headers: this.#headers });

        // The daemon's answer for a folder without an icon, and for the personal space.
        if (response.status === 404) return undefined;

        if (!response.ok) throw await refusal(response, route);

        return await response.blob();
    }

    async deleteAttachment(projectId: ProjectId, attachmentId: string): Promise<void> {
        const route = ROUTES.projectAttachment(projectId, attachmentId);
        const response = await this.#fetch(this.#base + route, { method: 'DELETE', headers: this.#headers });

        if (!response.ok) throw await refusal(response, route);
    }

    getSkills(projectId?: ProjectId): Promise<SkillCatalog> {
        return this.#get(
            projectId === undefined ? ROUTES.skills : `${ROUTES.skills}?projectId=${encodeURIComponent(projectId)}`
        );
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

    setSleepMode(sleepMode: SleepMode): Promise<PowerSettings> {
        return this.#write(ROUTES.power, { sleepMode });
    }

    getPullRequestAttribution(): Promise<{ enabled: boolean }> {
        return this.#get(ROUTES.pullRequestAttribution);
    }

    setPullRequestAttribution(enabled: boolean, migrate = false): Promise<{ enabled: boolean }> {
        return this.#write(ROUTES.pullRequestAttribution, { enabled, migrate });
    }

    getHealth(signal?: AbortSignal): Promise<Health> {
        // Sent bare, as `main` probes it: a daemon of another protocol major refuses a request that names its own, and then the version of the daemon that most needs reading could not be read.
        return this.#get(ROUTES.health, {}, signal);
    }

    getAgents(): Promise<AgentInfo[]> {
        return this.#get(ROUTES.agents);
    }

    getAgentModels(agentId: string): Promise<AgentModels> {
        return this.#get(ROUTES.agentModels(agentId));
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

        if (!response.ok) throw await refusal(response, ROUTES.terminals);

        return (await response.json()) as TerminalInfo;
    }

    async createSignInTerminal(agentId: string, size: { cols: number; rows: number }): Promise<TerminalInfo> {
        const route = ROUTES.agentSignInTerminal(agentId);
        const response = await this.#fetch(this.#base + route, {
            method: 'POST',
            headers: { ...this.#headers, 'content-type': 'application/json' },
            body: JSON.stringify(size),
        });

        if (!response.ok) throw await refusal(response, route);

        return (await response.json()) as TerminalInfo;
    }

    async closeTerminal(terminalId: TerminalId): Promise<void> {
        const route = ROUTES.terminal(terminalId);
        const response = await this.#fetch(this.#base + route, { method: 'DELETE', headers: this.#headers });

        // Closed from elsewhere already: the wish is met.
        if (!response.ok && response.status !== 404) throw await refusal(response, route);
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
                        ? ((await response.json()) as TerminalInfo[]).some(terminal => terminal.id === terminalId)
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

        for (let attempt = 1; attempt <= COMMAND_ATTEMPTS; attempt++) {
            if (attempt > 1) await this.#sleep(COMMAND_RETRY_MS * (attempt - 1));

            try {
                const response = await this.#fetch(this.#base + ROUTES.commands, {
                    method: 'POST',
                    headers: { ...this.#headers, 'content-type': 'application/json' },
                    body,
                });
                const result: unknown = await response.json().catch(() => undefined);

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
        const controller = new AbortController();

        void this.#follow(cursor, onEvent, onStatus, controller.signal);

        return () => controller.abort();
    }

    /** `#get` for a read whose refusal the app tells the person (git is not there, the folder is gone): the error carries the daemon's own reason. */
    async #read<T>(route: string, signal?: AbortSignal): Promise<T> {
        const response = await this.#fetch(this.#base + route, { headers: this.#headers, signal });

        if (!response.ok) throw await refusal(response, route);

        return (await response.json()) as T;
    }

    /** A write the daemon makes for a person (a commit, a fetch, a pull, a push) or a run it makes for one (a message), as JSON. Sent once, never retried: the daemon's reason is the error. */
    async #write<T>(route: string, body: unknown, signal?: AbortSignal): Promise<T> {
        const response = await this.#fetch(this.#base + route, {
            method: 'POST',
            headers: { ...this.#headers, 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal,
        });

        if (!response.ok) throw await refusal(response, route);

        return (await response.json()) as T;
    }

    async #get<T>(route: string, headers: Record<string, string> = this.#headers, signal?: AbortSignal): Promise<T> {
        const response = await this.#fetch(this.#base + route, { headers, signal });

        if (!response.ok)
            throw new TransportError(`The daemon answered ${response.status} for ${route}`, response.status);

        return (await response.json()) as T;
    }

    async #follow(
        cursor: number,
        onEvent: (event: ClowdyEvent) => void,
        onStatus: (status: FeedStatus) => void,
        signal: AbortSignal
    ): Promise<void> {
        let backoff = RECONNECT_MIN_MS;

        while (!signal.aborted) {
            try {
                const response = await this.#fetch(`${this.#base}${ROUTES.events}?cursor=${cursor}`, {
                    headers: { ...this.#headers, accept: 'text/event-stream' },
                    signal,
                });

                if (!response.ok || !response.body) {
                    void response.body?.cancel().catch(() => undefined);

                    if (response.status === 410) return onStatus('resync');

                    throw new TransportError(
                        `The daemon answered ${response.status} for the event feed`,
                        response.status
                    );
                }

                onStatus('connected');
                backoff = RECONNECT_MIN_MS;

                for await (const frame of readSse(response.body, FEED_IDLE_MS)) {
                    if (frame.event !== SSE_EVENT) continue;

                    cursor = deliver(frame.data, onEvent) ?? cursor;
                }
            } catch {
                // Dropped, stalled or refused: fall through to the retry below.
            }

            if (signal.aborted) return;

            onStatus('reconnecting');
            await this.#sleep(backoff);
            backoff = Math.min(backoff * 2, RECONNECT_MAX_MS);
        }
    }
}

/**
 * Hands one event of the feed to the app and answers its cursor, the place to resume after it. A handler that throws is the app's bug,
 * not the connection's: it is logged and the feed goes on, so the events after it are not lost to a reconnect. A frame that is not
 * JSON is logged and skipped.
 */
function deliver(data: string, onEvent: (event: ClowdyEvent) => void): number | undefined {
    let event: ClowdyEvent;

    try {
        event = JSON.parse(data) as ClowdyEvent;
    } catch (error) {
        console.error('Skipped an event the daemon sent that is not JSON', error);

        return undefined;
    }

    try {
        onEvent(event);
    } catch (error) {
        console.error(`Couldn't apply event ${event.cursor} (${event.data.type})`, error);
    }

    return event.cursor;
}
