import type { BackendResolvedSettings, BackendSettingsDocument } from './backendSettings';
import type { AiMember, Run, StreamItem, TaskAssignee, TaskEstimate, TaskPriority } from './domain';

/** Collaboration authority has an independent version from the execution daemon. */
export const BACKEND_PROTOCOL_VERSION = 1;
export type BackendId = string;
export type BackendUserId = string;
export type BackendTeamId = string;
export type BackendSpaceId = string;
export type BackendFolderId = string;
export type BackendMachineId = string;
export interface BackendScope {
    backendId: BackendId;
    spaceId: BackendSpaceId;
}
export interface BackendExecutionRef extends BackendScope {
    machineId: BackendMachineId;
    chatId: string;
    runId?: string;
}
export interface BackendUser {
    id: BackendUserId;
    name: string;
    avatar?: BackendProfileAvatar;
    /** Server administrator listings only: a disabled account authenticates nowhere and reaches no Organization. */
    disabled?: boolean;
}
/** An Organization (stored as a team; the ID is stable). */
export interface BackendTeam {
    id: BackendTeamId;
    name: string;
    /** The caller's role, in a member's own listing. */
    role?: BackendRole;
}
export type BackendRole = 'admin' | 'member';
/** `all`: every Space of the Organization, including later ones. `selected`: only `spaceIds`. Administrators always have `all`. */
export type BackendSpaceAccess = 'all' | 'selected';
export interface BackendMembership {
    teamId: BackendTeamId;
    userId: BackendUserId;
    role: BackendRole;
    spaceAccess: BackendSpaceAccess;
    /** The granted Spaces of a `selected` membership. */
    spaceIds?: BackendSpaceId[];
}
/** A membership change. Omitting `spaceAccess` keeps the current scope (`all` for a new membership). */
export interface BackendMembershipInput {
    teamId: BackendTeamId;
    userId: BackendUserId;
    role: BackendRole;
    spaceAccess?: BackendSpaceAccess;
    spaceIds?: BackendSpaceId[];
}
/** Who made an administrative change: the server's administrative credential, an Organization administrator or the backend itself. */
export type BackendAuditActor = { kind: 'admin' } | { kind: 'user'; userId: BackendUserId } | { kind: 'system' };
export type BackendAuditAction =
    | 'machine.workspace-session-opened'
    | 'machine.workspace-session-closed'
    | 'invitation.issued'
    | 'invitation.accepted'
    | 'invitation.revoked'
    | 'invitation.expired'
    | 'space.created'
    | 'space.updated'
    | 'organization.created'
    | 'membership.set'
    | 'membership.removed'
    | 'user.created'
    | 'user.disabled'
    | 'user.enabled'
    | 'credential.reset'
    | 'backend.upgraded'
    | 'account.link-issued'
    | 'account.revoked'
    | 'account.password-set'
    | 'account.login-denied'
    | 'session.expired'
    | 'session.created'
    | 'session.revoked'
    | 'credential.revoked'
    | 'desktop.started'
    | 'desktop.authorized'
    | 'desktop.cancelled'
    | 'desktop.completed'
    | 'account.email-verified'
    | 'account.password-reset'
    | 'account.identity-linked'
    | 'account.identity-unlinked'
    | 'machine.workspace-granted'
    | 'machine.workspace-revoked';
/** An administrative change, kept for audit. Never carries credentials. */
export interface BackendAuditEvent {
    seq: number;
    at: number;
    actor: BackendAuditActor;
    action: BackendAuditAction;
    teamId: BackendTeamId | null;
    userId: BackendUserId | null;
    detail: Record<string, unknown>;
}
export interface BackendSpace {
    archivedAt?: number | null;
    id: BackendSpaceId;
    teamId: BackendTeamId;
    name: string;
}
export type BackendPrincipal =
    | { backendId: BackendId; kind: 'client'; userId: BackendUserId }
    | { backendId: BackendId; kind: 'worker'; machineId: BackendMachineId }
    | { backendId: BackendId; kind: 'admin' };
/** Bearer tokens are returned once, never included in entity lists. */
export interface BackendCredential {
    token: string;
    principal: BackendPrincipal;
}
export interface BackendIdentity {
    backendId: BackendId;
    protocol: typeof BACKEND_PROTOCOL_VERSION;
    principal: BackendPrincipal;
}

/** Operating systems a worker runs on: all three are first-class machine types. */
export type BackendMachinePlatform = 'linux' | 'darwin' | 'windows';
export const BACKEND_MACHINE_PLATFORMS: readonly BackendMachinePlatform[] = ['linux', 'darwin', 'windows'];

/** A machine paired with a backend; it acts for its owner in the Spaces it is granted. */
export interface BackendMachine {
    id: BackendMachineId;
    name: string;
    ownerUserId: BackendUserId;
    platform: BackendMachinePlatform;
    arch: string;
}
/** What the worker reported in its last `hello`. */
export interface BackendMachineCapabilities {
    /** Worker build version. */
    version: string;
    /** Operations the worker executes; always a subset of `BACKEND_MACHINE_OPS`. */
    ops: BackendMachineOp[];
}
/**
 * A machine as a user who may use it sees it. Personal machines (`teamId: null`) are visible to their owner only; a team machine
 * to the team's members, or with `restricted` only to `allowedUserIds`. Anyone else gets `not_found`, never a hint it exists.
 */
export interface BackendMachineView extends BackendMachine {
    teamId: BackendTeamId | null;
    restricted: boolean;
    capabilities: BackendMachineCapabilities | null;
    online: boolean;
    lastSeenAt: number | null;
    /** Owner only: users allowed on a restricted team machine, and the Spaces the worker may act in. */
    allowedUserIds?: BackendUserId[];
    spaceIds?: BackendSpaceId[];
    /** Full workspace authority on this machine; absent from backends that predate it. */
    workspace?: BackendMachineWorkspace;
}

/**
 * Version of the warning a machine's owner confirms before trusting a member with its full workspace: interactive work runs as
 * the machine's OS account and may read its files and credentials, so only a dedicated environment should be shared this way.
 * A grant records the version it was confirmed with; a changed warning gets a new version.
 */
