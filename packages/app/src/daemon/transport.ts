import { type MessageDescriptor, messageDescriptorSchema } from '@clowdy/protocol';

import type { FileSystemProvider, SearchService } from '@clowdy/file-manager/provider';
import type {
    AgentInfo,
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
    Command,
    CommandResult,
    DatabaseCompactResult,
    DatabaseInfo,
    DeviceToolId,
    DeviceTools,
    DirectoryListing,
    DocsTree,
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
    GitDiscardResult,
    GitFileSides,
    GitHistoryResult,
    GitHubAccountResult,
    GitHubAppDisconnectResult,
    GitHubAppStatus,
    GitHubRepositoryAccess,
    GitHubRepositoryAccessMode,
    GitHubSetup,
    GitHubToolId,
    GitIdentity,
    GitIdentitySetup,
    GitInitResult,
    GitLabAccountResult,
    GitLabSetup,
    GitManagedStash,
    GitMessage,
    GitPublishRequest,
    GitPublishResult,
    GitPullRequestArchiveRequest,
    GitPullRequestCreateTarget,
    GitPullRequestInfo,
    GitPushRequest,
    GitRemoteResult,
    GitSaveStashRequest,
    GitScope,
    GitSmartModeSettings,
    GitSmartModeUpdate,
    GitStashResult,
    GitStatus,
    GitSwitchRequest,
    GitSwitchResult,
    GitSyncProgress,
    GitSyncResult,
    GitSyncTarget,
    GitViewedMark,
    Health,
    McpCatalog,
    PowerSettings,
    ProjectFileMatch,
    ProjectId,
    ProjectInfo,
    ProjectSnapshot,
    ProjectUiOrder,
    ProjectUiOrderInput,
    ReleaseChannel,
    RootSnapshot,
    RunId,
    RunPromptSuggestion,
    ServerInfo,
    ServerInputSubmission,
    ServerList,
    ServerReleaseChannel,
    SkillCatalog,
    SleepMode,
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
    TaskArchivePage,
    TaskCommentsPage,
    TaskDetail,
    TaskId,
    TerminalCreate,
    TerminalId,
    TerminalInfo,
    UsageStatistics,
    WorkerBackendLink,
    WorkerBackendLinkRequest,
    WorkerBackendPairRequest,
    WorkerBackendPairResult,
    WorkerBackendState,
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
import type { TransportCapabilities } from './channelConfig';
import type { TerminalStream, TerminalStreamHandlers } from './terminalStream';

/** What git said of a clone while it runs: its own line (`Receiving objects`) with its percent when it gave one. */
export type GitCloneProgress = Omit<Extract<GitCloneEvent, { type: 'progress' }>, 'type'>;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A command as the UI builds it. The transport adds the `requestId`. */
export type CommandInput = DistributiveOmit<Command, 'requestId'> & { requestId?: string };

/**
 * Which page of a paged read: how many rows (a whole number; the daemon holds it to 1 to 100 and answers 25 without one) and where to go on, the `nextCursor`
 * of the page before. Both absent is the first page.
 */
export interface PageQuery {
    limit?: number;
    cursor?: string;
}

/** A stream is read by its run, or by its chat (the chat's orchestrator run). */
export type StreamTarget = { runId: RunId } | { chatId: ChatId };

/**
 * State of the change feed.
 * - `connected`: events flow.
 * - `reconnecting`: the connection dropped; the transport keeps trying and resumes from the last cursor.
 * - `resync`: the daemon no longer holds the events after the cursor (HTTP 410). The subscription has ended;
 *   the caller reloads its snapshots and subscribes again.
 */
export type FeedStatus = 'connected' | 'reconnecting' | 'resync';

export interface FeedConnectedInfo {
    /** The server's newest cursor when the subscription started, or when catch-up completed. */
    head?: number;
    /** True while missed events up to `head` are still streaming in before a `caught-up` signal. */
    catchingUp?: boolean;
    /** True once the daemon has sent or skipped every missed event up to `head`. */
    caughtUp?: boolean;
    /** True when the daemon omitted `head` on `subscribed` (older daemon without server-side replay caps or `caught-up`). */
    legacy?: boolean;
}

/** `itemsSkipped` comes with `connected`: the gap was long, so its `stream.item` events are not sent and the streams on screen have to be read again. */
export type FeedStatusListener = (status: FeedStatus, itemsSkipped?: boolean, info?: FeedConnectedInfo) => void;

/** Safe, aggregate diagnostics; never includes request paths, bodies, credentials or file names. */
export interface CommunicationRequest {
    kind: 'message' | 'attachment' | 'git' | 'files' | 'other';
    method: string;
    operation?:
        | 'command'
        | 'upload'
        | 'download'
        | 'git-status'
        | 'git-operation'
        | 'file-read'
        | 'file-write'
        | 'other';
    phase?: 'headers' | 'body' | 'bridge' | 'admission' | 'server-queue' | 'client-queue';
    elapsedMs?: number;
    background?: boolean;
}

export interface CommunicationStatus {
    requests: readonly CommunicationRequest[];
    unavailableWatches: number;
    resolved?: readonly (CommunicationRequest & { outcome: 'progress' | 'completed' | 'failed' | 'cancelled' })[];
}

/** One folder of a project as the file manager uses it: a file system, and the search through its contents when the daemon has one (the file manager reads the files one by one without). */
export interface ProjectFileSystem extends FileSystemProvider {
    /** Cancels a read that is no longer needed, such as a closed image preview. */
    read(path: string, signal?: AbortSignal): ReturnType<FileSystemProvider['read']>;
    search?: SearchService;
}

/** A place by the ids the daemon takes: a folder of the project, and the worktree of it a chat works in when it has one (`workspaceId`), else the folder's own checkout. */
export interface PlaceRef {
    folderId: FolderId;
    workspaceId?: WorkspaceId;
}

/** Metadata about a written path, resolved in the daemon's environment. */
export interface ResolvedPath {
    path: string;
    kind: 'file' | 'directory' | null;
    relative: string | null;
}

export type AnnotationDraftState = {
    revision: number;
    annotations: import('@clowdy/protocol').BrowserAnnotation[];
    /** Present on reads through a saved draft key after it has become a chat. */
    boundChatId?: ChatId;
};
export type AnnotationDraftStatus = { state: 'unbound' | 'discarded' } | { state: 'bound'; chatId: string };

export interface ProjectSnapshotQuery {
    omitTasks?: boolean;
    /** Leaves `Run.result` out; a sub-agent that has one says so with `hasResult`, and `getChildResults` reads it. An older device sends them all. */
    omitResults?: boolean;
}

/** The only way the UI talks to a daemon. */
export interface Transport {
    readonly capabilities?: TransportCapabilities;
    readonly hostedBrowserGeneration?: number;
    openHostedBrowserStream?: (
        projectId: ProjectId,
        sessionId: string,
        handlers: import('./hostedBrowserStream').HostedBrowserStreamHandlers
    ) => import('./hostedBrowserStream').HostedBrowserViewerStream;
    /** Whether this transport talks to the daemon running on this computer (false for SSH and enrolled remote daemons). Defaults to true when omitted. */
    readonly isLocal?: boolean;
    /** The transport keeps tasks of its own for a Space that is in no account. Only the sample data does: real tasks live on a backend. */
    readonly hasLocalTasks?: boolean;
    /** Optional diagnostics for a live HTTP connection. */
    subscribeCommunication?: (listener: (status: CommunicationStatus) => void) => () => void;
    /** Reconnects dropped sockets and probes active ones after sleep or a network change. */
    wake?: () => void;
    /** The device refused the feed's connection: neither `wake` nor `subscribe` brings it back, only a new address or token does. */
    readonly feedStopped?: boolean;
    /** Updates the in-memory bearer token without dropping open sockets. */
    setToken?: (token: string) => void;
    /** Updates the target daemon address and bearer token after a move or restart. */
    setAddress?: (address: {
        url: string;
        token: string;
        isLocal?: boolean;
        backendTunnel?: boolean;
        workspaceOperations?: readonly string[];
        workspaceRevision?: number;
        workspaceTurnPinning?: boolean;
    }) => void;
    /** Closes underlying sockets and releases global wake listeners. */
    close?: () => void;
    getRootSnapshot: () => Promise<RootSnapshot>;
    getProjectSnapshot: (projectId: ProjectId, query?: ProjectSnapshotQuery) => Promise<ProjectSnapshot>;
    /**
     * What the daemon reads about every project when asked: whether its folder is there, its git remote and branch, what it holds. In the order of the project list.
     * With a project id, that project alone.
     */
    getProjectsInfo: (projectId?: ProjectId) => Promise<ProjectInfo[]>;
    getFolderRemovalPreview: (projectId: ProjectId, folderId: FolderId) => Promise<FolderRemovalPreview>;
    /**
     * What git says about one folder of a project: its branches, its default branch and its worktrees, or that the folder is no repository. Read when asked, never
     * pushed: a folder's branches and worktrees change in a terminal or by an agent. `unavailable` for a folder gone from the disk.
     */
    getFolderGit: (projectId: ProjectId, folderId: FolderId) => Promise<FolderGit>;
    getGitHead: (
        projectId: ProjectId,
        place: PlaceRef,
        signal?: AbortSignal
    ) => Promise<{ branch?: string; detached?: boolean }>;
    /**
     * What git says of a place: its branch (or detached or unborn HEAD), its upstream, the files that are not committed and how far the branch is from its base
     * (`GitBase`), or that the folder is no repository. Read when asked, never pushed: a tree changes in a terminal or by an agent, and nothing is fetched from the remote.
     * Rejects with the daemon's reason: 404 for a folder or a worktree that is not the project's, 503 for one gone from the disk, not made yet, or a git that does not answer.
     */
    getGitStatus: (projectId: ProjectId, place: PlaceRef) => Promise<GitStatus>;
    /**
     * Paginated and optionally filtered commit history starting from `options.ref` (defaults to `HEAD`).
     */
    getGitHistory: (
        projectId: ProjectId,
        place: PlaceRef,
        options?: { ref?: string; offset?: number; limit?: number; query?: string }
    ) => Promise<GitHistoryResult>;
    /** Fetches a cached raster avatar image for a commit author/co-author email through the daemon, or `undefined` if unavailable. */
    getGitAvatar: (email: string) => Promise<Blob | undefined>;
    /**
     * The files that changed in a scope of a place (`all`, `branch`, `uncommitted` or one commit), each with its lines, its revision and whether it is binary or too big to
     * draw. The list is cut at `MAX_GIT_CHANGED_FILES`; the count and the totals cover every file. Rejects as `getGitStatus` does, and with 404 for a commit the repository does not have.
     */
    getGitChanges: (projectId: ProjectId, place: PlaceRef, scope: GitScope) => Promise<GitChanges>;
    /**
     * The text of one changed file before and after, for a diff to be drawn from. `oldPath` is the path before a rename (`GitChangedFile.oldPath`). A binary file or one too big to
     * draw answers its state and no text. `from` is the list's own start (`GitChanges.from`): with it the file is read against that commit and the daemon looks up no base, so a
     * card cannot be drawn against another start than its list. Rejects as `getGitChanges` does, and with 404 for a path that did not change in the scope or a `from` that is no
     * commit, and 400 for a `from` that is no hash.
     */
    getGitFile: (
        projectId: ProjectId,
        place: PlaceRef,
        scope: GitScope,
        path: string,
        oldPath?: string,
        from?: string
    ) => Promise<GitFileSides>;
    /**
     * The files the person marked as viewed in a scope of a place, each with the revision (`GitChangedFile.revision`) the file had when it was marked, in path order. The daemon only
     * keeps them: a file is viewed only while its revision in the scope's list is the stored one, which the caller decides, so an edit clears the mark with no read. Read when asked,
     * never pushed. Rejects as `getGitStatus` does, with 400 for a place that is no repository and 404 for a commit the repository does not have.
     */
    getGitViewed: (projectId: ProjectId, place: PlaceRef, scope: GitScope) => Promise<GitViewedMark[]>;
    /** Marks a file as viewed at the revision the list gave it, replacing the mark it had, and answers what was kept. Rejects as `getGitViewed` does, and with 400 for a path or a revision that cannot be one. */
    setGitViewed: (
        projectId: ProjectId,
        place: PlaceRef,
        scope: GitScope,
        path: string,
        revision: string
    ) => Promise<GitViewedMark>;
    /** Clears a file's mark; a file with none is cleared all the same. Rejects as `setGitViewed` does. */
    clearGitViewed: (projectId: ProjectId, place: PlaceRef, scope: GitScope, path: string) => Promise<void>;
    /**
     * Commits the files of a place that the person ticked (`POST git/commit`): `git add` and `git commit -m <message>` of those paths alone, with the person's own git configuration, signing
     * and hooks included, so every other change of the place is left as it is. `paths` are `GitChangedFile.path`s of the place's uncommitted changes. Rejects with a `TransportError` carrying
     * the daemon's reason (git's own `fatal:`, `error:` or hook line, and `hint` when the line names the signing key): 400 for no paths, no message or a path that is not a changed file,
     * 409 for a merge in progress or a commit git refused, 503 for one that did not end in time. A tree with changes is refused with `details.reason: 'dirty_choice_required'` until `dirtyPolicy` says
     * whether they stay with the branch they were made on (`leave`, saved as its managed stash) or come along (`carry`). Not retried: a commit is not asked for twice.
     */
    commitGit: (
        projectId: ProjectId,
        place: PlaceRef,
        paths: string[],
        message: string,
        options?: { conclude?: true }
    ) => Promise<GitCommitResult>;
    /**
     * A commit message for the files of a place that the person ticked (`POST git/message`), written by the agent they turned `Commit messages` on for: one Conventional Commits subject.
     * Runs only when asked. Rejects with a `TransportError`: 400 for paths that are not changed files or when no agent has the switch on, 503 with `Couldn't write the message` when the agent
     * is signed out, its run failed or did not end in time.
     */
    generateGitMessage: (
        projectId: ProjectId,
        place: PlaceRef,
        paths: string[],
        signal?: AbortSignal
    ) => Promise<GitMessage>;
    /** Creates a described pull request for the specified published branch and commit. Never retried. */
    createGitPullRequest: (
        projectId: ProjectId,
        place: PlaceRef,
        target: GitPullRequestCreateTarget,
        signal?: AbortSignal
    ) => Promise<{ url: string }>;
    /**
     * Discards the named files of a place (`POST git/discard`). A committed file returns to its last commit, including the index; a new file is removed. No recovery copy is made.
     * `paths` are `GitChangedFile.path`s of the place's uncommitted changes, at most `MAX_GIT_DISCARD_PATHS`; the UI sends one at a time. Answers what was discarded and any hook warning.
     * Rejects with the daemon's reason when Git cannot discard the file. Not retried: a discard is not asked for twice.
     */
    discardGit: (projectId: ProjectId, place: PlaceRef, paths: string[]) => Promise<GitDiscardResult>;
    /**
     * Makes the folder of a place a repository (`POST git/init`): `git init -b main` and an empty first commit, as a new space's folder is made, with the files that are in it left untracked. Only a plain folder
     * can be one, so `place` has no worktree. Answers the branch and the commit. Rejects with a `TransportError` carrying the daemon's reason: 409 for a folder that already is a repository, is inside one or for a
     * worktree, 400 for a path that is not a folder, 503 for a folder gone from the disk or for a git that failed (the repository may be there, with no commit, when it was the commit). Not retried.
     */
    initGit: (projectId: ProjectId, place: PlaceRef) => Promise<GitInitResult>;

    /**
     * Who is signed in to github.com through the person's own `gh` (`GET git/github/account`), and the organizations that account belongs to, for the dialog that publishes a repository. `no_gh` and
     * `not_signed_in` are answers, not failures: the dialog says what to do. Rejects with a `TransportError` when `gh` cannot be asked in time (503). Asked each time the dialog opens.
     */
    getGitHubAccount: () => Promise<GitHubAccountResult>;

    /** The optional Clowdy GitHub App: its connection (`GET /v1/github/app`), a device authorization, and forgetting it. Only repositories switched to the app use it. */
    getGitHubAppStatus: () => Promise<GitHubAppStatus>;
    startGitHubAppAuthorization: () => Promise<void>;
    cancelGitHubAppAuthorization: () => Promise<void>;
    disconnectGitHubApp: () => Promise<GitHubAppDisconnectResult>;
    /** How the place's GitHub repository is reached (`mode`) and, for the app, whether it is granted (`GET git/github-access`). */
    getGitHubRepositoryAccess: (projectId: ProjectId, place: PlaceRef) => Promise<GitHubRepositoryAccess>;
    /**
     * `POST /v1/projects/:id/git/github-access`: how Git and GitHub reach the place's repository, saved by the daemon for that repository alone. `native` (the default) uses Git and the person's `gh`
     * login; `app` uses only the Clowdy GitHub App and fails closed without its grant. `repository` is the one the person saw, so the daemon refuses the switch when `origin` names another one by now.
     * Answers the access as it is after the switch.
     */
    setGitHubRepositoryAccessMode: (
        projectId: ProjectId,
        place: PlaceRef,
        mode: GitHubRepositoryAccessMode,
        repository: { owner: string; name: string }
    ) => Promise<GitHubRepositoryAccess>;
    /**
     * What Settings > Source control > GitHub shows (`GET /v1/github`): whether `git` and `gh` are on the machine the daemon runs on, how to install them, who `gh` is signed in as, and the install and the
     * sign-in the daemon runs. Read again on each ask (the page asks when it opens, when the window gets the focus and when `github.changed` arrives). Rejects with a `TransportError` when the daemon cannot say.
     */
    getGitHubSetup: () => Promise<GitHubSetup>;
    /**
     * Runs the installer of the machine for `git` or `gh` in a terminal (`POST /v1/github/install`) and answers at once; the progress is `GitHubTool.maintenance`. Rejects with a `TransportError` carrying the daemon's
     * reason: 409 while one runs, 400 when the tool is there already or this machine has no installer for it. Not retried.
     */
    installGitHubTool: (tool: GitHubToolId) => Promise<void>;
    /** Starts `gh auth login --web --hostname github.com` (`POST /v1/github/sign-in`) and answers at once; its link and one-time code are `GitHubSetup.signInSession`. 409 while one runs, 400 without `gh`. Not retried. */
    startGitHubSignIn: () => Promise<void>;
    /** Stops the sign-in in progress (`POST /v1/github/sign-in/cancel`). */
    cancelGitHubSignIn: () => Promise<void>;

    /**
     * What Settings > Source control > GitLab shows (`GET /v1/gitlab`): whether the GitLab CLI (`glab`) is on the machine the daemon runs on, the GitLab hosts (GitLab.com and the self-managed
     * ones the user added) with who `glab` is signed in as on each, and the install and sign-in the daemon runs. Read again when `gitlab.changed` arrives. Rejects with a `TransportError` when the
     * daemon cannot say.
     */
    getGitLabSetup: () => Promise<GitLabSetup>;
    /** Runs the machine's installer for `glab` in a terminal (`POST /v1/gitlab/install`) and answers at once; the progress is `GitLabTool.maintenance`. 409 while one runs, 400 without an installer. */
    installGitLab: () => Promise<void>;
    /**
     * Signs `glab` in on a GitLab host (`POST /v1/gitlab/sign-in`) and answers at once: GitLab.com prints a one-time code and a link (`GitLabSetup.signInSession`), a self-managed host runs
     * `glab auth login` in a terminal the user answers (`GitLabSetup.terminalSignIn`). 400 for a host that is not a GitLab host or without `glab`, 409 while one runs. Not retried.
     */
    startGitLabSignIn: (host: string) => Promise<void>;
    /** Ends the GitLab sign-in in progress (`POST /v1/gitlab/sign-in/cancel`). */
    cancelGitLabSignIn: () => Promise<void>;
    /** Adds a self-managed GitLab host (`POST /v1/gitlab/hosts`) and answers the setup after it. 400 with the daemon's reason for a hostname that is not one, GitLab.com or GitHub's. */
    addGitLabHost: (host: string) => Promise<GitLabSetup>;
    /** Removes a self-managed GitLab host (`DELETE /v1/gitlab/hosts?host=`) and answers the setup after it. 400 for GitLab.com. */
    removeGitLabHost: (host: string) => Promise<GitLabSetup>;
    /** Developer tools on the machine the daemon runs on (`GET /v1/tools`). */
    getDeviceTools: () => Promise<DeviceTools>;
    /** Installs a missing developer tool for the user's account (`POST /v1/tools/install`) and answers at once; progress is `DeviceTool.maintenance`. */
    installDeviceTool: (tool: DeviceToolId, licenseAccepted?: boolean) => Promise<void>;
    /** Marks or unmarks a developer tool as ignored on this device (`POST /v1/tools/ignore`). */
    ignoreDeviceTool: (tool: DeviceToolId, ignored: boolean) => Promise<void>;
    /** Who the commits made on the daemon's machine are by (`GET /v1/git-identity`): git's own setting, else an account Clowdy fills in. */
    getGitIdentity: () => Promise<GitIdentitySetup>;
    /** Saves the author in git's own configuration there (`POST /v1/git-identity`). Rejects with the reason for a name or an email git cannot take. */
    saveGitIdentity: (identity: GitIdentity) => Promise<GitIdentitySetup>;
    /** The SSH key git signs in with on the daemon's machine (`GET /v1/ssh-key`), of the type a server asks for. Rejects with 404 on a daemon from before keys were shown. */
    getSshKey: (type?: SshKeyType) => Promise<SshKeySetup>;
    /** Creates the key when there is none (`POST /v1/ssh-key`) and answers what is there then. Never replaces a key. */
    createSshKey: (type?: SshKeyType) => Promise<SshKeySetup>;
    /** Replaces the same key the user confirmed on this device (`POST /v1/ssh-key/rotate`). */
    rotateSshKey: (request: SshKeyRotation) => Promise<SshKeySetup>;
    /**
     * Who `glab` is signed in as on a GitLab host and the groups they can create projects in (`GET git/gitlab/account?host=`), for the dialog that publishes a repository. `no_gh` (no `glab`)
     * and `not_signed_in` are answers, not failures. Rejects with a `TransportError` when `glab` cannot be asked.
     */
    getGitLabAccount: (host: string) => Promise<GitLabAccountResult>;

    publishGit: (
        projectId: ProjectId,
        place: PlaceRef,
        request: Omit<GitPublishRequest, 'folderId' | 'workspaceId'>
    ) => Promise<GitPublishResult>;
    /**
     * `git fetch origin` in a place (`POST git/fetch`, without the submodules' remotes): brings in what origin has, moves no branch and prunes nothing. Answers the branch's upstream as it stands, with how far apart the two are.
     * Rejects with a `TransportError` carrying git's own line (`conflict`, 409: no network, no permission, a hook) and `hint` when the line names the signing agent, 400 for a place that is no repository or
     * has no `origin`, 503 for one that did not end in about two minutes (a fingerprint that was waited for). Not retried.
     */
    fetchGit: (projectId: ProjectId, place: PlaceRef) => Promise<GitRemoteResult>;
    /**
     * Where a clone of `url` would go (`GET git/clone-target`): the `folder` the person chose, or the daemon's projects folder when none, and the folder the repository would be cloned into,
     * absent while `url` names no repository. Asked as the address and the folder change, so `signal` drops an answer that is no longer wanted. Rejects with a `TransportError` when the daemon cannot say.
     */
    getGitCloneTarget: (
        url: string,
        folder?: string,
        signal?: AbortSignal,
        space?: GitCloneSpace
    ) => Promise<GitCloneTarget>;
    /** Lists subdirectories of a folder on this daemon (defaults to home directory); owner-only. */
    listDirectories?: (path?: string, signal?: AbortSignal) => Promise<DirectoryListing>;
    /**
     * Clones `request.url` into `request.path` (`POST git/clone`, a stream), with the person's own git and no prompt for a password. Reports git's own progress lines while it runs and resolves the
     * folder it made. Aborting `signal` closes the request, which cancels the clone and removes what it made: the promise then rejects with the signal's reason. Rejects with a `TransportError`
     * carrying git's line (and `hint`) when the clone fails or the target is refused. Not retried.
     */
    cloneGit: (
        request: GitCloneRequest,
        onProgress?: (progress: GitCloneProgress) => void,
        signal?: AbortSignal
    ) => Promise<string>;
    /** Fetches, integrates and publishes the chosen branch as one operation. Reports its phases while it runs. */
    syncGit: (
        projectId: ProjectId,
        place: PlaceRef,
        target: GitSyncTarget,
        onProgress?: (progress: GitSyncProgress) => void
    ) => Promise<GitSyncResult>;
    /**
     * Fetches origin and merges the place's branch with its upstream (`POST git/pull`): a fast-forward when the branch has nothing of its own, a merge commit when it does (`merged`). A merge that
     * stops on conflicts answers `{ state: 'conflicts' }`, which is not an error: the merge has started. Rejects as `fetchGit` does, and with 400 for a detached HEAD, a branch with no upstream or
     * one that tracks another remote, and 409 with git's line when an uncommitted change is in the way (nothing was started).
     */
    pullGit: (projectId: ProjectId, place: PlaceRef) => Promise<GitRemoteResult>;
    /**
     * Fetches origin and merges the place's base into the branch (`POST git/update`), the same base the Changes tab compares with. Already being that branch is 400. A merge that stops on
     * conflicts answers `{ state: 'conflicts' }`, as a pull's does. Rejects as `pullGit` does.
     * `syncBase` aligns the local base with origin (fast-forwarding when behind, or merging and pushing when diverged and clean).
     */
    updateGit: (projectId: ProjectId, place: PlaceRef, syncBase?: boolean) => Promise<GitRemoteResult>;
    /**
     * Undoes a merge that is in progress (`POST git/abort`, `git merge --abort`). 400 when no merge is. Rejects as `fetchGit` does when git refuses.
     */
    abortGit: (projectId: ProjectId, place: PlaceRef) => Promise<GitRemoteResult>;
    /**
     * Sends the place's branch to its upstream on origin (`POST git/push`), or publishes it (`-u`, `published: true`) when it has none. Never forced, never with a tag. Rejects as `pullGit` does, and
     * with 409 and git's own line for a push that origin rejects (`! [rejected] main -> main (fetch first)`), a hook or no permission.
     */
    pushGit: (
        projectId: ProjectId,
        place: PlaceRef,
        expectedHead?: GitPushRequest['expectedHead'],
        expectedRepository?: GitPushRequest['expectedRepository']
    ) => Promise<GitRemoteResult>;
    /**
     * The branches a place can switch to (`GET git/branches`): the local ones with the current and the default one, the upstream and the worktree that has one checked out, the branches
     * only `origin` has, and the last few the place was on, newest first; or that the folder is no repository. Read when asked, never pushed, nothing fetched: a branch changes in a
     * terminal or by an agent. Rejects as `getGitStatus` does.
     */
    getGitBranches: (projectId: ProjectId, place: PlaceRef) => Promise<GitBranches>;

    deleteGitBranch: (
        projectId: ProjectId,
        place: PlaceRef,
        request: GitBranchDeleteRequest
    ) => Promise<GitBranchDeleteResult>;
    /**
     * Changes the branch of the folder's own checkout (`POST git/switch`): to an existing local branch, to one only `origin` has (a local branch that tracks it), or with `create` to a new branch
     * cut from the current branch or the default one. A change in the tree, a merge or rebase under way, a run working in the
     * place and a branch that another worktree has checked out are refused with the daemon's short reason. Rejects with a `TransportError`: 400 for a worktree place, a name that is no branch name, a
     * branch that does not exist or a new one that does, 409 for a refusal that is the repository's state (its `message` is the reason, and `hint` says how many files or what to do) or a switch git
     * refused, 503 for one that did not end in time. Not retried: a switch is not asked for twice. `warning` in the answer is what the person is told of a switch that was made: what a failed `post-checkout` hook said, or the commits a detached HEAD left on no branch.
     */
    switchGitBranch: (
        projectId: ProjectId,
        place: PlaceRef,
        branch: string,
        create?: GitSwitchRequest['create'],
        dirtyPolicy?: GitSwitchRequest['dirtyPolicy']
    ) => Promise<GitSwitchResult>;
    /**
     * The Clowdy-managed stashes of the place's repository (`POST git/stash`, `action: 'list'`): one snapshot per branch, shared by the repository's worktrees, apart from git's own stashes.
     * Rejects as `getGitStatus` does.
     */
    listGitStashes: (projectId: ProjectId, place: PlaceRef) => Promise<GitManagedStash[]>;
    saveGitStash: (projectId: ProjectId, request: GitSaveStashRequest) => Promise<GitManagedStash>;
    /** The file list of one managed stash, untracked files included. File text is read separately; the patch may be empty. 409 `stash_changed` when the snapshot is no longer the one named. */
    /** Reads immutable saved file sides lazily, with the same text and limit states as Changes. */
    getGitStashFile: (
        projectId: ProjectId,
        place: PlaceRef,
        stash: GitManagedStash,
        path: string
    ) => Promise<GitFileSides>;
    getGitStashDiff: (projectId: ProjectId, place: PlaceRef, stash: GitManagedStash) => Promise<GitStashDiff>;
    /**
     * Applies a managed stash to the place, staged state included, and removes it only when that worked. The place has to be on the stash's branch with nothing changed. 409 with
     * `details.reason` (`stash_changed`, `stash_restore_failed`) for a refusal or a failure; a failed restore keeps the snapshot.
     */
    restoreGitStash: (projectId: ProjectId, place: PlaceRef, stash: GitManagedStash) => Promise<void>;
    /** Deletes a managed stash; never the working files. 409 `stash_changed` when the snapshot is no longer the one named. */
    deleteGitStash: (projectId: ProjectId, place: PlaceRef, stash: GitManagedStash) => Promise<void>;
    createGitBranch: (
        projectId: ProjectId,
        place: PlaceRef,
        branch: string,
        create: NonNullable<GitSwitchRequest['create']>
    ) => Promise<GitSwitchResult>;
    /** Previews or merges two branches of the place's repository, or finishes an action on the named destination. */
    branchMergeGit: (
        projectId: ProjectId,
        place: PlaceRef,
        request: GitBranchMergeRequest
    ) => Promise<GitBranchMergeResult>;
    /**
     * Every worktree of every folder of a project, with the chats that work in each, how many files are changed and whether its work is in the base: what the Manage worktrees
     * dialog lists. One entry per folder in the project's order, a folder that is no repository (or is gone) with no worktrees. Read when asked, never pushed: worktrees change
     * in a terminal or by an agent. The daemon keeps what it read of each tree for a few seconds; `fresh` bypasses cached tree state; folderId and path narrow the inspection to a single target, optionally located by workspaceId. Rejects with a
     * `TransportError` of status 404 for a project the daemon does not have.
     */
    getWorktreeRemovalStatus?: (projectId: ProjectId, operationId: string) => Promise<unknown>;
    getWorktreeRemovalOptions?: (
        projectId: ProjectId,
        folderId: FolderId,
        workspaceId: string,
        tidy?: boolean
    ) => Promise<{
        removable: boolean;
        path: string;
        folderId: FolderId;
        workspaceId: string;
        confirmation?: {
            dirty: boolean;
            contentPin: string;
            branch?: { name: string; commit: string };
            origin?: { branch: string; commit: string; url: string };
        };
    }>;
    getProjectWorktrees: (
        projectId: ProjectId,
        options?: { fresh?: boolean; folderId?: FolderId; path?: string; workspaceId?: string }
    ) => Promise<FolderWorktrees[]>;

    getGitPullRequest: (
        projectId: ProjectId,
        place: PlaceRef,
        destination?: string,
        destinationFresh?: boolean
    ) => Promise<GitPullRequestInfo>;
    /** The title of a pull or merge request by its address, or none when it is not of a repository of the space or cannot be read. */
    getPullRequestTitle: (projectId: ProjectId, url: string) => Promise<{ title?: string }>;
    /** The CI of a pull or merge request by its address, with its jobs; none when it is not of a repository of the space. Read again when `pullRequest.ci.changed` arrives. Rejects on a device whose daemon does not know it. */
    getPullRequestCi: (projectId: ProjectId, url: string) => Promise<{ ci?: CiRun }>;
    /** Starts its failed jobs again, with the account of the device. */
    rerunPullRequestCi: (projectId: ProjectId, url: string) => Promise<void>;
    /** The pull requests of a named source branch, whether or not the local branch or its checkout exists. */
    getGitBranchPullRequests: (
        projectId: ProjectId,
        folderId: FolderId,
        branch: string,
        view?: GitBranchPullRequestView
    ) => Promise<GitBranchPullRequests>;
    /** Archives or restores a terminal pull request locally in Clowdy, returning the branch history. */
    setGitPullRequestArchived: (
        projectId: ProjectId,
        request: GitPullRequestArchiveRequest
    ) => Promise<GitBranchPullRequests>;
    getChatPullRequests: (projectId: ProjectId, chatId: ChatId) => Promise<{ items: ChatPullRequestItem[] }>;
    linkChatPullRequest: (
        projectId: ProjectId,
        chatId: ChatId,
        url: string,
        branch?: string
    ) => Promise<{ link: ChatPullRequestLink }>;
    unlinkChatPullRequest: (projectId: ProjectId, chatId: ChatId, url: string) => Promise<{ removed: boolean }>;
    /** What agents added to the chat's Outputs, its threads included, plus generated images (omitted by older daemons). Read again when `chat.outputs.changed` arrives. Rejects on a device whose daemon does not know outputs. */
    getChatOutputs: (
        projectId: ProjectId,
        chatId: ChatId
    ) => Promise<{ outputs: ChatOutput[]; images?: ChatImageOutput[] }>;
    removeChatOutput: (projectId: ProjectId, chatId: ChatId, outputId: string) => Promise<{ removed: boolean }>;
    /** The CI the chat follows, as it was last read: that of its threads too for a top-level chat. Read again when `chat.ci.changed` arrives. Rejects on a device whose daemon does not follow CI. */
    getChatCi: (projectId: ProjectId, chatId: ChatId) => Promise<{ runs: ChatCiRun[] }>;
    /** Starts the failed jobs of a run again, with the GitHub account of the device. */
    rerunChatCi: (projectId: ProjectId, chatId: ChatId, id: string) => Promise<void>;
    /**
     * Whether the chat's worktree may be removed together with the chat, which is what `chat.delete`'s `removeWorkspace` asks for: Clowdy made it, no other chat uses it, nothing in it
     * is uncommitted and its work is merged into its base. Read when the delete dialog opens, never pushed: a tree changes in a terminal or by an agent, and the daemon checks again
     * when the chat is deleted. `removable` is false for a chat with no worktree; rejects with a `TransportError` of status 404 for a chat the daemon does not have.
     */
    getChatWorkspaceRemoval: (chatId: ChatId) => Promise<ChatWorkspaceRemoval>;
    /** Follows the change feed after `cursor`. Returns what ends the subscription. */
    subscribe: (cursor: number, onEvent: (event: ClowdyEvent) => void, onStatus: FeedStatusListener) => () => void;
    /**
     * Sends a command. The request id is made once per call and kept across the transport's own retries, so the
     * daemon acts once. A command the daemon refused resolves with `ok: false`; a daemon out of reach rejects.
     */
    command: (command: CommandInput) => Promise<CommandResult>;
    /** What the sub-agents a run started reported, by their run. */
    getChildResults: (runId: RunId) => Promise<Record<RunId, string>>;
    getPromptSuggestion: (runId: string) => Promise<RunPromptSuggestion | null>;
    getHistoryChanges?: (
        runId: string,
        cursor?: string,
        signal?: AbortSignal
    ) => Promise<import('@clowdy/protocol').HistoryChanges>;
    getHistory?: (
        runId: string,
        before?: number,
        signal?: AbortSignal
    ) => Promise<import('@clowdy/protocol').HistoryPage>;
    getItems: (target: StreamTarget, afterSeq?: number, signal?: AbortSignal) => Promise<StreamItem[]>;
    /**
     * The task reads of a store that keeps tasks beside its projects: the fixtures have one, a real daemon has none, so `HttpTransport` leaves them out.
     * The tasks of a Space are read and written through its `BackendTaskSource`.
     */
    uploadTaskAttachment?: (taskId: TaskId, file: File) => Promise<import('@clowdy/protocol').TaskAttachment>;
    getTaskAttachment?: (taskId: TaskId, attachmentId: string, signal?: AbortSignal) => Promise<Blob>;
    getTaskDetail?: (taskId: TaskId) => Promise<TaskDetail>;
    /** `getTaskDetail` for the task a key such as `CAR-12` names in the project; a 404 `TransportError` for what is not a key of it. */
    getTaskDetailByKey?: (projectId: ProjectId, key: string) => Promise<TaskDetail>;
    /** A page of the task's comments, oldest first. */
    getTaskComments?: (taskId: TaskId, page?: PageQuery) => Promise<TaskCommentsPage>;
    /** A page of the project's archived tasks, newest archived first. */
    getArchivedTasks?: (projectId: ProjectId, page?: PageQuery) => Promise<TaskArchivePage>;
    /**
     * The project's documents: one entry per folder, in the project's order, with the document sources it has (`.clowdy/work`, `.clowdy/docs`, `.briefback`, the roots of Spec Kit, OpenSpec and Kiro), each a Markdown tree; a folder with none has none.
     * With a `workspaceId` (a worktree of one of the folders, made) the entry of that worktree's folder lists the worktree's documents in place of the folder's own checkout's.
     */
    getDocsTree: (projectId: ProjectId, workspaceId?: WorkspaceId) => Promise<DocsTree>;
    /**
     * Files of the project's folders whose path contains every word of `query`, best match first, each with its folder and its path relative to that folder. With a `workspaceId`
     * (a worktree of one of the folders, made) the worktree's files are listed in place of its folder's own checkout's, the other folders as before.
     */
    getProjectFiles: (
        projectId: ProjectId,
        query: string,
        limit?: number,
        workspaceId?: WorkspaceId
    ) => Promise<ProjectFileMatch[]>;
    resolvePath: (projectId: ProjectId, place: PlaceRef, path: string, signal?: AbortSignal) => Promise<ResolvedPath>;
    /** Reads an image file inside the workspace (or the owner's system temp folder) for Markdown preview. */
    getImageAtPath: (projectId: ProjectId, place: PlaceRef, path: string, signal?: AbortSignal) => Promise<Blob>;
    /** Creates a read-only browser preview of a file strictly inside the place. */
    createFilePreview: (projectId: ProjectId, place: PlaceRef, path: string) => Promise<{ url: string }>;
    /** Reads a file inside the workspace, home folder, or system temp folder for owner download. */
    getFileAtPath: (projectId: ProjectId, place: PlaceRef, path: string, signal?: AbortSignal) => Promise<Blob>;
    /**
     * One folder of the project as a file system, for the file manager to browse and edit; the daemon checks every path against the folder. Nothing is asked until the file system is used.
     * With a `workspaceId` (a worktree of that folder, made) it is the worktree's files, not the folder's own checkout's.
     */
    fileSystem: (projectId: ProjectId, folderId: FolderId, workspaceId?: WorkspaceId) => ProjectFileSystem;
    /** Stores a file in the project, to go with the next message of one of its chats. Rejects with a `TransportError` that carries the daemon's reason when it refuses. */
    uploadAttachment: (projectId: ProjectId, file: File) => Promise<Attachment>;
    /** The bytes of an attachment, to show it. */
    getAttachment: (projectId: ProjectId, attachmentId: string, signal?: AbortSignal) => Promise<Blob>;
    /** Reads an image belonging to one tool result. */
    getToolImage: (runId: RunId, itemId: string, imageId: string, signal?: AbortSignal) => Promise<Blob>;
    /** Removes a file that was uploaded and not sent. */
    deleteAttachment: (projectId: ProjectId, attachmentId: string) => Promise<void>;
    getAnnotationDraftState: (projectId: ProjectId, draftId: string) => Promise<AnnotationDraftState>;
    replaceAnnotationDraftState: (
        projectId: ProjectId,
        draftId: string,
        state: AnnotationDraftState
    ) => Promise<AnnotationDraftState>;
    deleteAnnotationDraft: (projectId: ProjectId, draftId: string) => Promise<void>;
    getAnnotationDraft: (projectId: ProjectId, draftId: string) => Promise<AnnotationDraftStatus>;
    acquireAnnotationCapture: (projectId: ProjectId, draftId: string, pinId: string) => Promise<void>;
    getAnnotationCaptureStatus: (
        projectId: ProjectId,
        draftId: string,
        pinId: string
    ) => Promise<'active' | 'inactive' | 'missing'>;
    getAnnotationCapture: (projectId: ProjectId, draftId: string, pinId: string) => Promise<Attachment | null>;
    releaseAnnotationCapture: (
        projectId: ProjectId,
        draftId: string,
        pinId: string,
        discard?: boolean
    ) => Promise<void>;
    cancelAnnotationCapture: (projectId: ProjectId, draftId: string, pinId: string) => Promise<void>;
    uploadAnnotationImage: (projectId: ProjectId, draftId: string, pinId: string, file: File) => Promise<Attachment>;
    getAnnotationImage: (projectId: ProjectId, draftId: string, imageId: string, signal?: AbortSignal) => Promise<Blob>;
    /** Merges per-actor chat read state (`seedSince`, `since`, `seen`) for one project (`PUT /v1/projects/:id/chat-read`). */
    updateChatReadState?: (projectId: ProjectId, update: ChatReadUpdate) => Promise<ChatReadState>;
    /** Upserts a per-actor synced draft for an existing chat or `ask_user` question (`PUT /v1/projects/:id/composer-drafts?key=`). */
    upsertComposerDraft?: (
        projectId: ProjectId,
        draftKey: string,
        body: SyncedComposerDraftInput
    ) => Promise<SyncedComposerDraft>;
    /** Deletes a per-actor synced draft for an existing chat or `ask_user` question (`DELETE /v1/projects/:id/composer-drafts?key=`). */
    deleteComposerDraft?: (projectId: ProjectId, draftKey: string) => Promise<void>;
    /** Upserts a per-actor synced pre-creation new-chat draft (`PUT /v1/projects/:id/new-chat-drafts/:draftId`). */
    upsertNewChatDraft?: (
        projectId: ProjectId,
        draftId: string,
        body: SyncedNewChatDraftInput
    ) => Promise<SyncedNewChatDraft>;
    /** Deletes a per-actor synced pre-creation new-chat draft (`DELETE /v1/projects/:id/new-chat-drafts/:draftId`). */
    deleteNewChatDraft?: (projectId: ProjectId, draftId: string) => Promise<void>;
    /** Upserts per-actor sidebar worktree and root chat order (`PUT /v1/projects/:id/ui-order`). */
    saveProjectUiOrder?: (projectId: ProjectId, order: ProjectUiOrderInput) => Promise<ProjectUiOrder>;
    saveProjectWorktreeNames?: (projectId: ProjectId, update: WorktreeNamesUpdate) => Promise<WorktreeNamesDocument>;
    /** The icon the daemon finds in the project's main folder (a favicon, an app icon), or `undefined` when there is none. */
    getProjectIcon: (projectId: ProjectId) => Promise<Blob | undefined>;
    /** The skills agents get: system and user ones, and with a project also that project's. */
    getSkills: (projectId?: ProjectId) => Promise<SkillCatalog>;
    /** Clowdy-managed MCP servers and provider config file paths for global scope or one Space. */
    getMcp: (projectId?: ProjectId) => Promise<McpCatalog>;
    /** Ensures a provider's MCP config file exists so the desktop app can open it. */
    createMcpProviderConfig: (input: {
        providerId: string;
        projectId?: ProjectId;
        folderId?: string;
    }) => Promise<{ path: string }>;
    /** Probes an HTTP MCP server to check if OAuth authorization is required. */
    probeMcp: (input: import('@clowdy/protocol').McpProbeInput) => Promise<import('@clowdy/protocol').McpAuthResult>;
    /** Starts an OAuth 2.1 DCR + PKCE flow for an HTTP MCP server on the target daemon. */
    startMcpOAuth: (
        input: import('@clowdy/protocol').McpOAuthStartInput
    ) => Promise<import('@clowdy/protocol').McpOAuthStartResult>;
    /** Completes an OAuth 2.1 code exchange on the target daemon and stores tokens in SecretBox. */
    finishMcpOAuth: (
        input: import('@clowdy/protocol').McpOAuthFinishInput
    ) => Promise<import('@clowdy/protocol').McpAuthResult>;
    /** Clears stored OAuth tokens for an MCP server on the target daemon. */
    signOutMcp: (
        input: import('@clowdy/protocol').McpOAuthSignOutInput
    ) => Promise<import('@clowdy/protocol').McpAuthResult>;
    /** What the daemon says about itself: the bundle version it runs, its protocol and since when it has been running. The request carries no token and no protocol header, so a daemon of another major answers too. */
    getHealth: (signal?: AbortSignal) => Promise<Health>;
    getPowerSettings: () => Promise<PowerSettings>;
    getAgentIsolationSettings: (signal?: AbortSignal) => Promise<AgentIsolationSettings>;
    setAgentIsolationPolicy: (policy: AgentIsolationPolicy) => Promise<AgentIsolationSettings>;
    getBrowserSettings: () => Promise<BrowserSettings>;
    openHostedBrowserTarget?: (
        projectId: ProjectId,
        request: { sessionId: string; url: string; place: PlaceRef },
        signal?: AbortSignal
    ) => Promise<import('@clowdy/protocol').HostedBrowserTarget>;
    selectHostedBrowserTarget?: (
        projectId: ProjectId,
        request: { sessionId: string; tabId: string; place: PlaceRef },
        signal?: AbortSignal
    ) => Promise<{ generation: string }>;
    resolveHostedRunTarget?: (
        projectId: ProjectId,
        request: import('@clowdy/protocol').HostedBrowserRunTargetRequest,
        signal?: AbortSignal
    ) => Promise<import('@clowdy/protocol').HostedBrowserTarget>;
    getDeviceBrowserTabs?: (
        projectId: ProjectId,
        signal?: AbortSignal
    ) => Promise<import('@clowdy/protocol').DeviceBrowserTabs>;
    deviceBrowserTab?: (
        projectId: ProjectId,
        request: import('@clowdy/protocol').DeviceBrowserTabRequest,
        signal?: AbortSignal
    ) => Promise<import('@clowdy/protocol').DeviceBrowserTabReply>;
    hostedBrowser?: (
        projectId: ProjectId,
        request: import('@clowdy/protocol').HostedBrowserRequest,
        signal?: AbortSignal
    ) => Promise<import('@clowdy/protocol').HostedBrowserReply>;
    getHostedBrowserSetup?: (signal?: AbortSignal) => Promise<import('@clowdy/protocol').HostedBrowserSetup>;
    installHostedBrowser?: (signal?: AbortSignal) => Promise<import('@clowdy/protocol').HostedBrowserSetup>;
    setBrowserSiteAccess: (siteAccess: BrowserSiteAccess, revision: string) => Promise<BrowserSettings>;
    /** Turns the built-in browser on or off for the whole daemon. `revision` is the one the last read gave; a stale one is refused. */
    setBrowserEnabled: (enabled: boolean, revision: string) => Promise<BrowserSettings>;
    setSleepMode: (sleepMode: SleepMode) => Promise<PowerSettings>;
    getGitAutoSync: () => Promise<{ enabled: boolean }>;
    setGitAutoSync: (enabled: boolean, migrate?: boolean) => Promise<{ enabled: boolean }>;
    getGitSmartMode: () => Promise<GitSmartModeSettings>;
    setGitSmartMode: (update: GitSmartModeUpdate) => Promise<GitSmartModeSettings>;
    getWorktreeCleanup: () => Promise<WorktreeCleanupSettings>;
    setWorktreeCleanup: (delay: WorktreeCleanupDelay) => Promise<WorktreeCleanupSettings>;
    getPullRequestAttribution: () => Promise<{ enabled: boolean }>;
    setPullRequestAttribution: (enabled: boolean, migrate?: boolean) => Promise<{ enabled: boolean }>;
    /** The release channel a managed Linux server updates from; `null` on a device that does not update itself that way. */
    getServerReleaseChannel: () => Promise<ServerReleaseChannel | null>;
    setServerReleaseChannel: (channel: ReleaseChannel) => Promise<ServerReleaseChannel | null>;
    /** The archive retention in force, including the daemon default when no choice is saved. */
    getArchiveRetention: () => Promise<ArchiveRetentionSettings>;
    /** Stores the choice. Answers the one in force. */
    setArchiveRetention: (value: ArchiveRetention) => Promise<ArchiveRetentionSettings>;
    /** How many chats, threads included, the daemon would delete now with that choice. Nothing is deleted. */
    previewArchiveRetention: (value: ArchiveRetention) => Promise<ArchiveRetentionPreview>;
    /** The collaboration backends this daemon is a machine of, and the local projects linked to a backend Space. Credentials never come with it. */
    discoverSpaceFolders: (
        request: WorkerSpaceFolderDiscoveryRequest,
        signal?: AbortSignal
    ) => Promise<WorkerSpaceFolderDiscoveryResult>;
    attachSpaceFolders: (request: WorkerSpaceFolderAttachRequest) => Promise<WorkerSpaceFolderAttachResult>;
    resetSpaceFolder?: (request: WorkerSpaceFolderResetRequest) => Promise<WorkerSpaceFolderResetResult>;
    /** Gives every folder of the Space a place there: the checkout it finds, else an empty folder. Looking for them takes seconds. */
    placeSpaceFolders: (request: WorkerSpaceFolderPlaceRequest) => Promise<WorkerSpaceFolderPlaceResult>;
    getBackendWorker: () => Promise<WorkerBackendState>;
    /** Asks each linked backend whether its Space is still there, and lets go of the deleted ones: their projects go on as local Spaces. */
    verifyBackendWorkerLinks: () => Promise<WorkerBackendState>;
    /** Reads pending client confirmation requests from this computer's saved enrollment. */
    listPhysicalClientTrustRequests: (backendId: string) => Promise<WorkerPhysicalClientTrustRequests>;
    /** Issues and displays a confirmation code from this computer's saved enrollment. */
    showPhysicalClientTrustCode: (
        backendId: string,
        requestId: string,
        ifUnissued?: boolean
    ) => Promise<WorkerPhysicalClientTrustCode>;
    /** Redeems a one-time code a member made on the backend: this daemon becomes a machine of it. Refused with the backend's own reason. */
    pairBackendWorker: (request: WorkerBackendPairRequest) => Promise<WorkerBackendPairResult>;
    /** Leaves a backend on this computer only: its membership and the links to it go; the backend keeps its data. */
    leaveBackendWorker: (backendId: string) => Promise<void>;
    /** Makes a local project work on a backend Space: its tasks live there. */
    linkProjectToBackend: (projectId: string, request: WorkerBackendLinkRequest) => Promise<WorkerBackendLink>;
    /** What the device's activity journal counted, by calendar day, model and Space. */
    getUsage: () => Promise<UsageStatistics>;
    /** The size of the daemon's database (file, WAL, free pages) and what a compaction needs. Read from file sizes and page counts, never by a scan. */
    getDatabaseInfo: () => Promise<DatabaseInfo>;
    /** Rewrites the daemon's database once. The daemon answers nothing while it runs and replies when it is over; refused (`TransportError` 409) while agents are at work or the disk is too full. */
    compactDatabase: () => Promise<DatabaseCompactResult>;
    /** Every agent the daemon knows, with who is signed in to it, its usage and its settings. */
    getAgents: () => Promise<AgentInfo[]>;
    /** The commands that wait for the person to allow sudo (`GET /v1/sudo/requests`). Empty on a device from before the questions. */
    sudoRequests: () => Promise<SudoApprovalRequest[]>;
    /**
     * Allows or denies one (`POST /v1/sudo/requests/:id/answer`). Rejects with a `TransportError`: 403 with `details.reason` `SUDO_INVALID_PASSWORD_REASON` for a wrong password, which leaves the
     * request waiting, 404 for one that no longer waits.
     */
    answerSudoRequest: (id: string, answer: SudoApprovalAnswer) => Promise<void>;
    /** The models an agent offers, with the reasoning levels of each. The daemon reads them from the agent's own program and keeps them for ten minutes. */
    getAgentModels: (agentId: string, probe?: boolean) => Promise<AgentModels>;
    /** The shells the daemon runs, those of one project when it is named: running ones and recently exited ones, oldest first. */
    listTerminals: (projectId?: ProjectId) => Promise<TerminalInfo[]>;
    /** Starts a shell in a folder of a project, at the given size. Rejects with a `TransportError` that carries the daemon's reason when it refuses. */
    createTerminal: (request: TerminalCreate) => Promise<TerminalInfo>;
    /**
     * Starts a terminal on the daemon's machine, in its personal space, with the sign-in command of an agent typed and run (`AgentInfo.canSignInInTerminal`), at the given size. The
     * daemon builds the command line, so the client never has to find the agent's program. Rejects with a `TransportError` that carries the daemon's reason when it refuses.
     */
    createSignInTerminal: (agentId: string, size: { cols: number; rows: number }) => Promise<TerminalInfo>;
    /** Ends the shell and forgets the terminal. */
    closeTerminal: (terminalId: TerminalId) => Promise<void>;
    /** Follows one terminal: its screen, its output and its end, and types into it. Reconnects by itself until the terminal is gone or the stream is closed. */
    openTerminal: (terminalId: TerminalId, handlers: TerminalStreamHandlers) => TerminalStream;
    /**
     * The dev servers a place lists in `.clowdy/launch.json` and `.claude/launch.json`, each with what it is doing now (`servers.ts` of the protocol). Read when asked, never pushed: a client
     * that shows servers asks again every couple of seconds. Rejects with the daemon's reason: 404 for a project, folder or worktree that is not there, 503 for a worktree not made yet.
     */
    listServers: (projectId: ProjectId, place: PlaceRef) => Promise<ServerList>;
    /**
     * Starts the server called `name` at once and answers its row (`starting`, or as it is when it already runs). Rejects with a `TransportError` that carries the status and the daemon's
     * `details`: 409 with `reason: 'external'` and the `port` when something else holds the port, 409 with `reason: 'limit'` past the terminals' limit, 400 for an entry that cannot run, 404 for a name no file lists.
     */
    startServer: (
        projectId: ProjectId,
        place: PlaceRef,
        name: string,
        input?: ServerInputSubmission
    ) => Promise<ServerInfo>;
    /** Ends the server called `name` and its process tree, and answers its row. Rejects as `startServer` does; a server that is not the daemon's (`external`) is 409. */
    stopServer: (projectId: ProjectId, place: PlaceRef, name: string) => Promise<ServerInfo>;
}

/** The files of one managed stash (`POST git/stash`, `action: 'files'`); legacy `diff` also includes a patch. */
export type GitStashDiff = Extract<GitStashResult, { diff: string }>;

/** The daemon could not be reached, or answered something other than the contract. */
/**
 * Why the interactive socket could not give a request its route's answer (`packages/protocol/src/interactive.ts`), and whether the route ran:
 * `not_started` may be sent again, `unknown` may have run (a mutation is reconciled by reading state, a command retried only with its
 * `requestId`), `completed` ran but its answer was lost. Besides the daemon's own codes: `disconnected` (the socket closed while the request was
 * on it), `unreachable` (no socket could be opened), `refused` (the daemon refused the socket: credential, origin or protocol) and `unsupported`
 * (the daemon speaks another socket or protocol version).
 */
export interface TransportFailure {
    code: import('@clowdy/protocol').InteractiveErrorCode | 'disconnected' | 'unreachable' | 'refused' | 'unsupported';
    outcome: import('@clowdy/protocol').InteractiveOutcome;
}

export class TransportError extends Error {
    readonly messageDescriptor?: MessageDescriptor;
    readonly code?: TransportFailure['code'];
    readonly outcome?: TransportFailure['outcome'];

    /**
     * `hint` is a short sentence beside the daemon's own `message`, for a failure it can explain (a git line that names the signing key). `details` is the daemon's own `error.details`, for a
     * caller that acts on the reason (a start of a server that is refused with `reason: 'external'`); it is whatever the route documents and nothing else is promised of it.
     * `failure` is set when the transport, not the route, ended the request.
     */
    constructor(
        message: string,
        readonly status?: number,
        readonly hint?: string,
        readonly details?: unknown,
        failure?: TransportFailure,
        descriptor?: unknown
    ) {
        super(message);
        this.name = 'TransportError';
        const parsed = messageDescriptorSchema.safeParse(descriptor);
        this.messageDescriptor = parsed.success ? parsed.data : undefined;
        this.code = failure?.code;
        this.outcome = failure?.outcome;
    }
}

/** What the relay, and a machine behind it, answer to a request they are too old to know. It is an ordinary refusal, told apart by its words alone. */
const UNKNOWN_REQUEST =
    /^(?:This (?:daemon request(?: body)? is not supported|machine does not support this daemon request|workspace does not support this operation)|Unsupported workspace route)$/;

/** Whether a device refused a request because its Clowdy, or the relay to it, is from before the request. */
export const isUnknownRequest = (error: unknown): boolean =>
    error instanceof TransportError &&
    (error.status === 501 || UNKNOWN_REQUEST.test(error.message) || isUnsupportedRefusal(error));

/** Whether a refusal says that the device does not know the request: nothing of it was done. */
export const isUnsupportedRefusal = ({ details }: { details?: unknown }): boolean =>
    typeof details === 'object' && details !== null && (details as { reason?: unknown }).reason === 'unsupported';

export type { GitHubRepositoryAccessMode };
