import * as m from '@clowdy/i18n/messages';
import { makeAutoObservable, observable, reaction, runInAction } from 'mobx';

import { CLOUD_BACKEND_NAME } from '../../bridge/backends';
import { BackendRequestError, type Backends } from './backendsStore';
import { connectionName, isConnected } from './backendsView';
import {
    type BackendTaskExtras,
    extrasOf,
    type MappedBoard,
    mapAttachment,
    mapBoard,
    mapComment,
    mapEvent,
    mapTask,
} from './taskMapping';

import type {
    BackendActor,
    BackendFolder,
    BackendMachineView,
    BackendTask,
    BackendTaskAttachment,
    BackendTaskBoard,
    BackendTaskChatActivity,
    BackendTaskComment,
    BackendTaskDetail,
    BackendTaskEvent,
    BackendTaskInput,
    BackendTaskLabel,
    CommandResult,
    ErrorCode,
    EventData,
    Task,
    TaskAssignee,
    TaskAttachment,
    TaskComment,
    TaskEvent,
    TaskLabel,
    TaskStatus,
} from '@clowdy/protocol';
import type { CommandInput } from '../../daemon/transport';

/** How often the revision of a Space is asked, while someone looks at its tasks. The backend has no push stream. */
export const POLL_INTERVAL_MS = 3000;
/** Minimum interval between unchanged-revision side-list reads (`/folders`, `/assignees`, `/v1/machines`). */
export const SIDE_LIST_TTL_MS = 60_000;
/** Brief shared-read window so a Space shell and enrolled peer states for the same Space reuse one `/tasks` read. */
const SHARED_BOARD_TTL_MS = 5_000;
/** Maximum task references per `POST /tasks/archive` batch request. */
const ARCHIVE_BATCH_CHUNK_SIZE = 1000;
/** The worker normally answers within 15 seconds, including when a write times out. */
const TASK_UPDATE_TIMEOUT_MS = 20_000;
type AgentTaskUpdate = Extract<EventData, { type: 'backend.taskUpdate' }>;

export interface ArchiveBatchResult {
    ok: boolean;
    archived: string[];
    canceled: string[];
    archivedAt: number;
    error?: string;
    failedCount?: number;
}

const isMissingBatchArchiveRoute = (error: unknown): boolean =>
    error instanceof BackendRequestError &&
    (error.status === 405 || (error.status === 404 && !/^Task .+ not found$/i.test(error.message)));

interface SharedBoardEntry {
    inFlight?: Promise<BackendTaskBoard>;
    board?: BackendTaskBoard;
    expiresAt: number;
}

const sharedBoardCache = new WeakMap<Backends, Map<string, SharedBoardEntry>>();

function sharedBoardsOf(backends: Backends): Map<string, SharedBoardEntry> {
    let entries = sharedBoardCache.get(backends);
    if (!entries) {
        entries = new Map();
        sharedBoardCache.set(backends, entries);
    }
    return entries;
}

export interface AttachTaskSourceOptions {
    deferInitialRefresh?: boolean;
}

interface SourceAccount {
    connectionId: string;
    userId: string | undefined;
}

function sameAccount(a: SourceAccount | undefined, b: SourceAccount | undefined): boolean {
    return a !== undefined && b !== undefined && a.connectionId === b.connectionId && a.userId === b.userId;
}

/**
 * What a backend Space can do with its tasks from this window. One place decides: a capability that the backend has no route for yet is
 * left out of `SUPPORTED`, and adding it there (with its route in `TaskSource.command`) turns the feature on in every part of the screen.
 */
export type TaskCapability =
    | 'create'
    | 'update'
    | 'comment'
    | 'assignee'
    | 'archive'
    | 'delete'
    | 'commentEdit'
    | 'labelAdmin'
    | 'location'
    | 'chatTasks'
    | 'start'
    | 'referenceEdit';

const SUPPORTED: ReadonlySet<TaskCapability> = new Set([
    'create',
    'update',
    'comment',
    'assignee',
    'archive',
    'delete',
    'commentEdit',
    'labelAdmin',
    'chatTasks',
    'start',
    'referenceEdit',
]);

/** Why a capability is off, as a single phrase. */
export const UNSUPPORTED_REASON: Partial<Record<TaskCapability, string>> = {
    get location() {
        return m.desktop_connections_places_of_a_shared_space_are_set_by_the_machines_that_work_on_it();
    },
};

function unsupportedMessage(capability: TaskCapability): string {
    return UNSUPPORTED_REASON[capability] ?? m.desktop_connections_this_is_not_available_in_a_shared_space_yet();
}

/** The tasks a Space gets from a backend. Keyed by backend and Space; `uiProjectId` is only the id the window shows the Space under. */
export interface TaskTarget {
    backendId: string;
    spaceId: string;
    uiProjectId: string;
    connectionId?: string;
    userId?: string;
}

/** What the source needs of the place its tasks are shown in (`ProjectState`). */
export interface TaskHost {
    readonly tasks: Map<string, Task>;
    readonly labels: readonly TaskLabel[];
    readonly backendExtras: Map<string, BackendTaskExtras>;
    applyBoard: (board: MappedBoard) => void;
    upsertBackendTask: (task: Task, extras: BackendTaskExtras) => void;
    removeBackendTask: (taskId: string) => void;
    upsertBackendLabel: (label: TaskLabel) => void;
    removeBackendLabel: (labelId: string) => void;
    bumpComments: (taskId: string) => void;
}

const TASK_TYPES = /^task\./;

export const isTaskCommand = (input: CommandInput): boolean => TASK_TYPES.test(input.type);

