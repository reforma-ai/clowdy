import { makeAutoObservable, observable, observableRef, observableShallow, runInAction } from 'mobx';

import { TransportError } from '../daemon/transport';
import { type BackendTaskExtras, claimRun, type MappedBoard } from '../features/backends/taskMapping';
import { keepEqual } from '../features/changes/keepEqual';
import { displayError } from '../shared/i18nDaemon';
import { AutomationChats } from './automationChats';

import type {
    Chat,
    ChatId,
    ChatTaskLink,
    ClowdyEvent,
    EventData,
    Project,
    ProjectFolder,
    ProjectId,
    ProjectSnapshot,
    Run,
    RunId,
    RunTaskLink,
    Task,
    TaskId,
    TaskLabel,
    TaskLabelId,
    TaskStatus,
} from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';
import type { AttachTaskSourceOptions, BackendTaskSource, TaskHost } from '../features/backends/taskSource';

export type LoadStatus = 'loading' | 'ready' | 'failed';

/** The most archived tasks a project remembers (`ProjectState.archivedKnown`): the ones read longest ago are let go first. */
export const ARCHIVED_MEMORY_LIMIT = 500;

/** The most keys a project remembers having asked the daemon about to no avail (`ProjectState.taskOfKey`): the ones asked longest ago are let go first. */
export const UNRESOLVED_KEYS_LIMIT = 500;

/** The most keys `ProjectState.taskOfKey` reads from the daemon at once: a long chat full of keys must not flood the daemon or hold up the window's own requests, so the rest wait their turn. */
export const KEY_READS_AT_ONCE = 4;

/** How long after a failed read the cards ask for the reports of sub-agents again. */
export const CHILD_RESULTS_RETRY_MS = 5000;

const chatLinkKey = (link: ChatTaskLink) => `${link.chatId}:${link.taskId}`;
const runLinkKey = (link: RunTaskLink) => `${link.runId}:${link.taskId}:${link.relation}`;

/** Preserve the collection and its equal rows when a snapshot contains no changes, including its order. */
function keepMap<K, V>(previous: Map<K, V>, entries: Iterable<readonly [K, V]>): Map<K, V> {
    const next = new Map<K, V>();
    for (const [key, value] of entries) next.set(key, keepEqual(previous.get(key), value) as V);
    const keys = [...previous.keys()];
    return previous.size === next.size &&
        [...next].every(([key, value], index) => keys[index] === key && previous.get(key) === value)
        ? previous
        : next;
}

function group<K, V>(items: Iterable<V>, keyOf: (item: V) => K): Map<K, V[]> {
    const groups = new Map<K, V[]>();

    for (const item of items) {
        const key = keyOf(item);

        groups.set(key, [...(groups.get(key) ?? []), item]);
    }

    return groups;
}

const byNumber = (a: Task, b: Task) => a.number - b.number;

/** The events of the daemon's own task store: tasks, labels and comments. */
const isLocalTaskEvent = (data: EventData): boolean => data.type.startsWith('task.');
const byCreatedAt = (a: Run, b: Run) => a.createdAt - b.createdAt || a.id.localeCompare(b.id);

/**
 * One loaded project: its snapshot, kept current by the event feed. Entities are replaced whole, never edited,
 * so the maps hold them by reference. Stream items live in `StreamStore`.
 */
