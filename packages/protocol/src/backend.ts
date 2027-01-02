import type {
    BackendResolvedSettings,
    BackendSettingsDocument,
    BackendTaskAttachmentUsage,
    BackendTaskRetentionPolicy,
    BackendTaskRetentionPreview,
    BackendTaskRetentionSettings,
} from './backendSettings';
import type {
    Run,
    TaskAssignee,
    TaskAssigneeRef,
    TaskEstimate,
    TaskEventField,
    TaskEventKind,
    TaskPriority,
    TaskStatusCategory,
} from './domain';
import type { BackendMcpServer, BackendMcpServerInput, BackendMcpServerPatch, BackendRuntimeMcpServer } from './mcp';

/** Collaboration authority has an independent version from the execution daemon. */
export const BACKEND_PROTOCOL_VERSION = 1;
/** Hosted Clowdy Cloud origin used when no custom backend URL is given. */
export const DEFAULT_CLOUD_BACKEND_URL = 'https://cloud.clowdy.app';
/** HTTP header carrying an optional client-generated idempotency key for retried write requests. */
export const BACKEND_IDEMPOTENCY_KEY_HEADER = 'idempotency-key';
/** Safe bounded ASCII token (e.g. UUID or prefixed operation ID, 1..128 chars). */
export const BACKEND_IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export interface BackendIdempotentWrite {
    /** Optional client-generated key (1..128 chars matching `BACKEND_IDEMPOTENCY_KEY_PATTERN`) to deduplicate retried writes. */
    idempotencyKey?: string;
}
export interface BackendClientTrustRequest {
    id: string;
    clientId: string;
    name: string;
    expiresAt: number;
    /** Changes when an existing code is replaced. */
    codeRevision?: string;
    /** Present during number matching. The number is visible only to the requesting client. */
    numberMatch?: { number?: string };
}
export interface BackendTrustedClient {
    id: string;
    name: string;
    createdAt: number;
    approvedAt: number;
    epoch: number;
}
export interface BackendClientTrustStatus {
    id: string;
    trusted: boolean;
    /** Machine eligible to confirm the first native desktop session. */
    bootstrapMachineId?: string;
    requests: BackendClientTrustRequest[];
    clients: BackendTrustedClient[];
}

/** An actual account session; unavailable historical metadata is omitted. */
export interface BackendAccountSession {
    id: string;
    expiresAt: number | null;
    current: boolean;
    userAgent?: string;
    name?: string;
    platform?: BackendMachinePlatform;
    machineId?: BackendMachineId;
    updatedAt?: number;
}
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
/** Built-in non-human service account kinds provisioned per Organization. */
export const BACKEND_SERVICE_USER_KINDS = ['automations'] as const;
export type BackendServiceUserKind = (typeof BACKEND_SERVICE_USER_KINDS)[number];
export interface BackendUser {
    id: BackendUserId;
    name: string;
    /** The verified email: in the account's own summary and in the members list, which only administrators read. */
    email?: string | null;
    avatar?: BackendProfileAvatar;
    /** Server administrator listings only: a disabled account authenticates nowhere and reaches no Organization. */
    disabled?: boolean;
    /** Present on built-in non-human organization service accounts. */
    serviceKind?: BackendServiceUserKind;
}
/** An Organization (stored as a team; the ID is stable). */
export interface BackendTeam {
    iconUpdatedAt?: number | null;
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
    | 'invitation.issued'
    | 'invitation.accepted'
    | 'invitation.declined'
    | 'invitation.revoked'
    | 'invitation.expired'
    | 'space.created'
    | 'space.updated'
    | 'space.deleted'
    | 'integration.connected'
    | 'integration.disconnected'
    | 'space.moved'
    | 'organization.created'
    | 'organization.renamed'
    | 'organization.roles-changed'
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
    | 'machine.controller-paired'
    | 'machine.controller-revoked'
    | 'resource_access.set'
    | 'resource_access.removed'
    | 'mcp.created'
    | 'mcp.updated'
    | 'mcp.deleted';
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
    id: BackendSpaceId;
    teamId: BackendTeamId;
    name: string;
    personal?: boolean;
    iconUpdatedAt?: number | null;
    /** The place of the Space in the person's own order. Absent for the Personal Space, before the person has an order, and on an older backend. */
    position?: number;
}
export interface BackendSpaceOrderInput {
    /** The Spaces in the order asked for. Those left out keep their places, or follow the named ones with `onlyIfUnset`. */
    spaceIds: BackendSpaceId[];
    /** Does nothing when the person has an order already: how a device offers the one it had before accounts kept it. */
    onlyIfUnset?: boolean;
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
    /** The account behind the credential, so the desktop shows name, email and avatar without a second query. For a machine it is its owner, whose commits are made there. Absent on older backends. */
    user?: BackendUser;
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
    /** Sanitized Linux distribution ID (lowercase `[a-z0-9._-]{1,64}`) detected from `/etc/os-release`, when on Linux. */
    distro?: string;
    /** The worker takes `push-state` and answers with `push` events. An older worker closes the connection on a message it does not know. */
    push?: true;
}
/** Organization-level resource kinds supported by generic resource access control. */
export const BACKEND_ORGANIZATION_RESOURCE_TYPES = ['machine', 'mcp'] as const;
export type BackendOrganizationResourceType = (typeof BACKEND_ORGANIZATION_RESOURCE_TYPES)[number];
/**
 * Usage access modes for a resource attached to an Organization:
 * - `automations`: only the organization's Automations service user (plus the owner for machines)
 * - `all`: every active member of the organization, including the Automations service user
 * - `members`: every active human member of the organization, excluding service users (machines only)
 * - `selected`: only explicitly selected `userIds` (plus the owner for machines)
 */
