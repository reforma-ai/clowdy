import type { AutomationRun } from './automations';
import type { BackendTask, MemorySettings } from './backend';
import type { WorkerBackendLink } from './backendWorker';
import type { DelegationSettings } from './commands';
import type {
    Artifact,
    AutopilotLevelProfiles,
    Chat,
    ChatId,
    ChatReadState,
    ChatTaskLink,
    DocsFolder,
    FolderId,
    Project,
    ProjectId,
    ProjectUiOrder,
    Run,
    RunId,
    RunTaskLink,
    StreamItem,
    SyncedComposerDraft,
    SyncedNewChatDraft,
    Task,
    TaskAttachment,
    TaskComment,
    TaskEvent,
    TaskId,
    TaskLabel,
    TaskLabelId,
    TaskStatus,
    WorkflowCall,
    WorkflowRun,
    WorkflowRunId,
    WorkspaceId,
    WorktreeNamesDocument,
    WorktreeStart,
} from './domain';
import type { GitChecks } from './git';
import type { MessageDescriptor } from './messages';
import type { RunConcurrency } from './runConcurrency';

/**
 * The daemon's change feed. Every event has a strictly increasing `cursor`; a client that stores the cursor of
 * its snapshot and then consumes events after it sees every change exactly once, in order.
 * Events carry whole entities (upserts), so applying one twice is harmless.
 */
export interface EventBase {
    cursor: number;
    at: number;
    projectId: string;
}

export type ClowdyEvent = EventBase & { data: EventData };

export type BackendTaskUpdate =
    | { phase: 'pending'; taskRef: string; status: string }
    | { phase: 'committed'; task: BackendTask }
    | { phase: 'failed' };

