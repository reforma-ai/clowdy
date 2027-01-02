import * as m from '@clowdy/i18n/messages';
import { ASSIGNEES_WITH_ROLES, assigneeKey, assigneesOf, TASK_LABEL_COLORS } from '@clowdy/protocol';
import { makeAutoObservable, observable, observableRef, reaction, runInAction } from 'mobx';

import { CLOUD_BACKEND_NAME } from '../../bridge/backends';
import { accountKey, type BackendAccount } from './backendCache';
import {
    type BackendOutbox,
    boardPart,
    isProvisionalId,
    isTransientFailure,
    newProvisionalId,
    type OutboxOp,
    outboxOf,
    resolveId,
    resolveIds,
} from './backendOutbox';
import { accountOf, BackendRequestError, type Backends } from './backendsStore';
import { connectionName, isConnected } from './backendsView';
import { type MappedBoard, mapAttachment, mapBoard, mapComment, mapEvent, mapTask } from './taskMapping';
import {
    type AssigneeChange,
    projectBoard,
    projectComments,
    settleBoard,
    settledEffects,
    type TaskEffect,
    withDescendants,
} from './taskProjection';

import type {
    BackendActor,
    BackendFolder,
    BackendMachineView,
    BackendProfileAvatar,
    BackendTask,
    BackendTaskAttachment,
    BackendTaskBoard,
    BackendTaskChatActivity,
    BackendTaskDetail,
    BackendTaskEvent,
    BackendTaskInput,
    BackendTaskLabel,
    CommandResult,
    ErrorCode,
    EventData,
    Task,
    TaskAssignee,
    TaskAssigneeRef,
    TaskAttachment,
    TaskComment,
    TaskEvent,
    TaskLabel,
    TaskStatus,
} from '@clowdy/protocol';
import type { CommandInput } from '../../daemon/transport';

const assigneeRef = ({ kind, id }: TaskAssigneeRef): TaskAssigneeRef => ({ kind, id });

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

/** A server older than AI roles on tasks lists people, without saying that they are. */
type ListedAssignee = Omit<TaskAssignee, 'kind'> & Partial<Pick<TaskAssignee, 'kind'>>;

/** The folders, people and machines that go with a board, as they are saved. */
interface SavedSideLists {
    folders: BackendFolder[];
    assignees: ListedAssignee[];
    machines: [id: string, name: string][];
}

/** The details kept for reading without the backend: the tasks opened last. */
const MAX_DETAILS = 100;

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
    readonly archivedKnown: Map<string, Task>;
    applyBoard: (board: MappedBoard, options?: { isRead?: boolean }) => void;
    rememberArchived: (tasks: readonly Task[]) => void;
    removeBackendTask: (taskId: string) => void;
    bumpComments: (taskId: string) => void;
}

const sidePart = (spaceId: string): string => `space:${spaceId}:sides`;
const detailsPart = (spaceId: string): string => `space:${spaceId}:details`;

/** The commands that show at once and go through the outbox. */
const OUTBOX_COMMANDS: ReadonlySet<string> = new Set([
    'task.create',
    'task.update',
    'task.archive',
    'task.unarchive',
    'task.delete',
    'task.comment.add',
    'task.comment.edit',
    'task.comment.delete',
    'task.label.create',
    'task.label.update',
    'task.label.delete',
] satisfies CommandInput['type'][]);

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

function refusal(requestId: string, code: ErrorCode, message: string): CommandResult {
    return { ok: false, requestId, error: { code, message } };
}

/**
 * The tasks of one Space on its collaboration backend: reads the board, follows its revision while someone looks, and turns the window's task
 * commands into backend writes. The board shows without the backend too, from what was read last (`BackendCache`), and a change of the person shows at once and goes to the
 * backend through the account's `BackendOutbox`: the board is always the last read one with the waiting changes on it. Reaches the backend only through `Backends.request`, with the credential of the connection that answers for
 * the backend. Needs no local project.
 */