export const BACKEND_RESOURCE_ACCESS_MODES = ['automations', 'all', 'members', 'selected'] as const;
export type BackendResourceAccessMode = (typeof BACKEND_RESOURCE_ACCESS_MODES)[number];
export interface BackendResourceAccess {
    teamId: BackendTeamId;
    resourceType: BackendOrganizationResourceType;
    resourceId: string;
    mode: BackendResourceAccessMode;
    userIds: BackendUserId[];
    updatedAt: number;
}
export interface BackendResourceAccessInput {
    mode: BackendResourceAccessMode;
    userIds?: BackendUserId[];
}
export interface BackendMachineOrganizationShare {
    teamId: BackendTeamId;
    mode: BackendResourceAccessMode;
    userIds: BackendUserId[];
    canUse: boolean;
    canManage: boolean;
}

/** A machine as its owner or an authorized member sees it. Anyone else gets `not_found`, never a hint it exists. */
export interface BackendMachineView extends BackendMachine {
    capabilities: BackendMachineCapabilities | null;
    online: boolean;
    lastSeenAt: number | null;
    /** Full workspace authority on this machine; absent from backends that predate it. */
    workspace?: BackendMachineWorkspace;
    /** True when remote controllers must redeem a one-time pairing code to control this machine. */
    controllerRequired?: boolean;
    /** Owner only: approved client devices allowed to control this machine remotely. */
    controllers?: BackendMachineController[];
    /** Display name of the machine owner, when available. */
    ownerName?: string;
    /** Organizations this machine is attached to, scoped to organizations the caller can see. */
    organizationShares?: BackendMachineOrganizationShare[];
    /** Organizations through which the caller currently has usage access to this machine. */
    usableTeamIds?: BackendTeamId[];
    /** Whether the caller has enabled using this machine on their account (defaults to true). */
    accountEnabled?: boolean;
    /** Owner only: true when at least one active desktop sign-in credential is linked to this machine. */
    hasDesktopSession?: boolean;
}

export interface BackendOrganizationMachineView extends BackendMachineView {
    share: BackendMachineOrganizationShare;
}

/** An approved client device allowed to control a machine remotely. */
export interface BackendMachineController {
    id: string;
    userId: BackendUserId;
    userName: string;
    name: string;
    platform: BackendMachinePlatform;
    createdAt: number;
    lastSeenAt: number | null;
}

/** A one-time code shown by a machine owner so another device can approve controlling it. */
export interface BackendControllerPairing {
    code: string;
    expiresAt: number;
}

/**
 * The caller's authority over a machine's full workspace (files, terminals, Git). `owner`: an active owner of their own machine
 * on an approved client. `member`: an active organization member authorized to use a shared machine on an approved client.
 * `none`: everyone else or unapproved clients. Authority only: whether the machine is online and offering the daemon tunnel is
 * tracked on its live worker connection.
 */
