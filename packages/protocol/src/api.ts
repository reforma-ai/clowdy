import type { ArchiveRetention } from './archiveRetention';
import type { ErrorCode } from './commands';
import type {
    ChatId,
    FolderId,
    StreamItem,
    Task,
    TaskComment,
    WorkflowCall,
    WorkflowLogLine,
    WorkflowRun,
    WorkspaceId,
} from './domain';
import type { GitRemoteAction } from './git';
import type { MessageDescriptor } from './messages';

/** Version of this contract. The daemon refuses clients that send a different major in `x-clowdy-protocol`. */
export const PROTOCOL_VERSION = 2;

export const PROTOCOL_HEADER = 'x-clowdy-protocol';

export interface ServerUpdateOperation {
    id: string;
    version: number;
    status: 'running' | 'successful' | 'failed' | 'busy';
    startedAt: number;
    phase?: 'preparing' | 'waiting-for-idle' | 'activating';
    updaterPid?: number;
    finishedAt?: number;
    detail?: string;
    /** Recent installer output, when the server retained it. */
    output?: string;
}

export type ServerUpdateStatus =
    | { supported: false; reason: string }
    | {
          supported: true;
          installedVersion: number;
          availableVersion: number | null;
          discoveryError?: string;
          canCheckOperation?: true;
          operation: ServerUpdateOperation | null;
      };

export interface ServerAutoUpdateSettings {
    enabled: boolean;
}

/** Canary is `dev` everywhere but in the interface. */
export const RELEASE_CHANNELS = ['stable', 'dev'] as const;
export type ReleaseChannel = (typeof RELEASE_CHANNELS)[number];

/** `GET` and `POST /v1/server-release-channel`: the channel a managed Linux server updates from. Both answer `null` on any other host. */
export interface ServerReleaseChannel {
    channel: ReleaseChannel;
}

export interface FolderRemovalPreview {
    chatCount: number;
    archiveToken: string;
    archiveRetention: ArchiveRetention;
}

/** A consistent history snapshot page with an independent change cursor. Missing before means the beginning was reached.
 * Latest pages also carry older decision cards so unresolved interactions stay accessible.
 * The cursor is independent of item sequence numbers and survives daemon restart.
 */
export interface HistoryPage {
    items: StreamItem[];
    before?: number;
    cursor?: string;
    eventCursor?: number;
}

/** One atomic recovery snapshot, coalesced and bounded to 8 MiB for retained cursors.
 * A successful daemon response always has more=false; overload is an explicit error. */
export interface HistoryChanges {
    changes: Array<{ item: StreamItem } | { fromSeq: number }>;
    cursor: string;
    eventCursor?: number;
    more: boolean;
    /** Present only when the cursor is unavailable; replaces the cached history. */
    reset?: StreamItem[];
}

/** A volatile prediction for the successful completion of one run. Never part of its stream or event log. */
export interface RunPromptSuggestion {
    finishedAt: number;
    text: string;
}