export class BackendTaskSource {
    host: TaskHost | undefined;
    /** The last board read failed: the board shows what it had. */
    failure = '';
    /** `failure` is of a backend that is away or busy, not of one that refuses. */
    isFailureTransient = false;
    /** A board is in: read from the backend, or saved by an earlier window. */
    loaded = false;
    /** The board was read from the backend by this window. */
    isLive = false;
    /** The saved board is being read. */
    isHydrating = false;
    /** The waiting changes of the account the Space is read as. */
    outbox: BackendOutbox | undefined;
    /** The details of the tasks read so far, by task id, without the changes that wait. */
    readonly details = observable.map<string, BackendTaskDetail>({}, { deep: false });
    revision = -1;
    assignees: TaskAssignee[] = [];
    /** Off for a server that knows one person for a task, and not a list. */
    hasAssigneeList = true;
    /** The pictures of the people who write here, by their ID. */
    avatars = new Map<string, BackendProfileAvatar>();
    #askedAvatars = new Set<string>();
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
    /** The board as the backend gave it, with the answers to this window's changes and without the ones that wait. */
    #base: BackendTaskBoard | undefined;
    /** Archived tasks as the backend has them: a restored one shows from here before the backend answers. */
    readonly #archivedTasks = new Map<string, BackendTask>();
    #hydration: { key: string; done: Promise<boolean> } | undefined;
    #stopOutbox: (() => void) | undefined;
    #accountKey: string | undefined;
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
        makeAutoObservable<BackendTaskSource, 'backends'>(this, {
            host: false,
            target: false,
            backends: false,
            outbox: observableRef,
        });
    }

    supports(capability: TaskCapability): boolean {
        return SUPPORTED.has(capability);
    }

    get folderCatalog(): BackendFolder[] {
        return [...this.folders.values()];
    }

    /** Why the capability is off, or `undefined` when it is on. */
    whyNot(capability: TaskCapability): string | undefined {
        if (!this.supports(capability)) return unsupportedMessage(capability);

        return capability === 'assignee' && !this.hasAssigneeList ? m.desktop_task_assignees_old_server() : undefined;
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

    /** Why the tasks cannot be shown now. A backend that is only away does not take away the board that is in: changes to it wait (`offline`). */
    get unavailable(): string | undefined {
        if (this.isHydrating && this.authIssue === undefined) return undefined;

        return this.loaded && this.authIssue === undefined ? undefined : this.#problem;
    }

    /** Why the board may be out of date and changes wait, while it is shown all the same; `undefined` while the backend answers. */
    get offline(): string | undefined {
        return this.loaded && this.authIssue === undefined ? this.#problem : undefined;
    }

    get #problem(): string | undefined {
        return this.unreachable ?? (this.failure === '' ? undefined : this.failure);
    }

    /** Asks a backend that is away again now, and sends what waits. */
    async reconnect(): Promise<void> {
        const { connection } = this;

        if (connection && !isConnected(connection))
            await this.backends.bridge?.retry(connection.id).catch(() => undefined);

        this.outbox?.flush();
        await this.refresh({ force: true });
    }

    /** How many changes of the Space wait for the backend. */
    get waitingChanges(): number {
        return this.outbox?.opsOf(this.target.spaceId).length ?? 0;
    }

    /** Takes its place and reads the board (unless deferred); follows the connection, so a backend that comes back is read again. */
    attach(host: TaskHost, options?: AttachTaskSourceOptions): void {
        this.host = host;
        this.#ready = true;
        this.#activated = !options?.deferInitialRefresh;
        this.#stopReaction?.();
        const stopAccount = reaction(
            () => {
                const account = accountOf(this.connection);

                return account && accountKey(account);
            },
            () => this.#followAccount()
        );
        const stopReachable = reaction(
            () => this.unreachable === undefined,
            reachable => {
                if (reachable && this.#activated) void this.refresh({ force: true });
            }
        );
        this.#stopReaction = () => {
            stopAccount();
            stopReachable();
        };
        // Not left to the reaction: it waits for the end of the action a source is attached in.
        this.#followAccount();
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
        this.#stopOutbox?.();
        this.#stopOutbox = undefined;
        this.outbox = undefined;
        this.#stopPolling();
        this.#clearPendingStatuses();
        this.host = undefined;
        this.#base = undefined;
        this.details.clear();
        this.loaded = false;
        this.isLive = false;
        this.isHydrating = false;
        this.isFailureTransient = false;
        this.failure = m.desktop_connections_space_unavailable();
        this.assignees = [];
        this.folderNames.clear();
        this.folders.clear();
        this.machineNames.clear();
        this.commentAuthors.clear();
        this.eventActors.clear();
        this.events.clear();
    }

    /** Takes the outbox of the account the Space is read as now. The board of another account goes with it. */
    #followAccount(): void {
        const account = accountOf(this.connection);

        // The account is not known while the person signs in again: what was shown is judged when it is.
        if (!account || this.#disposed) return;

        const key = accountKey(account);

        if (key === this.#accountKey) return;

        if (this.#accountKey !== undefined && this.#base) this.#forgetBoard();

        this.#accountKey = key;
        this.#stopOutbox?.();
        this.outbox = outboxOf(this.backends, account);
        this.#stopOutbox = this.outbox.subscribe(this.target.spaceId, {
            changed: () => this.#project(),
            committed: (op, reply) => this.#committed(op, reply),
            failed: ({ op }) => {
                if (op.effect.type.startsWith('comment.') && op.taskId) this.host?.bumpComments(op.taskId);
                // What the person sees now is settled by the backend's own answer.
                if (this.#activated) void this.refresh({ force: true });
            },
            boardRead: board => this.#take(board, this.connection),
        });
    }

    get #account(): BackendAccount | undefined {
        return this.outbox?.account;
    }

    /** Shows the saved board until the backend answers. Resolves to whether one was there. */
    #hydrate(): Promise<boolean> {
        const account = this.#account;

        if (!account || this.#base) return Promise.resolve(false);

        const key = accountKey(account);

        if (this.#hydration?.key === key) return this.#hydration.done;

        const { cache } = this.backends;
        const { spaceId } = this.target;

        this.isHydrating = true;

        const done = Promise.all([
            cache.read<BackendTaskBoard>(account, boardPart(spaceId)),
            cache.read<SavedSideLists>(account, sidePart(spaceId)),
            cache.read<BackendTaskDetail[]>(account, detailsPart(spaceId)),
        ]).then(([board, sides, details]) =>
            runInAction(() => {
                this.isHydrating = false;

                if (this.#disposed || this.#accountKey !== key) return false;

                for (const detail of details ?? [])
                    if (!this.details.has(detail.task.id)) this.#holdDetail(detail, false);

                // The backend may have answered first.
                if (!board || this.isLive || this.#base) return false;

                if (sides) {
                    this.#showFolders(sides.folders);
                    this.#showAssignees(sides.assignees);
                    this.machineNames.replace(sides.machines);
                }

                this.#base = board;
                this.revision = board.revision;
                this.loaded = true;
                this.#project(true);

                return true;
            })
        );

        this.#hydration = { key, done };

        return done;
    }

    #showFolders(folders: readonly BackendFolder[]): void {
        this.folderNames.replace(folders.map(folder => [folder.id, folder.name]));
        this.folders.replace(folders.map(folder => [folder.id, folder]));
    }

    /** Takes in a board the backend gave. */
    #take(board: BackendTaskBoard, connection: typeof this.connection): void {
        const account = this.#account;

        this.#base = board;
        this.#boardAccount = connection && { connectionId: connection.id, userId: connection.user?.id };
        this.revision = board.revision;
        this.loaded = true;
        this.isLive = true;
        this.isHydrating = false;
        this.failure = '';
        this.isFailureTransient = false;

        if (account) this.backends.cache.save(account, boardPart(this.target.spaceId), board);

        this.#project(true);
    }

    /** Shows the board that was read last with the waiting changes on it. */
    #project(isRead = false): void {
        const { host } = this;

        if (!this.#base || !host) return;

        const { uiProjectId } = this.target;
        const { board, archived, removed, marks } = projectBoard(this.#base, this.#waiting);
        const mapped = mapBoard(board, uiProjectId);

        for (const [taskId, mark] of marks) {
            const extras = mapped.extras.get(taskId);

            if (extras) mapped.extras.set(taskId, { ...extras, pending: mark });
        }

        host.applyBoard(mapped, { isRead });
        host.rememberArchived([...archived.values()].map(task => mapTask(task, uiProjectId)));

        for (const taskId of removed) if (host.archivedKnown.has(taskId)) host.removeBackendTask(taskId);
    }

    get #waiting(): readonly OutboxOp[] {
        return this.outbox?.opsOf(this.target.spaceId) ?? [];
    }

    /** The backend did a change: its answer goes into the board that was read last. */
    #committed(op: OutboxOp, reply: unknown): void {
        this.#settle(op.effect, reply);

        switch (op.kind) {
            case 'comment.add':
            case 'comment.edit':
            case 'comment.delete': {
                const taskId = op.taskId!;
                const detail = this.details.get(taskId);

                if (detail) {
                    const effects = settledEffects(op.effect, reply).map(effect => ({ id: op.id, effect }));

                    this.#holdDetail({ ...detail, comments: projectComments(taskId, detail.comments, effects) });
                }

                this.host?.bumpComments(taskId);
                return;
            }
        }

        const restored = (reply as { restored?: string[] }).restored?.length ?? 0;

        // The tasks beside it moved too, and the answer does not hold them.
        if (op.kind === 'task.delete' || op.kind === 'label.delete' || (op.kind === 'task.unarchive' && restored > 1)) {
            this.#invalidateSharedBoard();
            this.#readAgain();
        } else this.#supersedeReads();
    }

    #readAgain(): void {
        if (this.#activated) void this.refresh({ force: true });
    }

    #settle(effect: TaskEffect, reply: unknown): void {
        if (!this.#base) return;

        const { board, archived, removed } = settleBoard(this.#base, effect, reply);
        const account = this.#account;

        this.#base = board;

        for (const task of archived.values()) this.#archivedTasks.set(task.id, task);

        this.host?.rememberArchived([...archived.values()].map(task => mapTask(task, this.target.uiProjectId)));

        for (const taskId of removed) if (this.host?.archivedKnown.has(taskId)) this.host.removeBackendTask(taskId);

        if (account) this.backends.cache.save(account, boardPart(this.target.spaceId), board);
    }

    #holdDetail(detail: BackendTaskDetail, isSaved = true): void {
        const { id } = detail.task;

        this.details.delete(id);
        this.details.set(id, detail);

        for (const comment of detail.comments) this.commentAuthors.set(comment.id, comment.author);
        const events = detail.events ?? [];
        this.events.set(id, events);
        for (const event of events) this.eventActors.set(event.id, event.actor);
        for (const oldest of this.details.keys()) {
            if (this.details.size <= MAX_DETAILS) break;

            this.details.delete(oldest);
        }

        const account = this.#account;

        if (isSaved && account)
            this.backends.cache.save(account, detailsPart(this.target.spaceId), [...this.details.values()]);
    }

    #currentAccount(): SourceAccount | undefined {
        const connection = this.connection;
        return connection ? { connectionId: connection.id, userId: connection.user?.id } : undefined;
    }

    /** Ensures Space folders have been read from the backend at least once (or reloads when `force` is set). */
    async ensureFoldersLoaded(options?: { force?: boolean }): Promise<void> {
        if (!this.#ready || this.#disposed || (!options?.force && this.folders.size > 0)) return;
        try {
            const folders = await this.#request<BackendFolder[]>('GET', '/folders');
            if (!this.#disposed) runInAction(() => this.#showFolders(folders));
        } catch {
            // Best-effort; callers handle missing folder metadata gracefully.
        }
    }

    /** Ensures the board has loaded at least once for the current account, coalescing with any same-account in-flight read. */
    ensureLoaded(): Promise<void> {
        if (!this.#ready || this.#disposed) return Promise.resolve();
        this.#activated = true;
        this.#followAccount();

        const account = this.#currentAccount();
        if (this.#reading && !this.#readingInvalidated && sameAccount(this.#readingAccount, account)) {
            return this.#reading;
        }
        if (
            this.isLive &&
            this.failure === '' &&
            (!account || !this.#boardAccount || sameAccount(this.#boardAccount, account))
        ) {
            return Promise.resolve();
        }

        const reading = this.refresh();

        // A saved board is enough to start with, and the backend's own takes its place when it comes.
        return this.loaded
            ? reading
            : Promise.race([reading, this.#hydrate().then(found => (found ? undefined : reading))]);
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
        this.#followAccount();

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
        void this.#hydrate();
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

                runInAction(() => this.#take(board, connection));
                void this.#readSideLists();
            } catch (error) {
                // The saved board says first whether there is something to show without the backend.
                if (isTransientFailure(error)) await this.#hydration?.done;
                if (read !== this.#reads || this.#disposed) return;
                runInAction(() => this.#failed(error));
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
            this.#request<ListedAssignee[]>('GET', ASSIGNEES_WITH_ROLES),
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

            if (folders.status === 'fulfilled') this.#showFolders(folders.value);

            if (assignees.status === 'fulfilled') this.#showAssignees(assignees.value);

            if (machines.status === 'fulfilled')
                machines.value.forEach(machine => this.machineNames.set(machine.id, machine.name));

            if (folders.status === 'fulfilled' || assignees.status === 'fulfilled' || machines.status === 'fulfilled') {
                this.#lastSideReadAt = Date.now();

                const account = this.#account;

                if (account)
                    this.backends.cache.save(account, sidePart(this.target.spaceId), {
                        folders: [...this.folders.values()],
                        // As the server listed them: whether it knows a list is read back from here.
                        assignees: this.hasAssigneeList
                            ? [...this.assignees]
                            : this.assignees.map(({ id, name }) => ({ id, name })),
                        machines: [...this.machineNames],
                    } satisfies SavedSideLists);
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

            runInAction(() => this.#failed(error));
        }
    }

    #failed(error: unknown): void {
        this.failure = error instanceof Error ? error.message : String(error);
        this.isFailureTransient = isTransientFailure(error);
        this.#dropIfRevoked(error);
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

        const account = this.#account;

        if (account)
            for (const part of [boardPart, sidePart, detailsPart])
                this.backends.cache.save(account, part(this.target.spaceId), undefined);

        this.#forgetBoard();
        this.failure = error.message;
    }

    #forgetBoard(): void {
        this.#invalidateSharedBoard();
        this.#clearPendingStatuses();
        this.host?.applyBoard({ revision: -1, statuses: [], labels: [], tasks: [], extras: new Map() });
        this.#base = undefined;
        this.#archivedTasks.clear();
        this.details.clear();
        this.#hydration = undefined;
        this.isLive = false;
        this.isHydrating = false;
        this.failure = '';
        this.isFailureTransient = false;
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

    /** The detail of a task as the backend has it, or as it was read last while the backend is away. */
    async #readDetail(idOrKey: string): Promise<BackendTaskDetail> {
        try {
            const detail = await this.#request<BackendTaskDetail>('GET', `/tasks/${encodeURIComponent(idOrKey)}`);

            runInAction(() => this.#holdDetail(detail));

            return detail;
        } catch (error) {
            const wanted = idOrKey.toUpperCase();
            const held =
                this.details.get(idOrKey) ??
                [...this.details.values()].find(detail => detail.task.key.toUpperCase() === wanted);

            if (held && isTransientFailure(error)) return held;

            throw error;
        }
    }

    /** The task a key or an id names, read from the backend. `undefined` when the Space has no such task. */
    async task(idOrKey: string): Promise<Task | undefined> {
        const id = resolveId(idOrKey);

        if (isProvisionalId(id)) return this.host?.tasks.get(id);

        try {
            const { task } = await this.#readDetail(id);

            this.#rememberArchivedTasks([task]);

            return mapTask(task, this.target.uiProjectId);
        } catch (error) {
            if (error instanceof BackendRequestError && error.status === 404) return undefined;

            throw error;
        }
    }

    #rememberArchivedTasks(tasks: readonly BackendTask[]): void {
        for (const task of tasks) if (task.archivedAt !== null) this.#archivedTasks.set(task.id, task);
    }

    /** The comments of a task known now, oldest first, with the ones that wait to be sent; `undefined` before they were read. */
    commentsView(taskId: string): TaskComment[] | undefined {
        const id = resolveId(taskId);
        const base = isProvisionalId(id) ? [] : this.details.get(id)?.comments;

        return base && projectComments(id, base, this.#waiting).map(mapComment);
    }

    /** The comments (and durable timeline events) of a task, oldest first. */
    async comments(taskId: string): Promise<{ comments: TaskComment[]; events: TaskEvent[]; total: number }> {
        const id = resolveId(taskId);
        const detail = !isProvisionalId(id) ? await this.#readDetail(id) : undefined;
        const comments = this.commentsView(id) ?? [];
        const events = (detail?.events ?? this.events.get(id) ?? []).map(mapEvent);

        return { comments, events, total: comments.length };
    }

    /** Mapped durable events already read for a task, oldest first. */
    taskEvents(taskId: string): TaskEvent[] {
        const id = resolveId(taskId);
        return (this.events.get(id) ?? []).map(mapEvent);
    }

    /** The attachments of a task, oldest first. */
    async attachments(taskId: string): Promise<TaskAttachment[]> {
        const id = resolveId(taskId);

        if (isProvisionalId(id)) return [];

        return ((await this.#readDetail(id)).attachments ?? []).map(mapAttachment);
    }

    /** The id the backend knows the task by. A task this window has just made has it once the backend answered. */
    realId(taskId: string): Promise<string> {
        return this.outbox?.settled(taskId) ?? Promise.resolve(resolveId(taskId));
    }

    async uploadAttachment(taskId: string, file: File): Promise<TaskAttachment> {
        const reason = this.unreachable;
        const connection = this.connection;
        if (reason !== undefined || !connection)
            throw new BackendRequestError(reason ?? m.desktop_connections_backend_unavailable(), 0);
        const id = await this.realId(taskId);
        const bytes = await file.arrayBuffer();
        const query = new URLSearchParams({ name: file.name });
        const created = await this.backends.uploadBinary<BackendTaskAttachment>(
            connection.id,
            'POST',
            `/v1/spaces/${encodeURIComponent(this.target.spaceId)}/tasks/${encodeURIComponent(id)}/attachments?${query}`,
            { bytes, mediaType: file.type || 'application/octet-stream' }
        );
        this.host?.bumpComments(id);
        // A file moves the task's revision, which the next change of the task is compared with.
        this.#readAgain();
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

        return this.#personName(actor.userId);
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

        this.#rememberArchivedTasks(answer.tasks);

        const isGone = (taskId: string) =>
            this.#waiting.some(
                ({ effect }) =>
                    (effect.type === 'task.restore' || effect.type === 'task.remove') && effect.taskId === taskId
            );
        const listed = new Set(answer.tasks.map(task => task.id));
        // What was archived a moment ago comes first, as it will once the backend has it.
        const waiting =
            page.cursor === undefined && this.#base
                ? [...projectBoard(this.#base, this.#waiting).archived.values()].filter(task => !listed.has(task.id))
                : [];

        return {
            tasks: [...waiting, ...answer.tasks.filter(task => !isGone(task.id))].map(task =>
                mapTask(task, this.target.uiProjectId)
            ),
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
        const id = resolveId(taskId);

        if (isProvisionalId(id)) return Promise.resolve([]);

        return this.#request<BackendTaskChatActivity[]>('GET', `/tasks/${encodeURIComponent(id)}/chats`);
    }

    /**
     * Who wrote a message, for its picture: whether it is the person here, and the picture they uploaded once it was read. Call it while rendering: the
     * first call for a person reads the picture, and until then, or without one, a picture is drawn from their ID.
     */
    personOf(userId: string): { isMe: boolean; avatar?: BackendProfileAvatar } {
        const me = this.connection?.user;
        if (userId === me?.id) return { isMe: true, ...(me.avatar && { avatar: me.avatar }) };
        if (!this.#askedAvatars.has(userId)) {
            this.#askedAvatars.add(userId);
            void this.#request<{ avatar: BackendProfileAvatar }>(
                'GET',
                `/members/${encodeURIComponent(userId)}/profile`
            ).then(
                ({ avatar }) => runInAction(() => this.avatars.set(userId, avatar)),
                () => undefined
            );
        }
        const avatar = this.avatars.get(userId);
        return { isMe: false, ...(avatar && { avatar }) };
    }

    /** A member's name: `You` for the member this computer acts as, or the name the Space lists. */
    memberName(userId: string): string {
        if (userId === this.connection?.user?.id) return 'You';

        return this.#personName(userId);
    }

    #personName(userId: string): string {
        return this.assignees.find(({ kind, id }) => kind === 'user' && id === userId)?.name ?? 'Member';
    }

    #showAssignees(listed: readonly ListedAssignee[]): void {
        this.hasAssigneeList = listed.every(({ kind }) => kind !== undefined);
        this.assignees = listed.map(item => ({ ...item, kind: item.kind ?? 'user' }));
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

        if (input.priority !== undefined) body.priority = input.priority;

        if (input.estimate !== undefined) body.estimate = input.estimate;

        return body;
    }

    /** The new list as what it adds to the one on show and takes off it: a list sent whole would take back what others added. */
    #assigneeChange(taskId: string, next: readonly TaskAssignee[] | undefined): AssigneeChange | undefined {
        if (!next) return undefined;

        const task = this.#shown?.tasks.find(held => held.id === taskId);
        const current = task ? assigneesOf(task) : [];
        const without = (list: readonly TaskAssignee[], other: readonly TaskAssignee[]) => {
            const keys = new Set(other.map(assigneeKey));

            return list.filter(item => !keys.has(assigneeKey(item)));
        };

        return { add: without(next, current), remove: without(current, next) };
    }

    /** Why a change cannot be taken in now. A backend that is only away is no reason: the change waits for it. */
    async #blocked(): Promise<string | undefined> {
        const isRefused = this.failure !== '' && !this.isFailureTransient;

        if (!this.loaded && !isRefused && this.authIssue === undefined) await this.ensureLoaded();

        return this.unavailable ?? (this.loaded ? undefined : m.desktop_connections_tasks_unavailable());
    }

    /** A change that needs the backend's own answer, for what the outbox does not carry: files. */
    async #write(requestId: string, run: () => Promise<CommandResult>): Promise<CommandResult> {
        const reason = this.unreachable ?? (await this.#blocked());

        if (reason !== undefined) return refusal(requestId, 'unavailable', reason);

        try {
            return await run();
        } catch (error) {
            if (error instanceof BackendRequestError)
                return refusal(requestId, CODES[error.status] ?? 'internal', error.message);

            return refusal(requestId, 'internal', error instanceof Error ? error.message : String(error));
        }
    }

    #accept(task: BackendTask): void {
        this.#settle({ type: 'task.put', task }, task);
        this.#project();
        this.#supersedeReads();
    }

    /** Takes a change in: it shows at once, and the outbox sends it. */
    #queue(op: Omit<OutboxOp, 'id' | 'spaceId'>): void {
        this.outbox?.enqueue([{ id: crypto.randomUUID(), spaceId: this.target.spaceId, ...op }]);
    }

    /** The board as it is shown: the last read one with the waiting changes. */
    get #shown(): BackendTaskBoard | undefined {
        return this.#base && projectBoard(this.#base, this.#waiting).board;
    }

    #taskName(taskId: string): string {
        const task = this.host?.tasks.get(taskId) ?? this.host?.archivedKnown.get(taskId);

        if (!task) return m.desktop_task_reference();

        return isProvisionalId(taskId) || task.key.endsWith('-new') ? task.title : task.key;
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
            const held = this.#base?.tasks.find(task => task.id === update.task.id);
            const connection = this.connection;
            if (
                !held ||
                !this.isLive ||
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

    /**
     * Archives many tasks, with everything inside them, as one change per `ARCHIVE_BATCH_CHUNK_SIZE` tasks. They leave the board at once; a backend that
     * refuses brings them back.
     */
    async archiveBatch(taskIds: readonly string[], options?: { cancel?: boolean }): Promise<ArchiveBatchResult> {
        const uniqueIds = [...new Set(taskIds.map(resolveId))];
        const none = { archived: [], canceled: [], archivedAt: 0 };

        if (uniqueIds.length === 0) return { ok: true, ...none };

        const reason = await this.#blocked();

        if (reason !== undefined) return { ok: false, ...none, error: reason, failedCount: uniqueIds.length };

        const cancel = options?.cancel === true;
        const archivedAt = Date.now();
        const { archived, canceled } = this.#archivePreview(uniqueIds);
        const ops: OutboxOp[] = [];

        for (let offset = 0; offset < uniqueIds.length; offset += ARCHIVE_BATCH_CHUNK_SIZE) {
            const chunk = uniqueIds.slice(offset, offset + ARCHIVE_BATCH_CHUNK_SIZE);

            ops.push({
                id: crypto.randomUUID(),
                spaceId: this.target.spaceId,
                kind: 'task.archiveBatch',
                method: 'POST',
                path: ['tasks', 'archive'],
                body: { taskIds: chunk, ...(cancel && { cancel: true }) },
                effect: { type: 'task.archive', taskIds: chunk, archivedAt },
                subject:
                    chunk.length === 1
                        ? this.#taskName(chunk[0]!)
                        : m.desktop_connections_sync_tasks({ count: chunk.length }),
            });
        }

        this.outbox?.enqueue(ops);

        return { ok: true, archived, canceled, archivedAt };
    }

    /** What an archive of the tasks takes with it, and which of it is still open. */
    #archivePreview(taskIds: readonly string[]): { archived: string[]; canceled: string[] } {
        const board = this.#shown;

        if (!board) return { archived: [], canceled: [] };

        const archived = withDescendants(board.tasks, taskIds);
        const statuses = new Map(board.statuses.map(status => [status.id, status.category]));
        const open = new Set(
            board.tasks
                .filter(task => !['done', 'canceled'].includes(statuses.get(task.statusId) ?? 'done'))
                .map(task => task.id)
        );

        return { archived, canceled: archived.filter(taskId => open.has(taskId)) };
    }

    /** The label another one of the Space has this name, as the backend would refuse it. */
    #labelClash(name: string, labelId?: string): string | undefined {
        return this.#shown?.labels.some(label => label.name === name && label.id !== labelId)
            ? m.desktop_space_label_exists({ name })
            : undefined;
    }

    /**
     * Takes one command of the task board. A change shows at once and is answered at once, with a provisional id for what it makes, and the outbox sends it; the
     * backend's refusal comes later (`onOutboxFailure`). Never touches the local daemon; a command the backend has no route for is refused.
     */
    async command(command: CommandInput): Promise<CommandResult> {
        const input = resolveIds(command);
        const requestId = input.requestId ?? crypto.randomUUID();
        const done = (data: unknown): CommandResult => ({ ok: true, requestId, data }) as CommandResult;

        if (OUTBOX_COMMANDS.has(input.type)) {
            const reason = await this.#blocked();

            if (reason !== undefined) return refusal(requestId, 'unavailable', reason);
        }

        const now = Date.now();
        const me = this.connection?.user?.id ?? this.#account?.userId ?? '';
        const author: BackendActor = { kind: 'user', userId: me };

        switch (input.type) {
            case 'task.create': {
                const board = this.#shown!;
                const id = newProvisionalId();
                const statusId =
                    input.statusId ??
                    (board.statuses.find(status => status.category === 'todo') ?? board.statuses[0])?.id ??
                    '';
                const category = board.statuses.find(status => status.id === statusId)?.category;
                const title = input.title.trim();

                this.#queue({
                    kind: 'task.create',
                    method: 'POST',
                    path: ['tasks'],
                    body: {
                        ...this.#fieldsOf(input),
                        ...(input.assignees?.length && { assignees: input.assignees.map(assigneeRef) }),
                    },
                    effect: {
                        type: 'task.put',
                        task: {
                            id,
                            backendId: this.target.backendId,
                            spaceId: this.target.spaceId,
                            // The backend gives the number: until then the task stands last and its key says it is new.
                            number: board.tasks.reduce((last, task) => Math.max(last, task.number), 0) + 1,
                            key: `${board.prefix}-new`,
                            title,
                            description: input.description ?? '',
                            statusId,
                            parentId: input.parentId ?? null,
                            dependsOn: input.dependsOn ?? [],
                            labelIds: input.labelIds ?? [],
                            references: input.references ?? [],
                            ...(input.priority && { priority: input.priority }),
                            ...(input.estimate && { estimate: input.estimate }),
                            assignees: input.assignees ?? [],
                            assigneeUserId: null,
                            createdBy: author,
                            createdAt: now,
                            updatedAt: now,
                            closedAt: category === 'done' || category === 'canceled' ? now : null,
                            archivedAt: null,
                            revision: 0,
                            claim: null,
                            locations: [],
                        },
                    },
                    taskId: id,
                    provisionalId: id,
                    subject: title,
                    text: [title, input.description].filter(Boolean).join('\n\n'),
                });

                return done({ task: this.host?.tasks.get(id) });
            }
            case 'task.update': {
                const {
                    taskId,
                    title,
                    description,
                    statusId,
                    dependsOn,
                    references,
                    labelIds,
                    parentId,
                    priority,
                    estimate,
                } = input;
                const assignees = this.#assigneeChange(taskId, input.assignees);
                const fields = this.#fieldsOf(input) as Record<string, unknown>;
                // Who to add and take off holds over what others changed, so it asks for no revision.
                const needsRevision = !isProvisionalId(taskId) && (!assignees || Object.keys(fields).length > 0);
                const revision = !needsRevision
                    ? undefined
                    : this.#base?.tasks.find(task => task.id === taskId)?.revision;

                this.#queue({
                    kind: 'task.update',
                    method: 'PATCH',
                    path: ['tasks', taskId],
                    body: {
                        ...fields,
                        ...(assignees?.add.length && { addAssignees: assignees.add.map(assigneeRef) }),
                        ...(assignees?.remove.length && { removeAssignees: assignees.remove.map(assigneeRef) }),
                    },
                    effect: {
                        type: 'task.patch',
                        taskId,
                        fields: {
                            ...(title !== undefined && { title: title.trim() }),
                            ...(description !== undefined && { description }),
                            ...(statusId !== undefined && { statusId }),
                            ...(dependsOn !== undefined && { dependsOn }),
                            ...(references !== undefined && { references }),
                            ...(labelIds !== undefined && { labelIds }),
                            ...(parentId !== undefined && { parentId }),
                            ...(priority !== undefined && { priority: priority ?? undefined }),
                            ...(estimate !== undefined && { estimate: estimate ?? undefined }),
                            updatedAt: now,
                        },
                        ...(assignees && { assignees }),
                    },
                    taskId,
                    ...(revision !== undefined && { expectedRevision: revision }),
                    subject: this.#taskName(taskId),
                    ...((title !== undefined || description !== undefined) && {
                        text: [title, description].filter(Boolean).join('\n\n'),
                    }),
                });

                return done({ task: this.host?.tasks.get(taskId) ?? this.host?.archivedKnown.get(taskId) });
            }
            case 'task.archive': {
                const { archived, canceled } = this.#archivePreview([input.taskId]);
                const task = this.#shown?.tasks.find(held => held.id === input.taskId);

                this.#queue({
                    kind: 'task.archive',
                    method: 'POST',
                    path: ['tasks', input.taskId, 'archive'],
                    body: input.cancel ? { cancel: true } : {},
                    effect: { type: 'task.archive', taskIds: [input.taskId], archivedAt: now },
                    taskId: input.taskId,
                    subject: this.#taskName(input.taskId),
                });

                return done({ task: task && { ...task, archivedAt: now }, archived, canceled });
            }
            case 'task.unarchive': {
                const before = new Set(this.#shown?.tasks.map(task => task.id));
                const task = this.#archivedTasks.get(input.taskId);

                this.#queue({
                    kind: 'task.unarchive',
                    method: 'POST',
                    path: ['tasks', input.taskId, 'unarchive'],
                    body: {},
                    effect: { type: 'task.restore', taskId: input.taskId, ...(task && { task }) },
                    taskId: input.taskId,
                    subject: this.#taskName(input.taskId),
                });

                const back = this.#shown?.tasks.filter(held => !before.has(held.id)) ?? [];

                return done({
                    task: back.find(held => held.id === input.taskId) ?? task,
                    restored: back.length > 0 ? back.map(held => held.id) : [input.taskId],
                });
            }
            case 'task.delete':
                this.#queue({
                    kind: 'task.delete',
                    method: 'DELETE',
                    path: ['tasks', input.taskId],
                    effect: { type: 'task.remove', taskId: input.taskId },
                    taskId: input.taskId,
                    subject: this.#taskName(input.taskId),
                });

                return done({ taskId: input.taskId });
            case 'task.comment.add': {
                const id = newProvisionalId();
                const comment = { id, taskId: input.taskId, author, body: input.body, createdAt: now };

                runInAction(() => this.commentAuthors.set(id, author));
                this.#queue({
                    kind: 'comment.add',
                    method: 'POST',
                    path: ['tasks', input.taskId, 'comments'],
                    body: { body: input.body },
                    effect: { type: 'comment.put', comment },
                    taskId: input.taskId,
                    provisionalId: id,
                    subject: this.#taskName(input.taskId),
                    text: input.body,
                });

                return done({ comment: mapComment(comment) });
            }
            case 'task.comment.edit': {
                const { taskId, commentId, body } = input;

                this.#queue({
                    kind: 'comment.edit',
                    method: 'PATCH',
                    path: ['tasks', taskId, 'comments', commentId],
                    body: { body },
                    effect: { type: 'comment.patch', taskId, commentId, body, editedAt: now },
                    taskId,
                    subject: this.#taskName(taskId),
                    text: body,
                });

                return done({
                    comment: this.commentsView(taskId)?.find(comment => comment.id === commentId) ?? {
                        ...mapComment({ id: commentId, taskId, author, body, createdAt: now, editedAt: now }),
                    },
                });
            }
            case 'task.comment.delete': {
                const { taskId, commentId } = input;

                this.#queue({
                    kind: 'comment.delete',
                    method: 'DELETE',
                    path: ['tasks', taskId, 'comments', commentId],
                    effect: { type: 'comment.remove', taskId, commentId },
                    taskId,
                    subject: this.#taskName(taskId),
                });

                return done({ taskId, commentId });
            }
            case 'task.label.create': {
                const name = input.name.trim();
                const clash = this.#labelClash(name);

                if (clash) return refusal(requestId, 'invalid', clash);

                const label: BackendTaskLabel = {
                    id: newProvisionalId(),
                    name,
                    color:
                        input.color ?? TASK_LABEL_COLORS[(this.#shown?.labels.length ?? 0) % TASK_LABEL_COLORS.length]!,
                };

                this.#queue({
                    kind: 'label.create',
                    method: 'POST',
                    path: ['labels'],
                    body: { name, ...(input.color !== undefined && { color: input.color }) },
                    effect: { type: 'label.put', label },
                    provisionalId: label.id,
                    subject: name,
                });

                return done({ label: { ...label, projectId: this.target.uiProjectId } });
            }
            case 'task.label.update': {
                const { labelId, color } = input;
                const name = input.name?.trim();
                const held = this.#shown?.labels.find(label => label.id === labelId);
                const clash = name === undefined ? undefined : this.#labelClash(name, labelId);

                if (clash) return refusal(requestId, 'invalid', clash);

                const fields = { ...(name !== undefined && { name }), ...(color !== undefined && { color }) };

                this.#queue({
                    kind: 'label.update',
                    method: 'PATCH',
                    path: ['labels', labelId],
                    body: fields,
                    effect: { type: 'label.patch', labelId, ...fields },
                    subject: held?.name ?? name ?? '',
                });

                return done({ label: { ...held, id: labelId, ...fields, projectId: this.target.uiProjectId } });
            }
            case 'task.label.delete':
                this.#queue({
                    kind: 'label.delete',
                    method: 'DELETE',
                    path: ['labels', input.labelId],
                    effect: { type: 'label.remove', labelId: input.labelId },
                    subject: this.#shown?.labels.find(label => label.id === input.labelId)?.name ?? '',
                });

                return done({ labelId: input.labelId });
            case 'task.attachment.add':
                return this.#write(requestId, async () => {
                    const taskId = await this.realId(input.taskId);
                    const attachment = await this.#request<BackendTaskAttachment>(
                        'POST',
                        `/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(input.attachmentId)}/attach`
                    );
                    this.host?.bumpComments(taskId);
                    this.#readAgain();
                    return done({ attachment: mapAttachment(attachment) });
                });
            case 'task.attachment.remove':
                return this.#write(requestId, async () => {
                    const taskId = await this.realId(input.taskId);
                    await this.#request<{ attachmentId: string }>(
                        'DELETE',
                        `/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(input.attachmentId)}`
                    );
                    this.host?.bumpComments(taskId);
                    this.#readAgain();
                    return done({ taskId, attachmentId: input.attachmentId });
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