const CODES: Record<number, ErrorCode> = {
    0: 'unavailable',
    400: 'invalid',
    401: 'unauthorized',
    403: 'unauthorized',
    404: 'not_found',
    409: 'conflict',
};

export const CHANGED_MEANWHILE = 'This task changed meanwhile, so the change was not saved';

function refusal(requestId: string, code: ErrorCode, message: string): CommandResult {
    return { ok: false, requestId, error: { code, message } };
}

/**
 * The tasks of one Space on its collaboration backend: reads the board, follows its revision while someone looks, and turns the window's task
 * commands into backend writes. Reaches the backend only through `Backends.request`, with the credential of the connection that answers for
 * the backend. Needs no local project.
 */
export class BackendTaskSource {
    host: TaskHost | undefined;
    /** The last board read failed: the board shows what it had. */
    failure = '';
    /** The first board is in. */
    loaded = false;
    revision = -1;
    assignees: TaskAssignee[] = [];
    /** Names of the machines the Space's agents run on, by machine id, for the line of an agent's comment. */
    readonly machineNames = observable.map<string, string>({}, { deep: false });
    /** Who wrote each comment read so far, by comment id: the local comment has no user id, the backend's has. */
    readonly commentAuthors = observable.map<string, BackendActor>({}, { deep: false });
    /** Who produced each durable timeline event read so far, by event id. */
    readonly eventActors = observable.map<string, BackendActor>({}, { deep: false });
    /** Durable timeline events read so far for each task, oldest first. */
    readonly events = observable.map<string, BackendTaskEvent[]>({}, { deep: false });
    readonly folderNames = observable.map<string, string>({}, { deep: false });
    readonly folders = observable.map<string, BackendFolder>({}, { deep: false });
    #pendingStatuses = observable.map<
        string,
        { taskRef: string; taskKey: string; status: string; timer: ReturnType<typeof setTimeout> }
    >({}, { deep: false });
    #boardAccount: SourceAccount | undefined;
    #readingAccount: SourceAccount | undefined;
    #readingInvalidated = false;
    #lastSideReadAt: number | undefined;
    #watchers = 0;
    #timer: ReturnType<typeof setTimeout> | undefined;
    #reads = 0;
    #sideReads = 0;
    #reading: Promise<void> | undefined;
    #stopReaction: (() => void) | undefined;
    #ready = false;
    #activated = false;
    #disposed = false;

    constructor(
        readonly target: TaskTarget,
        private readonly backends: Backends
    ) {
        makeAutoObservable<BackendTaskSource, 'backends'>(this, { host: false, target: false, backends: false });
    }

    supports(capability: TaskCapability): boolean {
        return SUPPORTED.has(capability);
    }

    /** Why the capability is off, or `undefined` when it is on. */
    whyNot(capability: TaskCapability): string | undefined {
        return this.supports(capability) ? undefined : unsupportedMessage(capability);
    }

    get connection() {
        const connection = this.backends.connectionOfBackend(this.target.backendId);
        if (
            this.target.connectionId &&
            (connection?.id !== this.target.connectionId || connection?.user?.id !== this.target.userId)
        )
            return undefined;
        return connection;
    }

    /** Whether the Space cannot be reached because the account needs sign-in or another account is active. */
    get authIssue(): 'signed_out' | 'account_mismatch' | undefined {
        const connection = this.connection;
        if (connection) {
            if (isConnected(connection)) return undefined;
            if (connection.status === 'unauthorized' || connection.status === 'signedOut') return 'signed_out';
            return undefined;
        }
        const localBackendId = this.backends.connections.find(candidate => candidate.kind === 'local')?.backendId;
        if (localBackendId && this.target.backendId === localBackendId) return undefined;
        const remote = this.backends.activeRemote;
        if (remote && isConnected(remote) && remote.backendId !== this.target.backendId) return 'account_mismatch';
        if (!remote || remote.status === 'signedOut' || remote.status === 'unauthorized') return 'signed_out';
        return undefined;
    }

    /** Why the backend cannot be reached now, in words for the person; `undefined` while it answers. */
    get unreachable(): string | undefined {
        const connection = this.connection;

        if (this.authIssue === 'signed_out') {
            const name = connection
                ? connectionName(connection)
                : this.backends.activeRemote
                  ? connectionName(this.backends.activeRemote)
                  : CLOUD_BACKEND_NAME;
            return m.desktop_connections_sign_in_to_load_tasks({ v0: name });
        }
        if (this.authIssue === 'account_mismatch') {
            return m.desktop_connections_synced_to_another_account();
        }

        if (!connection) return m.desktop_connections_this_computer_is_not_connected_to_the_backend_of_this_space();

        if (isConnected(connection)) return undefined;

        const detail = connection.detail ? `: ${connection.detail}` : '';

        // A refused credential is `signed_out` above: it asks the person to sign in again.
        switch (connection.status) {
            case 'starting':
                return m.desktop_connections_connecting_to_v0({ v0: connection.name });
            default:
                return m.desktop_connections_can_t_reach_v0_v1({ v0: connection.name, v1: detail });
        }
    }

    /** Why the tasks are unavailable now: the connection is down, or the last read failed. Writes are off meanwhile. */
    get unavailable(): string | undefined {
        return this.unreachable ?? (this.failure === '' ? undefined : this.failure);
    }