export const BACKEND_WORKSPACE_CONFIRMATION = 'machine-workspace-os-account-v1';
/**
 * The caller's authority over a machine's full workspace (files, terminals, Git), separate from the scoped team share and Space
 * grants, which never confer it. `owner`: an active owner of their own machine. `granted`: a member the owner explicitly trusted,
 * while still an active member allowed on the shared machine. `none`: everyone else. Authority only: whether the machine offers
 * a workspace connection at all is reported separately, and none does yet.
 */
export type BackendMachineWorkspaceAccess = 'owner' | 'granted' | 'none';
/** An owner's explicit full-workspace grant to one member, bound to the Organization the machine was shared with at the time. */
export interface BackendMachineWorkspaceGrant {
    userId: BackendUserId;
    teamId: BackendTeamId;
    grantedByUserId: BackendUserId;
    grantedAt: number;
    confirmation: string;
}
export interface BackendMachineWorkspace {
    access: BackendMachineWorkspaceAccess;
    /** Owner (and the server administrator, read-only): current grants, by user ID. */
    grants?: BackendMachineWorkspaceGrant[];
}
/** A one-time code a member gives a worker to pair it; it expires and works once. */
export interface BackendPairing {
    code: string;
    expiresAt: number;
}
/**
 * Remote operations a user may send to a machine through its backend. Nothing outside this list is forwarded or executed.
 * `user` operations are open to every user allowed on the machine; `owner` operations only to its owner, as they may use the
 * owner's personal credentials or files.
 */
export const BACKEND_MACHINE_OPS: Readonly<
    Record<
        | 'machine.ping'
        | 'chat.create'
        | 'chat.send'
        | 'chat.send.uploads'
        | 'chat.cancel'
        | 'chat.edit'
        | 'chat.fork'
        | 'chat.respond',
        { access: 'user' | 'owner' | 'chat' }
    >
> = {
    /** Round trip through the worker; the worker answers with its time and the acting user. */
    'machine.ping': { access: 'user' },
    /**
     * `chat` operations are made only by the backend's chat routes, which build the payload from canonical records (folders,
     * task text) after the chat's own access checks; `POST /v1/machines/:id/requests` refuses them.
     */
    'chat.create': { access: 'chat' },
    'chat.send': { access: 'chat' },
    'chat.send.uploads': { access: 'chat' },
    'chat.cancel': { access: 'chat' },
    'chat.edit': { access: 'chat' },
    'chat.fork': { access: 'chat' },
    'chat.respond': { access: 'chat' },
};
export type BackendMachineOp = keyof typeof BACKEND_MACHINE_OPS;

/**
 * Durable request to a machine. `pending` until put on the worker's connection (`delivered`), `accepted` once the worker stored
 * its receipt, then `completed` or `failed`. `expired`: never delivered before `expiresAt`. A worker that restarted while a
 * request ran reports it `failed`, it never runs it again.
 */
export interface BackendMachineRequest {
    /** The requester's idempotency key: the same key with the same content returns the same request. */
    id: string;
    machineId: BackendMachineId;
    requesterUserId: BackendUserId;
    op: BackendMachineOp;
    payload: unknown;
    spaceId: BackendSpaceId | null;
    chatId: string | null;
    runId: string | null;
    state: 'pending' | 'delivered' | 'accepted' | 'completed' | 'failed' | 'expired';
    result?: unknown;
    error?: string;
    createdAt: number;
    updatedAt: number;
    expiresAt: number;
}

/** The request as the worker receives it. `actor.owner` tells whether the requester owns the machine. */
export interface BackendRequestEnvelope {
    type: 'request';
    id: string;
    op: BackendMachineOp;
    payload: unknown;
    actor: { userId: BackendUserId; owner: boolean };
    scope: { backendId: BackendId; machineId: BackendMachineId; spaceId?: string; chatId?: string; runId?: string };
    expiresAt: number;
}
export interface BackendChatActivityEntry {
    id: string;
    spaceId: BackendSpaceId;
    projectId: string;
    ownerUserId?: BackendUserId;
    runStatus: Run['status'] | null;
    deleted?: true;
    createdAt: number;
    updatedAt: number;
}
/** Worker → backend over `GET /v1/worker/connect` (WebSocket). */
export type BackendWorkerMessage =
    | { type: 'hello'; platform: BackendMachinePlatform; arch: string; capabilities: BackendMachineCapabilities }
    /** The worker stored the receipt (`accepted`) or refused the request (`rejected`). Repeated for a redelivered request. */
    | { type: 'ack'; id: string; state: 'accepted' | 'rejected'; reason?: string }
    /** Sent until the backend answers `result-ack`; the worker keeps it in its outbox until then. */
    | { type: 'result'; id: string; ok: true; result: unknown }
    | { type: 'result'; id: string; ok: false; error: string }
    /** One transcript entry of a chat pinned to this machine, from the worker's durable outbox; sent until `transcript-ack`. */
    | { type: 'transcript'; seq: number; chatId: string; entry: BackendTranscriptEntry }
    /** Metadata-only chat activity summary for native chats running on this machine (no titles, prompts, or messages). */
    | { type: 'chat-activity'; id: string; entries: BackendChatActivityEntry[] };
/** Backend → worker. */
export type BackendServerMessage =
    | { type: 'welcome'; backendId: BackendId; machineId: BackendMachineId }
    | BackendRequestEnvelope
    | { type: 'result-ack'; id: string }
    | { type: 'transcript-ack'; seq: number }
    | { type: 'chat-activity-ack'; id: string };

/**
 * What a worker reports of a chat it executes. Applying an entry twice changes nothing: items are upserts by id, a truncation
 * removes the same items again, a status is a value.
 */
export type BackendTranscriptEntry =
    /** `actorUserId`: the user whose routed message this `user` item is. */
    | { kind: 'item'; item: StreamItem; actorUserId?: BackendUserId }
    /** An edit rewrote the run's stream from `fromSeq` on. */
    | { kind: 'truncate'; runId: string; fromSeq: number }
    /** The status of the chat's orchestrator run (`Run['status']`). */
    | { kind: 'status'; runStatus: string };