export type EventData =
    | { type: 'project.upserted'; project: Project; statuses: TaskStatus[] }
    /** The project (the event's `projectId`) gained, changed, or lost its backend Space link. */
    | { type: 'project.spaceLink.changed'; link: WorkerBackendLink | null }
    /** The project (the event's `projectId`) and everything in it is gone from the daemon; its folder is untouched. */
    | { type: 'project.deleted' }
    | { type: 'settings.worktreeStart.changed'; value: WorktreeStart }
    | { type: 'settings.autopilotProfiles.changed'; profiles: Partial<AutopilotLevelProfiles> }
    | { type: 'chat.upserted'; chat: Chat; creationRequestId?: string }
    /** The chat and `runIds` (its orchestrator and every run below it, with their streams and task links) are gone. */
    | { type: 'chat.deleted'; chatId: string; runIds: string[] }
    /** Pull requests linked to `chatId` (or discovered from its descendant threads) changed. */
    | { type: 'chat.pullRequests.changed'; chatId: ChatId }
    /** The outputs of the top-level chat `chatId` (`ChatOutput`), its own or a thread's, changed. */
    | { type: 'chat.outputs.changed'; chatId: ChatId }
    /** The CI that the top-level chat `chatId` follows (`ChatCiRun`), or what is known of it, changed. */
    | { type: 'chat.ci.changed'; chatId: ChatId }
    /** The CI of a pull request that the project shows changed: its counts now, and a reason to read `git/pull-request-ci` again for who shows more. */
    | { type: 'pullRequest.ci.changed'; url: string; checks: GitChecks }
    /**
     * A task was made or changed. One carrying `archivedAt` is in the archive and a client takes it off the board (a task archived with what is inside it
     * gets one event each); the event of a task that came back has no `archivedAt`.
     */
    | { type: 'task.upserted'; task: Task }
    /** An agent's write to its project's shared task board, visible to the run's user. */
    | {
          type: 'backend.taskUpdate';
          backendId: string;
          spaceId: string;
          runId: RunId;
          operationId: string;
          update: BackendTaskUpdate;
      }
    /** The task is gone, its comments with it (there is no `task.comment.deleted` for each): a client drops what it holds of them. */
    | { type: 'task.deleted'; taskId: TaskId }
    /** A label was made, renamed or recolored. Its tasks are not announced: they hold its id, which did not change. */
    | { type: 'task.label.upserted'; label: TaskLabel }
    /** A label was deleted. Each task that carried it comes in its own `task.upserted` without it, just before this event. */
    | { type: 'task.label.deleted'; labelId: TaskLabelId }
    /** A comment was added or its body changed. A client that has loaded the task's comments puts it in; one that has not ignores it. */
    | { type: 'task.comment.upserted'; comment: TaskComment }
    /** A comment was deleted (the person's command). A task that goes takes its comments with `task.deleted` instead. */
    | { type: 'task.comment.deleted'; taskId: TaskId; commentId: string }
    /** A durable task timeline event was recorded. */
    | { type: 'task.event.added'; event: TaskEvent }
    /** A file was put on a task (an upload, a chat file linked, an undo). A client that shows the task puts it in by `attachment.id`. */
    | { type: 'task.attachment.upserted'; attachment: TaskAttachment }
    /** A file was taken off a task. A task that goes takes its files with `task.deleted` instead. */
    | { type: 'task.attachment.deleted'; taskId: TaskId; attachmentId: string }
    | { type: 'run.upserted'; run: Run }
    /** A workflow run was made or changed (its state, phase, result, restart count or the notice to its origin). The run is gone with the chat that started it: see `chat.deleted`. */
    | { type: 'workflow.run.upserted'; run: WorkflowRun }
    /** A call of a workflow run was made or changed (its state, attempts, worker chats or result). */
    | { type: 'workflow.call.upserted'; runId: WorkflowRunId; call: WorkflowCall }
    /** An automation run was created or changed. */
    | { type: 'automation.run.upserted'; run: AutomationRun }
    /**
     * A stream item was appended or updated in place (streaming text, a tool changing state, an answered question). It carries the whole item, and the log keeps only the newest
     * event of an item, so a client that was away, or reads slower than the daemon writes, may get the last write of an item without the ones before it: apply it by `item.id`, and
     * never wait for a write that is not the last.
     */
    | { type: 'stream.item'; item: StreamItem }
    /**
     * The stream of `runId` lost every item from `fromSeq` on (an edit of a message rewrote the chat from there), and the sub-agent runs `removedRunIds` that
     * the dropped part had started are gone with their streams. Items before `fromSeq` stay as they are; the next item of the stream may take the number
     * `fromSeq` again, under a new id. A client drops the items of `runId` from `fromSeq` on and forgets the runs.
     */
    | { type: 'stream.truncated'; runId: RunId; fromSeq: number; removedRunIds: RunId[] }
    | { type: 'link.chatTask'; link: ChatTaskLink; present: boolean }
    | { type: 'link.runTask'; link: RunTaskLink; present: boolean }
    | { type: 'artifact.added'; artifact: Artifact }
    /**
     * The skills this project's runs see changed: a skill folder was edited, or a user skill was switched.
     * User-level changes are announced once per project. Clients refetch `GET /v1/skills`.
     */
    | { type: 'skills.changed' }
    /**
     * Clowdy-configured MCP servers changed (added, updated, toggled, or removed).
     * Global changes are announced once per project; Space changes to that project. Clients refetch `GET /v1/mcp`.
     */
    | { type: 'mcp.changed' }
    /** The agents the daemon can run changed (one was added, removed, switched, or found again). Clients refetch `GET /v1/agents`. */
    | { type: 'agents.changed' }
    /** The models an agent offers changed after a background refresh. Clients reload that agent's model list when opened. */
    | { type: 'models.changed'; agentId: string }
    /** What Settings > Source control > GitHub shows changed (a program installed or being installed, a sign-in that printed its code or ended). Clients refetch `GET /v1/github`. */
    | { type: 'github.changed' }
    /** What Settings > Source control > GitLab shows changed (`glab` installed, a sign-in that printed its code or ended, a host added). Clients refetch `GET /v1/gitlab`. */
    | { type: 'gitlab.changed' }
    /** What Settings > Developer tools shows changed (a tool installed, being installed, or ignored). Clients refetch `GET /v1/tools`. */
    | { type: 'tools.changed' }
    /** Background Git activity updated a folder checkout or worktree. Clients refresh Git status for that place. */
    | { type: 'git.changed'; folderId?: FolderId; workspaceId?: WorkspaceId }
    /** Per-actor chat read state for the event's `projectId`. Carries the full project read state so log coalescing is lossless. */
    | { type: 'chatRead.upserted'; readState: ChatReadState }
    /** Per-actor synced draft for an existing chat or `ask_user` question. */
    | { type: 'composerDraft.upserted'; draft: SyncedComposerDraft }
    /** A per-actor synced existing-chat or `ask_user` question draft was removed. */
    | { type: 'composerDraft.deleted'; chatId: ChatId; key: string }
    /** Per-actor synced pre-creation new-chat draft. */
    | { type: 'newChatDraft.upserted'; draft: SyncedNewChatDraft }
    /** A per-actor synced new-chat draft was removed. */
    | { type: 'newChatDraft.deleted'; draftId: string }
    /** Per-actor sidebar worktree and root chat order for the event's `projectId`. */
    | { type: 'projectOrder.upserted'; uiOrder: ProjectUiOrder }
    /** Per-actor worktree names for the event's `projectId`. Carries the full document. */
    | { type: 'worktreeNames.upserted'; worktreeNames: WorktreeNamesDocument }
    /** Pending daemon sudo elevation requests changed: clients fetch `GET /v1/sudo/requests`. */
    | { type: 'sudo.requests.changed' }
    | { type: 'notice'; level: 'info' | 'warn' | 'error'; text: string; textMessage?: MessageDescriptor };