    /** Takes its place and reads the board (unless deferred); follows the connection, so a backend that comes back is read again. */
    attach(host: TaskHost, options?: AttachTaskSourceOptions): void {
        this.host = host;
        this.#ready = true;
        this.#activated = !options?.deferInitialRefresh;
        this.#stopReaction?.();
        this.#stopReaction = reaction(
            () => this.unreachable === undefined,
            reachable => {
                if (reachable && this.#activated) void this.refresh({ force: true });
            }
        );
        if (this.#activated) void this.refresh();
    }

    dispose(): void {
        this.#disposed = true;
        this.#activated = false;
        this.#lastSideReadAt = undefined;
        this.#readingAccount = undefined;
        this.#readingInvalidated = false;
        this.#stopReaction?.();
        this.#stopReaction = undefined;
        this.#stopPolling();
        this.#clearPendingStatuses();
        this.host = undefined;
        this.loaded = false;
        this.failure = m.desktop_connections_space_unavailable();
        this.assignees = [];
        this.folderNames.clear();
        this.folders.clear();
        this.machineNames.clear();
        this.commentAuthors.clear();
        this.eventActors.clear();
        this.events.clear();
    }

    #currentAccount(): SourceAccount | undefined {
        const connection = this.connection;
        return connection ? { connectionId: connection.id, userId: connection.user?.id } : undefined;
    }