/** A portable folder of a Space: a Git repository by URL, or a plain folder each machine must map explicitly. */
export interface BackendFolder {
    id: BackendFolderId;
    spaceId: BackendSpaceId;
    name: string;
    git: { url: string } | null;
}
/** `root`: the folder's checkout on the machine. `worktree`: a new worktree of a Git folder, made by the chat's first turn. */
export type BackendChatWorkspace = { mode: 'root' } | { mode: 'worktree'; base?: string };
/**
 * A chat of a Space, pinned to the machine that executes it. Only its creator can open it through the backend.
 */
export interface BackendChat {
    /** Archived by an explicitly finalized worktree disposition; history remains readable. */
    archivedAt?: number;
    id: string;
    spaceId: BackendSpaceId;
    machineId: BackendMachineId;
    visibility: 'private' | 'team';
    creatorUserId: BackendUserId;
    title: string;
    folderId: BackendFolderId | null;
    workspace: BackendChatWorkspace;
    /** `pending` until the machine made it, `failed` with `error` when it could not. */
    state: 'pending' | 'ready' | 'failed';
    error?: string;
    /** Tasks the chat works on (`start`) or was linked to. */
    taskIds: string[];
    /** Status of the orchestrator run as last reported by the machine; null before the first turn. */
    runStatus: string | null;
    /** `default`: the agent may ask its users (questions); `autopilot`: it decides alone. Forks keep the source's. */
    mode: 'default' | 'autopilot';
    /** The newest transcript sequence: a client reads `items?after=` from the last one it applied. */
    seq: number;
    createdAt: number;
    updatedAt: number;
}
/** A routed user action on a chat, with who did it; its state is that of its machine request. */
export interface BackendChatCommand {
    id: string;
    chatId: string;
    /** `fork` is recorded on the new chat it makes. */
    kind: 'create' | 'send' | 'cancel' | 'edit' | 'fork' | 'respond';
    actorUserId: BackendUserId;
    text?: string;
    state: BackendMachineRequest['state'];
    error?: string;
    createdAt: number;
}
/** Total decoded bytes of the files one routed message may carry inline. */
export const BACKEND_CHAT_ATTACHMENT_BYTES = 40 * 1024;
/** A file sent with a routed message; the machine stores it as the daemon's own attachment of the chat's project. */
export interface BackendChatAttachmentUpload {
    name: string;
    mediaType?: string;
    /** The bytes, base64. */
    data: string;
}
/** Opaque binary-upload reference; the backend binds it to one author/chat/machine request. */
export interface BackendChatUploadRef {
    id: string;
    name: string;
    mediaType: string;
    size: number;
    sha256: string;
}
export interface BackendChatUpload extends BackendChatUploadRef {
    expiresAt: number;
}
export const BACKEND_CHAT_UPLOAD_TTL_MS = 60 * 60_000;
/** One transcript row: the item as the machine last reported it, or a tombstone (`item: null`) after an edit removed it. */
export interface BackendChatItem {
    seq: number;
    itemId: string;
    item: StreamItem | null;
    actorUserId: BackendUserId | null;
}
export interface BackendChatRoutes {
    'GET /v1/spaces/:space/folders': { response: BackendFolder[] };
    /** A member of the Space's team. `gitUrl` makes a Git folder; without it every machine must map the folder. */
    'POST /v1/spaces/:space/folders': { body: { name: string; gitUrl?: string }; response: BackendFolder };
    /** Chats the caller may read. */
    'GET /v1/spaces/:space/chats': { response: BackendChat[] };
    /**
     * Creates the chat pinned to `machineId` and routes its creation (and first message) to the machine. `commandId` is the
     * idempotency key. `taskId` starts the task: a pending claim bound to this machine and chat, refused for a closed task or one
     * another execution holds; accepted when the machine made the chat, failed otherwise. Without `text` a task start sends the
     * task as the first message.
     */
    'POST /v1/spaces/:space/chats': {
        body: {
            commandId: string;
            machineId: BackendMachineId;
            /** Required for each Git folder; personal is permitted only on the requesting member's own machine. */
            gitIdentities?: Record<BackendFolderId, 'team' | 'personal'>;
            visibility?: 'private' | 'team';
            title?: string;
            folderId?: BackendFolderId;
            workspace?: BackendChatWorkspace;
            taskId?: string;
            text?: string;
            /** `default` unless `autopilot` is asked for. */
            mode?: 'default' | 'autopilot';
        };
        response: { chat: BackendChat; command: BackendChatCommand };
    };
    'GET /v1/spaces/:space/chats/:chat': { response: { chat: BackendChat; commands: BackendChatCommand[] } };
    /** Transcript rows changed after `after` (0 by default), in sequence order. Readable while the machine is offline. */
    'GET /v1/spaces/:space/chats/:chat/items': {
        query: { after?: string };
        response: { seq: number; items: BackendChatItem[] };
    };
    /**
     * A reader allowed on the chat's machine. Idempotent by `commandId`. Commands of a chat reach the machine in the order they were
     * accepted; one never delivered (expired, or its sender lost the machine) fails every later pending command of the chat with
     * `An earlier message of this chat was not delivered`, so no turn is skipped silently. `mode: 'steer'` hands the message to a
     * running turn when the agent can take one. `attachments` carry small files inline (`BACKEND_CHAT_ATTACHMENT_BYTES` in total,
     * base64). `uploadIds` reference bounded binary uploads; larger message bytes never enter command JSON.
     */
    'POST /v1/spaces/:space/chats/:chat/messages': {
        body: {
            commandId: string;
            text: string;
            mode?: 'queue' | 'steer';
            attachments?: BackendChatAttachmentUpload[];
            /** Binary uploads from this actor/chat; mutually exclusive with inline attachments. */
            uploadIds?: string[];
        };
        response: BackendChatCommand;
    };
    /** Stream one file with a positive Content-Length, bounded by MAX_ATTACHMENT_BYTES. */
    'POST /v1/spaces/:space/chats/:chat/uploads': {
        query: { name: string };
        body: Uint8Array;
        response: BackendChatUpload;
    };
    'GET /v1/spaces/:space/chats/:chat/uploads/:upload': { response: BackendChatUpload };
    'DELETE /v1/spaces/:space/chats/:chat/uploads/:upload': { response: { ok: true } };
    /**
     * Answers an open `question` item (`answer`) or decides an open `approval` item (`decision`, one the item offers) of the chat,
     * as the daemon's `run.answer` and `run.decide`. Any reader allowed on the chat's machine may respond, recorded as the
     * command's actor; `allow_always` only the machine's owner (`403` for anyone else), since it lets the agent repeat the request on
     * that machine for the rest of the run. A response is never held back by an undelivered earlier message. Nothing is approved
     * without a response.
     */
    'POST /v1/spaces/:space/chats/:chat/responses': {
        body: {
            commandId: string;
            itemId: string;
            answer?: string;
            decision?: 'allow_once' | 'allow_always' | 'reject';
        };
        response: BackendChatCommand;
    };
    /** Its sender withdraws a command that is still `pending`; a delivered command is a `conflict`. */
    'POST /v1/spaces/:space/chats/:chat/commands/:command/withdraw': { response: BackendChatCommand };
    /**
     * Rewrites the chat from one of the caller's own messages (`itemId` of a `user` item with `actorUserId` of the caller), as the
     * daemon's `chat.edit`: the transcript from there on becomes tombstones and `text` is sent as a new turn. Refused (`conflict`)
     * while a later message of anyone else, or a waiting send of anyone else, would be dropped: fork the chat instead.
     */
    'POST /v1/spaces/:space/chats/:chat/edits': {
        body: { commandId: string; itemId: string; text: string };
        response: BackendChatCommand;
    };
    /**
     * A new chat on the same machine with the conversation up to `itemId` (the daemon's `chat.fork`). The caller creates it, so it is
     * theirs; `visibility` defaults to the source's, and a private source forks only into a private chat (`403`). Copied messages
     * keep the `actorUserId` of the source messages. Its `fork` command settles it like a creation.
     */
    'POST /v1/spaces/:space/chats/:chat/forks': {
        body: { commandId: string; itemId: string; visibility?: 'private' | 'team'; title?: string };
        response: { chat: BackendChat; command: BackendChatCommand };
    };
    /** Stops the chat's running turn; the same access as a message. */
    'POST /v1/spaces/:space/chats/:chat/cancel': { body: { commandId: string }; response: BackendChatCommand };
    /** Links a task of the Space to the chat, without claiming it. */
    'POST /v1/spaces/:space/chats/:chat/tasks': { body: { taskId: string }; response: BackendChat };
    /**
     * Its creator makes a private chat a team chat: every member of the Space's team then reads it, its earlier history included.
     * One way only; a team chat answers as it is. Anyone else's private chat reads as missing (`404`).
     */
    /**
     * The chats working on or linked to a task, as the caller may see them (`BackendTaskChatActivity`), local chats that recorded
     * their activity included.
     */
    'GET /v1/spaces/:space/tasks/:task/chats': { response: BackendTaskChatActivity[] };
    /**
     * A worker records that an ordinary local chat of its machine (named in `x-clowdy-chat`, not a backend chat) works on the task:
     * metadata only, private to the machine's owner, with no title or transcript. Its run status follows through the worker's
     * transcript channel as `{ kind: 'status' }` entries for the chat ID `local:<localChatId>`; any other entry for such an ID is
     * dropped. Archived and canceled tasks are refused; repeating the call is safe.
     */
    'POST /v1/spaces/:space/tasks/:task/local-chats': {
        body: { runStatus?: string };
        response: { taskId: string; localChatId: string; runStatus: string | null };
    };
}

