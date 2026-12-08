import { makeAutoObservable, observable, reaction, runInAction } from 'mobx';

import { BackendRequestError, type Backends } from './backendsStore';
import { isConnected } from './backendsView';
import { type BackendTaskExtras, extrasOf, type MappedBoard, mapBoard, mapComment, mapTask } from './taskMapping';

import type {
    BackendFolder,
    BackendTask,
    BackendTaskBoard,
    BackendTaskComment,
    BackendTaskDetail,
    BackendTaskInput,
    BackendUser,
    CommandResult,
    ErrorCode,
    Task,
    TaskComment,
    TaskLabel,
} from '@clowdy/protocol';
import type { CommandInput } from '../../daemon/transport';

/** How often the revision of a Space is asked, while someone looks at its tasks. The backend has no push stream. */
export const POLL_INTERVAL_MS = 3000;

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
    | 'external'
    | 'start'
    | 'referenceEdit';

const SUPPORTED: ReadonlySet<TaskCapability> = new Set(['create', 'update', 'comment', 'assignee']);

/** Why a capability is off, as a single phrase. */
export const UNSUPPORTED_REASON: Record<TaskCapability, string> = {
    create: 'Tasks of a shared Space cannot be made here',
    update: 'Tasks of a shared Space cannot be changed here',
    comment: 'Comments of a shared Space cannot be added here',
    assignee: 'Assignees of a shared Space cannot be changed here',
    archive: 'Archiving tasks of a shared Space comes later',
    delete: 'Deleting tasks of a shared Space comes later',
    commentEdit: 'Editing comments of a shared Space comes later',
    labelAdmin: 'Managing labels of a shared Space comes later',
    location: 'Places of a shared Space are set by its machines',
    external: 'Linking tasks of a shared Space to other trackers comes later',
    start: 'Starting chats from tasks of a shared Space comes later',
    referenceEdit: 'References of a shared Space cannot be edited here yet',
};

/** The tasks a Space gets from a backend. Keyed by backend and Space; `uiProjectId` is only the id the window shows the Space under. */
export interface TaskTarget {
    backendId: string;
    spaceId: string;
    uiProjectId: string;
}