/**
 * HTTP surface, loopback only, `Authorization: Bearer <token>` on everything but `/v1/health`.
 *
 * GET  /v1/health                         -> Health
 * GET  /v1/power                          -> PowerSettings (computer-wide idle sleep preference, kept by the daemon)
 * POST /v1/power                          -> PowerSettings (body PowerSettings; changes the idle sleep preference immediately)
 * GET  /v1/archive-retention              -> ArchiveRetentionSettings (the saved choice or `DEFAULT_ARCHIVE_RETENTION`)
 * POST /v1/archive-retention              -> ArchiveRetentionSettings (body ArchiveRetentionSettings: `never`, 3, 7, 10, 14 or 30, anything else is `invalid`; stores it and
 *                                            starts a sweep soon unless it is `never`)
 * GET  /v1/archive-retention/preview?value= -> ArchiveRetentionPreview (how many chats a sweep with that choice would delete now; nothing is deleted)
 * GET  /v1/database                       -> DatabaseInfo (the size of the database and what a compaction needs; reads file sizes and page counts, never scans)
 * POST /v1/database/compact               -> DatabaseCompactResult (no body; rewrites the database file once: the daemon answers nothing while it runs, about 5 s per GB in use.
 *                                            409 with `DatabaseCompactRefusal` in `error.details` while a run is at work or when the free disk is below what it needs)
 * GET  /v1/usage/counts                   -> UsageStatistics (what this device counted by calendar day, model and Space)
 * GET  /v1/snapshot                       -> RootSnapshot
 * GET  /v1/projects/:id/snapshot          -> ProjectSnapshot
 * GET  /v1/projects/info                  -> ProjectInfo[] (one per project, in the order of the snapshot: whether each of its folders exists, its
 *                                            git remote and branch and how many chats chose it, and how many chats, tasks and unfinished runs the
 *                                            project has; read when asked, never announced); `?project=ID` answers that project alone (404 when
 *                                            there is none). `workspaces` has one entry for each worktree of the project's chats (`ChatWorkspace`) and for each one
 *                                            a new-chat page opened (`workspace.open`) that no chat works in yet, which is there only while it is on the disk:
 *                                            whether it is there (not made yet, or gone from the disk, is not) and the branch it has checked out now, or on a
 *                                            detached HEAD the short hash with `detached`, read as a folder's is; absent when the project has none)
 * GET  /v1/events?cursor=N                -> text/event-stream of ClowdyEvent (frame name `clowdy`, id = cursor); without a
 *                                            cursor the stream is live only; `Last-Event-ID` also resumes; `&projectId=ID`
 *                                            limits it to one project. 410 when the cursor is ahead of the log or older than the
 *                                            three days it keeps (`error.details.reason` is `ahead` or `pruned`): fetch a snapshot
 *                                            and resume from its cursor. A stream the pruner passes while it replays ends with a
 *                                            last `resync` frame (`SSE_RESYNC_EVENT`), after which the same 410 answers a reconnect.
 * GET  /v1/projects/:id/folder-trash      -> folder IDs eligible for Trash when deleting a local space
 * POST /v1/projects/:id/folder-trash      -> applies a folder edit or space deletion and reserves the confirmed directories
 *                                            until the local desktop closes the response. The first line is a JSON command result.
 * POST /v1/commands                       -> body Command, answers CommandResult
 * GET  /v1/runs/:id/prompt-suggestion    -> RunPromptSuggestion | null (volatile, only for its current successful completion)
 * GET  /v1/runs/:id/child-results        -> Record<RunId, string> (the `result` of the sub-agents this run started)
 * GET  /v1/runs/:id/items?history=changes&cursor=CURSOR -> HistoryChanges
 * GET  /v1/runs/:id/items?history=page&before=SEQ -> HistoryPage (before optional, latest by default)
 * GET  /v1/runs/:id/items?after=SEQ       -> StreamItem[] (a run's stream, also an orchestrator's chat)
 * GET  /v1/runs/:id/items/:itemId/images/:imageId -> image bytes (bearer authentication required)
 * GET  /v1/chats/:id/items?after=SEQ      -> StreamItem[] (the chat's orchestrator stream; `latest=1` gives only its newest item)
 * GET  /v1/chats/:id/workspace            -> ChatWorkspaceRemoval (whether the chat's worktree can be removed together with a delete or an archive of the chat, and what
 *                                            would be lost with it; waits a moment for the forge at most; `removable` is false for a chat with no worktree; `not_found` for no such chat)
 * GET  /v1/projects/:id/workflow-runs?chatId=&limit=&cursor= -> WorkflowRunsPage (the project's workflow runs, newest first; `chatId` keeps those the chat started; `limit` 1 to 100,
 *                                            default 25; `cursor` is the `nextCursor` of the page before, which is absent on the last page; `not_found` for no such project.
 *                                            Runs are not in the snapshot, and a script's source is in no answer)
 * GET  /v1/workflow-runs/:id?limit=&cursor= -> WorkflowRunDetail (the run, its calls by number, and the lines it logged; `limit` 1 to 100, default 100, and `cursor` page the calls
 *                                            as above; `not_found` for no such run)
 * GET  /v1/projects/:id/docs              -> DocsTree (one entry per folder in the project's order, with the document sources it has: the roots of
 *                                            `DOC_SOURCES` that are folders (`.clowdy/work`, `.clowdy/docs`, `.briefback`, Spec Kit's, OpenSpec's, Kiro's), each with its
 *                                            Markdown tree; a source with no Markdown file, or that is a link out of the folder, is left out, so a folder
 *                                            with none has an entry with `sources: []`. A missing main folder is `unavailable`; another folder that is
 *                                            missing is left out). `?workspaceId=` lists the documents of that worktree in place of those of its folder's
 *                                            own checkout (a plan an agent wrote there is not in the main checkout), under the folder's id; the other
 *                                            folders are listed as before. A workspace that is not the project's is `not_found`; one not made yet, or
 *                                            gone from the disk, is `unavailable`
 * GET  /v1/projects/:id/git?folderId=    -> FolderGit (what git says about one folder of the project: whether it is the root of a repository, the branch it has
 *                                            checked out, the folder's default branch (`origin/HEAD`, else `origin/main` or `origin/master`, else a local `main` or
 *                                            `master`, else the current HEAD; no network), its branches (local, then those of the remotes, at most `MAX_GIT_BRANCHES`)
 *                                            and its worktrees (`git worktree list`: the working trees only, the folder's own checkout flagged, each with whether it has
 *                                            changes). A folder that is not the root of a repository answers `isRepository: false` and nothing else; `folderId` of no
 *                                            folder of the project is `not_found`, none is `invalid`, and a folder gone from the disk, or a git that does not answer
 *                                            in time, is `unavailable`)
 * GET  /v1/projects/:id/git/status?folderId=&workspaceId= -> GitStatus (what git says of a place, a folder's checkout or a worktree of it: the branch, its upstream, the
 *                                            uncommitted paths and how far the branch is from its base)
 * GET  /v1/projects/:id/git/changes?folderId=&workspaceId=&scope= -> GitChanges (the files that changed in a scope, `all`, `branch`, `uncommitted` or `commit:<sha>`, with
 *                                            their line counts and revisions)
 * GET  /v1/projects/:id/git/file?folderId=&workspaceId=&scope=&path=&oldPath=&from= -> GitFileSides (the text of one changed file before and after; `from` is the list's own start)
 * GET  /v1/projects/:id/git/pull-request?folderId=&workspaceId= -> GitPullRequestInfo (whether the GitHub App can be asked about the place's `origin`, and the pull
 *                                            request of its branch with its checks, or none). The four are described in `git.ts`
 * GET  /v1/projects/:id/git/pull-requests?folderId=&branch= -> GitBranchPullRequests (open and draft pull requests and recent history from a source branch, independent of its current tip or checkout, with optional view=badge for a single PR).
 *                                            The last complete answer is kept on disk and marked stale when GitHub cannot be read.
 * GET  /v1/projects/:id/git/pull-request-title?url= -> { title?: string } (the title of a pull or merge request by its address, when it is of a repository of the space's folders and the site can be asked).
 * GET  /v1/projects/:id/git/pull-request-ci?url= -> { ci?: CiRun } (the checks of a pull or merge request by its address with their jobs, steps and failures; none when it is not of a
 *                                            repository of the space's folders). It is the same reading that `GitPullRequest.checks` counts and that a chat follows, and
 *                                            `pullRequest.ci.changed` says when to read it again.
 * POST /v1/projects/:id/git/pull-request-ci/rerun -> { ok: true } (body { url }: starts its failed jobs again).
 * POST /v1/projects/:id/git/pull-requests/archive -> GitBranchPullRequests (body GitPullRequestArchiveRequest: locally archive a merged or closed pull request, or restore it).
 *                                            Shared by every chat on the branch; changes no GitHub state.
 * GET  /v1/projects/:id/git/viewed?folderId=&workspaceId=&scope= -> GitViewedMark[] (the files the person marked as viewed in a scope of the place, each with the revision it had
 *                                            when it was marked; the daemon keeps them, and the client decides a file is still viewed while its own revision is the stored one)
 * POST /v1/projects/:id/git/viewed       -> GitViewedMark (body GitViewedSet: marks one file as viewed in a scope)
 * DELETE /v1/projects/:id/git/viewed?folderId=&workspaceId=&scope=&path= -> { ok: true } (clears one file's mark). The three are described in `git.ts`
 * POST /v1/projects/:id/git/commit        -> GitCommitResult (commits the files the person ticked, `paths`, with `message`: the first route that changes a repository)
 * POST /v1/projects/:id/git/message       -> GitMessage (a commit message for the ticked files, written by the provider the person turned `Commit messages` on for). Both are described in `git.ts`
 * POST /v1/projects/:id/git/discard      -> GitDiscardResult (discards the changes of the files named in `paths`, without keeping recovery copies)
 * POST /v1/projects/:id/git/init         -> GitInitResult (makes a folder that is no repository one: `git init -b main` and an empty first commit, as a new space's folder is made; body `GitInitRequest`, described in `git.ts`)
 * GET  /v1/git/github/account      -> GitHubAccountResult (the connected GitHub account on github.com and its organizations, for the Publish repository dialog)
 * GET  /v1/git/gitlab/account?host= -> GitLabAccountResult (who `glab` is signed in as on a GitLab host and their groups, for the Publish repository dialog)
 * GET  /v1/gitlab -> GitLabSetup (the GitLab CLI, the GitLab hosts and their sign-ins; described in `gitlab.ts`)
 * POST /v1/gitlab/install          -> { ok: true } (runs the machine's installer for `glab` in a terminal; 409 while one runs, 400 without an installer or when it is there)
 * POST /v1/gitlab/sign-in          -> { ok: true } (body `GitLabSignInRequest`: a device sign-in for GitLab.com, `glab auth login` in a terminal for a self-managed host; 400 for a host
 *                                            that is not a GitLab host or without `glab`, 409 while one runs)
 * POST /v1/gitlab/sign-in/cancel   -> { ok: true } (ends the sign-in that runs)
 * POST /v1/gitlab/hosts            -> GitLabSetup (body `GitLabHostRequest`: adds a self-managed GitLab host; 400 for a hostname that is not one, GitLab.com or GitHub's)
 * DELETE /v1/gitlab/hosts?host=    -> GitLabSetup (removes a self-managed host; 400 for GitLab.com)
 * GET  /v1/git-identity -> GitIdentitySetup (who the commits made on this machine are by; described in `gitIdentity.ts`)
 * POST /v1/git-identity -> GitIdentitySetup (body `GitIdentity`: saves the author in git's own configuration of this account; 400 for a name or an email git cannot take)
 * GET  /v1/ssh-key?type= -> SshKeySetup (the public SSH key git signs in with on this machine; described in `sshKey.ts`)
 * POST /v1/ssh-key -> SshKeySetup (body `SshKeyRequest`: creates one when there is none, and never replaces a key; 409 when its file is taken, 503 without `ssh-keygen`)
 * POST /v1/ssh-key/rotate -> SshKeySetup (body `SshKeyRotation`: replaces the confirmed key on the same path, 409 when the displayed key changed)
 * GET  /v1/github -> GitHubSetup (Git installation and maintenance on the daemon machine)
 * POST /v1/github/install          -> { ok: true } (body `GitHubInstallRequest`: runs the machine's installer for `git` in a terminal; answers at once, the progress is `GitHubTool.maintenance`.
 *                                            409 while one runs, 400 where this machine has no installer or the tool is there already)
 * POST /v1/projects/:id/git/publish      -> GitPublishResult (creates the repository on GitHub, adds it as `origin` and publishes the branch; body `GitPublishRequest`, both described in `git.ts`)
 * POST /v1/projects/:id/git/fetch|pull|push|update|abort -> GitRemoteResult (the routes that reach `origin`, and abort, which does not: a fetch, a pull that merges when the branch diverged, a push or
 *                                            the first publish, an update that merges the base, and abort of a merge that stopped). A merge that stops on conflicts answers `state: 'conflicts'`.
 *                                            Body `GitRemoteRequest`, described in `git.ts`
 * GET  /v1/git/clone-target?url=&folder= -> GitCloneTarget (where a clone of `url` would go: the folder the person chose, or the projects folder, and the path in it)
 * GET  /v1/git/space-clone-target?url=&spaceId=&spaceName=&backendId= -> GitCloneTarget (the default clone path for a Space on this device)
 * POST /v1/git/clone                    -> SSE `GitCloneEvent` (clones `url` into `path` with the person's own git, no prompt for a password; closing the request cancels). Body `GitCloneRequest`.
 * POST /v1/projects/:id/git/sync          -> SSE `GitSyncEvent` (fetch, integrate and send a branch on origin). Body `GitSyncRequest`.
 * GET  /v1/projects/:id/git/branches?folderId=&workspaceId= -> GitBranches (the branches a place can switch to: local, those only `origin` has, the recent ones)
 * POST /v1/projects/:id/git/switch        -> GitSwitchResult (switches a place with the existing operation, active-run and worktree guards;
 *                                            dirty trees require an explicit leave/carry dirtyPolicy). Body `GitSwitchRequest` in `git.ts`
 * POST /v1/projects/:id/git/stash         -> GitStashResult (list, diff, restore or delete managed branch snapshots). Body `GitStashRequest` in `git.ts`
 * POST /v1/projects/:id/git/stash-save    -> GitManagedStash. Body `GitSaveStashRequest` in `git.ts`
 * POST /v1/projects/:id/git/stash-save-selected -> GitManagedStash. Body `GitSaveStashRequest` with paths
 * POST /v1/projects/:id/git/branch-create -> GitSwitchResult. Body `GitSwitchRequest` with `create`; makes a branch from the chosen start without switching a checkout.
 * POST /v1/projects/:id/git/merge         -> GitBranchMergeResult (preview, merge, push, or abort between branches). Body in `git.ts`
 * GET  /v1/projects/:id/worktrees?fresh= -> FolderWorktrees[] (one entry per folder of the project, in the project's order: whether it is the root of a repository and, if
 *                                            it is, its own checkout first and then every worktree git lists for it (one Clowdy made, one an agent or a person made, a locked one,
 *                                            one whose folder is gone): active-chat worktrees first, then the rest of ours (made by Clowdy, archived chats, or the repository's own working tree), then the rest, one whose
 *                                            folder is gone last, git's order within each kind; each with the chats that work in it (archived ones too), the number of changed files, whether its work is
 *                                            in the base as last fetched, and why it cannot be removed. A folder that is not a repository, or is gone from the disk, has an entry
 *                                            with `isRepository: false` and no worktrees; `not_found` for no such project, `unavailable` for a git that does not answer).
 *                                            The changed files and the submodules of a tree are kept for a few seconds for the lists; `fresh=1` reads every tree now,
 *                                            for a read a removal acts on)
 * GET  /v1/projects/:id/files?query=&limit=&workspaceId= -> ProjectFileMatch[] (files of the project's folders whose path contains every word of `query`,
 *                                            the folder's name counting as part of the path when there are several; best match first,
 *                                            at most `limit` (default 40, most 100); git's tracked and unignored files plus non-hidden files in
 *                                            `VISIBLE_DOT_FOLDERS` even when gitignored, or a walk outside a repository). A missing main folder is `unavailable`; another is skipped.
 *                                            `workspaceId` (optional) lists the files of that worktree in place of its folder's own checkout (a file only
 *                                            the worktree has is included, one only the checkout has is not), under the folder's id and name; the other
 *                                            folders are listed as before. The errors are those of `docs`
 * POST /v1/projects/:id/attachments?name= -> Attachment (the raw request body is the file, `Content-Type` its media type; the daemon keeps
 *                                            it until the message it is sent with is deleted. Refused above `MAX_ATTACHMENT_BYTES`.
 *                                            A file that is never sent is removed after a day)
 * GET  /v1/projects/:id/attachments/:attachmentId -> the file's bytes, with its media type
 * GET, PUT, DELETE /v1/projects/:id/annotation-capture-pins/:pinId?draftId= -> read its image, acquire, or cancel an empty pin
 *                                            DELETE refuses an uploading pin or one that already has an image
 * POST /v1/projects/:id/annotation-images?draftId=&pinId=&name= -> Attachment; durable marked screenshot for that draft
 * GET, DELETE /v1/projects/:id/annotation-images/:attachmentId?draftId= -> bytes or removal, scoped to that draft
 * DELETE /v1/projects/:id/annotation-drafts?draftId= -> discard an unbound draft's images and cancel unfinished uploads
 * GET /v1/projects/:id/annotation-drafts?draftId= -> the draft's binding or discard state
 * PUT /v1/projects/:id/chat-read           -> ChatReadState (merges per-actor `seedSince`, `since`, and `seen` generations)
 * PUT /v1/projects/:id/composer-drafts?key= -> SyncedComposerDraft (upserts per-actor existing-chat or `ask_user` question draft)
 * DELETE /v1/projects/:id/composer-drafts?key= -> { ok: true; deleted: boolean } (deletes per-actor composer draft)
 * PUT /v1/projects/:id/new-chat-drafts/:draftId -> SyncedNewChatDraft (upserts per-actor new-chat draft)
 * DELETE /v1/projects/:id/new-chat-drafts/:draftId -> { ok: true; deleted: boolean } (deletes per-actor new-chat draft)
 * PUT /v1/projects/:id/ui-order            -> ProjectUiOrder (upserts per-actor sidebar worktree and chat order)
 * PUT /v1/projects/:id/worktree-names      -> WorktreeNamesDocument (merges per-actor worktree display names)
 * GET  /v1/projects/:id/icon              -> the icon found in the project's main folder (a favicon, an app icon: SVG, PNG or ICO, at most
 *                                            512 KB), with its media type; `not_found` when there is none, and for the personal space. The
 *                                            icon the person uploaded is `ProjectSettings.icon`, which the app shows first
 * DELETE /v1/projects/:id/attachments/:attachmentId -> { ok: true }; only for a file that was not sent yet (`conflict` otherwise)
 * /v1/projects/:id/fs/*                  -> the files of one of the project's folders, or of a worktree of it (`workspaceId` beside `folderId`): list, find,
 *                                            read, write, make a folder, move, copy, delete, watch, search. The routes are described in `fs.ts`
 * /v1/terminals/*                         -> the shells the daemon runs for the app's terminal: list, create, close, and a WebSocket stream of one. The
 *                                            routes are described in `terminals.ts`
 * /v1/servers/*                          -> the dev servers a place lists in `.clowdy/launch.json` and `.claude/launch.json`: list, start, stop. The routes are described in
 *                                            `servers.ts`
 * POST /v1/shutdown                       -> { ok: true }; stops the daemon gracefully (live engines are aborted, their runs
 *                                            come back `interrupted` at the next start, nothing is marked cancelled).
 *                                            `?ifGitIdle=1` refuses with 409 while Git operations are running or a follow-up sync may be about to start.
 * GET  /v1/skills?projectId=              -> SkillCatalog (system and user skills; with `projectId` also that project's skills)
 * GET  /v1/mcp?projectId=                 -> McpCatalog (global Clowdy MCP servers and provider config paths; with `projectId`, that Space's servers and folder configs)
 * POST /v1/mcp/provider-config            -> { path: string } (ensures a provider's MCP config file exists so it can be opened; body: { providerId, projectId?, folderId? })
 * POST /v1/mcp/probe                      -> McpAuthResult (probes an HTTP MCP server to detect whether authorization is required; body: { id, projectId? })
 * POST /v1/mcp/oauth/start                -> McpOAuthStartResult (starts PKCE + DCR for an HTTP MCP server; body: { id, projectId?, redirectUri })
 * POST /v1/mcp/oauth/finish               -> McpAuthResult (completes OAuth code exchange and stores tokens in SecretBox; body: { state, code?, error?, errorDescription? })
 * POST /v1/mcp/oauth/sign-out             -> McpAuthResult (removes stored OAuth tokens/registration for an MCP server; body: { id, projectId? })
 * GET  /v1/tools                          -> DeviceTools (developer tools discovered on the daemon machine, with install capability and ignored flags)
 * POST /v1/tools/install                  -> { ok: true } (body `DeviceToolInstallRequest`: installs a missing tool for the user's account; progress is `DeviceTool.maintenance`)
 * POST /v1/tools/ignore                   -> { ok: true } (body `DeviceToolIgnoreRequest`: marks or unmarks a tool as ignored on this device)
 * GET  /v1/agents/:id/models              -> AgentModels (cached for one hour, persisted in SQLite, and refreshed in the background when stale; custom agents are probed only with `?probe=1`, which opens an ACP session without a prompt)
 * GET  /v1/agents                         -> AgentInfo[] (every agent the daemon knows, with whether it can start one on this machine, who is
 *                                            signed in, its subscription usage and its settings; answers at once with what is cached and
 *                                            refreshes stale accounts and usage in the background, announcing them with `agents.changed`)
 * GET  /v1/agent-isolation                -> AgentIsolationSettings (the device's policy and runtime availability)
 * POST /v1/agent-isolation                -> AgentIsolationSettings (body: the replacement AgentIsolationPolicy)
 */