/** The transcript channel's chat ID prefix for a machine's own local chat: only `{ kind: 'status' }` entries count for it. */
export const BACKEND_LOCAL_CHAT_PREFIX = 'local:';

/**
 * A chat linked to a task (or holding its claim), as a member of the Space sees it. A chat the caller reads carries its ID, title
 * and machine; another member's private chat shows only who works in it and how far it is, never its title, text or history.
 */
export type BackendTaskChatActivity =
    | {
          readable: true;
          chatId: string;
          title: string;
          machineId: BackendMachineId;
          visibility: 'private' | 'team';
          creatorUserId: BackendUserId;
          state: BackendChat['state'];
          runStatus: string | null;
          /** The chat holds the task's live claim. */
          claim: boolean;
          updatedAt: number;
      }
    | {
          readable: false;
          visibility: 'private';
          creatorUserId: BackendUserId;
          state: BackendChat['state'];
          runStatus: string | null;
          claim: boolean;
          /**
           * An ordinary chat on its creator's machine, not a chat of the backend: only that it works on the task and its run status
           * reach the backend, never its title, messages or history. It holds no claim.
           */
          local?: true;
          /** Only for the creator of a local chat: where it is, so their own machine can open it. */
          localChat?: { machineId: BackendMachineId; localChatId: string };
      };

/** Who wrote a task row: a member through a client, or an agent run on a granted machine. */
export type BackendActor =
    | { kind: 'user'; userId: BackendUserId }
    | { kind: 'agent'; machineId: BackendMachineId; ownerUserId: BackendUserId; chatId?: string; runId?: string };
export type BackendTaskStatusCategory = 'backlog' | 'todo' | 'active' | 'review' | 'done' | 'canceled';
export interface BackendTaskStatus {
    id: string;
    name: string;
    category: BackendTaskStatusCategory;
}
export interface BackendTaskLabel {
    id: string;
    name: string;
    color: string;
}
/** A path relative to a logical Space folder; workers map the folder to a checkout. */
export interface BackendTaskReference {
    folderId: BackendFolderId;
    path: string;
}
/** A machine-qualified place where the task's work lives. */
export interface BackendTaskLocation extends BackendExecutionRef {
    id: string;
    taskId: string;
    path: string;
    prUrl?: string;
}
/**
 * Durable intent to execute a task on one machine. `pending` until the worker accepts it; `failed` keeps the reason. One live
 * (`pending` or `accepted`) claim per task, enforced by the database.
 */