/** What the source needs of the place its tasks are shown in (`ProjectState`). */
export interface TaskHost {
    readonly tasks: Map<string, Task>;
    readonly labels: readonly TaskLabel[];
    readonly backendExtras: Map<string, BackendTaskExtras>;
    applyBoard: (board: MappedBoard) => void;
    upsertBackendTask: (task: Task, extras: BackendTaskExtras) => void;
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
    assignees: BackendUser[] = [];
    readonly folderNames = observable.map<string, string>({}, { deep: false });
    #watchers = 0;
    #timer: ReturnType<typeof setTimeout> | undefined;
    #reads = 0;
    #reading: Promise<void> | undefined;
    #stopReaction: (() => void) | undefined;
    #ready = false;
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
        return this.supports(capability) ? undefined : UNSUPPORTED_REASON[capability];
    }

    get connection() {
        return this.backends.connectionOfBackend(this.target.backendId);
    }

    /** Why the backend cannot be reached now, in words for the person; `undefined` while it answers. */
    get unreachable(): string | undefined {
        const connection = this.connection;

        if (!connection) return 'This computer is not connected to the backend of this Space';

        if (isConnected(connection)) return undefined;

        const detail = connection.detail ? `: ${connection.detail}` : '';

        switch (connection.status) {
            case 'unauthorized':
                return `${connection.name} refused the credential${detail}`;
            case 'starting':
                return `Connecting to ${connection.name}`;
            default:
                return `Can't reach ${connection.name}${detail}`;
        }
    }

    /** Why the tasks are unavailable now: the connection is down, or the last read failed. Writes are off meanwhile. */
    get unavailable(): string | undefined {
        return this.unreachable ?? (this.failure === '' ? undefined : this.failure);
    }

    /** Takes its place and reads the board; follows the connection, so a backend that comes back is read again. */
    attach(host: TaskHost): void {
        this.host = host;
        this.#ready = true;
        this.#stopReaction?.();
        this.#stopReaction = reaction(
            () => this.unreachable === undefined,
            reachable => {
                if (reachable) void this.refresh();
            }
        );
        void this.refresh();
    }

    dispose(): void {
        this.#disposed = true;
        this.#stopReaction?.();
        this.#stopReaction = undefined;
        this.#stopPolling();
        this.host = undefined;
    }

    async #request<T>(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<T> {
        const reason = this.unreachable;
        const connection = this.connection;

        if (reason !== undefined || !connection) throw new BackendRequestError(reason ?? 'Backend unavailable', 0);

        return this.backends.request<T>(
            connection.id,
            method,
            `/v1/spaces/${encodeURIComponent(this.target.spaceId)}${path}`,
            body
        );
    }

    /** Reads the whole board and hands it to the host. Reads that overlap are one: the latest answer wins. */
    refresh(): Promise<void> {
        if (!this.#ready || this.#disposed) return Promise.resolve();

        const read = ++this.#reads;
        const run = async () => {
            try {
                const board = await this.#request<BackendTaskBoard>('GET', '/tasks');

                if (read !== this.#reads || this.#disposed) return;

                const mapped = mapBoard(board, this.target.uiProjectId);

                runInAction(() => {
                    this.host?.applyBoard(mapped);
                    this.revision = mapped.revision;
                    this.loaded = true;
                    this.failure = '';
                });
                void this.#readSideLists();
            } catch (error) {
                if (read !== this.#reads || this.#disposed) return;

                runInAction(() => {
                    this.failure = error instanceof Error ? error.message : String(error);
                });
            }
        };
        const reading = run().finally(() => {
            if (this.#reading === reading) this.#reading = undefined;
        });

        this.#reading = reading;

        return reading;
    }

    /** The folders (names for references) and the people who may be assigned; a failure leaves them as they were. */
    async #readSideLists(): Promise<void> {
        const [folders, assignees] = await Promise.allSettled([
            this.#request<BackendFolder[]>('GET', '/folders'),
            this.#request<BackendUser[]>('GET', '/assignees'),
        ]);

        runInAction(() => {
            if (folders.status === 'fulfilled') {
                this.folderNames.clear();
                folders.value.forEach(folder => this.folderNames.set(folder.id, folder.name));
            }

            if (assignees.status === 'fulfilled') this.assignees = assignees.value;
        });
    }

    /** Asks the Space's revision and reads the board again when it moved. */
    async poll(): Promise<void> {
        if (this.unreachable !== undefined || this.#reading) return;

        try {
            const { revision } = await this.#request<{ revision: number }>('GET', '/revision');

            if (revision !== this.revision && !this.#disposed) await this.refresh();
        } catch (error) {
            runInAction(() => {
                this.failure = error instanceof Error ? error.message : String(error);
            });
        }
    }

    /**
     * Follows the revision while someone looks: every `POLL_INTERVAL_MS`, only while the window is visible. Returns the function that stops it; the
     * polling runs while at least one watcher is left.
     */
    watch(): () => void {
        let stopped = false;

        this.#watchers++;

        if (this.#watchers === 1) {
            document.addEventListener('visibilitychange', this.#onVisibility);
            this.#schedule();
        }

        return () => {
            if (stopped) return;

            stopped = true;

            if (--this.#watchers === 0) this.#stopPolling();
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

        if (this.#watchers === 0 || document.visibilityState !== 'visible') return;

        this.#timer = setTimeout(() => {
            void this.poll().finally(() => this.#schedule());
        }, POLL_INTERVAL_MS);
    }

    #stopPolling(): void {
        clearTimeout(this.#timer);
        this.#timer = undefined;
        this.#watchers = 0;
        document.removeEventListener('visibilitychange', this.#onVisibility);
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

    /** The comments of a task, oldest first. */
    async comments(taskId: string): Promise<{ comments: TaskComment[]; total: number }> {
        const detail = await this.#request<BackendTaskDetail>('GET', `/tasks/${encodeURIComponent(taskId)}`);
        const comments = detail.comments.map(mapComment);

        return { comments, total: comments.length };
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

        return body;
    }

    async #write(requestId: string, run: () => Promise<CommandResult>): Promise<CommandResult> {
        const reason = this.unavailable;

        if (reason !== undefined) return refusal(requestId, 'unavailable', reason);

        try {
            return await run();
        } catch (error) {
            if (error instanceof BackendRequestError) {
                if (error.status === 409) {
                    void this.refresh();

                    return refusal(requestId, 'conflict', CHANGED_MEANWHILE);
                }

                return refusal(requestId, CODES[error.status] ?? 'internal', error.message);
            }

            return refusal(requestId, 'internal', error instanceof Error ? error.message : String(error));
        }
    }

    #accept(task: BackendTask): Task {
        const mapped = mapTask(task, this.target.uiProjectId);

        this.host?.upsertBackendTask(mapped, extrasOf(task));

        return mapped;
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

                    if (body.labels?.length) void this.refresh();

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

                    if (body.labels) void this.refresh();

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
                return refusal(requestId, 'unavailable', UNSUPPORTED_REASON.archive);
            case 'task.unarchive':
                return refusal(requestId, 'unavailable', UNSUPPORTED_REASON.archive);
            case 'task.delete':
                return refusal(requestId, 'unavailable', UNSUPPORTED_REASON.delete);
            case 'task.comment.edit':
            case 'task.comment.delete':
                return refusal(requestId, 'unavailable', UNSUPPORTED_REASON.commentEdit);
            case 'task.start':
                return refusal(requestId, 'unavailable', UNSUPPORTED_REASON.start);
            default:
                if (input.type.startsWith('task.label.'))
                    return refusal(requestId, 'unavailable', UNSUPPORTED_REASON.labelAdmin);

                if (input.type.startsWith('task.location.'))
                    return refusal(requestId, 'unavailable', UNSUPPORTED_REASON.location);

                return refusal(requestId, 'unavailable', 'This is not available in a shared Space yet');
        }
    }

    /** Puts a member of the Space on the task, or takes the assignee off with `null`. */
    assign(taskId: string, userId: string | null): Promise<CommandResult> {
        const requestId = crypto.randomUUID();
        const revision = this.host?.backendExtras.get(taskId)?.revision;

        return this.#write(requestId, async () => {
            const task = await this.#request<BackendTask>('PATCH', `/tasks/${encodeURIComponent(taskId)}`, {
                assigneeUserId: userId,
                ...(revision !== undefined && { expectedRevision: revision }),
            });

            return { ok: true, requestId, data: { task: this.#accept(task) } };
        });
    }
}