export type BackendMachineWorkspaceAccess = 'owner' | 'member' | 'none';
export interface BackendMachineWorkspace {
    access: BackendMachineWorkspaceAccess;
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
export const BACKEND_MACHINE_OPS: Readonly<Record<'machine.ping', { access: 'user' | 'owner' }>> = {
    /** Round trip through the worker; the worker answers with its time and the acting user. */
    'machine.ping': { access: 'user' },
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
    /** Locally recorded links to tasks in this Space. Replayed on reconnect. */
    taskIds?: string[];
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
    /** Metadata-only chat activity summary for native chats running on this machine (no titles, prompts, or messages). */
    | { type: 'chat-activity'; id: string; entries: BackendChatActivityEntry[] }
    /** Only while `push-state` is active, except `ssh-approval`, which chat notification choices do not govern. Sent once and not kept: a push that is late is worth nothing. */
    | { type: 'push'; id: string; event: BackendPushEvent }
    /** Transient routing metadata only. Older backends ignore these envelopes. */
    | { type: 'push-remove'; id: string; event: BackendPushRemoval }
    | { type: 'push-sync'; id: string; event: BackendPushSync };
/** Backend → worker. */
export type BackendServerMessage =
    | { type: 'welcome'; backendId: BackendId; machineId: BackendMachineId; machineName?: string }
    | BackendRequestEnvelope
    | { type: 'result-ack'; id: string }
    | { type: 'chat-activity-ack'; id: string }
    /** Whether the machine's owner has a phone that takes pushes. Sent after `welcome` and on each change, only to a worker with the `push` capability. */
    | { type: 'push-state'; active: boolean };

export const BACKEND_PUSH_KINDS = ['completion', 'reply', 'attention', 'failure', 'ssh-approval'] as const;
/** `reply` is an answer of a chat whose nested agents still work. `ssh-approval` wakes a phone to sign with its SSH key and is about no chat. */
export type BackendPushKind = (typeof BACKEND_PUSH_KINDS)[number];
export const MAX_PUSH_TITLE_LENGTH = 200;
/** What a phone is told about a chat. The backend passes its title and Space name on and never stores or logs them. */
export interface BackendPushEvent {
    projectId: string;
    chatId: string;
    kind: BackendPushKind;
    /** The chat was started by another chat. */
    thread: boolean;
    title: string;
    /** The Space's displayed name on the computer, when it has one. No chat message text. */
    spaceName?: string;
    /** Per-generation identity shared with live app events so a phone can correlate a push and its local replay. */
    eventId?: string;
}

export interface BackendPushRemoval {
    chatIds: string[];
}

/** Ordered chunks of one complete unread snapshot. Partial snapshots never remove anything. */
export interface BackendPushSync {
    snapshotId: string;
    part: number;
    complete: boolean;
    keepChatIds: string[];
}

export const MAX_PUSH_SYNC_CHAT_IDS = 100_000;
export const MAX_PUSH_SYNC_CHUNK_IDS = 1000;
export const BACKEND_PUSH_APP_IDS = ['app.clowdy.mobile', 'app.clowdy.mobile.nightly'] as const;
/** Common notification preferences shared by mobile app and mobile PWA push registrations. */
export interface BackendPushPreferences {
    /** The language of the app, for the text the backend writes. */
    locale: string;
    scope: 'chats' | 'chats-and-threads' | 'attention' | 'none';
    /** Also tell about `reply`. */
    replies: boolean;
    completionSound: boolean;
    attentionSound: boolean;
}

/** A phone's address and what it wants to hear, kept with the signed-in session that sent it and gone with it. */
export interface BackendPushRegistration extends BackendPushPreferences {
    platform: 'android' | 'ios';
    appId: (typeof BACKEND_PUSH_APP_IDS)[number];
    /** The FCM registration token on Android, the APNs device token in hex on iOS. */
    token: string;
    /** Android can draw the status notification itself instead of using FCM's notification template. */
    drawsStatus?: true;
}

/** An installed mobile PWA's Web Push subscription (RFC 8291/8292), bound to its browser session. */
export interface BackendWebPushRegistration extends BackendPushPreferences {
    platform: 'web';
    /** Push service HTTPS endpoint URL from `PushSubscription.endpoint`. */
    endpoint: string;
    /** Base64url-encoded 65-byte uncompressed P-256 client public key (`keys.p256dh`). */
    p256dh: string;
    /** Base64url-encoded 16-byte authentication secret (`keys.auth`). */
    auth: string;
}

export type BackendSessionPushRegistration = BackendPushRegistration | BackendWebPushRegistration;

/** Server Web Push configuration returned to signed-in clients (`GET /v1/session/push`). */
export interface BackendPushConfigResponse {
    web: {
        active: boolean;
        /** Base64url-encoded 65-byte uncompressed P-256 VAPID application server key, present when `active` is true. */
        vapidPublicKey?: string;
    };
}

/** The data of a push, as strings. The phone opens the chat with it. */
export interface BackendPushData {
    projectId: string;
    chatId: string;
    machineId: BackendMachineId;
}

/** Encrypted JSON payload delivered to the mobile PWA Service Worker. */
export interface BackendWebPushPayload {
    title: string;
    body: string;
    kind: BackendPushKind;
    spaceName?: string;
    sound: boolean;
    data: BackendPushData;
    eventId?: string;
}

/** A portable folder of a Space: a Git repository by URL, or a plain folder each machine must map explicitly. */
export interface BackendFolder {
    id: BackendFolderId;
    spaceId: BackendSpaceId;
    name: string;
    /** `previous` has the addresses the repository had before, the latest first, so a clone of one of them follows. Absent on a server that does not keep them. */
    git: { url: string; previous?: string[] } | null;
}

/** How many former addresses of a folder a server keeps. */
export const MAX_PREVIOUS_FOLDER_ADDRESSES = 10;

/**
 * A chat linked to a task (or holding its claim), as a member of the Space sees it. Another member's private chat shows only
 * who works in it and how far it is, never its title, text or history.
 */
export type BackendTaskChatActivity =
    | {
          readable: true;
          chatId: string;
          title: string;
          machineId: BackendMachineId;
          visibility: 'private' | 'team';
          creatorUserId: BackendUserId;
          state: 'pending' | 'ready' | 'failed';
          runStatus: string | null;
          /** The chat holds the task's live claim. */
          claim: boolean;
          updatedAt: number;
      }
    | {
          readable: false;
          visibility: 'private';
          creatorUserId: BackendUserId;
          state: 'pending' | 'ready' | 'failed';
          runStatus: string | null;
          claim: boolean;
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
/** A task output on a Space: a path relative to a logical Space folder, or an HTTP(S) URL (PR/link). */
export type BackendTaskReference =
    | {
          kind?: 'file';
          folderId: BackendFolderId;
          path: string;
      }
    | {
          kind: 'url';
          url: string;
          title?: string;
      };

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
    /** People and AI roles in one list, in the order they were added. */
    assignees: TaskAssignee[];
    /** @deprecated The first person of `assignees`, for apps that are older than the list. */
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
export interface BackendTaskAttachment {
    id: string;
    taskId: string;
    name: string;
    mediaType: string;
    size: number;
    createdAt: number;
    createdBy: BackendActor;
}
export interface BackendTaskEvent {
    id: string;
    taskId: string;
    actor: BackendActor;
    kind: TaskEventKind;
    field?: TaskEventField;
    from?: string;
    to?: string;
    createdAt: number;
}
export interface BackendTaskDetail {
    task: BackendTask;
    statusCategory?: TaskStatusCategory;
    comments: BackendTaskComment[];
    attachments?: BackendTaskAttachment[];
    events?: BackendTaskEvent[];
    children: string[];
    dependents: string[];
}
export interface BackendSpaceImport {
    mode?: 'initial' | 'merge';
    /** Return destination task IDs eligible for idempotent attachment transfer, including tasks from a prior import. */
    includeAttachmentTaskIds?: boolean;
    prefix: string;
    nextNumber: number;
    statuses: { id: string; name: string; category: TaskStatusCategory; position: number }[];
    labels: { id: string; name: string; color: string }[];
    tasks: {
        id: string;
        number: number;
        title: string;
        description: string;
        statusId: string;
        priority?: TaskPriority | null;
        estimate?: TaskEstimate | null;
        parentId?: string | null;
        createdAt: number;
        updatedAt: number;
        closedAt?: number | null;
        archivedAt?: number | null;
        labelIds: string[];
        dependsOn: string[];
        references?: BackendTaskReference[];
        /** People and roles the destination does not have stay readable by name. */
        assignees?: TaskAssignee[];
    }[];
    comments: { id: string; taskId: string; body: string; createdAt: number; editedAt?: number }[];
    locations: {
        id: string;
        taskId: string;
        machineId: string;
        chatId: string;
        runId?: string | null;
        path: string;
        prUrl?: string | null;
    }[];
    localChats: { taskId: string; machineId: string; localChatId: string; createdAt: number; updatedAt: number }[];
}
export interface BackendSpaceImportResult {
    imported: number;
    skipped: boolean;
    merged?: boolean;
    importedTaskIds?: string[];
    attachmentTaskIds?: string[];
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
    /** The whole list, in order. Who is on the task already may stay there even when they can no longer be added. */
    assignees?: TaskAssigneeRef[];
    /** Changes to the list, which keep what others changed in it meanwhile. Not together with `assignees`. */
    addAssignees?: TaskAssigneeRef[];
    removeAssignees?: TaskAssigneeRef[];
    /** @deprecated From apps that are older than the list. It puts this person in the place of the first person, or takes that one off with `null`. The others stay. */
    assigneeUserId?: BackendUserId | null;
}
/** Who can be assigned in a Space, its AI roles included. A server older than the roles answers with its people, without `kind`. */
export const ASSIGNEES_WITH_ROLES = '/assignees?include=roles';

/**
 * Worker requests name the execution they act for in `x-clowdy-chat` and `x-clowdy-run` headers. Error bodies are
 * `{ error: 'unauthorized' | 'forbidden' | 'invalid' | 'not_found' | 'conflict', message? }`.
 * Task, comment, label, and location write routes accept an optional `idempotencyKey` in the JSON body (on `POST`/`PATCH`)
 * and/or via the `Idempotency-Key` header (including `DELETE`). Repeating a request with the same key, route, and payload
 * returns the original response; reusing a key for a different route or payload returns `409 conflict`.
 */
export interface BackendTaskRoutes {
    /** In the person's own order. */
    'GET /v1/spaces': { response: BackendSpace[] };
    /** Saves the person's own order of their Spaces, for all their devices. */
    'PUT /v1/space-order': { body: BackendSpaceOrderInput; response: BackendSpace[] };
    'POST /v1/spaces/transfer': {
        body: { teamId: BackendTeamId; name: string; sourceBackendId: BackendId; sourceSpaceId: BackendSpaceId };
        response: BackendSpace;
    };
    /** Organization administrators only; the Personal Space is refused (409). Erases the Space with its tasks, attachments, notes and settings for everyone. */
    'DELETE /v1/spaces/:id': { response: { spaceId: BackendSpaceId } };
    'GET /v1/spaces/:id/icon': { response: Uint8Array };
    'PUT /v1/spaces/:id/icon': { response: { iconUpdatedAt: number } };
    'DELETE /v1/spaces/:id/icon': { response: { ok: true } };
    /** People only, unless the caller asks for the roles as well (`ASSIGNEES_WITH_ROLES`): an app or agent that does not know them would take a role for a person. */
    'GET /v1/spaces/:space/assignees': { response: TaskAssignee[] };
    /** The picture of a person who reaches the Space, for somebody who reaches it too. A Gravatar is left out, since its address is a digest of their email. */
    'GET /v1/spaces/:space/members/:user/profile': { response: { avatar: BackendProfileAvatar } };
    'GET /v1/spaces/:space/revision': { response: { revision: number } };
    'GET /v1/spaces/:space/task-retention': { response: BackendTaskRetentionSettings };
    'PUT /v1/spaces/:space/task-retention': {
        body: BackendTaskRetentionPolicy & { revision: number };
        response: BackendTaskRetentionSettings;
    };
    'POST /v1/spaces/:space/task-retention/preview': {
        body: Pick<BackendTaskRetentionPolicy, 'deleteAfterDays'>;
        response: BackendTaskRetentionPreview;
    };
    'GET /v1/spaces/:space/task-attachment-usage': { response: BackendTaskAttachmentUsage };
    'GET /v1/spaces/:space/tasks': { response: BackendTaskBoard };
    'POST /v1/spaces/:space/tasks': {
        body: BackendTaskInput & { title: string } & BackendIdempotentWrite;
        response: BackendTask;
    };
    'GET /v1/spaces/:space/tasks/:task': { response: BackendTaskDetail };
    'PATCH /v1/spaces/:space/tasks/:task': {
        body: BackendTaskInput & { expectedRevision?: number } & BackendIdempotentWrite;
        response: BackendTask;
    };
    'POST /v1/spaces/:space/tasks/:task/comments': {
        body: { body: string } & BackendIdempotentWrite;
        response: BackendTaskComment;
    };
    /** Worker only. Idempotent for the same execution; `conflict` while another execution holds a live claim. */
    'POST /v1/spaces/:space/tasks/:task/claims': { response: BackendTaskClaim };
    /** Worker of the claiming machine: pending → accepted | failed | released; accepted → failed | released. */
    'POST /v1/spaces/:space/claims/:claim': {
        body: { state: 'accepted' | 'failed' | 'released'; reason?: string };
        response: BackendTaskClaim;
    };
    /** Worker only: the machine and execution come from the credential and headers. */
    'POST /v1/spaces/:space/tasks/:task/locations': {
        body: { path: string; prUrl?: string } & BackendIdempotentWrite;
        response: BackendTaskLocation;
    };
    'DELETE /v1/spaces/:space/tasks/:task/locations/:location': { response: { ok: true } };
    /** Worker of the location's machine; `prUrl: null` clears the pull request. */
    'PATCH /v1/spaces/:space/tasks/:task/locations/:location': {
        body: { path?: string; prUrl?: string | null } & BackendIdempotentWrite;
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
        body: { cancel?: boolean } & BackendIdempotentWrite;
        response: { task: BackendTask; archived: string[]; canceled: string[] };
    };
    /**
     * Members and granted workers. Archives the listed tasks and any unarchived tasks inside them atomically as one batch with a shared
     * `archivedAt`. `conflict` while any is claimed, except by the calling worker's own chat (released with the archive); `invalid` while
     * any is open unless `cancel` moves the open ones to Canceled. Already-archived tasks are skipped.
     */
    'POST /v1/spaces/:space/tasks/archive': {
        body: { taskIds: string[]; cancel?: boolean } & BackendIdempotentWrite;
        response: { archived: string[]; canceled: string[]; archivedAt: number };
    };
    /** Members and granted workers. Restores the task's archive batch; `invalid` while its parent is archived. */
    'POST /v1/spaces/:space/tasks/:task/unarchive': {
        body?: BackendIdempotentWrite;
        response: { task: BackendTask; restored: string[] };
    };
    /** Archived tasks, latest batch first; pass `nextCursor` as `after`. `limit` 1 to 100, default 25. */
    'GET /v1/spaces/:space/archive': {
        query: { limit?: number; after?: string };
        response: { tasks: BackendTask[]; nextCursor: string | null };
    };
    /** The author edits (a member, or an agent on the same machine). */
    'PATCH /v1/spaces/:space/tasks/:task/comments/:comment': {
        body: { body: string } & BackendIdempotentWrite;
        response: BackendTaskComment;
    };
    /** The author or a team admin deletes. */
    'DELETE /v1/spaces/:space/tasks/:task/comments/:comment': { response: { commentId: string } };
    /** Member only. `color` is one of `TASK_LABEL_COLORS`; without it the label takes the next one. Names are unique per Space. */
    'POST /v1/spaces/:space/labels': {
        body: { name: string; color?: string } & BackendIdempotentWrite;
        response: BackendTaskLabel;
    };
    'PATCH /v1/spaces/:space/labels/:label': {
        body: { name?: string; color?: string } & BackendIdempotentWrite;
        response: BackendTaskLabel;
    };
    /** Member only. Takes the label off every task. */
    'DELETE /v1/spaces/:space/labels/:label': { response: { labelId: string } };
    /** The tasks linked to a chat, archived ones included. */
    'GET /v1/spaces/:space/chats/:chat/tasks': { response: BackendTask[] };
    /** Portable folders of a Space. */
    'GET /v1/spaces/:space/folders': { response: BackendFolder[] };
    /** A member of the Space's team. `gitUrl` makes a Git folder; without it every machine must map the folder. */
    'POST /v1/spaces/:space/folders': { body: { name: string; gitUrl?: string }; response: BackendFolder };
    /**
     * An administrator of the organization. `replacesGitUrl` is the address the user saw when they chose another one, and it is a `conflict` when the folder has another by now. Without it
     * the write comes from a device that reports its clone, and an address the folder had before is not taken back.
     */
    'PATCH /v1/spaces/:space/folders/:folder': {
        body: { name?: string; gitUrl?: string | null; replacesGitUrl?: string | null };
        response: BackendFolder;
    };
    'DELETE /v1/spaces/:space/folders/:folder': { response: { folderId: string } };
    'POST /v1/spaces/:space/tasks/:task/attachments': {
        /** Space admins may identify the source file for an idempotent Space migration upload. */
        query: { name?: string; sourceAttachmentId?: string };
        response: BackendTaskAttachment;
    };
    'GET /v1/spaces/:space/tasks/:task/attachments/:attachment': { response: ArrayBuffer };
    'POST /v1/spaces/:space/tasks/:task/attachments/:attachment/attach': { response: BackendTaskAttachment };
    'DELETE /v1/spaces/:space/tasks/:task/attachments/:attachment': { response: { attachmentId: string } };
    'POST /v1/spaces/:space/import': { body: BackendSpaceImport; response: BackendSpaceImportResult };
    /** The chats working on or linked to a task (`BackendTaskChatActivity`). */
    'GET /v1/spaces/:space/tasks/:task/chats': { response: BackendTaskChatActivity[] };
    /** A worker records that a native chat works on the task (metadata only). */
    'POST /v1/spaces/:space/tasks/:task/local-chats': {
        body: { runStatus?: string };
        response: { taskId: string; localChatId: string; runStatus: string | null };
    };
}

/** What a memory note is about: the user, guidance they gave, a project fact, or a pointer to something outside. */
export const MEMORY_NOTE_TYPES = ['user', 'feedback', 'project', 'reference'] as const;
export type MemoryNoteType = (typeof MEMORY_NOTE_TYPES)[number];
/** Personal notes belong to one user on their personal home backend; Space notes belong to a Space and its members. */
export type MemoryScope = 'personal' | 'space';

export const MEMORY_LIMITS = {
    /** Kebab-case: lowercase letters, digits and single hyphens. Unique within the scope. */
    name: 64,
    description: 200,
    body: 20_000,
    /** Notes per scope (one user's personal notes, or one Space's). */
    notes: 200,
} as const;
export const MEMORY_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Names no note may take: they are route segments under `/v1/memory` (`GET /v1/memory/summary`). */
export const MEMORY_RESERVED_NAMES: readonly string[] = ['summary', 'import'];

/** Agent memory on one daemon. `personalBackendId` is the backend holding the user's personal notes: the active remote when signed in, else the local one. It is for the machine owner's chats; while it is null, or not a backend this daemon is paired with, they read the notes on their Space's backend (how a remote machine, which no app tells the home, reaches them). A member's chat reads its owner's notes on the owner's own backend. */
export interface MemorySettings {
    enabled: boolean;
    personalBackendId: string | null;
}

/** A note without its body: what the index in an agent's prompt and the list in Settings show. */
export interface MemoryNoteSummary {
    id: string;
    name: string;
    description: string;
    type: MemoryNoteType;
    /** Increases on every change; `expectedRevision` on update compares against it. */
    revision: number;
    /** Who last wrote the note. */
    author: BackendActor;
    createdAt: number;
    updatedAt: number;
}
export interface MemoryNote extends MemoryNoteSummary {
    /** Markdown. */
    body: string;
}
export interface MemoryNoteInput {
    name: string;
    description: string;
    type: MemoryNoteType;
    body: string;
}

/**
 * Agent memory. Space notes: anyone with access to the Space reads, members who can write the Space and granted workers write.
 * Personal notes: a client is its own user; a worker acts for the chat owner it names in
 * `x-clowdy-chat-owner` when the backend accepts it, else for the machine's owner. Lists are sorted by type, then name. A taken name
 * or a stale `expectedRevision` is `conflict`; a scope at `MEMORY_LIMITS.notes` refuses a new note with `invalid`.
 * Write routes accept an optional `idempotencyKey` in the JSON body (on `POST`/`PATCH`) and/or via the `Idempotency-Key`
 * header (including `DELETE`). Reusing a key for a different route or payload returns `409 conflict`.
 */
export interface BackendMemoryRoutes {
    'GET /v1/spaces/:space/memory': { response: { notes: MemoryNoteSummary[] } };
    'GET /v1/spaces/:space/memory/:note': { response: MemoryNote };
    'POST /v1/spaces/:space/memory': { body: MemoryNoteInput & BackendIdempotentWrite; response: MemoryNote };
    'PATCH /v1/spaces/:space/memory/:note': {
        body: Partial<MemoryNoteInput> & { expectedRevision?: number } & BackendIdempotentWrite;
        response: MemoryNote;
    };
    'DELETE /v1/spaces/:space/memory/:note': { response: { noteId: string } };
    /** Copies notes in (Space sync); names already present are skipped, as are notes past the limit. */
    'POST /v1/spaces/:space/memory/import': {
        body: { notes: MemoryNoteInput[] };
        response: { imported: number; skipped: string[] };
    };
    'GET /v1/memory': { response: { notes: MemoryNoteSummary[] } };
    'GET /v1/memory/:note': { response: MemoryNote };
    'POST /v1/memory': { body: MemoryNoteInput & BackendIdempotentWrite; response: MemoryNote };
    'PATCH /v1/memory/:note': {
        body: Partial<MemoryNoteInput> & { expectedRevision?: number } & BackendIdempotentWrite;
        response: MemoryNote;
    };
    'DELETE /v1/memory/:note': { response: { noteId: string } };
    /** Moves personal notes in (first sign-in); names already present are skipped. */
    'POST /v1/memory/import': { body: { notes: MemoryNoteInput[] }; response: { imported: number; skipped: string[] } };
    /** Client only: the caller's personal note count and the note count of every Space they can see on this backend. */
    'GET /v1/memory/summary': {
        response: { personal: number; spaces: Array<{ spaceId: BackendSpaceId; count: number }> };
    };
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
    /** Desktop client reports its device name, OS platform, and optional own machine ID so Active sessions and two-way revocation stay linked. */
    'PUT /v1/session/device': {
        body: { deviceName?: string; platform?: BackendMachinePlatform; machineId?: BackendMachineId };
        response: { ok: true };
    };
    /** Returns server Web Push configuration (including the public VAPID key when active). */
    'GET /v1/session/push': { response: BackendPushConfigResponse };
    /** A phone or installed mobile PWA registers for pushes, again after each start and each change of it. `active: false`: this server has no keys for the platform. */
    'PUT /v1/session/push': { body: BackendSessionPushRegistration; response: { active: boolean } };
    'DELETE /v1/session/push': { response: { ok: true } };
    /** Administrator: every change, or one Organization's with `teamId`. An Organization administrator: that Organization's. */
    'GET /v1/audit': {
        query: { teamId?: BackendTeamId; after?: number; limit?: number };
        response: { events: BackendAuditEvent[]; nextAfter: number | null };
    };
    /** An administrator of the Organization, or canonical Personal Space for the user's Personal organization. */
    'POST /v1/spaces': {
        body: { teamId: BackendTeamId; name: string; personal?: boolean };
        response: BackendSpace;
    };
    'GET /v1/spaces/:id': { response: BackendSpace };
    'PATCH /v1/spaces/:id': {
        body: { name?: string; archived?: boolean; teamId?: BackendTeamId };
        response: BackendSpace;
    };
    'GET /v1/directory': { response: BackendBrowserDirectory };
    'GET /v1/organizations': { response: BackendBrowserOrganization[] };
    'POST /v1/organizations': { body: { name: string }; response: BackendBrowserOrganization };
    'PATCH /v1/organizations/:id': { body: { name: string }; response: BackendBrowserOrganization };
    'GET /v1/organizations/:id/icon': { response: Uint8Array };
    'PUT /v1/organizations/:id/icon': { response: { iconUpdatedAt: number } };
    'DELETE /v1/organizations/:id/icon': { response: { ok: true } };
    'GET /v1/organizations/:teamId/resources/:resourceType/:resourceId/access': {
        response: BackendResourceAccess;
    };
    'PUT /v1/organizations/:teamId/resources/:resourceType/:resourceId/access': {
        body: BackendResourceAccessInput;
        response: BackendResourceAccess;
    };
    'DELETE /v1/organizations/:teamId/resources/:resourceType/:resourceId/access': {
        response: { ok: true };
    };
    'GET /v1/organizations/:teamId/machines': { response: BackendOrganizationMachineView[] };
    'GET /v1/organizations/:teamId/mcp': {
        query: { spaceId?: BackendSpaceId };
        response: { servers: BackendMcpServer[] };
    };
    'POST /v1/organizations/:teamId/mcp': {
        body: BackendMcpServerInput;
        response: BackendMcpServer;
    };
    'PATCH /v1/organizations/:teamId/mcp/:id': {
        body: BackendMcpServerPatch;
        response: BackendMcpServer;
    };
    'DELETE /v1/organizations/:teamId/mcp/:id': {
        response: { ok: true };
    };
    'PUT /v1/organizations/:teamId/mcp/:id/account-preference': {
        body: { enabled: boolean };
        response: BackendMcpServer;
    };
    'GET /v1/spaces/:spaceId/mcp': {
        response: { servers: BackendMcpServer[]; teamName: string };
    };
    /** Worker only: decrypted runtime configs for authorized `(spaceId, userId)`, filtered to `enabled && accountEnabled`. */
    'GET /v1/spaces/:spaceId/mcp/runtime': {
        response: { servers: BackendRuntimeMcpServer[] };
    };
    'GET /v1/profile': { response: BackendBrowserProfile };
    'POST /v1/profile': {
        body: { name?: string; avatar?: BackendProfileAvatarUpdate };
        response: BackendBrowserProfile;
    };
    'GET /v1/account': { response: BackendBrowserAccount };
    'POST /v1/account/email': {
        body: { email: string; password: string; locale?: 'en' | 'es' | 'ru' };
        response: { ok: true };
    };
    'POST /v1/account/recover': { body: { email: string; locale?: 'en' | 'es' | 'ru' }; response: { ok: true } };
    'GET /v1/account/social/identities': { response: BackendAccountSignIn };
    'POST /v1/account/social/unlink': { body: { provider: BackendSocialProviderId }; response: BackendAccountSignIn };
    'GET /v1/client-trust': { response: BackendClientTrustStatus };
    'POST /v1/client-trust/request': {
        body: { name?: string; numberMatch?: boolean };
        response: BackendClientTrustRequest;
    };
    'POST /v1/client-trust/code': {
        body: { requestId: string; ifUnissued?: boolean };
        response: { code: string; expiresAt: number; codeRevision?: string };
    };
    'POST /v1/client-trust/confirm': { body: { requestId: string; code: string }; response: { ok: true } };
    'POST /v1/client-trust/approve': { body: { requestId: string; number: string }; response: { ok: true } };
    'POST /v1/client-trust/recovery': { body: { requestId: string }; response: { ok: true; expiresAt: number } };
    /** Enrolled worker bearer only; expose through a local presentation path only. */
    'GET /v1/client-trust/physical-requests': {
        response: { requests: BackendClientTrustRequest[]; available?: boolean };
    };
    'POST /v1/client-trust/physical-code': {
        body: { requestId: string; ifUnissued?: boolean };
        response: { code: string; expiresAt: number; codeRevision?: string };
    };
    'POST /v1/client-trust/physical-confirm-desktop': {
        body: { desktopToken: string; name: string };
        response: { confirmed: boolean };
    };
    'DELETE /v1/client-trust/:id': { response: { ok: true } };
    'GET /v1/credentials': { response: BackendAccountSession[] };
    'GET /v1/sessions': { response: BackendAccountSession[] };
    'POST /v1/sessions/revoke': { body: { id: string }; response: { ok: true } };
    'POST /v1/sessions/revoke-others': { response: { ok: true } };
    'POST /v1/credentials/revoke': { body: { id: string }; response: { ok: true } };
    'GET /v1/invitations': { query: { teamId: BackendTeamId }; response: BackendInvitation[] };
    'POST /v1/invitations': {
        body: BackendInvitationInput;
        response: BackendInvitationIssueResult;
    };
    'POST /v1/invitations/revoke': { body: { teamId: BackendTeamId; id: string }; response: { ok: true } };
    'GET /v1/invitations/mine': { response: BackendInvitation[] };
    'POST /v1/invitations/:id/accept': { response: { ok: true } };
    'POST /v1/invitations/:id/decline': { response: { ok: true } };
    'GET /v1/members': {
        query: { teamId: BackendTeamId };
        response: { users: BackendUser[]; memberships: BackendMembership[]; serviceUsers?: BackendUser[] };
    };
    'POST /v1/members': {
        body: { teamId: BackendTeamId; userId: BackendUserId; membership: BackendMembershipInput | null };
        response: { ok: true };
    };
    /** Client: a pairing code for a machine of the caller. Admin: for the user named in `ownerUserId`. */
    'POST /v1/pairings': { body: { ownerUserId?: BackendUserId; linkClient?: boolean }; response: BackendPairing };
    /**
     * No bearer: the code is the credential. Redeems the code for a worker credential, returned once. The same `machineKey`
     * re-paired by its owner keeps the machine and rotates its credential; an active machine of another owner is a `conflict`.
     */
    'POST /v1/pair': {
        body: {
            code: string;
            machineKey: string;
            name: string;
            platform: BackendMachinePlatform;
            arch: string;
            /** Explicit host remote-access setting; omission preserves the existing setting and never approves a client. */
            remoteAccess?: boolean;
        };
        response: { backendId: BackendId; machine: BackendMachine; credential: BackendCredential };
    };
    /** Machines the caller owns. */
    'GET /v1/machines': { response: BackendMachineView[] };
    'GET /v1/machines/:id': { response: BackendMachineView };
    /** Owner: rename or toggle remote controller approval. */
    'PATCH /v1/machines/:id': {
        body: {
            name?: string;
            controllerRequired?: boolean;
        };
        response: BackendMachineView;
    };
    /** Caller's per-account preference for whether to connect to and show this machine in pickers. */
    'PUT /v1/machines/:id/account-preference': {
        body: { enabled: boolean };
        response: BackendMachineView;
    };
    /** Owner only: generate a short-lived XXXX-XXXX code allowing another signed-in device to control this machine. */
    'POST /v1/machines/:id/controller-pairings': {
        body: Record<string, never>;
        response: BackendControllerPairing;
    };
    /** Any signed-in client: redeem a controller pairing code to gain control access to that machine. */
    'POST /v1/controller-pairings/redeem': {
        body: { code: string; name: string; platform: BackendMachinePlatform };
        response: { machine: BackendMachineView };
    };
    /** Owner only: revoke a previously approved controller device's access to this machine. */
    'DELETE /v1/machines/:id/controllers/:controllerId': { response: { ok: true } };
    /** Owner or admin: unpair. The credential stops working, the connection closes, live claims and requests fail. */
    'DELETE /v1/machines/:id': { response: { ok: true } };
    /** Owner: a request in a Space also needs the owner's Space access. */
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
        body: { gitIdentities?: Record<string, 'team' | 'personal'>; folderIds?: string[] };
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
    personal?: boolean;
}

/** Only the signed-in account and its currently permitted Organizations and Spaces. */
export interface BackendBrowserDirectory {
    personalOrganizationId?: string;
    account: BackendUser & { email?: string | null };
    organizations: BackendBrowserOrganization[];
    spaces: BackendSpace[];
    pendingInvitations?: BackendInvitation[];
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
 * Why a provider round trip started with `POST /auth/social/start` ends: `sign-in` signs in a connected account or creates
 * one when public social registration is open, `register` creates a new account from a provider-verified email (and
 * signs in when the provider account is already connected), `link` connects the provider account to the signed-in account.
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
    /** Account security capabilities reported by `/v1/account` for native clients. */
    capabilities?: Pick<BackendAuthCapabilities, 'providers' | 'emailVerification' | 'passwordRecovery'>;
}
export interface BackendAuthRoutes {
    'GET /auth/capabilities': { response: BackendAuthCapabilities };
    'POST /auth/register/start': {
        body: { email: string; name: string; password: string; locale?: 'en' | 'es' | 'ru'; invitationToken?: string };
        response: { ok: true };
    };
    'POST /auth/register/resend': {
        body: { locale?: 'en' | 'es' | 'ru'; invitationToken?: string };
        response: { ok: true };
    };
    'POST /auth/register/verify': {
        body: { code: string; locale?: 'en' | 'es' | 'ru'; invitationToken?: string };
        response: { backendId: string; userId: string; csrf: string; proof: string; expiresAt: number };
    };
    'POST /auth/register': { body: { email: string; locale?: 'en' | 'es' | 'ru' }; response: { ok: true } };
    'POST /auth/register/inspect': { body: { token: string }; response: { email: string; expiresAt: number } };
    'POST /auth/register/complete': {
        body: { token: string; name: string; password: string; locale?: 'en' | 'es' | 'ru' };
        response: { ok: true; userId: string };
    };
    'POST /auth/recover': { body: { email: string; locale?: 'en' | 'es' | 'ru' }; response: { ok: true } };
    'POST /auth/reset': {
        body: { token: string; password: string; locale?: 'en' | 'es' | 'ru' };
        response: { ok: true };
    };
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
    'POST /auth/email': {
        body: { email: string; password: string; locale?: 'en' | 'es' | 'ru' };
        response: { ok: true };
    };
    /** Needs a session of the account that asked. */
    'POST /auth/email/confirm': { body: { token: string; locale?: 'en' | 'es' | 'ru' }; response: { ok: true } };
    'POST /auth/organizations': { body: { name: string }; response: BackendBrowserOrganization };
    'POST /auth/organizations/update': { body: { teamId: string; name: string }; response: BackendBrowserOrganization };
    'POST /auth/spaces': { body: { teamId: string; name: string; personal?: boolean }; response: BackendSpace };
    'POST /auth/spaces/update': {
        body: { teamId: string; spaceId: string; name?: string; targetTeamId?: string };
        response: BackendSpace;
    };
    'POST /auth/spaces/delete': { body: { spaceId: string }; response: { spaceId: string } };
    'GET /auth/space-settings': { query: { spaceId: string }; response: BackendResolvedSettings };
    'POST /auth/space-settings': {
        body: BackendSettingsDocument & { spaceId: string };
        response: BackendSettingsDocument;
    };
    'GET /auth/preferences': { response: BackendSettingsDocument };
    'POST /auth/preferences': { body: BackendSettingsDocument; response: BackendSettingsDocument };
    'GET /auth/profile': { response: BackendBrowserProfile };
    'POST /auth/profile': {
        body: { name?: string; avatar?: BackendProfileAvatarUpdate; preferredLocale?: 'en' | 'es' | 'ru' };
        response: BackendBrowserProfile;
    };
    'GET /auth/directory': { response: BackendBrowserDirectory };
    'GET /auth/policy': { query: { teamId: string }; response: BackendSettingsDocument };
    'POST /auth/policy': {
        body: BackendSettingsDocument & { teamId: string };
        response: BackendSettingsDocument;
    };
    'POST /auth/invitations': { body: BackendInvitationInput; response: BackendInvitationIssueResult };
    'GET /auth/invitations': { query: { teamId: string }; response: BackendInvitation[] };
    'POST /auth/invitations/revoke': { body: { teamId: string; id: string }; response: { ok: true } };
    'POST /auth/invitations/accept': { body: { token: string } | { id: string }; response: { ok: true } };
    'POST /auth/invitations/decline': { body: { id: string }; response: { ok: true } };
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
            inviteeEmail?: string;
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
        body: { login: string; password: string; locale?: 'en' | 'es' | 'ru' };
        response: BackendBrowserSession & { proof: string };
    };
    'POST /auth/setup': { body: { token: string; login: string; password: string }; response: { ok: true } };
    'GET /auth/session': { response: BackendBrowserSession };
    'POST /auth/logout': { response: { ok: true } };
    /** `current` is the session the request was made with. */
    'GET /auth/sessions': { response: (BackendAccountSession & { expiresAt: number })[] };
    'POST /auth/revoke': { body: { id: string }; response: { ok: true } };
    'POST /auth/revoke-all': { response: { ok: true } };
    'GET /auth/credentials': { response: BackendAccountSession[] };
    'POST /auth/revoke-others': { response: { ok: true } };
    'POST /auth/credential-revoke': { body: { id: string }; response: { ok: true } };
    'POST /auth/desktop/start': {
        body: { state: string; deviceName?: string; platform?: BackendMachinePlatform };
        response: BackendDesktopAuthorization;
    };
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
    /** Optional verified recipient address. The backend sends mail when configured. */
    email?: string;
    /** Milliseconds, one minute to seven days; defaults to one day */
    expiresIn?: number;
}
export interface BackendInvitation extends Omit<BackendInvitationInput, 'expiresIn' | 'email'> {
    id: string;
    expiresAt: number;
    state: 'pending' | 'accepted' | 'revoked' | 'expired';
    acceptedUserId: string | null;
    inviteeEmail?: string | null;
    organization?: { id: string; name: string };
}

export interface BackendInvitationIssueResult extends BackendInvitation {
    token: string;
    /** Mail delivery, when the invitation has a recipient and the server has a mailer. */
    delivery?: 'sent' | 'failed' | 'pending';
}

export type BackendProfileAvatar =
    | { kind: 'gaze' }
    | { kind: 'gravatar'; url: string }
    | { kind: 'upload'; dataUrl: string };
export type BackendProfileAvatarUpdate = { kind: 'gaze' | 'gravatar' } | { kind: 'upload'; dataUrl: string };
export interface BackendBrowserProfile {
    preferredLocale?: 'en' | 'es' | 'ru';
    id: BackendUserId;
    name: string;
    email: string | null;
    avatar: BackendProfileAvatar;
}