export interface BackendTaskClaim extends BackendExecutionRef {
    id: string;
    taskId: string;
    state: 'pending' | 'accepted' | 'failed' | 'released';
    reason?: string;
    actor: BackendActor;
    createdAt: number;
    updatedAt: number;
}
export interface BackendTask {
    priority?: TaskPriority;
    estimate?: TaskEstimate;
    id: string;
    backendId: BackendId;
    spaceId: BackendSpaceId;
    number: number;
    key: string;
    title: string;
    description: string;
    statusId: string;
    parentId: string | null;
    dependsOn: string[];
    labelIds: string[];
    references: BackendTaskReference[];
    /** A member of the Space's team, or null. */
    assigneeUserId: BackendUserId | null;
    createdBy: BackendActor;
    createdAt: number;
    updatedAt: number;
    closedAt: number | null;
    /** When the task's archive batch was archived; archived tasks are off the board and read through the archive route. */
    archivedAt: number | null;
    /** Increases on every change of the task; `expectedRevision` on update compares against it. */
    revision: number;
    claim: BackendTaskClaim | null;
    locations: BackendTaskLocation[];
}
export interface BackendTaskComment {
    id: string;
    taskId: string;
    author: BackendActor;
    body: string;
    createdAt: number;
    /** Set once the author changed the body. */
    editedAt?: number;
}
export interface BackendTaskBoard {
    space: BackendSpace;
    prefix: string;
    /** Increases on every task write in the Space; a client re-reads when it changes. */
    revision: number;
    statuses: BackendTaskStatus[];
    labels: BackendTaskLabel[];
    tasks: BackendTask[];
}
export interface BackendTaskDetail {
    task: BackendTask;
    comments: BackendTaskComment[];
    children: string[];
    dependents: string[];
}
/**
 * Task fields. `status` is a status id, name or category. Tasks are named by id or key (`CLW-3`). `labels` are names and are
 * created in the Space when missing. `references` are `{ folderId, path }`.
 */
export interface BackendTaskInput {
    priority?: TaskPriority | null;
    estimate?: TaskEstimate | null;
    title?: string;
    description?: string;
    status?: string;
    parent?: string | null;
    dependsOn?: string[];
    labels?: string[];
    references?: BackendTaskReference[];
    assigneeUserId?: BackendUserId | null;
}
/**
 * Worker requests name the execution they act for in `x-clowdy-chat` and `x-clowdy-run` headers. Error bodies are
 * `{ error: 'unauthorized' | 'forbidden' | 'invalid' | 'not_found' | 'conflict', message? }`.
 */
export interface BackendTaskRoutes {
    'GET /v1/spaces': { response: BackendSpace[] };
    'GET /v1/spaces/:space/assignees': { response: TaskAssignee[] };
    'GET /v1/spaces/:space/ai-members': { response: AiMember[] };
    'POST /v1/spaces/:space/ai-members': { body: AiMember; response: AiMember };
    'GET /v1/spaces/:space/revision': { response: { revision: number } };
    'GET /v1/spaces/:space/tasks': { response: BackendTaskBoard };
    'POST /v1/spaces/:space/tasks': { body: BackendTaskInput & { title: string }; response: BackendTask };
    'GET /v1/spaces/:space/tasks/:task': { response: BackendTaskDetail };
    'PATCH /v1/spaces/:space/tasks/:task': {
        body: BackendTaskInput & { expectedRevision?: number };
        response: BackendTask;
    };
    'POST /v1/spaces/:space/tasks/:task/comments': { body: { body: string }; response: BackendTaskComment };
    /** Worker only. Idempotent for the same execution; `conflict` while another execution holds a live claim. */
    'POST /v1/spaces/:space/tasks/:task/claims': { response: BackendTaskClaim };
    /** Worker of the claiming machine: pending → accepted | failed | released; accepted → failed | released. */
    'POST /v1/spaces/:space/claims/:claim': {
        body: { state: 'accepted' | 'failed' | 'released'; reason?: string };
        response: BackendTaskClaim;
    };
    /** Worker only: the machine and execution come from the credential and headers. */
    'POST /v1/spaces/:space/tasks/:task/locations': {
        body: { path: string; prUrl?: string };
        response: BackendTaskLocation;
    };
    'DELETE /v1/spaces/:space/tasks/:task/locations/:location': { response: { ok: true } };
    /** Worker of the location's machine; `prUrl: null` clears the pull request. */
    'PATCH /v1/spaces/:space/tasks/:task/locations/:location': {
        body: { path?: string; prUrl?: string | null };
        response: BackendTaskLocation;
    };
    /** Member only. Deletes the task; dependents lose the dependency, children move to its parent. `conflict` while claimed. */
    'DELETE /v1/spaces/:space/tasks/:task': { response: { taskId: string } };
    /**
     * Members and granted workers. Archives the task and the tasks inside it that are on the board, as one batch. `conflict` while any
     * is claimed, except by the calling worker's own chat (released with the archive); `invalid` while any is open unless `cancel`
     * moves the open ones to Canceled.
     */
    'POST /v1/spaces/:space/tasks/:task/archive': {
        body: { cancel?: boolean };
        response: { task: BackendTask; archived: string[]; canceled: string[] };
    };
    /** Members and granted workers. Restores the task's archive batch; `invalid` while its parent is archived. */
    'POST /v1/spaces/:space/tasks/:task/unarchive': { response: { task: BackendTask; restored: string[] } };
    /** Archived tasks, latest batch first; pass `nextCursor` as `after`. `limit` 1 to 100, default 25. */
    'GET /v1/spaces/:space/archive': {
        query: { limit?: number; after?: string };
        response: { tasks: BackendTask[]; nextCursor: string | null };
    };
    /** The author edits (a member, or an agent on the same machine). */
    'PATCH /v1/spaces/:space/tasks/:task/comments/:comment': { body: { body: string }; response: BackendTaskComment };
    /** The author or a team admin deletes. */
    'DELETE /v1/spaces/:space/tasks/:task/comments/:comment': { response: { commentId: string } };
    /** Member only. `color` is one of `TASK_LABEL_COLORS`; without it the label takes the next one. Names are unique per Space. */
    'POST /v1/spaces/:space/labels': { body: { name: string; color?: string }; response: BackendTaskLabel };
    'PATCH /v1/spaces/:space/labels/:label': { body: { name?: string; color?: string }; response: BackendTaskLabel };
    /** Member only. Takes the label off every task. */
    'DELETE /v1/spaces/:space/labels/:label': { response: { labelId: string } };
    /** The tasks linked to a chat the caller reads, archived ones included. */
    'GET /v1/spaces/:space/chats/:chat/tasks': { response: BackendTask[] };
}