export class ProjectState implements TaskHost {
    readonly id: ProjectId;
    project: Project;
    statuses: TaskStatus[] = [];
    /** The project's labels in the order they were made, `Blocked` first (`labelById` reads one). They follow `task.label.upserted` and `task.label.deleted`. */
    labels: TaskLabel[] = [];
    chats = new Map<ChatId, Chat>();
    /** The create event can arrive before the draft receives the newly created chat ID. */
    chatCreationRequests = new Map<string, ChatId>();
    readonly #deletedChats = new Set<ChatId>();
    readonly #automationChats = new AutomationChats();
    tasks = new Map<TaskId, Task>();
    runs = new Map<RunId, Run>();
    chatTaskLinks = new Map<string, ChatTaskLink>();
    runTaskLinks = new Map<string, RunTaskLink>();
    /**
     * Where the tasks come from when the Space is linked to a collaboration backend: its board replaces the daemon's tasks, statuses and labels (the snapshot's chats and
     * runs stay). Absent for a project of this computer only, which is read and written through the daemon.
     */
    source: BackendTaskSource | undefined;
    backendOnly = false;
    /** What the backend knows of each task on the board that `Task` has no field for: revision, assignee, claim. Empty without a source. */
    backendExtras = new Map<TaskId, BackendTaskExtras>();
    status: LoadStatus = 'loading';
    errorData: unknown = '';
    get error(): string {
        return displayError(this.errorData);
    }
    set error(value: unknown) {
        this.errorData = value;
    }
    /** Cursor of the last event this project has taken in: the snapshot's, then each applied event's. */
    cursor = 0;
    /** Counts `artifact.added` events; a task detail that shows artifacts refetches when it changes. */
    artifactsRevision = 0;
    /**
     * Comments are not in the snapshot, so whatever shows a task's comments reads them from the daemon and must read them again when they change: each
     * `task.comment.upserted`, `task.comment.deleted` and `task.deleted` of a task counts here, under that task (read it with `commentsRevision`).
     */
    commentsRevisions = new Map<TaskId, number>();
    /** Counts the snapshots taken in: after a reload the event feed may have missed comment events, so every task's comments are read again. */
    commentsReload = 0;
    /**
     * Durable task timeline events are not in the snapshot: each `task.event.added`, `task.upserted` and `task.deleted` of a task counts here, under that task
     * (read it with `eventsRevision`).
     */
    eventsRevisions = new Map<TaskId, number>();
    /** Counts snapshots and board refreshes so open timelines re-read events after any missed stream events. */
    eventsReload = 0;
    /** Bumped on `chat.pullRequests.changed` events so sidebars and summaries reload chat-linked PRs. */
    chatPullRequestsRevisions = new Map<ChatId, number>();
    /** Bumped on `chat.outputs.changed` events, by top-level chat, so the Info panel reads its outputs again. */
    chatOutputsRevisions = new Map<ChatId, number>();
    /** Bumped on `chat.ci.changed` events, by top-level chat, so the conversation reads the CI it follows again. */
    chatCiRevisions = new Map<ChatId, number>();
    /** Counts the snapshots: after one, what chats hold beside them (pull requests, outputs, CI, sub-agents' reports) is read again. */
    chatExtrasReload = 0;
    /** The reports of sub-agents whose run says only that it has one (`Run.hasResult`), by run. A card of an open chat asks for them (`readChildResults`). */
    childResults = new Map<RunId, string>();
    /** The runs whose sub-agents' reports were asked for, with the snapshot that was held then. Plain. */
    readonly #childResultsRead = new Map<RunId, number>();
    /** Counts the failed reads of `childResults` that are worth another try: the cards on the screen ask again when it changes. */
    childResultsRetry = 0;
    /**
     * The archived tasks this window has read or seen archived, by id, in memory only: the snapshot leaves the archive out, and a mention, a dependency or the history
     * names an archived task by its id or its key. The ones read longest ago are let go past `ARCHIVED_MEMORY_LIMIT`, and a task that is restored or deleted is dropped
     * at once, so it holds archived tasks only. A task that is not here may still be archived: `readTask` asks the daemon.
     */
    archivedKnown = new Map<TaskId, Task>();
    /**
     * Counts what may have changed the archive: a task archived, restored or deleted, a snapshot taken in again (the feed may have missed events). A view of the archive
     * reads the archive again when it changes. It only grows, and its value means nothing else. A task made on the board counts too (it cannot be told from a restored one).
     */
    archiveRevision = 0;
    /**
     * The ids of the tasks on the board and in `archivedKnown`, by key. `taskOfKey` reads one key of it, so a chip re-renders when its own task changes, not on every
     * change of the board.
     */
    readonly #taskIdsByKey = observable.map<string, TaskId>({}, { deep: false });
    /** Events that arrived while the first snapshot was loading. */
    readonly #queue: ClowdyEvent[] = [];
    #loadId = 0;
    /** The reads of tasks the project does not hold that are on their way, so two parts of the screen asking for one task make one request. */
    readonly #reading = new Map<TaskId, Promise<Task | undefined>>();
    /**
     * The keys `taskOfKey` is reading from the daemon right now, one request per key. Plain, not observable: `taskOfKey` runs while a component renders, and it must not change
     * what the render observes.
     */
    readonly #readingKeys = new Set<string>();
    /** The keys asked for while `KEY_READS_AT_ONCE` reads were on their way, in the order they were asked: each is read when a place is free. Plain, like the set above. */
    readonly #waitingKeys = new Set<string>();
    /** Counts the snapshots taken in, so a read that ends after one knows it began before it. Plain. */
    #snapshots = 0;
    /** The keys the daemon was asked about and gave nothing to show (no such task, a read that failed, a task that is not archived), so they are not asked again until a snapshot is taken in. Plain, bounded. */
    readonly #unresolvedKeys = new Set<string>();
    /** Changes when the unresolved keys may be asked again. A snapshot that says nothing new keeps every object the window draws from, so this is what draws those keys again. */
    keysRevision = 0;

    constructor(
        readonly transport: Transport,
        project: Project,
        private readonly onSnapshot?: (snapshot: ProjectSnapshot, requestedAt: number | undefined) => void,
        private readonly onLoadError?: (error: unknown) => void
    ) {
        this.id = project.id;
        this.project = project;
        makeAutoObservable<ProjectState, 'transport' | 'onSnapshot' | 'onLoadError'>(this, {
            transport: false,
            onSnapshot: false,
            onLoadError: false,
            project: observableRef,
            statuses: observableRef,
            labels: observableRef,
            chats: observableShallow,
            tasks: observableShallow,
            runs: observableShallow,
            chatTaskLinks: observableShallow,
            runTaskLinks: observableShallow,
            commentsRevisions: observableShallow,
            eventsRevisions: observableShallow,
            chatPullRequestsRevisions: observableShallow,
            chatOutputsRevisions: observableShallow,
            chatCiRevisions: observableShallow,
            childResults: observableShallow,
            backendExtras: observableShallow,
            source: observableRef,
            archivedKnown: observableShallow,
        });
    }