    /** Ensures the board has loaded at least once for the current account, coalescing with any same-account in-flight read. */
    ensureLoaded(): Promise<void> {
        if (!this.#ready || this.#disposed) return Promise.resolve();
        this.#activated = true;

        const account = this.#currentAccount();
        if (this.#reading && !this.#readingInvalidated && sameAccount(this.#readingAccount, account)) {
            return this.#reading;
        }
        if (
            this.loaded &&
            this.failure === '' &&
            (!account || !this.#boardAccount || sameAccount(this.#boardAccount, account))
        ) {
            return Promise.resolve();
        }
        return this.refresh();
    }

    async #request<T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> {
        if (this.#disposed) throw new BackendRequestError('Space unavailable', 0);
        const reason = this.unreachable;
        const connection = this.connection;

        if (reason !== undefined || !connection)
            throw new BackendRequestError(reason ?? m.desktop_connections_backend_unavailable(), 0);

        const result = await this.backends.request<T>(
            connection.id,
            method,
            `/v1/spaces/${encodeURIComponent(this.target.spaceId)}${path}`,
            body
        );
        if (
            this.#disposed ||
            this.connection?.id !== connection.id ||
            this.connection?.user?.id !== connection.user?.id
        )
            throw new BackendRequestError('Space unavailable', 0);
        return result;
    }

    /** Reads the whole board and hands it to the host. Overlapping non-forced reads for the same account coalesce; forced or newer reads win. */
    refresh(options?: { force?: boolean }): Promise<void> {
        if (!this.#ready || this.#disposed) return Promise.resolve();
        this.#activated = true;

        const account = this.#currentAccount();
        if (
            !options?.force &&
            this.#reading &&
            !this.#readingInvalidated &&
            sameAccount(this.#readingAccount, account)
        ) {
            return this.#reading;
        }

        const read = ++this.#reads;
        this.#readingAccount = account;
        this.#readingInvalidated = false;
        const run = async () => {
            try {
                const connection = this.connection;
                const board = await this.#readBoard(options?.force);

                if (
                    read !== this.#reads ||
                    this.#disposed ||
                    this.connection?.id !== connection?.id ||
                    this.connection?.user?.id !== connection?.user?.id
                )
                    return;

                const mapped = mapBoard(board, this.target.uiProjectId);

                runInAction(() => {
                    this.host?.applyBoard(mapped);
                    this.#boardAccount = connection && { connectionId: connection.id, userId: connection.user?.id };
                    this.revision = mapped.revision;
                    this.loaded = true;
                    this.failure = '';
                });
                void this.#readSideLists();
            } catch (error) {
                if (read !== this.#reads || this.#disposed) return;

                runInAction(() => {
                    this.failure = error instanceof Error ? error.message : String(error);
                    this.#dropIfRevoked(error);
                });
            }
        };
        const reading = run().finally(() => {
            if (this.#reading === reading) {
                this.#reading = undefined;
                this.#readingAccount = undefined;
                this.#readingInvalidated = false;
            }
        });

        this.#reading = reading;

        return reading;
    }

    #sharedBoardKey(account: SourceAccount | undefined): string | undefined {
        return account ? `${account.connectionId}\0${account.userId ?? ''}\0${this.target.spaceId}` : undefined;
    }

    #invalidateSharedBoard(): void {
        const cache = sharedBoardCache.get(this.backends);
        if (!cache) return;
        const current = this.#sharedBoardKey(this.#currentAccount());
        const board = this.#sharedBoardKey(this.#boardAccount);
        if (current) cache.delete(current);
        if (board) cache.delete(board);
    }

    async #readBoard(force = false): Promise<BackendTaskBoard> {
        if (this.#disposed) throw new BackendRequestError('Space unavailable', 0);
        const reason = this.unreachable;
        const connection = this.connection;

        if (reason !== undefined || !connection)
            throw new BackendRequestError(reason ?? m.desktop_connections_backend_unavailable(), 0);

        const key = `${connection.id}\0${connection.user?.id ?? ''}\0${this.target.spaceId}`;
        const cache = sharedBoardsOf(this.backends);
        if (force) {
            cache.delete(key);
        } else if (!this.loaded) {
            const existing = cache.get(key);
            if (existing?.board && Date.now() < existing.expiresAt) return existing.board;
            if (existing?.inFlight) return await existing.inFlight;
        }

        const entry: SharedBoardEntry = { expiresAt: 0 };
        const promise = this.backends
            .request<BackendTaskBoard>(
                connection.id,
                'GET',
                `/v1/spaces/${encodeURIComponent(this.target.spaceId)}/tasks`
            )
            .then(
                board => {
                    if (cache.get(key) === entry) {
                        entry.inFlight = undefined;
                        entry.board = board;
                        entry.expiresAt = Date.now() + SHARED_BOARD_TTL_MS;
                    }
                    return board;
                },
                error => {
                    if (cache.get(key) === entry) cache.delete(key);
                    throw error;
                }
            );
        entry.inFlight = promise;
        cache.set(key, entry);
        return await promise;
    }

    /** The folders (names for references) and the people who may be assigned; a failure leaves them as they were. */
    async #readSideLists(): Promise<void> {
        const read = ++this.#sideReads;
        const connection = this.connection;
        const [folders, assignees, machines] = await Promise.allSettled([
            this.#request<BackendFolder[]>('GET', '/folders'),
            this.#request<TaskAssignee[]>('GET', '/assignees'),
            connection
                ? this.backends.request<BackendMachineView[]>(connection.id, 'GET', '/v1/machines')
                : Promise.reject(new Error('No connection')),
        ]);

        if (
            this.#disposed ||
            read !== this.#sideReads ||
            this.connection?.id !== connection?.id ||
            this.connection?.user?.id !== connection?.user?.id
        )
            return;
        runInAction(() => {
            if (assignees.status === 'rejected') {
                this.#dropIfRevoked(assignees.reason);
                if (read !== this.#sideReads) return;
            }

            if (folders.status === 'fulfilled') {
                this.folderNames.clear();
                this.folders.clear();
                folders.value.forEach(folder => {
                    this.folderNames.set(folder.id, folder.name);
                    this.folders.set(folder.id, folder);
                });
            }

            if (assignees.status === 'fulfilled') this.assignees = assignees.value;

            if (machines.status === 'fulfilled')
                machines.value.forEach(machine => this.machineNames.set(machine.id, machine.name));

            if (folders.status === 'fulfilled' || assignees.status === 'fulfilled' || machines.status === 'fulfilled') {
                this.#lastSideReadAt = Date.now();
            }
        });
    }

    /** Asks the Space's revision and reads the board again when it moved, or when the last read failed (a board that is back clears the failure). */
    async poll(): Promise<void> {
        if (this.#disposed || this.unreachable !== undefined || this.#reading) return;

        try {
            const { revision } = await this.#request<{ revision: number }>('GET', '/revision');

            if (this.#disposed) return;

            if (revision !== this.revision || this.failure !== '') {
                await this.refresh({ force: true });
            } else if (this.#lastSideReadAt === undefined || Date.now() - this.#lastSideReadAt >= SIDE_LIST_TTL_MS) {
                await this.#readSideLists();
            }
        } catch (error) {
            if (this.#disposed) return;

            runInAction(() => {
                this.failure = error instanceof Error ? error.message : String(error);
                this.#dropIfRevoked(error);
            });
        }
    }

    /**
     * The backend refused the Space itself (access revoked, or the Space is gone): what was shown is no longer this person's to see, so
     * the board, assignees and names are dropped instead of kept as after an outage.
     */
    #dropIfRevoked(error: unknown): void {
        if (
            !(error instanceof BackendRequestError) ||
            (error.status !== 401 && error.status !== 403 && error.status !== 404)
        )
            return;

        this.#invalidateSharedBoard();

        this.failure = error.message;
        this.#clearPendingStatuses();
        this.host?.applyBoard({ revision: -1, statuses: [], labels: [], tasks: [], extras: new Map() });
        ++this.#reads;
        ++this.#sideReads;
        this.#lastSideReadAt = undefined;
        this.revision = -1;
        this.loaded = false;
        this.assignees = [];
        this.folderNames.clear();
        this.folders.clear();
        this.machineNames.clear();
        this.commentAuthors.clear();
        this.eventActors.clear();
        this.events.clear();
    }

    /**
     * Follows the revision while someone looks: every `POLL_INTERVAL_MS`, only while the window is visible. Returns the function that stops it; the
     * polling runs while at least one watcher is left.
     */
    watch(): () => void {
        let stopped = false;

        if (this.#disposed) return () => undefined;

        this.#watchers++;

        if (this.#watchers === 1) {
            if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.#onVisibility);
            this.#schedule();
        }

        return () => {
            if (stopped) return;

            stopped = true;

            // A source disposed meanwhile has stopped already: its count must not go below zero, or a poll that ends late would start the timer again.
            if (this.#watchers > 0 && --this.#watchers === 0) this.#stopPolling();
        };
    }

    #onVisibility = (): void => {
        clearTimeout(this.#timer);

        if (document.visibilityState === 'visible') {
            void this.poll();
            this.#schedule();
        }
    };

    #schedule(): void {
        clearTimeout(this.#timer);

        if (
            this.#disposed ||
            this.#watchers <= 0 ||
            (typeof document !== 'undefined' && document.visibilityState !== 'visible')
        )
            return;

        this.#timer = setTimeout(() => {
            void this.poll().finally(() => this.#schedule());
        }, POLL_INTERVAL_MS);
    }

    #stopPolling(): void {
        clearTimeout(this.#timer);
        this.#timer = undefined;
        this.#watchers = 0;
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.#onVisibility);
    }

    /** The task a key or an id names, read from the backend. `undefined` when the Space has no such task. */
    async task(idOrKey: string): Promise<Task | undefined> {
        try {
            const detail = await this.#request<BackendTaskDetail>('GET', `/tasks/${encodeURIComponent(idOrKey)}`);

            return mapTask(detail.task, this.target.uiProjectId);
        } catch (error) {
            if (error instanceof BackendRequestError && error.status === 404) return undefined;

            throw error;
        }
    }

    /** The comments (and durable timeline events) of a task, oldest first. */
    async comments(taskId: string): Promise<{ comments: TaskComment[]; events: TaskEvent[]; total: number }> {
        const detail = await this.#request<BackendTaskDetail>('GET', `/tasks/${encodeURIComponent(taskId)}`);
        const comments = detail.comments.map(mapComment);
        const rawEvents = detail.events ?? [];
        const events = rawEvents.map(mapEvent);

        runInAction(() => {
            detail.comments.forEach(comment => this.commentAuthors.set(comment.id, comment.author));
            this.events.set(taskId, rawEvents);
            rawEvents.forEach(event => this.eventActors.set(event.id, event.actor));
        });

        return { comments, events, total: comments.length };
    }

    /** Mapped durable events already read for a task, oldest first. */
    taskEvents(taskId: string): TaskEvent[] {
        return (this.events.get(taskId) ?? []).map(mapEvent);
    }

    /** The attachments of a task, oldest first. */
    async attachments(taskId: string): Promise<TaskAttachment[]> {
        const detail = await this.#request<BackendTaskDetail>('GET', `/tasks/${encodeURIComponent(taskId)}`);
        return (detail.attachments ?? []).map(mapAttachment);
    }

    async uploadAttachment(taskId: string, file: File): Promise<TaskAttachment> {
        const reason = this.unreachable;
        const connection = this.connection;
        if (reason !== undefined || !connection)
            throw new BackendRequestError(reason ?? m.desktop_connections_backend_unavailable(), 0);
        const bytes = await file.arrayBuffer();
        const query = new URLSearchParams({ name: file.name });
        const created = await this.backends.uploadBinary<BackendTaskAttachment>(
            connection.id,
            'POST',
            `/v1/spaces/${encodeURIComponent(this.target.spaceId)}/tasks/${encodeURIComponent(taskId)}/attachments?${query}`,
            { bytes, mediaType: file.type || 'application/octet-stream' }
        );
        this.host?.bumpComments(taskId);
        return mapAttachment(created);
    }

    async readAttachment(taskId: string, attachmentId: string): Promise<Blob> {
        const reason = this.unreachable;
        const connection = this.connection;
        if (reason !== undefined || !connection)
            throw new BackendRequestError(reason ?? m.desktop_connections_backend_unavailable(), 0);
        const { mediaType, bytes } = await this.backends.readBinary(
            connection.id,
            `/v1/spaces/${encodeURIComponent(this.target.spaceId)}/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attachmentId)}`
        );
        return new Blob([bytes], { type: mediaType });
    }

    /** Whether the member this computer acts as wrote the comment: only then it has Edit and Delete here. */
    isOwnComment(commentId: string): boolean {
        const author = this.commentAuthors.get(commentId);
        const me = this.connection?.user?.id;

        return author?.kind === 'user' && me !== undefined && author.userId === me;
    }

    /** Who a backend actor is, in words: `You` only for the connection's own member, the member's name, or the agent with its machine. */
    actorLabel(actor: BackendActor | undefined): string {
        if (!actor) return 'Member';

        if (actor.kind === 'agent') {
            const machine = this.machineNames.get(actor.machineId);

            return machine ? m.desktop_connections_agent_on_v0({ v0: machine }) : 'Agent';
        }

        if (actor.userId === this.connection?.user?.id) return 'You';

        return this.assignees.find(user => user.id === actor.userId)?.name ?? 'Member';
    }

    /** Who wrote the comment, in words: `You` only for the connection's own member, the member's name, or the agent with its machine. */
    authorLabel(commentId: string): string {
        return this.actorLabel(this.commentAuthors.get(commentId));
    }

    /** The raw backend actor who wrote a comment, when loaded. */
    commentActor(commentId: string): BackendActor | undefined {
        return this.commentAuthors.get(commentId);
    }

    /** The raw backend actor who produced a timeline event, when loaded. */
    eventActor(eventId: string): BackendActor | undefined {
        return this.eventActors.get(eventId);
    }

    /** A page of the Space's archive, latest batch first. The backend counts no total: `total` is what was loaded with this page. */
    async archivePage(page: { limit: number; cursor?: string }): Promise<{ tasks: Task[]; nextCursor?: string }> {
        const query = new URLSearchParams({ limit: String(page.limit), ...(page.cursor && { after: page.cursor }) });
        const answer = await this.#request<{ tasks: BackendTask[]; nextCursor: string | null }>(
            'GET',
            `/archive?${query}`
        );

        return {
            tasks: answer.tasks.map(task => mapTask(task, this.target.uiProjectId)),
            ...(answer.nextCursor !== null && { nextCursor: answer.nextCursor }),
        };
    }

    /** The tasks linked to a chat of the Space, archived ones included. */
    async chatTasks(chatId: string): Promise<Task[]> {
        const tasks = await this.#request<BackendTask[]>('GET', `/chats/${encodeURIComponent(chatId)}/tasks`);

        return tasks.map(task => mapTask(task, this.target.uiProjectId));
    }

    /** The chats working on a task, as the backend lets this member see them: another member's private chat comes without its title. */
    taskChats(taskId: string): Promise<BackendTaskChatActivity[]> {
        return this.#request<BackendTaskChatActivity[]>('GET', `/tasks/${encodeURIComponent(taskId)}/chats`);
    }

    /** A member's name: `You` for the member this computer acts as, or the name the Space lists. */
    memberName(userId: string): string {
        if (userId === this.connection?.user?.id) return 'You';

        return this.assignees.find(user => user.id === userId)?.name ?? 'Member';
    }

    #labelNames(labelIds: readonly string[] | undefined): string[] | undefined {
        if (!labelIds || !this.host) return undefined;

        const labels = this.host.labels;

        return labelIds.flatMap(id => labels.find(label => label.id === id)?.name ?? []);
    }

    #fieldsOf(input: Extract<CommandInput, { type: 'task.create' | 'task.update' }>): BackendTaskInput {
        const body: BackendTaskInput = {};

        if (input.description !== undefined) body.description = input.description;

        if (input.statusId !== undefined) body.status = input.statusId;

        if (input.dependsOn !== undefined) body.dependsOn = input.dependsOn;

        if (input.references !== undefined) body.references = input.references;

        if (input.labelIds !== undefined) body.labels = this.#labelNames(input.labelIds) ?? [];

        if (input.parentId !== undefined) body.parent = input.parentId;

        if (input.title !== undefined) body.title = input.title;

        if (input.assigneeUserId !== undefined) body.assigneeUserId = input.assigneeUserId;

        return body;
    }

    /** `ownConflict`: a 409 says what the backend says (a claim holds the task), not that the task moved on. */
    async #write(requestId: string, run: () => Promise<CommandResult>, ownConflict = false): Promise<CommandResult> {
        const reason =
            this.unavailable ??
            (this.target.connectionId && !this.loaded ? m.desktop_connections_tasks_unavailable() : undefined);

        if (reason !== undefined) return refusal(requestId, 'unavailable', reason);

        try {
            return await run();
        } catch (error) {
            if (error instanceof BackendRequestError) {
                if (error.status === 409) {
                    void this.refresh({ force: true });

                    return refusal(
                        requestId,
                        'conflict',
                        ownConflict && error.message ? error.message : CHANGED_MEANWHILE
                    );
                }

                return refusal(requestId, CODES[error.status] ?? 'internal', error.message);
            }

            return refusal(requestId, 'internal', error instanceof Error ? error.message : String(error));
        }
    }

    #accept(task: BackendTask): Task {
        const mapped = mapTask(task, this.target.uiProjectId);

        this.host?.upsertBackendTask(mapped, extrasOf(task));
        this.#supersedeReads();

        return mapped;
    }

    /** Shows the requested status over the last confirmed board while the agent waits for its write. */
    pendingStatus(task: Pick<Task, 'id' | 'key'>, statuses: readonly TaskStatus[]): TaskStatus | undefined {
        const pending = [...this.#pendingStatuses.values()]
            .reverse()
            .find(({ taskRef, taskKey }) => taskRef === task.id || taskKey === task.key.toUpperCase());
        if (!pending) return undefined;
        const wanted = pending.status.trim().toLowerCase();
        return (
            statuses.find(status => status.id === pending.status) ??
            statuses.find(status => status.name.toLowerCase() === wanted) ??
            statuses.find(status => status.category === wanted)
        );
    }

    applyAgentTaskUpdate({ backendId, spaceId, operationId, update }: AgentTaskUpdate): void {
        if (this.#disposed || backendId !== this.target.backendId || spaceId !== this.target.spaceId) return;

        const previous = this.#pendingStatuses.get(operationId);
        if (previous) clearTimeout(previous.timer);
        this.#pendingStatuses.delete(operationId);
        if (this.unreachable !== undefined) return;

        if (update.phase === 'pending') {
            const timer = setTimeout(() => {
                runInAction(() => this.#pendingStatuses.delete(operationId));
                if (this.#activated) void this.refresh({ force: true });
            }, TASK_UPDATE_TIMEOUT_MS);
            const taskRef = update.taskRef.trim();
            const taskKey = taskRef.replace(/-0+(?=\d+$)/, '-').toUpperCase();
            this.#pendingStatuses.set(operationId, { taskRef, taskKey, status: update.status, timer });
        } else if (update.phase === 'committed') {
            const held = this.host?.backendExtras.get(update.task.id);
            const connection = this.connection;
            if (
                !held ||
                !this.loaded ||
                this.#boardAccount?.connectionId !== connection?.id ||
                this.#boardAccount?.userId !== connection?.user?.id
            ) {
                // Let the current account read missing tasks through the board API. Delayed events may predate a deletion.
                if (this.#activated) void this.refresh({ force: true });
            } else if (held.revision < update.task.revision) {
                this.#accept(update.task);
            }
        } else {
            // A timed-out response can follow a committed write. Read the board again to settle it.
            if (this.#activated) void this.refresh({ force: true });
        }
    }

    #clearPendingStatuses(): void {
        for (const pending of this.#pendingStatuses.values()) clearTimeout(pending.timer);
        this.#pendingStatuses.clear();
    }

    /** A board read that began before a write answered may bring the board without it: that read is dropped and the board is read again. */
    #supersedeReads(): void {
        this.#readingInvalidated = true;
        this.#invalidateSharedBoard();
        if (this.#reading) void this.refresh({ force: true });
    }

    #applyArchivedBatch(
        archivedIds: readonly string[],
        canceledIds: readonly string[],
        archivedAt: number,
        knownTasks: readonly BackendTask[] = []
    ): void {
        const knownById = new Map(knownTasks.map(task => [task.id, task]));
        const canceledSet = new Set(canceledIds);

        runInAction(() => {
            for (const id of archivedIds) {
                const known = knownById.get(id);
                if (known) {
                    this.host?.upsertBackendTask(mapTask(known, this.target.uiProjectId), extrasOf(known));
                    continue;
                }
                const existing = this.host?.tasks.get(id);
                const extras = this.host?.backendExtras.get(id);
                if (existing && !canceledSet.has(id) && archivedAt > 0) {
                    this.host?.upsertBackendTask(
                        { ...existing, archivedAt },
                        {
                            revision: (extras?.revision ?? 0) + 1,
                            assigneeUserId: extras?.assigneeUserId ?? null,
                            claim: null,
                            ...(extras?.createdBy && { createdBy: extras.createdBy }),
                        }
                    );
                } else {
                    this.host?.removeBackendTask(id);
                }
            }
        });
    }

    /**
     * Archives many tasks in one atomic `POST /tasks/archive` batch per chunk, falling back gracefully to individual `/tasks/:id/archive`
     * calls on older backends (404/405) without triggering mid-batch board refreshes.
     */
    async archiveBatch(taskIds: readonly string[], options?: { cancel?: boolean }): Promise<ArchiveBatchResult> {
        const uniqueIds = [...new Set(taskIds)];
        if (uniqueIds.length === 0) return { ok: true, archived: [], canceled: [], archivedAt: 0 };

        const reason =
            this.unavailable ??
            (this.target.connectionId && !this.loaded ? m.desktop_connections_tasks_unavailable() : undefined);
        if (reason !== undefined) {
            return {
                ok: false,
                archived: [],
                canceled: [],
                archivedAt: 0,
                error: reason,
                failedCount: uniqueIds.length,
            };
        }

        const cancel = options?.cancel === true;
        const archived: string[] = [];
        const archivedSet = new Set<string>();
        const canceled: string[] = [];
        let archivedAt = 0;

        for (let offset = 0; offset < uniqueIds.length; offset += ARCHIVE_BATCH_CHUNK_SIZE) {
            const chunk = uniqueIds.slice(offset, offset + ARCHIVE_BATCH_CHUNK_SIZE);
            try {
                const reply = await this.#request<{ archived: string[]; canceled: string[]; archivedAt: number }>(
                    'POST',
                    '/tasks/archive',
                    { taskIds: chunk, ...(cancel && { cancel: true }) }
                );
                for (const id of reply.archived) {
                    if (archivedSet.has(id)) continue;
                    archivedSet.add(id);
                    archived.push(id);
                }
                canceled.push(...reply.canceled);
                if (reply.archivedAt > archivedAt) archivedAt = reply.archivedAt;
                this.#applyArchivedBatch(reply.archived, reply.canceled, reply.archivedAt);
            } catch (error) {
                if (isMissingBatchArchiveRoute(error)) {
                    let failedCount = 0;
                    let firstError: string | undefined;
                    let hadConflict = false;

                    for (const taskId of uniqueIds.slice(offset)) {
                        if (archivedSet.has(taskId)) continue;
                        try {
                            const reply = await this.#request<{
                                task: BackendTask;
                                archived: string[];
                                canceled: string[];
                            }>('POST', `/tasks/${encodeURIComponent(taskId)}/archive`, cancel ? { cancel: true } : {});
                            for (const id of reply.archived) {
                                if (archivedSet.has(id)) continue;
                                archivedSet.add(id);
                                archived.push(id);
                            }
                            canceled.push(...reply.canceled);
                            const replyArchivedAt = reply.task.archivedAt ?? 0;
                            if (replyArchivedAt > archivedAt) archivedAt = replyArchivedAt;
                            this.#applyArchivedBatch(reply.archived, reply.canceled, replyArchivedAt, [reply.task]);
                        } catch (itemError) {
                            failedCount++;
                            if (itemError instanceof BackendRequestError) {
                                if (itemError.status === 409) hadConflict = true;
                                firstError ??=
                                    itemError.status === 409
                                        ? itemError.message || CHANGED_MEANWHILE
                                        : itemError.message;
                            } else {
                                firstError ??= itemError instanceof Error ? itemError.message : String(itemError);
                            }
                        }
                    }

                    if (archived.length > 0) this.#supersedeReads();
                    if (hadConflict) void this.refresh({ force: true });

                    return {
                        ok: failedCount === 0,
                        archived,
                        canceled,
                        archivedAt,
                        ...(firstError !== undefined && { error: firstError, failedCount }),
                    };
                }

                if (archived.length > 0) this.#supersedeReads();
                if (error instanceof BackendRequestError && error.status === 409) void this.refresh({ force: true });
                const message =
                    error instanceof BackendRequestError
                        ? error.status === 409
                            ? error.message || CHANGED_MEANWHILE
                            : error.message
                        : error instanceof Error
                          ? error.message
                          : String(error);

                return {
                    ok: false,
                    archived,
                    canceled,
                    archivedAt,
                    error: message,
                    failedCount: uniqueIds.length - offset,
                };
            }
        }

        if (archived.length > 0) this.#supersedeReads();

        return { ok: true, archived, canceled, archivedAt };
    }

    /** Sends one command of the task board to the backend. Never touches the local daemon; a command the backend has no route for is refused. */
    async command(input: CommandInput): Promise<CommandResult> {
        const requestId = input.requestId ?? crypto.randomUUID();

        switch (input.type) {
            case 'task.create': {
                const body = this.#fieldsOf(input);

                return this.#write(requestId, async () => {
                    const task = await this.#request<BackendTask>('POST', '/tasks', body);
                    const mapped = this.#accept(task);

                    if (body.labels?.length) void this.refresh({ force: true });

                    return { ok: true, requestId, data: { task: mapped } };
                });
            }
            case 'task.update': {
                const body: BackendTaskInput & { expectedRevision?: number } = this.#fieldsOf(input);
                const revision = this.host?.backendExtras.get(input.taskId)?.revision;

                if (revision !== undefined) body.expectedRevision = revision;

                return this.#write(requestId, async () => {
                    const task = await this.#request<BackendTask>(
                        'PATCH',
                        `/tasks/${encodeURIComponent(input.taskId)}`,
                        body
                    );
                    const mapped = this.#accept(task);

                    if (body.labels) void this.refresh({ force: true });

                    return { ok: true, requestId, data: { task: mapped } };
                });
            }
            case 'task.comment.add':
                return this.#write(requestId, async () => {
                    const comment = await this.#request<BackendTaskComment>(
                        'POST',
                        `/tasks/${encodeURIComponent(input.taskId)}/comments`,
                        { body: input.body }
                    );