/** All routes require Bearer auth and x-clowdy-backend-protocol: 1. */
export interface BackendRoutes {
    'POST /v1/users/:id/setup': { response: { token: string } };
    'GET /v1/identity': { response: BackendIdentity };
    /**
     * Administrator: every account. With `teamId`: an administrator of the Organization sees its active members; another member sees
     * themself and the active members who share at least one Space with them.
     */
    'GET /v1/users': { query: { teamId?: BackendTeamId }; response: BackendUser[] };
    'POST /v1/users': { body: { name: string }; response: { user: BackendUser; credential: BackendCredential } };
    /** Administrator: disable (immediately, everywhere) or enable an account. The final administrator of an Organization stays. */
    'POST /v1/users/:id/state': { body: { disabled: boolean }; response: BackendUser };
    /** Administrator, for recovery: revokes every member credential of the account and returns a new one, once. */
    'POST /v1/users/:id/credentials': { response: { credential: BackendCredential } };
    'GET /v1/teams': { response: BackendTeam[] };
    /** Administrator: provisions an Organization with its first administrator. */
    'POST /v1/teams': { body: { name: string; adminUserId: BackendUserId }; response: BackendTeam };
    /** Administrator, or an administrator of the Organization. */
    'GET /v1/memberships': { query: { teamId: BackendTeamId }; response: BackendMembership[] };
    /**
     * Administrator: adds, changes or removes (`role: null`) a membership. An Organization administrator changes the role and Space
     * scope of existing members of that Organization, or removes them. Every Organization keeps an active administrator (`conflict`).
     */
    'POST /v1/memberships': {
        body: BackendMembershipInput | { teamId: BackendTeamId; userId: BackendUserId; role: null };
        response: { ok: true };
    };
    /**
     * A member (client) credential revokes itself: a desktop signing out, or dropping a credential it replaced or refused.
     * Another credential of the same member is untouched; administrator and worker credentials are refused (403).
     */
    'POST /v1/session/revoke': { response: { ok: true } };
    /** Administrator: every change, or one Organization's with `teamId`. An Organization administrator: that Organization's. */
    'GET /v1/audit': {
        query: { teamId?: BackendTeamId; after?: number; limit?: number };
        response: { events: BackendAuditEvent[]; nextAfter: number | null };
    };
    /** An administrator of the Organization. */
    'POST /v1/spaces': { body: { teamId: BackendTeamId; name: string }; response: BackendSpace };
    'GET /v1/spaces/:id': { response: BackendSpace };
    /** Client: a pairing code for a machine of the caller. Admin: for the user named in `ownerUserId`. */
    'POST /v1/pairings': { body: { ownerUserId?: BackendUserId }; response: BackendPairing };
    /**
     * No bearer: the code is the credential. Redeems the code for a worker credential, returned once. The same `machineKey`
     * re-paired by its owner keeps the machine and rotates its credential; an active machine of another owner is a `conflict`.
     */
    'POST /v1/pair': {
        body: { code: string; machineKey: string; name: string; platform: BackendMachinePlatform; arch: string };
        response: { backendId: BackendId; machine: BackendMachine; credential: BackendCredential };
    };
    /** Machines the caller may use. */
    'GET /v1/machines': { response: BackendMachineView[] };
    'GET /v1/machines/:id': { response: BackendMachineView };
    /** Owner: rename, share with one of the owner's teams (`null`: personal), restrict to listed team members (`null`: all). */
    'PATCH /v1/machines/:id': {
        body: { name?: string; teamId?: BackendTeamId | null; allowedUserIds?: BackendUserId[] | null };
        response: BackendMachineView;
    };
    /** Owner or admin: unpair. The credential stops working, the connection closes, live claims and requests fail. */
    'DELETE /v1/machines/:id': { response: { ok: true } };
    /** Owner (a member of the Space's team) or admin: let the worker act in a Space for its owner, or stop it. */
    'POST /v1/machines/:id/spaces': { body: { spaceId: BackendSpaceId; granted: boolean }; response: { ok: true } };
    /**
     * Owner only (the server administrator is refused): trust one member with the machine's full workspace. The machine must be
     * shared with an Organization and the member allowed on it; `confirmation` must be `BACKEND_WORKSPACE_CONFIRMATION`. Granting
     * again returns the existing grant. Unsharing, a changed restriction that excludes the member, the member's or the owner's
     * removal from the Organization, disabling either account and unpairing delete the grant; restoring access does not bring it back.
     */
    'PUT /v1/machines/:id/workspace-grants/:userId': {
        body: { confirmation: typeof BACKEND_WORKSPACE_CONFIRMATION };
        response: BackendMachineWorkspaceGrant;
    };
    /** Owner only: withdraw a member's full workspace grant; withdrawing a grant that does not exist changes nothing. */
    'DELETE /v1/machines/:id/workspace-grants/:userId': { response: { ok: true } };
    /** A user allowed on the machine; a request in a Space also needs the Space's team membership and the machine's grant. */
    'POST /v1/machines/:id/requests': {
        body: {
            requestId: string;
            op: BackendMachineOp;
            payload?: unknown;
            spaceId?: BackendSpaceId;
            chatId?: string;
            runId?: string;
            /** How long the request may wait for the machine; 1 s to 1 h, 5 min by default. */
            ttlMs?: number;
        };
        response: BackendMachineRequest;
    };
    /** The requester only. */
    'GET /v1/machines/:id/requests/:requestId': { response: BackendMachineRequest };
    /** Worker credential; registers or ensures a native chat in the Space's lightweight chat registry before claiming/linking tasks. */
    'PUT /v1/spaces/:space/machine-chats/:chat': {
        body: { projectId?: string; runStatus?: string | null };
        response: { id: string; spaceId: BackendSpaceId; machineId: BackendMachineId; ownerUserId: BackendUserId };
    };
    /** Worker credential; upgrades to the WebSocket that carries `BackendWorkerMessage` and `BackendServerMessage`. */
    'GET /v1/worker/connect': { response: never };
    /** Client with workspace access + Space access; provisions managed Space folders/project on the machine and returns its local project ID. */
    'POST /v1/machines/:id/spaces/:space/ensure': {
        body: { gitIdentities?: Record<string, 'team' | 'personal'> };
        response: BackendSpaceEnsureResult;
    };
}