export const ROUTES = {
    health: '/v1/health',
    agentIsolation: '/v1/agent-isolation',
    power: '/v1/power',
    serverUpdate: '/v1/server-update',
    serverAutoUpdate: '/v1/server-auto-update',
    serverReleaseChannel: '/v1/server-release-channel',
    prepareServerAutoUpdate: '/v1/server-auto-update/prepare',
    database: '/v1/database',
    databaseCompact: '/v1/database/compact',
    usageCounts: '/v1/usage/counts',
    backendWorker: '/v1/backend-worker',
    backendWorkerSpaceFoldersDiscover: '/v1/backend-worker/space-folders/discover',
    backendWorkerSpaceFoldersAttach: '/v1/backend-worker/space-folders/attach',
    backendWorkerSpaceFolderReset: '/v1/backend-worker/space-folders/reset',
    backendWorkerSpaceFoldersPlace: '/v1/backend-worker/space-folders/place',
    backendWorkerPair: '/v1/backend-worker/pair',
    backendWorkerMembership: (backendId: string) => `/v1/backend-worker/memberships/${encodeURIComponent(backendId)}`,
    backendWorkerLinksVerify: '/v1/backend-worker/links/verify',
    backendWorkerLink: (projectId: string) => `/v1/backend-worker/links/${encodeURIComponent(projectId)}`,
    backendWorkerClientTrust: (backendId: string) => `/v1/backend-worker/client-trust/${encodeURIComponent(backendId)}`,
    backendWorkerClientTrustCode: (backendId: string) =>
        `/v1/backend-worker/client-trust/${encodeURIComponent(backendId)}/code`,
    backendWorkerClientTrustConfirmDesktop: (backendId: string) =>
        `/v1/backend-worker/client-trust/${encodeURIComponent(backendId)}/confirm-desktop`,
    browserSettings: '/v1/browser-settings',
    hostedBrowser: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/browser-preview`,
    hostedBrowserTarget: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/browser-target`,
    hostedBrowserSetup: '/v1/browser-preview/setup',
    deviceBrowserTabs: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/browser-tabs`,
    gitAutoSync: '/v1/git-auto-sync',
    gitSmartMode: '/v1/git-smart-mode',
    worktreeCleanup: '/v1/worktree-cleanup',
    pullRequestAttribution: '/v1/pull-request-attribution',
    archiveRetention: '/v1/archive-retention',
    archiveRetentionPreview: (value: ArchiveRetention) => `/v1/archive-retention/preview?value=${value}`,
    snapshot: '/v1/snapshot',
    projectsInfo: '/v1/projects/info',
    folderTrash: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/folder-trash`,
    folderRemovalPreview: (projectId: string, folderId: string) =>
        `/v1/projects/${encodeURIComponent(projectId)}/folder-removal?folderId=${encodeURIComponent(folderId)}`,
    projectSnapshot: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/snapshot`,
    events: '/v1/events',
    commands: '/v1/commands',
    sudoRequests: '/v1/sudo/requests',
    sudoAnswer: (id: string) => `/v1/sudo/requests/${encodeURIComponent(id)}/answer`,
    runPromptSuggestion: (runId: string) => `/v1/runs/${encodeURIComponent(runId)}/prompt-suggestion`,
    runChildResults: (runId: string) => `/v1/runs/${encodeURIComponent(runId)}/child-results`,
    runItems: (runId: string) => `/v1/runs/${encodeURIComponent(runId)}/items`,
    toolImage: (runId: string, itemId: string, imageId: string) =>
        `/v1/runs/${encodeURIComponent(runId)}/items/${encodeURIComponent(itemId)}/images/${encodeURIComponent(imageId)}`,
    chatItems: (chatId: string) => `/v1/chats/${encodeURIComponent(chatId)}/items`,
    chatWorkspace: (chatId: string) => `/v1/chats/${encodeURIComponent(chatId)}/workspace`,
    taskAttachment: (taskId: string, attachmentId: string) =>
        `/v1/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attachmentId)}`,
    projectWorkflowRuns: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/workflow-runs`,
    workflowRun: (runId: string) => `/v1/workflow-runs/${encodeURIComponent(runId)}`,
    projectAutomationRuns: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/automation-runs`,
    automationRun: (runId: string) => `/v1/automation-runs/${encodeURIComponent(runId)}`,
    automationStepLog: (runId: string, stepId: string) =>
        `/v1/automation-runs/${encodeURIComponent(runId)}/steps/${encodeURIComponent(stepId)}/log`,
    docsTree: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/docs`,
    projectGit: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git`,
    projectGitStatus: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/status`,
    projectGitHead: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/head`,
    projectGitHistory: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/history`,
    gitAvatar: '/v1/git/avatar',
    projectGitChanges: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/changes`,
    projectGitFile: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/file`,
    projectGitViewed: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/viewed`,
    projectWorktrees: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/worktrees`,
    projectGitPullRequest: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/pull-request`,
    projectGitPullRequestCreate: (projectId: string) =>
        `/v1/projects/${encodeURIComponent(projectId)}/git/pull-request/create`,
    projectGitPullRequestTitle: (projectId: string) =>
        `/v1/projects/${encodeURIComponent(projectId)}/git/pull-request-title`,
    projectGitPullRequestCi: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/pull-request-ci`,
    projectGitPullRequestCiRerun: (projectId: string) =>
        `/v1/projects/${encodeURIComponent(projectId)}/git/pull-request-ci/rerun`,
    projectGitPullRequests: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/pull-requests`,
    projectGitPullRequestArchive: (projectId: string) =>
        `/v1/projects/${encodeURIComponent(projectId)}/git/pull-requests/archive`,
    projectChatPullRequests: (projectId: string, chatId: string) =>
        `/v1/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(chatId)}/pull-requests`,
    projectChatOutputs: (projectId: string, chatId: string) =>
        `/v1/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(chatId)}/outputs`,
    projectChatCi: (projectId: string, chatId: string) =>
        `/v1/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(chatId)}/ci`,
    projectChatCiRerun: (projectId: string, chatId: string) =>
        `/v1/projects/${encodeURIComponent(projectId)}/chats/${encodeURIComponent(chatId)}/ci/rerun`,
    projectGitCommit: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/commit`,
    projectGitInit: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/init`,
    projectGitPublish: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/publish`,
    gitHubAccount: '/v1/git/github/account',
    gitLabAccount: '/v1/git/gitlab/account',
    gitlab: '/v1/gitlab',
    gitlabInstall: '/v1/gitlab/install',
    gitlabSignIn: '/v1/gitlab/sign-in',
    gitlabSignInCancel: '/v1/gitlab/sign-in/cancel',
    gitlabHosts: '/v1/gitlab/hosts',
    gitIdentity: '/v1/git-identity',
    sshKey: '/v1/ssh-key',
    sshKeyRotate: '/v1/ssh-key/rotate',
    github: '/v1/github',
    githubInstall: '/v1/github/install',
    githubSignIn: '/v1/github/sign-in',
    githubSignInCancel: '/v1/github/sign-in/cancel',

    githubApp: '/v1/github/app',
    githubAppAuthorize: '/v1/github/app/authorize',
    githubAppAuthorizeCancel: '/v1/github/app/authorize/cancel',
    githubAppDisconnect: '/v1/github/app/disconnect',
    projectGitGitHubAccess: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/github-access`,
    projectGitMessage: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/message`,
    projectGitBranches: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/branches`,
    projectGitStash: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/stash`,
    projectGitStashSave: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/stash-save`,
    projectGitStashSaveSelected: (projectId: string) =>
        `/v1/projects/${encodeURIComponent(projectId)}/git/stash-save-selected`,
    projectGitSwitch: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/switch`,
    projectGitBranchCreate: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/branch-create`,
    projectGitBranchDelete: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/branch-delete`,
    projectGitMerge: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/merge`,
    projectGitDiscard: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/discard`,
    gitCloneTarget: '/v1/git/clone-target',
    gitSpaceCloneTarget: '/v1/git/space-clone-target',
    gitClone: '/v1/git/clone',
    fsDirectories: '/v1/fs/directories',
    projectGitSync: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/git/sync`,
    projectGitRemote: (projectId: string, action: GitRemoteAction) =>
        `/v1/projects/${encodeURIComponent(projectId)}/git/${action}`,
    projectFiles: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/files`,
    projectAttachments: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/attachments`,
    projectAttachment: (projectId: string, attachmentId: string) =>
        `/v1/projects/${encodeURIComponent(projectId)}/attachments/${encodeURIComponent(attachmentId)}`,
    projectAnnotationImages: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/annotation-images`,
    projectAnnotationDraftState: (projectId: string) =>
        `/v1/projects/${encodeURIComponent(projectId)}/annotation-draft-state`,
    projectAnnotationDrafts: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/annotation-drafts`,
    projectAnnotationCapturePin: (projectId: string, pinId: string) =>
        `/v1/projects/${encodeURIComponent(projectId)}/annotation-capture-pins/${encodeURIComponent(pinId)}`,
    projectAnnotationImage: (projectId: string, attachmentId: string) =>
        `/v1/projects/${encodeURIComponent(projectId)}/annotation-images/${encodeURIComponent(attachmentId)}`,
    projectChatRead: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/chat-read`,
    projectComposerDraft: (projectId: string, draftKey: string) =>
        `/v1/projects/${encodeURIComponent(projectId)}/composer-drafts?key=${encodeURIComponent(draftKey)}`,
    projectNewChatDraft: (projectId: string, draftId: string) =>
        `/v1/projects/${encodeURIComponent(projectId)}/new-chat-drafts/${encodeURIComponent(draftId)}`,
    projectUiOrder: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/ui-order`,
    projectWorktreeNames: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/worktree-names`,
    projectIcon: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/icon`,
    projectFs: (projectId: string) => `/v1/projects/${encodeURIComponent(projectId)}/fs`,
    terminals: '/v1/terminals',
    terminal: (terminalId: string) => `/v1/terminals/${encodeURIComponent(terminalId)}`,
    terminalStream: (terminalId: string) => `/v1/terminals/${encodeURIComponent(terminalId)}/stream`,
    /** `GET` lists a place's servers (`?projectId=&folderId=&workspaceId=`); `POST` to `serversStart` and `serversStop` runs and ends one; see `servers.ts`. */
    servers: '/v1/servers',
    serversStart: '/v1/servers/start',
    serversStop: '/v1/servers/stop',
    skills: '/v1/skills',
    mcp: '/v1/mcp',
    mcpProviderConfig: '/v1/mcp/provider-config',
    mcpProbe: '/v1/mcp/probe',
    mcpOauthStart: '/v1/mcp/oauth/start',
    mcpOauthFinish: '/v1/mcp/oauth/finish',
    mcpOauthSignOut: '/v1/mcp/oauth/sign-out',
    agents: '/v1/agents',
    tools: '/v1/tools',
    toolsInstall: '/v1/tools/install',
    toolsIgnore: '/v1/tools/ignore',
    agentModels: (agentId: string) => `/v1/agents/${encodeURIComponent(agentId)}/models`,
    /** `POST` opens a terminal with the agent's sign-in command typed and run (`AgentInfo.canSignInInTerminal`); see `terminals.ts`. */
    agentSignInTerminal: (agentId: string) => `/v1/agents/${encodeURIComponent(agentId)}/sign-in-terminal`,
    shutdown: '/v1/shutdown',
} as const;

/** How many folders one project may have. */
export const MAX_PROJECT_FOLDERS = 50;

/** The limits of a folder's workspace settings (`project.updateFolder`): the branch's name, the files a setup copies, and the setup's command in characters. */
export const MAX_BASE_BRANCH_LENGTH = 300;
export const MAX_SETUP_FILES = 50;
export const MAX_SETUP_COMMAND_LENGTH = 4000;

/** The longest `ProjectSettings.icon`: a 64px PNG the app made is a few kilobytes as a data URL. */
export const MAX_PROJECT_ICON_LENGTH = 64 * 1024;

/** The pull request of the branch a chat's worktree has checked out, as far as a removal needs to tell of it. */
export interface ChatWorkspaceRemovalPullRequest {
    number: number;
    title: string;
    url: string;
    state: 'open' | 'draft' | 'merged' | 'closed';
}

/**
 * What `GET /v1/chats/:id/workspace` says: the chat's worktree, and what removing it (and its branch) together with a delete or an archive of the chat would take. An older
 * daemon answers `removable`, `path` and `branch` alone. The facts below `safe` are there only for a worktree that is `eligible` and not blocked.
 */
export interface ChatWorkspaceRemoval {
    /**
     * Whether `chat.delete` with `removeWorkspace` and no `workspaceRemoval` would remove the worktree and its branch: `safe`, and the worktree is on the disk. False when there
     * is no worktree, and for any other reason.
     */
    removable: boolean;
    /** The worktree's path, when the chat has one. */
    path?: string;
    /** The branch that `deleteBranch` deletes: the one checked out in the worktree, else the one it was made with. Absent when there is none to delete. */
    branch?: string;
    /** Full commit OID of `branch` at inspection time, used to pin `expectedBranch` on removal. */
    branchCommit?: string;
    /**
     * The chat is the last active one in a worktree Clowdy made (for a chat or on its own) that is on the disk or still listed by git: its removal is worth offering. Chats that
     * are archived do not count, nor do the threads below this chat.
     */
    eligible?: boolean;
    /** Why the worktree cannot be removed now, whatever the options. Together with `eligible` the removal is shown as locked. */
    blockedReason?: string;
    /** Nothing is lost by removing the worktree and its branch: it is clean, its work is in the base, no pull request is open, and the branch is no base branch. */
    safe?: boolean;
    /** How many files have changes that are not committed, a new file counted. */
    changes?: number;
    /** An initialised submodule is checked out in it, which goes only with `discard`. */
    submodules?: boolean;
    /** The folder is gone from the disk and git still lists the worktree: only `workspaceRemoval` removes what is left of it. */
    missing?: boolean;
    /** The ref the work was compared with (`origin/main`): the comparison base chosen for the worktree, else the one it was made from. */
    base?: string;
    /** The commit the worktree is on and the branch are both in the base: merged, squashed, rebased, or through a merged pull request. */
    branchIntegrated?: boolean;
    /** The branch is a base or default branch, which is never deleted. */
    isBaseBranch?: boolean;
    /** The worktree is on a detached HEAD whose commits are not in the base: no branch leads to them once it is gone. */
    stranded?: boolean;
    /** `origin` has a branch of this name, as last fetched. */
    hasOriginBranch?: boolean;
    pullRequest?: ChatWorkspaceRemovalPullRequest;
    /** The branch has commits that are neither in the base nor on `origin`. */
    unpushed?: boolean;
}

/** The most branches `GET /v1/projects/:id/git` lists: a repository with more is cut, local branches first, and `FolderGit.truncated` says so. */
export const MAX_GIT_BRANCHES = 1000;

/**
 * One branch of a folder's repository: `main` for a local one, `origin/main` for one of a remote's (`remote`). The name is short, not always a ref git takes bare (a tag
 * may be called `main` too): the daemon resolves it as `refs/heads/<name>` for a local branch and `refs/remotes/<name>` for a remote one.
 */
export interface GitBranch {
    name: string;
    remote: boolean;
}

/** One worktree of a repository, as `git worktree list` gives it: the main checkout and the linked ones, whoever made them. */
export interface GitWorktree {
    /** Absolute, written as the machine writes paths (git prints `C:/work` on Windows). */
    path: string;
    /** The branch it has checked out; absent on a detached HEAD. */
    branch?: string;
    /** The first seven characters of the commit it is on; empty on a branch with no commit yet. */
    head: string;
    /** The worktree is the folder itself, which the project holds (when the folder is a linked worktree, that one). */
    main: boolean;
    /** Something in it is not committed, a new file included. Also set when git could not tell in time. */
    dirty: boolean;
}

/** A worktree created by `workspace.create`, with a warning if the checkout hook or folder setup failed. */
export interface CreatedWorktree {
    path: string;
    branch: string;
    warning?: string;
}

/** What `GET /v1/projects/:id/git` says about a folder: a repository's branches and worktrees, or that the folder is no repository. */
export type FolderGit =
    | { isRepository: false }
    | {
          isRepository: true;
          /** The branch the folder has checked out, or on a detached HEAD the short hash of its commit (with `detached`); in a repository with no commit yet, the name its first branch will have. */
          branch?: string;
          detached?: true;
          /** The ref a new worktree starts from unless the person picks another (a `GitBranch.name`, or a short hash on a detached HEAD); absent in a repository with no commit yet. */
          defaultBranch?: string;
          branches: GitBranch[];
          /** `branches` was cut at `MAX_GIT_BRANCHES`. */
          truncated?: true;
          worktrees: GitWorktree[];
      };

/** Why a worktree has no Remove: it is the folder's own checkout (or the repository's primary working tree, which git never removes, or another folder of the project), git has it locked, another workspace has linked chats at or below it, or an unarchived chat works in it. The first that holds, in that order. */
export type WorktreeBlock = 'main' | 'locked' | 'other-space' | 'chats';

/** A chat that works in a worktree, as the Manage dialog lists it. */
export interface WorktreeChat {
    id: ChatId;
    title: string;
    archived: boolean;
}

/**
 * One worktree of a folder's repository as `GET /v1/projects/:id/worktrees` describes it: what git lists, whoever made it, with who works in it and how far its work is from
 * the base. The folder's own checkout is the first row of its group.
 */
export interface WorktreeInfo {
    /** Absolute, written as the machine writes paths (git prints `C:/work` on Windows). */
    path: string;
    /** The branch it has checked out; absent on a detached HEAD. */
    branch?: string;
    /** The first seven characters of the commit it is on; empty when git did not say. */
    head: string;
    /** Full commit ID for confirming branch deletion. */
    headOid?: string;
    /** The worktree is the folder's own checkout. */
    main: boolean;
    /** Git lists it but its folder is gone from the disk (`prunable`, or nothing there): only its record can be removed. */
    missing: boolean;
    /** Git has it locked, with the reason (empty when none was given). */
    locked?: string;
    /** How many files have uncommitted changes, a new file counted; 0 when clean, and for a missing worktree. A status that fails or does not answer in time counts as 1, so a row never says clean on a guess. */
    changes: number;
    /** An initialised submodule is checked out in it: `git worktree remove` refuses such a tree without `--force`, whatever `changes` says. */
    submodules: boolean;
    /** The commit it is on and its branch are both in `base`, as last fetched; absent for the folder's own checkout and when no base resolves. A squash merge reads as not merged. */
    merged?: boolean;
    /** The ref `merged` was checked against (`origin/main`): the comparison base chosen for the worktree or the one it was made from, whichever has the work, else the folder's own. Absent with `merged`. */
    base?: string;
    /** Commits ahead of the comparison base for a present, named worktree branch, when there are any. */
    comparisonAhead?: { base: string; count: number };
    /** Commits on the checked-out branch that its `origin/<branch>` upstream lacks, when there are any. */
    upstreamAhead?: number;
    /** The record Clowdy keeps of it (`Chat.workspace.id`), when a chat has worked in it or the new-chat page opened it. */
    workspaceId?: WorkspaceId;
    /** A nonterminal run has its working directory in this worktree, including an explicit thread directory. */
    active?: boolean;
    /** Clowdy made it, under its workspaces folder. */
    managed: boolean;
    /** The chats that work in it, archived ones too, oldest first. */
    chats: WorktreeChat[];
    /** Why it cannot be removed; absent when it can. */
    blocked?: WorktreeBlock;
}

/** What `GET /v1/projects/:id/worktrees` says about one folder of the project: no worktrees for a folder that is no repository, else its own checkout first and every worktree git lists: active-chat worktrees first, then the rest of ours, then the rest, one gone from the disk last, git's order within each kind. */
export interface FolderWorktrees {
    folderId: FolderId;
    /** The folder's name, as `folderNames` writes it. */
    name: string;
    /** The folder is the root of a working tree. False for any other folder, and for one gone from the disk. */
    isRepository: boolean;
    worktrees: WorktreeInfo[];
}

/** A file `GET /v1/projects/:id/files` found: the folder of the project it is in, and its path below that folder with `/` separators. */
export interface ProjectFileMatch {
    folderId: FolderId;
    path: string;
}

/** What one message may carry. The composer checks these before it uploads; the daemon refuses what is over. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
export const MAX_ATTACHMENTS_BYTES_PER_MESSAGE = 100 * 1024 * 1024;
/** How many files one task may hold; each is at most `MAX_ATTACHMENT_BYTES`. */
export const MAX_TASK_ATTACHMENTS = 50;

export interface Health {
    ok: true;
    protocol: number;
    version: string;
    pid: number;
    startedAt: number;
    /** Runs that are queued, running, waiting or blocked, not counting sub-agents inside a session. A client asks before stopping a daemon where this is above 0. */
    activeRuns?: number;
    /** Recent daemon host CPU utilization, from 0 to 1, when available. */
    cpuLoad?: number;
    /** Sanitized Linux distribution ID (lowercase `[a-z0-9._-]{1,64}`) when the daemon runs on Linux. */
    distro?: string;
    /** The daemon understands the agent isolation settings endpoint. Its authenticated response reports runtime availability. */
    agentIsolation?: true;
}

/** What a client needs to find a running daemon; the daemon writes it to its data dir on start. */
export interface DaemonInfo {
    pid: number;
    port: number;
    token: string;
    protocol: number;
    startedAt: number;
}

export interface TaskDetail {
    taskId: string;
    /** The task as it is now, an archived one included: the project snapshot leaves archived tasks out, so this is how a client reads one it does not hold. */
    task: Task;
    chatIds: string[];
    runIds: string[];
    artifacts: import('./domain').Artifact[];
    /** The files the task holds, oldest first; `[]` when none. */
    attachments: import('./domain').TaskAttachment[];
    /** Durable chronological task events, oldest first. */
    events?: import('./domain').TaskEvent[];
    /** Live checkout state, resolved from the space's registered Git worktrees. */
    locationStates?: TaskLocationState[];
}

export interface TaskLocationState {
    id: string;
    path: string;
    branch?: string;
    detached?: boolean;
}

/**
 * One page of a project's archived tasks, newest archived first (the tasks of one archive batch share their `archivedAt` and follow each other in the order
 * of their numbers). Each is a `Task` with `archivedAt` set; the tree of a batch is rebuilt from `parentId`, whose parent may be on this page, on another,
 * or not archived at all.
 */
export interface TaskArchivePage {
    tasks: Task[];
    /** How many tasks the project has in the archive, whatever the page holds. */
    total: number;
    /** Passed as `cursor` it gives the next page; absent on the last one. */
    nextCursor?: string;
}

/** One page of a project's workflow runs, newest first. */
export interface WorkflowRunsPage {
    runs: WorkflowRun[];
    /** How many runs match (the project's, or the chat's when `chatId` was given), whatever the page holds. */
    total: number;
    /** Passed as `cursor` it gives the next page; absent on the last one. */
    nextCursor?: string;
}

/** What `GET /v1/workflow-runs/:id` says: the run with a page of its calls and all the lines its script logged (at most 500). */
export interface WorkflowRunDetail {
    run: WorkflowRun;
    /** The calls by number, a page of them. */
    calls: WorkflowCall[];
    /** How many calls the run has, whatever the page holds. */
    totalCalls: number;
    /** Passed as `cursor` it gives the next page of calls; absent on the last one. */
    nextCursor?: string;
    log: WorkflowLogLine[];
}

/** One page of a task's comments, oldest first. */
export interface TaskCommentsPage {
    comments: TaskComment[];
    /** How many comments the task has, whatever the page holds. */
    total: number;
    /** Passed as `cursor` it gives the next page; absent on the last one. */
    nextCursor?: string;
}

export interface DaemonErrorBody {
    code: ErrorCode;
    message: string;
    messageDescriptor?: MessageDescriptor;
    details?: unknown;
}

/** Shared JSON error body used by native daemon routes, worker tunnel rejections, and relay error responses. */
export interface DaemonErrorEnvelope {
    ok: false;
    requestId?: string;
    error: DaemonErrorBody;
}

export function daemonFailureEnvelope(
    code: ErrorCode,
    message: string,
    messageDescriptor?: MessageDescriptor,
    details?: unknown,
    requestId?: string
): DaemonErrorEnvelope {
    return {
        ok: false,
        ...(requestId !== undefined && { requestId }),
        error: {
            code,
            message,
            ...(messageDescriptor && { messageDescriptor }),
            ...(details !== undefined && { details }),
        },
    };
}