    /**
     * Loads the snapshot, or reloads it after the event feed lost its place (a reload keeps showing the old data).
     * Resolves to whether the snapshot arrived; a failure is also recorded in `status` and `error`.
     */
    async load(): Promise<boolean> {
        if (this.backendOnly) {
            await this.source?.ensureLoaded();
            return !!this.source?.loaded;
        }
        const loadId = ++this.#loadId;

        if (this.status !== 'ready') this.status = 'loading';

        const requestedAt = performance.now();

        try {
            const snapshot = await this.transport.getProjectSnapshot(this.id, {
                omitResults: true,
                ...(this.source && { omitTasks: true }),
            });

            // A newer load took over while this one was in flight.
            if (loadId === this.#loadId) this.applySnapshot(snapshot, requestedAt);

            return true;
        } catch (error) {
            if (loadId === this.#loadId) {
                runInAction(() => {
                    if (this.status !== 'ready') this.status = 'failed';

                    this.error = error;
                    this.#queue.length = 0;
                });
                this.onLoadError?.(error);
            }

            return false;
        }
    }

    /** Reads what the sub-agents of a run reported, once per snapshot however many cards ask. A read that a lost connection ended is asked again by the cards on the screen. */
    async readChildResults(parentRunId: RunId): Promise<void> {
        const reload = this.chatExtrasReload;
        if (this.#childResultsRead.get(parentRunId) === reload) return;
        this.#childResultsRead.set(parentRunId, reload);
        try {
            const results = await this.transport.getChildResults(parentRunId);
            runInAction(() => {
                for (const [runId, result] of Object.entries(results)) this.childResults.set(runId, result);
            });
        } catch (error) {
            if (this.#childResultsRead.get(parentRunId) !== reload) return;
            this.#childResultsRead.delete(parentRunId);
            const refused = error instanceof TransportError && error.status !== undefined && error.status < 500;
            if (!refused) setTimeout(() => runInAction(() => this.childResultsRetry++), CHILD_RESULTS_RETRY_MS);
        }
    }

    /** A first-send response can arrive before the chat and run events. */
    rememberCreatedChat(chat: Chat, runId?: RunId): void {
        if (chat.projectId !== this.id || this.#deletedChats.has(chat.id) || this.#automationChats.owns(chat)) return;
        const current = this.chats.get(chat.id);
        const known = current ?? chat;
        if (runId && !known.orchestratorRunId) this.chats.set(chat.id, { ...known, orchestratorRunId: runId });
        else if (!current) this.chats.set(chat.id, chat);
    }

    applySnapshot(snapshot: ProjectSnapshot, requestedAt?: number): void {
        this.project = keepEqual(this.project, snapshot.project);
        this.chats = keepMap(
            this.chats,
            this.#automationChats.without(snapshot.chats).map(chat => [chat.id, chat] as const)
        );
        for (const [requestId, chatId] of this.chatCreationRequests) {
            if (!this.chats.has(chatId)) this.chatCreationRequests.delete(requestId);
        }

        // A Space of a backend has its tasks, statuses and labels from the backend's board: the daemon's own are not shown.
        if (!this.source) {
            this.statuses = keepEqual(this.statuses, snapshot.statuses);
            this.labels = keepEqual(this.labels, snapshot.labels);
            this.tasks = keepMap(
                this.tasks,
                snapshot.tasks.map(task => [task.id, task] as const)
            );
            // A task that is on the board is not archived any more, whatever the memory says: it was restored while the feed was away.
            snapshot.tasks.forEach(task => this.archivedKnown.delete(task.id));
            this.#taskIdsByKey.replace(
                [...this.tasks.values(), ...this.archivedKnown.values()].map(task => [task.key, task.id])
            );
        }

        this.archiveRevision++;
        // The feed may have missed what makes a key a task now, and a daemon that failed may be back: every key is asked again when something shows it.
        if (this.#unresolvedKeys.size > 0) this.keysRevision++;
        this.#unresolvedKeys.clear();
        this.#snapshots++;
        this.runs = keepMap(
            this.runs,
            snapshot.runs.filter(run => !this.#automationChats.ownsRun(run)).map(run => [run.id, run] as const)
        );
        this.chatTaskLinks = keepMap(
            this.chatTaskLinks,
            snapshot.chatTaskLinks.map(link => [chatLinkKey(link), link] as const)
        );
        this.runTaskLinks = keepMap(
            this.runTaskLinks,
            snapshot.runTaskLinks.map(link => [runLinkKey(link), link] as const)
        );
        this.cursor = snapshot.cursor;
        this.status = 'ready';
        this.error = '';
        this.commentsReload++;
        this.eventsReload++;
        this.chatExtrasReload++;
        this.onSnapshot?.(snapshot, requestedAt);

        const queued = this.#queue.splice(0);

        queued.sort((a, b) => a.cursor - b.cursor).forEach(event => this.applyEvent(event));
    }

    /**
     * Takes in one event of this project. An event at or before the cursor is already in the snapshot (or was
     * applied), so it is skipped; one that arrives while the first snapshot loads waits for it.
     */
    applyEvent(event: ClowdyEvent): void {
        if (this.status === 'loading') {
            if (event.data.type === 'backend.taskUpdate') {
                // The daemon snapshot's cursor covers its own tasks. It cannot replace these updates to the shared board.
                if (event.cursor > this.cursor) this.source?.applyAgentTaskUpdate(event.data);
                return;
            }
            this.#queue.push(event);

            return;
        }

        if (this.status === 'failed' || event.cursor <= this.cursor) return;

        this.#apply(event.data, event.cursor);
        this.cursor = event.cursor;
    }

    #apply(data: EventData, cursor: number): void {
        // The tasks, labels and comments of a Space of a backend are the backend's: what the daemon says of its own store for the project does not reach the board.
        if (this.source && isLocalTaskEvent(data)) return;

        switch (data.type) {
            case 'backend.taskUpdate':
                this.source?.applyAgentTaskUpdate(data);
                break;
            case 'project.upserted':
                this.project = data.project;

                if (!this.source) this.statuses = data.statuses;

                break;
            case 'task.label.upserted': {
                const known = this.labels.some(label => label.id === data.label.id);

                // A label keeps its place in the order it was made when it is renamed or recolored.
                this.labels = known
                    ? this.labels.map(label => (label.id === data.label.id ? data.label : label))
                    : [...this.labels, data.label];
                break;
            }
            case 'task.label.deleted':
                // The tasks that carried it came before in their own `task.upserted` events, without it.
                this.labels = this.labels.filter(label => label.id !== data.labelId);
                break;
            case 'chat.upserted': {
                if (this.#automationChats.owns(data.chat)) break;
                // An earlier create event must not clear a run ID already confirmed by Send.
                const runId = data.creationRequestId && this.chats.get(data.chat.id)?.orchestratorRunId;
                this.chats.set(
                    data.chat.id,
                    runId && !data.chat.orchestratorRunId ? { ...data.chat, orchestratorRunId: runId } : data.chat
                );
                if (data.creationRequestId) this.chatCreationRequests.set(data.creationRequestId, data.chat.id);
                break;
            }
            case 'chat.deleted': {
                const gone = new Set(data.runIds);

                this.chats.delete(data.chatId);
                this.#deletedChats.add(data.chatId);
                for (const [requestId, chatId] of this.chatCreationRequests) {
                    if (chatId === data.chatId) this.chatCreationRequests.delete(requestId);
                }
                this.chatPullRequestsRevisions.delete(data.chatId);
                this.chatOutputsRevisions.delete(data.chatId);
                this.chatCiRevisions.delete(data.chatId);
                gone.forEach(runId => this.runs.delete(runId));

                for (const [key, link] of this.chatTaskLinks)
                    if (link.chatId === data.chatId) this.chatTaskLinks.delete(key);

                for (const [key, link] of this.runTaskLinks) if (gone.has(link.runId)) this.runTaskLinks.delete(key);

                break;
            }
            case 'task.upserted':
                // The snapshot has no archived tasks, so an archived one is off the board here too; restoring it sends the task again without `archivedAt`.
                // Its chat and run links stay (a restore sends no link events); the derived lists ignore the links of a task the map does not hold.
                if (data.task.archivedAt === undefined) {
                    // Back on the board, or new: either way the archive may have lost it.
                    if (this.archivedKnown.delete(data.task.id) || !this.tasks.has(data.task.id))
                        this.archiveRevision++;

                    this.tasks.set(data.task.id, data.task);
                    this.#taskIdsByKey.set(data.task.key, data.task.id);
                } else {
                    this.tasks.delete(data.task.id);
                    this.rememberArchived([data.task]);
                    this.archiveRevision++;
                }

                this.#bumpEvents(data.task.id);
                break;
            case 'task.deleted': {
                // A task that is not on the board is in the archive, or nowhere.
                if (!this.tasks.has(data.taskId)) this.archiveRevision++;

                const deleted = this.taskById(data.taskId);

                this.archivedKnown.delete(data.taskId);
                this.tasks.delete(data.taskId);
                this.#forgetKey(deleted);
                this.#dropLinks(link => link.taskId === data.taskId);
                this.#bumpComments(data.taskId);
                this.#bumpEvents(data.taskId);
                break;
            }
            case 'task.attachment.upserted':
                this.#bumpComments(data.attachment.taskId);
                break;
            case 'task.attachment.deleted':
                this.#bumpComments(data.taskId);
                break;
            case 'task.comment.upserted':
                this.#bumpComments(data.comment.taskId);
                break;
            case 'task.comment.deleted':
                this.#bumpComments(data.taskId);
                break;
            case 'task.event.added':
                this.#bumpEvents(data.event.taskId);
                break;
            case 'chat.pullRequests.changed':
                this.#bumpChatPullRequests(data.chatId);
                break;
            case 'chat.outputs.changed':
                this.chatOutputsRevisions.set(data.chatId, (this.chatOutputsRevisions.get(data.chatId) ?? 0) + 1);
                break;
            case 'chat.ci.changed':
                this.chatCiRevisions.set(data.chatId, (this.chatCiRevisions.get(data.chatId) ?? 0) + 1);
                break;
            case 'run.upserted':
                if (this.#automationChats.ownsRun(data.run)) break;
                this.runs.set(data.run.id, data.run);
                break;
            case 'stream.truncated': {
                // The stream itself belongs to `StreamStore`; the sub-agent runs the dropped part started are gone from the daemon.
                const gone = new Set(data.removedRunIds);

                gone.forEach(runId => this.runs.delete(runId));

                for (const [key, link] of this.runTaskLinks) if (gone.has(link.runId)) this.runTaskLinks.delete(key);

                break;
            }
            case 'link.chatTask':
                if (data.present) {
                    this.chatTaskLinks.set(chatLinkKey(data.link), data.link);
                    // An agent-created backend task may not be on the board yet when its chat link arrives.
                    // Avoid bypassing startup deferral before initial board hydration has completed.
                    if (!this.tasks.has(data.link.taskId) && this.source?.loaded)
                        void this.source.refresh({ force: true });
                } else {
                    this.chatTaskLinks.delete(chatLinkKey(data.link));
                }

                break;
            case 'link.runTask':
                if (data.present) this.runTaskLinks.set(runLinkKey(data.link), data.link);
                else this.runTaskLinks.delete(runLinkKey(data.link));

                break;
            case 'artifact.added':
                this.artifactsRevision++;
                break;
            // Stream items belong to `StreamStore`; notices, client-state sync, and a deleted project are handled by the root store.
            case 'project.deleted':
            case 'stream.item':
            case 'chatRead.upserted':
            case 'composerDraft.upserted':
            case 'composerDraft.deleted':
            case 'newChatDraft.upserted':
            case 'newChatDraft.deleted':
            case 'projectOrder.upserted':
            case 'worktreeNames.upserted':
            case 'notice':
                break;
        }
    }

    /**
     * The board of the backend, taken in whole. A task whose revision did not move stays the object it was, so what shows it does not draw again.
     * `isRead` is off when this window changed the board it had: what is beside the board has not moved then.
     */
    applyBoard(board: MappedBoard, { isRead = true }: { isRead?: boolean } = {}): void {
        if (JSON.stringify(board.statuses) !== JSON.stringify(this.statuses)) this.statuses = board.statuses;

        if (JSON.stringify(board.labels) !== JSON.stringify(this.labels)) this.labels = board.labels;

        const ids = new Set(board.tasks.map(task => task.id));
        let hasMoved = false;
        for (const task of board.tasks) {
            const extras = board.extras.get(task.id)!;
            const held = this.backendExtras.get(task.id);
            this.archivedKnown.delete(task.id);

            if (
                this.tasks.has(task.id) &&
                held?.revision === extras.revision &&
                JSON.stringify(this.tasks.get(task.id)?.assignees) === JSON.stringify(task.assignees) &&
                held.pending === extras.pending
            ) {
                // A claim moves without the task's revision: the extras follow it, and the task stays the object it was.
                if (JSON.stringify(held.claim) !== JSON.stringify(extras.claim))
                    this.backendExtras.set(task.id, extras);

                continue;
            }

            hasMoved ||= !this.tasks.has(task.id);
            this.tasks.set(task.id, task);
            this.backendExtras.set(task.id, extras);
            this.#taskIdsByKey.set(task.key, task.id);
        }

        for (const task of [...this.tasks.values()]) {
            if (ids.has(task.id)) continue;

            hasMoved = true;
            this.tasks.delete(task.id);
            this.backendExtras.delete(task.id);
            this.#forgetKey(task);
        }

        // The comments of a task are read from the backend, and a comment moves the Space's revision without the task's: every read of a board that moved may bring new ones.
        if (isRead) {
            this.commentsReload++;
            this.eventsReload++;
        }

        // Archived tasks may change without moving any task on the active board.
        if (isRead || hasMoved) this.archiveRevision++;

        if ((this.backendOnly || this.#loadId === 0) && this.status !== 'ready') this.status = 'ready';
    }

    /** A task the backend deleted: gone from the board, the archive the window knows and the keys. */
    removeBackendTask(taskId: TaskId): void {
        const deleted = this.taskById(taskId);

        this.tasks.delete(taskId);
        this.backendExtras.delete(taskId);
        this.archivedKnown.delete(taskId);
        this.#forgetKey(deleted);
        this.#bumpComments(taskId);
        this.#bumpEvents(taskId);
        this.archiveRevision++;
    }

    /**
     * Takes the tasks from a backend Space (or back from the daemon with `undefined`). The daemon's tasks leave the board at once and the backend's arrive with its
     * first read; going back reads the snapshot again.
     */
    /** Evicts all collaboration data held by a Space whose membership was lost. */
    forgetBackendData(): void {
        this.source?.dispose();
        this.tasks.clear();
        this.backendExtras.clear();
        this.archivedKnown.clear();
        this.#taskIdsByKey.clear();
        this.#unresolvedKeys.clear();
        this.#reading.clear();
        this.commentsRevisions.clear();
        this.commentsReload++;
        this.eventsRevisions.clear();
        this.eventsReload++;
        this.archiveRevision++;
        this.statuses = [];
        this.labels = [];
    }

    useSource(source: BackendTaskSource | undefined, options?: AttachTaskSourceOptions): void {
        this.source?.dispose();
        this.source = source;
        this.tasks.clear();
        this.backendExtras.clear();
        this.archivedKnown.clear();
        this.#taskIdsByKey.clear();
        // Keys and ids asked of the other store say nothing of this one; reads still in flight are dropped when they answer (`#readKey`, `#fetchTask`).
        this.#unresolvedKeys.clear();
        this.#reading.clear();
        this.archiveRevision++;
        this.statuses = [];
        this.labels = [];

        if (source) source.attach(this, options);
        else void this.load();
    }

    /** Whether the board runs on a backend: the daemon refuses its task commands, and the archive and the other local features are off. */
    get isBackendSpace(): boolean {
        return this.source !== undefined;
    }

    /** The live claims of the backend's tasks as the runs the board's "working" chips draw, by task. */
    get claimRunsByTask(): Map<TaskId, Run[]> {
        const runs = new Map<TaskId, Run[]>();

        for (const [taskId, extras] of this.backendExtras) {
            if (extras.claim && ['pending', 'accepted'].includes(extras.claim.state))
                runs.set(taskId, [claimRun(this.id, extras.claim)]);
        }

        return runs;
    }

    /** The folders of the backend Space as the references of its tasks name them, for reading: the Space has them by name, not by a path on this computer. */
    get referenceFolders(): ProjectFolder[] {
        return [...(this.source?.folderNames ?? [])].map(([id, name]) => ({ id, path: name }));
    }

    bumpComments(taskId: TaskId): void {
        this.#bumpComments(taskId);
    }

    #bumpComments(taskId: TaskId): void {
        this.commentsRevisions.set(taskId, (this.commentsRevisions.get(taskId) ?? 0) + 1);
    }

    #bumpEvents(taskId: TaskId): void {
        this.eventsRevisions.set(taskId, (this.eventsRevisions.get(taskId) ?? 0) + 1);
    }

    #bumpChatPullRequests(chatId: ChatId): void {
        this.chatPullRequestsRevisions.set(chatId, (this.chatPullRequestsRevisions.get(chatId) ?? 0) + 1);
    }

    #dropLinks(matches: (link: { taskId: TaskId }) => boolean): void {
        for (const [key, link] of this.chatTaskLinks) if (matches(link)) this.chatTaskLinks.delete(key);

        for (const [key, link] of this.runTaskLinks) if (matches(link)) this.runTaskLinks.delete(key);
    }

    /* --------------------------------- Derived --------------------------------- */

    /** Chats, most recently active first. */
    get chatList(): Chat[] {
        return [...this.chats.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    }

    /** The threads of each chat (`Chat.parentChatId`), archived ones too, in the order they were made. A chat with none has no entry. */
    get threadsByParent(): Map<ChatId, Chat[]> {
        const threads = [...this.chats.values()]
            .filter(chat => chat.parentChatId !== undefined)
            .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));

        return group(threads, chat => chat.parentChatId!);
    }

    /** The threads a chat started directly, archived ones too, oldest first. */
    threadsOf(chatId: ChatId): Chat[] {
        return this.threadsByParent.get(chatId) ?? [];
    }

    /** Every thread below a chat, at any depth and archived ones too: what goes with it when it is deleted. */
    threadsBelow(chatId: ChatId): Chat[] {
        const found: Chat[] = [];
        const seen = new Set<ChatId>([chatId]);

        for (let index = -1; index < found.length; index++) {
            for (const thread of this.threadsOf(index < 0 ? chatId : found[index].id)) {
                // Chats form a tree by contract; the guard keeps a corrupt parent cycle from looping.
                if (seen.has(thread.id)) continue;

                seen.add(thread.id);
                found.push(thread);
            }
        }

        return found;
    }

    /** The project's labels by id: what a task's `labelIds` are read through. A label that is not here (one deleted a moment ago) is left out of what a view draws. */
    get labelById(): Map<TaskLabelId, TaskLabel> {
        return new Map(this.labels.map(label => [label.id, label]));
    }

    get taskList(): Task[] {
        return [...this.tasks.values()].map(task => this.#withPendingStatus(task)).sort(byNumber);
    }

    /**
     * Remembers archived tasks the window has read (`archivedKnown`), the latest read last, and lets the ones read longest ago go past `ARCHIVED_MEMORY_LIMIT`.
     * A task without `archivedAt`, or one the board holds, is not archived and is left out.
     */
    rememberArchived(tasks: readonly Task[]): void {
        for (const task of tasks) {
            if (task.archivedAt === undefined || this.tasks.has(task.id)) continue;

            // Deleted first, so a task read again moves to the end of the order the oldest are dropped in.
            this.archivedKnown.delete(task.id);
            this.archivedKnown.set(task.id, task);
            this.#taskIdsByKey.set(task.key, task.id);
        }

        const excess = this.archivedKnown.size - ARCHIVED_MEMORY_LIMIT;

        if (excess > 0) {
            for (const task of [...this.archivedKnown.values()].slice(0, excess)) {
                this.archivedKnown.delete(task.id);
                this.#forgetKey(task);
            }
        }
    }

    /** The task on the board, else the archived one the window knows. Not the daemon's: `readTask` is. */
    taskById(taskId: TaskId): Task | undefined {
        const task = this.tasks.get(taskId);
        return task ? this.#withPendingStatus(task) : this.archivedKnown.get(taskId);
    }

    #withPendingStatus(task: Task): Task {
        const pending = this.source?.pendingStatus(task, this.statuses);
        return pending && pending.id !== task.statusId ? { ...task, statusId: pending.id } : task;
    }

    /**
     * The task a key like `CAR-24` names, on the board or among the archived tasks the window knows: what a mention or a chip resolves a key with. It answers at once, and
     * for a key it does not know that has the shape of this project's keys it also starts one read of the task from the Space's backend, which is how a key
     * of an archived task the window never saw becomes a chip: the task is remembered when it is archived, and whatever read the answer through here draws again. Text
     * that is not a key of this project asks nothing, so any code span may be passed.
     */
    taskOfKey(key: string): Task | undefined {
        const held = this.#heldTaskOfKey(key);

        if (held) return held;

        // Read for the redraw: a key that is text now is asked again once this changes.
        void this.keysRevision;

        if (
            this.#mayBeKey(key) &&
            !this.#readingKeys.has(key) &&
            !this.#waitingKeys.has(key) &&
            !this.#unresolvedKeys.has(key)
        ) {
            this.#waitingKeys.add(key);
            this.#startKeyReads();
        }

        return undefined;
    }

    #heldTaskOfKey(key: string): Task | undefined {
        const taskId = this.#taskIdsByKey.get(key);

        return taskId === undefined ? undefined : this.taskById(taskId);
    }

    /** Lets go of the key of a task that left the board and `archivedKnown`. */
    #forgetKey(task: Task | undefined): void {
        if (!task || this.taskById(task.id) || this.#taskIdsByKey.get(task.key) !== task.id) return;

        this.#taskIdsByKey.delete(task.key);
    }

    /** Starts the reads that wait for a place, as many as `KEY_READS_AT_ONCE` allows, the keys asked for first going first. */
    #startKeyReads(): void {
        for (const key of this.#waitingKeys) {
            if (this.#readingKeys.size >= KEY_READS_AT_ONCE) return;

            this.#waitingKeys.delete(key);
            this.#readingKeys.add(key);
            void this.#readKey(key);
        }
    }

    /** Whether the project is loaded, so the board is known and a key it lacks may be an archived task, and `key` is `<this project's prefix>-<number>`, the prefix in any case. */
    #mayBeKey(key: string): boolean {
        if (this.status !== 'ready') return false;

        const dash = key.lastIndexOf('-');

        // Task numbers start at 1 and have no leading zero.
        return (
            dash > 0 &&
            /^[1-9]\d*$/.test(key.slice(dash + 1)) &&
            key.slice(0, dash).toUpperCase() === this.project.taskPrefix.toUpperCase()
        );
    }

    /**
     * Reads the task of `key` and remembers it when it is archived and not on the board (a task that is not archived is the board's, and its event may come after the
     * reply). It never rejects. A key that still names no task the window knows afterwards (a 404, a failed read, a task of the board, a key in another case than the
     * task's) is not asked again until a snapshot is taken in. A read that ends after a snapshot began before it, and its key is read again.
     */
    async #readKey(key: string): Promise<void> {
        const snapshots = this.#snapshots;
        const source = this.source;

        try {
            const task = source
                ? await source.task(key)
                : (await this.transport.getTaskDetailByKey?.(this.id, key))?.task;

            // A Space linked or unlinked meanwhile: the answer is of the store the project no longer shows.
            if (task && task.projectId === this.id && source === this.source) this.rememberArchived([task]);
        } catch {
            // No such task, or a daemon out of reach: both are settled below, and a key that is not a task stays text.
        }

        this.#readingKeys.delete(key);

        if (!this.#heldTaskOfKey(key)) {
            // A read that began before a snapshot may describe what the snapshot has replaced: it is not held against its key, which is read again instead.
            if (snapshots !== this.#snapshots || source !== this.source) this.#waitingKeys.add(key);
            else this.#markUnresolved(key);
        }

        this.#startKeyReads();
    }

    #markUnresolved(key: string): void {
        this.#unresolvedKeys.delete(key);
        this.#unresolvedKeys.add(key);

        if (this.#unresolvedKeys.size > UNRESOLVED_KEYS_LIMIT)
            this.#unresolvedKeys.delete(this.#unresolvedKeys.values().next().value as string);
    }

    /**
     * The task for an id the board does not hold: an archived one, read from the Space's backend and remembered, or the one the window knows. Resolves to
     * `undefined` when the daemon has no such task, or it belongs to another project, and rejects for any other failure. A task the daemon has that is not archived
     * is returned and not remembered: the board has it, or is about to (the event can come after the reply that made it).
     */
    readTask(taskId: TaskId): Promise<Task | undefined> {
        const held = this.taskById(taskId);

        if (held) return Promise.resolve(held);

        let reading = this.#reading.get(taskId);

        if (!reading) {
            const started: Promise<Task | undefined> = this.#fetchTask(taskId).finally(() => {
                if (this.#reading.get(taskId) === started) this.#reading.delete(taskId);
            });

            reading = started;
            this.#reading.set(taskId, reading);
        }

        return reading;
    }