export interface BackendSpaceEnsureResult {
    projectId: string;
    folders: { id: string; backendFolderId: BackendFolderId; name: string }[];
}

/** Browser cookies are accepted only at /auth, together with the `x-clowdy-proof` header from login; /v1 retains native bearer authentication. */
export interface BackendBrowserSession {
    backendId: BackendId;
    userId: BackendUserId;
    csrf: string;
    expiresAt: number;
}
export interface BackendDesktopAuthorization {
    id: string;
    pollSecret: string;
    state: string;
    /**
     * `XXXX-XXXX` from 32 unambiguous symbols. The desktop shows it, and the person types it on the consent page; it never
     * goes into a URL. Five wrong codes drop the transaction.
     */
    verificationCode: string;
    backendId: BackendId;
    expiresAt: number;
}
export type BackendDesktopPoll =
    | { status: 'pending' | 'cancelled' }
    | {
          status: 'complete';
          backendId: BackendId;
          state: string;
          credential: BackendCredential;
          expiresAt: number;
      };

/** An Organization with its stable browser route identifier. */
export interface BackendBrowserOrganization extends BackendTeam {
    /** Stable browser route identifier: exactly six lowercase alphanumeric characters, unique on this backend */
    shortId: string;
}

/** Only the signed-in account and its currently permitted Organizations and Spaces. */
export interface BackendBrowserDirectory {
    personalOrganizationId?: string;
    account: BackendUser & { email?: string | null };
    organizations: BackendBrowserOrganization[];
    spaces: BackendSpace[];
}
/**
 * What the browser boundary offers at the origin that asked (`GET /auth/capabilities`, no session). Email flows are
 * offered only at the backend's configured public origin and only with mail delivery configured; otherwise they are off.
 */
export type BackendAuthMode = 'token' | 'closed' | 'public';

export interface BackendAuthCapabilities {
    mode: BackendAuthMode;
    backendId: string;
    /** The configured canonical external origin (`https://host[:port]`), or `null` when none is configured. */
    publicOrigin: string | null;
    /** `POST /auth/register` and its verification link. */
    registration: boolean;
    /** `POST /auth/recover` and `POST /auth/reset`. */
    passwordRecovery: boolean;
    /** `POST /auth/email` for a signed-in account. */
    emailVerification: boolean;
    /** `POST /auth/organizations` for a signed-in account with a verified email. */
    organizationCreation: boolean;
    /** Social sign-in providers configured here, in a stable order (Google, then GitHub); empty when none is. */
    providers: BackendSocialProviderId[];
    /** `intent: 'register'` of `POST /auth/social/start` creates accounts from a provider-verified email. */
    socialRegistration: boolean;
}
/** A social sign-in provider: Google (OpenID Connect) or GitHub (OAuth). */
export type BackendSocialProviderId = 'google' | 'github';
/**
 * Why a provider round trip started with `POST /auth/social/start` ends: `sign-in` signs in an account already connected to
 * that provider account, `register` creates a new account from a provider-verified email (and signs in when the provider
 * account is already connected), `link` connects the provider account to the signed-in account.
 */
export type BackendSocialIntent = 'sign-in' | 'register' | 'link';
/** A Desktop sign-in the page was opened for (`?desktop=<id>&state=<state>`); the callback leads back to it. */
export interface BackendSocialDesktopReturn {
    id: string;
    state: string;
}
/**
 * Codes in `#social-error=<code>&provider=<id>` after a provider round trip that did not sign in or connect:
 * - `expired`: the round trip was used, too old or unknown; start again.
 * - `cancelled`: the provider reported an error or the person declined.
 * - `failed`: the provider answer could not be verified, or the round trip ended in another browser.
 * - `no_account`: no account is connected to this provider account (sign-in).
 * - `email_taken`: the provider's verified email belongs to an account; sign in to it and connect the provider there.
 * - `email_unverified`: the provider has no verified email to register with.
 * - `registration_closed`: this backend does not register new accounts from providers.
 * - `denied`: the account is disabled.
 * - `identity_taken`: the provider account is connected to another account (link).
 * - `already_linked`: the signed-in account is connected to another account of this provider (link).
 * - `session_ended`: the session that started the link ended meanwhile (link).
 */
export type BackendSocialError =
    | 'expired'
    | 'cancelled'
    | 'failed'
    | 'no_account'
    | 'email_taken'
    | 'email_unverified'
    | 'registration_closed'
    | 'denied'
    | 'identity_taken'
    | 'already_linked'
    | 'session_ended';