                    this.host?.bumpComments(input.taskId);

                    return { ok: true, requestId, data: { comment: mapComment(comment) } };
                });
            case 'task.archive':
                return this.#write(
                    requestId,
                    async () => {
                        const reply = await this.#request<{
                            task: BackendTask;
                            archived: string[];
                            canceled: string[];
                        }>(
                            'POST',
                            `/tasks/${encodeURIComponent(input.taskId)}/archive`,
                            input.cancel ? { cancel: true } : {}
                        );

                        runInAction(() => {
                            this.#accept(reply.task);
                            for (const id of reply.archived) {
                                if (id !== reply.task.id) this.host?.removeBackendTask(id);
                            }
                        });

                        return { ok: true, requestId, data: reply };
                    },
                    true
                );
            case 'task.unarchive':
                return this.#write(
                    requestId,
                    async () => {
                        const reply = await this.#request<{ task: BackendTask; restored: string[] }>(
                            'POST',
                            `/tasks/${encodeURIComponent(input.taskId)}/unarchive`
                        );

                        this.#accept(reply.task);
                        if (reply.restored.length > 1) void this.refresh({ force: true });

                        return { ok: true, requestId, data: reply };
                    },
                    true
                );
            case 'task.delete':
                return this.#write(
                    requestId,
                    async () => {
                        const { taskId } = await this.#request<{ taskId: string }>(
                            'DELETE',
                            `/tasks/${encodeURIComponent(input.taskId)}`
                        );

                        this.host?.removeBackendTask(taskId);
                        void this.refresh({ force: true });

                        return { ok: true, requestId, data: { taskId } };
                    },
                    true
                );
            case 'task.comment.edit':
                return this.#write(requestId, async () => {
                    const comment = await this.#request<BackendTaskComment>(
                        'PATCH',
                        `/tasks/${encodeURIComponent(input.taskId)}/comments/${encodeURIComponent(input.commentId)}`,
                        { body: input.body }
                    );

                    this.host?.bumpComments(input.taskId);

                    return { ok: true, requestId, data: { comment: mapComment(comment) } };
                });
            case 'task.comment.delete':
                return this.#write(requestId, async () => {
                    await this.#request<{ commentId: string }>(
                        'DELETE',
                        `/tasks/${encodeURIComponent(input.taskId)}/comments/${encodeURIComponent(input.commentId)}`
                    );

                    this.host?.bumpComments(input.taskId);

                    return { ok: true, requestId, data: { taskId: input.taskId, commentId: input.commentId } };
                });
            case 'task.label.create':
                return this.#write(requestId, async () => {
                    const label = await this.#request<BackendTaskLabel>('POST', '/labels', {
                        name: input.name,
                        ...(input.color !== undefined && { color: input.color }),
                    });
                    const mapped = { ...label, projectId: this.target.uiProjectId };

                    this.host?.upsertBackendLabel(mapped);
                    this.#supersedeReads();

                    return { ok: true, requestId, data: { label: mapped } };
                });
            case 'task.label.update':
                return this.#write(requestId, async () => {
                    const label = await this.#request<BackendTaskLabel>(
                        'PATCH',
                        `/labels/${encodeURIComponent(input.labelId)}`,
                        {
                            ...(input.name !== undefined && { name: input.name }),
                            ...(input.color !== undefined && { color: input.color }),
                        }
                    );
                    const mapped = { ...label, projectId: this.target.uiProjectId };

                    this.host?.upsertBackendLabel(mapped);
                    this.#supersedeReads();

                    return { ok: true, requestId, data: { label: mapped } };
                });
            case 'task.label.delete':
                return this.#write(requestId, async () => {
                    const { labelId } = await this.#request<{ labelId: string }>(
                        'DELETE',
                        `/labels/${encodeURIComponent(input.labelId)}`
                    );

                    this.host?.removeBackendLabel(labelId);
                    void this.refresh({ force: true });

                    return { ok: true, requestId, data: { labelId } };
                });
            case 'task.attachment.add':
                return this.#write(requestId, async () => {
                    const attachment = await this.#request<BackendTaskAttachment>(
                        'POST',
                        `/tasks/${encodeURIComponent(input.taskId)}/attachments/${encodeURIComponent(input.attachmentId)}/attach`
                    );
                    this.host?.bumpComments(input.taskId);
                    return { ok: true, requestId, data: { attachment: mapAttachment(attachment) } };
                });
            case 'task.attachment.remove':
                return this.#write(requestId, async () => {
                    await this.#request<{ attachmentId: string }>(
                        'DELETE',
                        `/tasks/${encodeURIComponent(input.taskId)}/attachments/${encodeURIComponent(input.attachmentId)}`
                    );
                    this.host?.bumpComments(input.taskId);
                    return { ok: true, requestId, data: { taskId: input.taskId, attachmentId: input.attachmentId } };
                });
            case 'task.start':
                return refusal(requestId, 'unavailable', unsupportedMessage('start'));
            default:
                if (input.type.startsWith('task.location.'))
                    return refusal(requestId, 'unavailable', unsupportedMessage('location'));

                return refusal(
                    requestId,
                    'unavailable',
                    m.desktop_connections_this_is_not_available_in_a_shared_space_yet()
                );
        }
    }
}