    async #fetchTask(taskId: TaskId): Promise<Task | undefined> {
        const source = this.source;

        try {
            const task = source ? await source.task(taskId) : (await this.transport.getTaskDetail?.(taskId))?.task;

            if (!task || task.projectId !== this.id || source !== this.source) return undefined;

            this.rememberArchived([task]);

            return task;
        } catch (error) {
            if (error instanceof TransportError && error.status === 404) return undefined;

            throw error;
        }
    }

    /**
     * Every status of the workflow has an entry, empty or not, in workflow order. A task whose status is not in
     * the workflow (one removed after the task was filed) is in no entry.
     */
    get tasksByStatus(): Map<string, Task[]> {
        const byStatus = group(this.taskList, task => task.statusId);

        return new Map(this.statuses.map(status => [status.id, byStatus.get(status.id) ?? []]));
    }

    /**
     * A number that differs whenever the comments of the task may have changed: put it in the dependencies of what loads them. It only grows; its value means
     * nothing else.
     */
    commentsRevision(taskId: TaskId): number {
        return this.commentsReload + (this.commentsRevisions.get(taskId) ?? 0);
    }

    /**
     * A number that differs whenever the durable timeline events of the task may have changed (`task.event.added`, `task.upserted`, `task.deleted`, or a reload).
     */
    eventsRevision(taskId: TaskId): number {
        return this.eventsReload + (this.eventsRevisions.get(taskId) ?? 0);
    }

    chatPullRequestsRevision(chatId: ChatId): number {
        return this.chatExtrasReload + (this.chatPullRequestsRevisions.get(chatId) ?? 0);
    }

    chatOutputsRevision(chatId: ChatId): number {
        return this.chatExtrasReload + (this.chatOutputsRevisions.get(chatId) ?? 0);
    }

    chatCiRevision(chatId: ChatId): number {
        return this.chatExtrasReload + (this.chatCiRevisions.get(chatId) ?? 0);
    }

    // The links of a task the map does not hold (an archived one, whose links the daemon keeps) are ignored by the four lists below and by `linksOfRun`.

    get runsByTask(): Map<TaskId, Run[]> {
        return this.#join(
            this.runTaskLinks.values(),
            link => link.taskId,
            link => (this.tasks.has(link.taskId) ? this.runs.get(link.runId) : undefined),
            byCreatedAt
        );
    }

    get tasksByRun(): Map<RunId, Task[]> {
        return this.#join(
            this.runTaskLinks.values(),
            link => link.runId,
            link => this.tasks.get(link.taskId),
            byNumber
        );
    }

    get tasksByChat(): Map<ChatId, Task[]> {
        return this.#join(
            this.chatTaskLinks.values(),
            link => link.chatId,
            link => {
                const task = this.tasks.get(link.taskId);
                return task && this.#withPendingStatus(task);
            },
            byNumber
        );
    }

    get chatsByTask(): Map<TaskId, Chat[]> {
        return this.#join(
            this.chatTaskLinks.values(),
            link => link.taskId,
            link => (this.tasks.has(link.taskId) ? this.chats.get(link.chatId) : undefined),
            (a, b) => b.updatedAt - a.updatedAt
        );
    }

    /** Runs linked to the task, whatever the relation (`assigned` or `created`), by when they were made. */
    runsOfTask(taskId: TaskId): Run[] {
        return this.runsByTask.get(taskId) ?? [];
    }

    tasksOfRun(runId: RunId): Task[] {
        return this.tasksByRun.get(runId) ?? [];
    }

    tasksOfChat(chatId: ChatId): Task[] {
        return this.tasksByChat.get(chatId) ?? [];
    }

    chatsOfTask(taskId: TaskId): Chat[] {
        return this.chatsByTask.get(taskId) ?? [];
    }

    /** The links of one run, for the relation (`assigned`, `created`) that a bare task list loses. */
    linksOfRun(runId: RunId): RunTaskLink[] {
        return [...this.runTaskLinks.values()].filter(link => link.runId === runId && this.tasks.has(link.taskId));
    }

    #join<L, T>(
        links: Iterable<L>,
        keyOf: (link: L) => string,
        target: (link: L) => T | undefined,
        order: (a: T, b: T) => number
    ): Map<string, T[]> {
        const joined = new Map<string, T[]>();

        for (const link of links) {
            const entity = target(link);

            if (entity === undefined) continue;

            const key = keyOf(link);
            const list = joined.get(key) ?? [];

            // The same run may be linked to a task twice (`assigned` and `created`).
            if (!list.includes(entity)) list.push(entity);

            joined.set(key, list);
        }

        joined.forEach(list => list.sort(order));

        return joined;
    }
}