/** A provider account connected to the signed-in account. `email` is what the provider reported last; informational only. */
export interface BackendAccountIdentity {
    provider: BackendSocialProviderId;
    email: string | null;
    linkedAt: number;
    lastUsedAt: number | null;
}
/** How the signed-in account signs in: whether it has a password, and its connected provider accounts. */
export interface BackendAccountSignIn {
    password: boolean;
    identities: BackendAccountIdentity[];
}
/** The signed-in account with its sign-in name and verified email, if any. */
export interface BackendBrowserAccount {
    id: string;
    name: string;
    /** The username of a legacy or invited account, or the email an account registered with; `null` without a password. */
    login: string | null;
    /** The verified email address, or `null`. */
    email: string | null;
}
export interface BackendAuthRoutes {
    'GET /auth/capabilities': { response: BackendAuthCapabilities };
    'POST /auth/register/start': { body: { email: string; name: string; password: string }; response: { ok: true } };
    'POST /auth/register/resend': { body: Record<string, never>; response: { ok: true } };
    'POST /auth/register/verify': {
        body: { code: string };
        response: { backendId: string; userId: string; csrf: string; proof: string; expiresAt: number };
    };
    'POST /auth/register': { body: { email: string }; response: { ok: true } };
    'POST /auth/register/inspect': { body: { token: string }; response: { email: string; expiresAt: number } };
    'POST /auth/register/complete': {
        body: { token: string; name: string; password: string };
        response: { ok: true; userId: string };
    };
    'POST /auth/recover': { body: { email: string }; response: { ok: true } };
    'POST /auth/reset': { body: { token: string; password: string }; response: { ok: true } };
    'GET /auth/account': { response: BackendBrowserAccount };
    /** `link` needs a session and `x-clowdy-csrf`; navigate the page to `url`. `desktop` is not allowed with `link`. */
    'POST /auth/social/start': {
        body: { provider: BackendSocialProviderId; intent: BackendSocialIntent; desktop?: BackendSocialDesktopReturn };
        response: { url: string };
    };
    /** The one-time code of `#social=<code>`, from the browser that started the round trip; within 60 seconds. */
    'POST /auth/social/exchange': { body: { code: string }; response: BackendBrowserSession & { proof: string } };
    'GET /auth/social/identities': { response: BackendAccountSignIn };
    /** Refused (409) when it would leave the account without a password or another usable provider account. */
    'POST /auth/social/unlink': { body: { provider: BackendSocialProviderId }; response: { ok: true } };
    /** `password` is the current password of the signed-in account. */
    'POST /auth/email': { body: { email: string; password: string }; response: { ok: true } };
    /** Needs a session of the account that asked. */
    'POST /auth/email/confirm': { body: { token: string }; response: { ok: true } };
    'POST /auth/organizations': { body: { name: string }; response: BackendBrowserOrganization };
    'GET /auth/ai-members': { query: { spaceId: string }; response: AiMember[] };
    'POST /auth/ai-members': { body: { spaceId: string; profile: AiMember }; response: AiMember };
    'POST /auth/spaces': { body: { teamId: string; name: string }; response: BackendSpace };
    'POST /auth/spaces/update': {
        body: { teamId: string; spaceId: string; name?: string; archived?: boolean };
        response: BackendSpace;
    };
    'GET /auth/space-settings': { query: { spaceId: string }; response: BackendResolvedSettings };
    'POST /auth/space-settings': {
        body: BackendSettingsDocument & { spaceId: string };
        response: BackendSettingsDocument;
    };
    'GET /auth/preferences': { response: BackendSettingsDocument };
    'POST /auth/preferences': { body: BackendSettingsDocument; response: BackendSettingsDocument };
    'GET /auth/profile': { response: BackendBrowserProfile };
    'POST /auth/profile': {
        body: { name?: string; avatar?: BackendProfileAvatarUpdate };
        response: BackendBrowserProfile;
    };
    'GET /auth/directory': { response: BackendBrowserDirectory };
    'GET /auth/policy': { query: { teamId: string }; response: BackendSettingsDocument };
    'POST /auth/policy': {
        body: BackendSettingsDocument & { teamId: string };
        response: BackendSettingsDocument;
    };
    'POST /auth/invitations': { body: BackendInvitationInput; response: BackendInvitation & { token: string } };
    'GET /auth/invitations': { query: { teamId: string }; response: BackendInvitation[] };
    'POST /auth/invitations/revoke': { body: { teamId: string; id: string }; response: { ok: true } };
    'POST /auth/invitations/accept': { body: { token: string }; response: { ok: true } };
    'POST /auth/invitations/register': {
        body: { token: string; name: string; login: string; password: string };
        response: { ok: true };
    };
    'POST /auth/invitations/inspect': {
        body: { token: string };
        response: {
            organization: { id: string; name: string };
            role: BackendRole;
            spaceAccess: BackendSpaceAccess;
            spaces: { id: string; name: string }[];
            expiresAt: number;
        };
    };
    'GET /auth/members': {
        query: { teamId: string };
        response: { users: BackendUser[]; memberships: BackendMembership[] };
    };
    'POST /auth/members': {
        body: {
            teamId: string;
            userId: string;
            membership: { role: BackendRole; spaceAccess?: BackendSpaceAccess; spaceIds?: string[] } | null;
        };
        response: { ok: true };
    };

    /** `login` is a username or a verified email address. */
    'POST /auth/login': {
        body: { login: string; password: string };
        response: BackendBrowserSession & { proof: string };
    };
    'POST /auth/setup': { body: { token: string; login: string; password: string }; response: { ok: true } };
    'GET /auth/session': { response: BackendBrowserSession };
    'POST /auth/logout': { response: { ok: true } };
    /** `current` is the session the request was made with. */
    'GET /auth/sessions': { response: { id: string; expiresAt: number; current: boolean }[] };
    'POST /auth/revoke': { body: { id: string }; response: { ok: true } };
    'POST /auth/revoke-all': { response: { ok: true } };
    'GET /auth/credentials': { response: { id: string; expiresAt: number | null }[] };
    'POST /auth/credential-revoke': { body: { id: string }; response: { ok: true } };
    'POST /auth/desktop/start': { body: { state: string }; response: BackendDesktopAuthorization };
    'POST /auth/desktop/authorize': {
        body: { id: string; state: string; consent: true; code: string };
        response: { ok: true };
    };
    'POST /auth/desktop/poll': {
        body: { id: string; pollSecret: string; state: string };
        response: BackendDesktopPoll;
    };
    'POST /auth/desktop/cancel': {
        body: { id: string; pollSecret: string; state: string };
        response: BackendDesktopPoll;
    };
}

export interface BackendInvitationInput {
    teamId: string;
    role: BackendRole;
    spaceAccess: BackendSpaceAccess;
    spaceIds?: string[];
    /** Milliseconds, one minute to seven days; defaults to one day */
    expiresIn?: number;
}
export interface BackendInvitation extends Omit<BackendInvitationInput, 'expiresIn'> {
    id: string;
    expiresAt: number;
    state: 'pending' | 'accepted' | 'revoked' | 'expired';
    acceptedUserId: string | null;
}

export type BackendProfileAvatar =
    | { kind: 'gaze' }
    | { kind: 'gravatar'; url: string }
    | { kind: 'upload'; dataUrl: string };
export type BackendProfileAvatarUpdate = { kind: 'gaze' | 'gravatar' } | { kind: 'upload'; dataUrl: string };
export interface BackendBrowserProfile {
    id: BackendUserId;
    name: string;
    email: string | null;
    avatar: BackendProfileAvatar;
}