/** `GET /v1/events` frame names. */
export const SSE_EVENT = 'clowdy';

/**
 * The last frame of a stream that cannot go on: the log no longer holds the events after the stream's position (the pruner removed them). Its data is the
 * details of the 410 that a request for that position now gets (`reason`, `cursor`, `oldest`, `head`), and the stream ends after it. A client that reconnects
 * from the cursor it has reads that 410 and takes a new snapshot.
 */
export const SSE_RESYNC_EVENT = 'resync';

/** Events for a project plus the docs tree: what `GET /v1/projects/:id/snapshot` returns, as of `cursor`. `tasks` leaves out the archived ones (`TaskArchivePage`). */
export interface ProjectSnapshot {
    cursor: number;
    project: Project;
    statuses: TaskStatus[];
    /** The project's labels, `Blocked` among them, in the order they were made. */
    labels: TaskLabel[];
    chats: Chat[];
    tasks: Task[];
    runs: Run[];
    chatTaskLinks: ChatTaskLink[];
    runTaskLinks: RunTaskLink[];
    /** Per-actor synced existing-chat and `ask_user` drafts for this project. */
    composerDrafts?: SyncedComposerDraft[];
    /** Per-actor synced pre-creation new-chat drafts for this project. */
    newChatDrafts?: SyncedNewChatDraft[];
    /** Per-actor synced sidebar worktree and root chat order for this project; absent until saved once. */
    uiOrder?: ProjectUiOrder;
    /** Per-actor worktree names for this project; absent on older daemons. */
    worktreeNames?: WorktreeNamesDocument;
}

export interface RootSnapshot {
    delegation?: DelegationSettings;
    threadLimits?: { maxThreadDepth: number; maxActiveThreads: number; maxThreads: number };
    workflowMaxConcurrentAgents?: number;
    runConcurrency?: RunConcurrency & { maxProcesses?: number };
    branchPrefix?: string;
    worktreeStart?: WorktreeStart;
    /** Agent memory on this daemon (`settings.setMemory`). Absent from a daemon without memory. */
    memory?: MemorySettings;
    autopilotProfiles?: Partial<AutopilotLevelProfiles>;
    cursor: number;
    projects: Project[];
    /** Compact chat and run data for activity across spaces, at the same cursor. */
    activity?: ActivitySnapshot;
    /** Space links visible to this actor for projects included in this snapshot. */
    spaceLinks?: WorkerBackendLink[];
    /** The home folder of the person the daemon runs as: where a path is shown as `~`. Absent from a daemon that does not tell it. */
    home?: string;
}

export type ActivityChat = Pick<
    Chat,
    | 'id'
    | 'projectId'
    | 'title'
    | 'engine'
    | 'orchestratorRunId'
    | 'parentChatId'
    | 'automationRunId'
    | 'sideChat'
    | 'archivedAt'
    | 'completion'
    | 'intermediateReply'
    | 'workPending'
>;
export type ActivityRun = Pick<
    Run,
    | 'id'
    | 'projectId'
    | 'rootRunId'
    | 'parentRunId'
    | 'chatId'
    | 'name'
    | 'summary'
    | 'status'
    | 'awaitingUser'
    | 'attentionSeq'
    | 'autoAnswer'
    | 'archivedAt'
    | 'finishedAt'
> &
    Partial<Pick<Run, 'engine' | 'workPlan'>>;
export interface ActivityComposerDraft {
    projectId: ProjectId;
    chatId: ChatId;
    key: string;
    updatedAt: number;
}

export interface ActivityNewChatDraft {
    id: string;
    projectId: ProjectId;
    title: string;
    hasContent: boolean;
    updatedAt: number;
}

export interface ActivitySnapshot {
    /** The daemon emits durable whole-chat completion generations. */
    chatCompletions?: boolean;
    /** The daemon takes `failure:<chatId>` in a read state (`failureReadId`). An older one refuses the whole update for it. */
    failureReads?: true;
    /** The daemon accepts seen question generations without changing attention state. */
    questionReads?: true;
    chats: ActivityChat[];
    runs: ActivityRun[];
    /** Per-actor chat read state indexed by `ProjectId`. Present on daemons that support synced read state. */
    readStates?: Record<ProjectId, ChatReadState>;
    /** Lightweight indicators for per-actor synced existing-chat and `ask_user` drafts with content. */
    drafts?: ActivityComposerDraft[];
    /** Lightweight indicators for per-actor synced new-chat drafts. */
    newDrafts?: ActivityNewChatDraft[];
}

/**
 * The documents of a project: one entry per folder, in the project's order (the main folder first). A folder other than the main one that cannot be
 * read (it is missing) is left out.
 */
export type DocsTree = DocsFolder[];
