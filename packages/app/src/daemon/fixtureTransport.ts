import { MemoryFileSystem } from '@clowdy/file-manager/memory';
import {
    ACTIVE_RUN_STATUSES,
    activeWorkPlanRunIds,
    applyWorktreeNames,
    branchNameProblem,
    branchPrefixOf,
    branchPrefixProblem,
    COMMIT_MESSAGE_SETTING_ID,
    chatIdFromComposerDraftKey,
    chatIdFromReadTargetKey,
    chatModeForAutopilotLevel,
    chatsForRemovedFolders,
    commitMessageAgent,
    DEFAULT_AGENT_ISOLATION_POLICY,
    DEFAULT_ARCHIVE_RETENTION,
    DEFAULT_GIT_AUTO_UPDATE_INTERVAL,
    DEFAULT_GLOBAL_PERMISSION,
    DEFAULT_RUN_CONCURRENCY,
    DEFAULT_SLEEP_MODE,
    DEFAULT_WORKTREE_CLEANUP_DELAY,
    folderNames,
    followedPreset,
    isBusyRunStatus,
    isCiFinished,
    isSafeRelativePath,
    isTerminalRunStatus,
    isValidComposerDraftKey,
    latestBranchPullRequest,
    MAX_ATTACHMENT_BYTES,
    MAX_ATTACHMENTS_BYTES_PER_MESSAGE,
    MAX_BROWSER_COMMENT_IMAGE_BYTES,
    mainFolder,
    newChatAnnotationDraftKey,
    normalizeAutopilotPolicy,
    normalizeAutopilotProfiles,
    PROTOCOL_VERSION,
    parseNewChatDraftKey,
    parsePullRequestUrl,
    projectUiOrderInputSchema,
    resolveAutopilotPolicy,
    resolveSpaceAutopilotProfiles,
    STOPPED_TOOL,
    syncedComposerDocHasContent,
    syncedComposerDocText,
    takeAutopilotProfiles,
    takeDelegation,
    turnScopeTrees,
    worktreeNamesUpdateSchema,
    writesCommitMessages,
} from '@clowdy/protocol';

import {
    catalogTokens,
    createFixtureData,
    DEFAULT_STATUSES,
    docsSources,
    FIXTURE_GIT_COMMITS,
    FIXTURE_HISTORY_COMMITS,
    FIXTURE_LIVE_RUN_ID,
    FIXTURE_LIVE_TEXT_ID,
    FIXTURE_LIVE_TOOL_ID,
    FIXTURE_PERSONAL_PROJECT_ID,
    FIXTURE_PULL_REQUEST_UNAVAILABLE,
    FIXTURE_UNCOMMITTED_PATHS,
    FIXTURE_WORKSPACES_ROOT,
    type FixtureData,
    fixtureChatOutputs,
    fixtureChatWorkspace,
    fixtureCiRuns,
    fixtureFolderGit,
    fixtureGitChanges,
    fixtureGitFile,
    fixtureGitPullRequest,
    fixtureGitStatus,
    fixtureHasCommit,
    fixtureProjectWorktrees,
    fixturePullRequestCi,
    fixtureSetup,
    fixtureViewedProblem,
    fixtureWorkspaceLog,
} from './fixtureData';
import { fixtureFileContents } from './fixtureFiles';
import { applyFolderSettings } from './fixtureFolderSettings';
import { type FixtureBranchPlace, type FixtureBranchScript, FixtureGitBranches } from './fixtureGitBranches';
import { type FixtureCloneScript, FixtureGitClone } from './fixtureGitClone';
import { FixtureGitHubSetup, fixtureMachine } from './fixtureGitHubSetup';
import { FixtureGitIdentity } from './fixtureGitIdentity';
import { FixtureGitLab } from './fixtureGitLabSetup';
import { FixtureGitPublish } from './fixtureGitPublish';
import { FixtureGitRemote, type FixtureRemotePlace } from './fixtureGitRemote';
import { FixtureGitWrites, type FixtureGitWritesOptions } from './fixtureGitWrites';
import { fail, type Outcome, ok } from './fixtureOutcome';
import { FIXTURE_GEN_PREFIX, FIXTURE_SHOT_PREFIX, fixtureScreenshot } from './fixtureScreenshot';
import { FixtureServers, type FixtureServersOptions } from './fixtureServers';
import { FixtureSshKey } from './fixtureSshKey';
import { FixtureSudo } from './fixtureSudo';
import { FixtureTasks } from './fixtureTasks';
import { type FixtureShellScript, FixtureTerminals } from './fixtureTerminals';
import {
    type CommandInput,
    type FeedStatus,
    type GitCloneProgress,
    type GitHubRepositoryAccessMode,
    type GitStashDiff,
    type PageQuery,
    type PlaceRef,
    type ProjectFileSystem,
    type ProjectSnapshotQuery,
    type ResolvedPath,
    type StreamTarget,
    type Transport,
    TransportError,
} from './transport';

import type {
    AgentInfo,
    AgentIsolationPolicy,
    AgentIsolationSettings,
    AgentModels,
    AgentOverrides,
    ApprovalDecision,
    ArchiveRetention,
    ArchiveRetentionPreview,
    ArchiveRetentionSettings,
    Attachment,
    BrowserSettings,
    BrowserSiteAccess,
    Chat,
    ChatCiRun,
    ChatId,
    ChatImageOutput,
    ChatOutput,
    ChatPullRequestItem,
    ChatPullRequestLink,
    ChatReadState,
    ChatReadUpdate,
    ChatWorkspace,
    ChatWorkspaceRemoval,
    CiRun,
    ClowdyEvent,
    CommandResult,
    DatabaseCompactResult,
    DatabaseInfo,
    DeviceTool,
    DeviceToolId,
    DeviceTools,
    DirectoryListing,
    DocsTree,
    EventData,
    FolderGit,
    FolderId,
    FolderRemovalPreview,
    FolderSetupState,
    FolderWorktrees,
    GitAutoUpdateInterval,
    GitBranchDeleteRequest,
    GitBranchDeleteResult,
    GitBranches,
    GitBranchMergePreview,
    GitBranchMergeRequest,
    GitBranchMergeResult,
    GitBranchPullRequests,
    GitBranchPullRequestView,
    GitChangedFile,
    GitChanges,
    GitChecks,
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
    GitPullRequest,
    GitPullRequestArchiveRequest,
    GitPullRequestCreateTarget,
    GitPullRequestInfo,
    GitPullRequestSummary,
    GitPushRequest,
    GitRemoteAction,
    GitRemoteResult,
    GitSaveStashRequest,
    GitScope,
    GitSmartModeSettings,
    GitSmartModeUpdate,
    GitStatus,
    GitSwitchRequest,
    GitSwitchResult,
    GitSyncProgress,
    GitSyncResult,
    GitSyncTarget,
    GitViewedMark,
    GlobalPermissionPresetId,
    Health,
    McpCatalog,
    McpServerEntry,
    PowerSettings,
    Project,
    ProjectFileMatch,
    ProjectId,
    ProjectInfo,
    ProjectSnapshot,
    ProjectUiOrder,
    ProjectUiOrderInput,
    ProjectWorkspaceInfo,
    QuestionNoteInput,
    QueuedMessage,
    QueuedMessageMode,
    ReleaseChannel,
    ReplyReference,
    RootSnapshot,
    Run,
    RunId,
    ServerInfo,
    ServerList,
    ServerReleaseChannel,
    SkillCatalog,
    SleepMode,
    SshKeyRotation,
    SshKeySetup,
    SshKeyType,
    StreamItem,
    StreamItemBody,
    SudoApprovalAnswer,
    SudoApprovalRequest,
    SyncedComposerDraft,
    SyncedComposerDraftInput,
    SyncedNewChatDraft,
    SyncedNewChatDraftInput,
    Task,
    TaskArchivePage,
    TaskCommentsPage,
    TaskDetail,
    TaskEvent,
    TaskEventField,
    TaskId,
    TerminalCreate,
    TerminalId,
    TerminalInfo,
    ThreadNotice,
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
import type { FixtureGitHubSetupOptions } from './fixtureGitHubSetup';
import type { FixtureGitIdentityScript } from './fixtureGitIdentity';
import type { FixtureGitLabScript } from './fixtureGitLabSetup';
import type { FixtureSshKeyScript } from './fixtureSshKey';
import type { TerminalStream, TerminalStreamHandlers } from './terminalStream';

export interface FixtureTransportOptions {
    /** Starts from other data. Tests use this. */
    data?: FixtureData;
    /** Events nobody asked for (a tool finishing, text streaming in) after the first subscription. */
    timeline?: boolean;
    agentIsolation?: 'available' | 'unavailable';
    /** How a commit and a request for a commit message end (`fixtureGitWrites.ts`): they go through unless a script says otherwise. */
    gitWrites?: FixtureGitWritesOptions;
    /** What the folder's branches and a switch are like (`fixtureGitBranches.ts`): a plain list and a switch that goes through unless a script says otherwise. */
    branches?: readonly FixtureBranchScript[];
    /** How a clone of a repository ends (`fixtureGitClone.ts`): it goes through unless a script says otherwise. */
    clone?: FixtureCloneScript;
    tools?:
        | 'missing'
        | 'running'
        | 'failed'
        | 'done'
        | 'ignored'
        | 'no_installer'
        | 'unsupported'
        | 'partial'
        | 'profile';
    /** How the install of `git` and `gh` and the sign-in to GitHub end (`fixtureGitHubSetup.ts`): they go through unless a script says otherwise. */
    gitHub?: Pick<FixtureGitHubSetupOptions, 'install' | 'signin'>;
    /** What the GitLab machine starts as (`fixtureGitLabSetup.ts`): `glab` installed and signed in on GitLab.com and the fixture's self-managed host unless a script says otherwise. Its install and sign-in end as `gitHub` says. */
    gitLab?: FixtureGitLabScript;
    /** What `~/.ssh` of the machine has (`fixtureSshKey.ts`): nothing yet unless a script says otherwise. */
    sshKey?: FixtureSshKeyScript;
    /** Whom the machine commits as (`fixtureGitIdentity.ts`): git's own setting unless a script says otherwise. */
    author?: FixtureGitIdentityScript;
    /** The preview servers the fixture project lists and what state each starts in (`fixtureServers.ts`): the two examples, stopped, unless a script says otherwise. */
    servers?: FixtureServersOptions;
    /** What the terminals print: an echo that runs nothing unless a script says otherwise. */
    shell?: FixtureShellScript;
    /** What the agent says to a message: `REPLY` unless a script says otherwise. */
    reply?: string;
    /** Takes over the turn that a message starts, and calls `end` when it is over. Answers `false` to leave the turn to `reply`. */
    onTurn?: (turn: FixtureTurn) => boolean;
    /** The number the ids of what is made here count from: a page with several devices gives each its own, so no two chats share an id. */
    firstId?: number;
    /** The sudo questions that wait (`fixtureSudo.ts`): none unless given. `setSudoRequests` changes them later. */
    sudo?: readonly SudoApprovalRequest[];
    /** Advertises durable chat completion generations on `ActivitySnapshot`. */
    chatCompletions?: boolean;
    /** Enables synced per-actor read states in `ActivitySnapshot` and seeds initial per-project read states. */
    readStates?: Record<ProjectId, ChatReadState>;
    /** Enables synced per-actor composer and new-chat drafts in snapshots. */
    draftSync?: boolean;
    /** Seeds initial synced existing-chat / `ask_user` drafts (also enables draft sync). */
    composerDrafts?: readonly SyncedComposerDraft[];
    /** Seeds initial synced new-chat drafts (also enables draft sync). */
    newChatDrafts?: readonly SyncedNewChatDraft[];
    /** Seeds initial per-actor sidebar worktree and root chat order by project ID. */
    uiOrders?: Record<ProjectId, ProjectUiOrder>;
}

/** A turn that has begun: its message is in the stream and nothing is said yet. */
export interface FixtureTurn {
    chat: Chat;
    run: Run;
    /** None when a turn goes on after its worktree was set up again. */
    message?: StreamItemBody;
    /** Ends the turn as the agent's own end does. Does nothing once the turn was stopped or another one began. */
    end: () => void;
}

/** What the fixture keeps of a file: its bytes, and whether a message carries it already. */
interface StoredFile {
    projectId: ProjectId;
    attachment: Attachment;
    blob: Blob;
    sent: boolean;
}

/** Where the fixture's programs are found when a path override is cleared. */
const FIXTURE_PROGRAMS: Record<string, string> = {
    claude: '/Users/dev/.local/bin/claude',
    codex: '/opt/homebrew/bin/codex',
    grok: '/Users/dev/.local/bin/grok',
};

/** The sign-in link each fixture agent prints, and when the scripted sign-in prints it and ends. */
const FIXTURE_SIGN_IN_LINKS: Record<string, string> = {
    claude: 'https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a&response_type=code',
    codex: 'https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_EMoamEEZ73',
    grok: 'https://cursor.com/api/auth/login?surface=grok-build',
};
const SIGN_IN_LINK_MS = 400;
const SIGN_IN_DONE_MS = 4000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** How long a turn the fixture starts lasts, and how long its agent takes to take a steer. */
const TURN_MS = 1400;
const STEER_MS = 800;
/** How long the fixture's agent takes to compact its context, and what the queue shows for a Compact pressed while it works. */
const COMPACT_MS = 1200;
const COMPACT_TEXT = 'Compact the conversation';

const isCompact = (item: QueuedMessage) => item.command === 'compact';

/** The bundle version the fixture daemon says it runs. */
const FIXTURE_DAEMON_VERSION = 'fixtures';

/** The agents whose chats offer Fork and Edit, as the daemon's catalog flags them (`AgentSpec.fork`): Claude Code only. */
const FORKABLE_ENGINES: ReadonlySet<string> = new Set(['claude']);
const REPLY = 'Got it. I will split this into tasks, start the independent ones in parallel, and report back here.';
/** What the fixture's agent says when it is told that threads stopped. */
const NOTICE_REPLY = 'Noted. I will look at what the thread found and carry on.';
/** How much of a thread's last words its parent is told. */
const NOTICE_TEXT_MAX = 600;

/** The words of a notice's outcome, as the queue's summary says them. */
const OUTCOME_SUMMARY: Record<ThreadNotice['outcome'], string> = {
    finished: 'finished',
    failed: 'failed',
    interrupted: 'was interrupted',
    moved: 'moved to root chats',
};

/** The one line a queued notice shows: `Thread "Fix login" finished`, or how many threads stopped. */
/** Give each fixture ref and each merge a distinct, repeatable commit ID. */
function mergeCommitId(ref: string): string {
    let hash = 0;

    for (const character of ref) hash = Math.imul(hash, 31) + character.charCodeAt(0);

    return (hash >>> 0).toString(16).padStart(40, '0');
}

function noticeSummary(threads: readonly ThreadNotice[]): string {
    if (threads.length === 1) return `Thread "${threads[0].title}" ${OUTCOME_SUMMARY[threads[0].outcome]}`;

    return `${threads.length} threads stopped`;
}

/** The stream item a queued message becomes when the agent gets it: a notice has no words of its own, a thread's message keeps its sender. */
function userBody(item: QueuedMessage): StreamItemBody {
    const text = item.from?.kind === 'threadNotice' ? '' : item.text;

    return {
        kind: 'user',
        text,
        ...(item.reply && { reply: item.reply }),
        ...(item.attachments && { attachments: item.attachments }),
        ...(item.annotations && { annotations: item.annotations }),
        ...(item.quotes && { quotes: item.quotes }),
        ...(item.from && { from: item.from }),
    };
}

/** Puts a message at the end of its own kind (or at `index` in it), the steers before the next turns, as the daemon does. */
function placeQueued(queue: readonly QueuedMessage[], item: QueuedMessage, index?: number): QueuedMessage[] {
    const others = queue.filter(entry => entry.id !== item.id);
    const steers = others.filter(entry => entry.mode === 'steer');
    const turns = others.filter(entry => entry.mode !== 'steer');
    const part = item.mode === 'steer' ? steers : turns;

    part.splice(Math.min(index ?? part.length, part.length), 0, item);

    return [...steers, ...turns];
}

/** The place of an edited message among its own kind: after the last of the messages it stood after, as the daemon finds it. */
function indexAfter(queue: readonly QueuedMessage[], mode: QueuedMessageMode, after: readonly string[]): number {
    return queue.filter(entry => entry.mode === mode).findLastIndex(entry => after.includes(entry.id)) + 1;
}

/** The overrides of an agent without the parts that are not set, or none at all when nothing is left. */
function withoutEmpty(overrides: AgentOverrides): AgentOverrides | undefined {
    const { path, env } = overrides;

    return path === undefined && env === undefined
        ? undefined
        : { ...(path !== undefined && { path }), ...(env !== undefined && { env }) };
}

/** The title of a fork: `foo` becomes `(1) foo` and `(1) foo` becomes `(2) foo`, as the daemon numbers it; a chat with no title of its own keeps none. */
function forkTitle(title: string): string {
    const text = title.trim();

    if (!text || text === 'New chat') return 'New chat';

    const numbered = /^\((\d{1,6})\) (\S.*)$/s.exec(text);

    return numbered ? `(${Number(numbered[1]) + 1}) ${numbered[2]}` : `(1) ${text}`;
}

/** What a field becomes when a command may name it: the value it names, nothing for `null`, and `kept` when the command leaves it out. */
const named = <T>(change: T | null | undefined, kept: T | undefined): T | undefined =>
    change === undefined ? kept : (change ?? undefined);

/**
 * A daemon in memory: scripted data in the shape of the protocol, and commands that change it and announce the
 * change as events, so the UI is interactive without a daemon. Not a model of the real daemon's rules, except for the
 * tasks, their tree, their archive and their comments, which follow the daemon's (`fixtureTasks.ts`).
 */
function fixtureFolderArchiveKey(projectId: string, removed: ReadonlySet<string>, chats: readonly Chat[]) {
    return JSON.stringify([projectId, [...removed].sort(), chats.map(chat => chat.id).sort()]);
}

/** CI whose failed jobs wait to run again. */
function restartedFixtureCi<T extends CiRun>({ finishedAt: _, canRerun: __, ...run }: T): T {
    const jobs = run.jobs.map(job =>
        job.state === 'failed' ? { id: job.id, name: job.name, state: 'waiting' as const, steps: [] } : job
    );

    return { ...run, state: 'running', startedAt: Date.now(), jobs } as unknown as T;
}

export class FixtureTransport implements Transport {
    isLocal = true;
    /** Nothing until the fixture page or a test says it: without it the app goes by where the transport is used, and one fixture stands for any device. */
    capabilities?: TransportCapabilities;
    readonly hasLocalTasks = true;
    readonly #data: FixtureData;
    readonly #folderRemovalTokens = new Map<string, { key: string; token: string }>();
    #systemSkillsEnabled = true;
    #delegation: NonNullable<RootSnapshot['delegation']> = {};
    #memory: NonNullable<RootSnapshot['memory']> = { enabled: true, personalBackendId: null };
    #workflowMaxConcurrentAgents = 8;
    #runConcurrency = { ...DEFAULT_RUN_CONCURRENCY, maxProcesses: 24 };
    #threadLimits: NonNullable<RootSnapshot['threadLimits']> = {
        maxThreadDepth: 3,
        maxActiveThreads: 30,
        maxThreads: 300,
    };
    readonly #timeline: boolean;
    readonly #startedAt = Date.now();
    readonly #log: ClowdyEvent[] = [];
    readonly #subscribers = new Set<(event: ClowdyEvent) => void>();
    #cursor = 1000;
    #idCounter: number;
    #timelineStarted = false;
    readonly #files = new Map<string, StoredFile>();
    readonly #annotationPins = new Map<string, 'active' | 'released'>();
    readonly #annotationPinImages = new Map<string, string>();
    readonly #annotationUploads = new Map<string, Promise<Attachment>>();
    readonly #annotationImageDraft = new Map<string, string>();
    readonly #discardedAnnotationDrafts = new Set<string>();
    /** The file system of each folder, made when the file manager first asks and kept, so what the person edits stays for the session. */
    readonly #fileSystems = new Map<string, MemoryFileSystem>();
    /** The turn each run is on, so the end of an older turn does not end a newer one. */
    readonly #turns = new Map<RunId, number>();
    /** The ref each worktree that is not made yet starts from, by the workspace's id: what the step that makes it logs. */
    readonly #bases = new Map<string, string>();
    /** The files marked as viewed, by place and scope: the revision each had when it was marked, by path. Lost with the page, as the rest of the fixture's changes are. */
    readonly #viewed = new Map<string, Map<string, string>>();
    /** The worktrees `workspace.open` answered that no chat works in (yet), by the workspace's id: the places read them as they read a chat's. */
    readonly #opened = new Map<string, { projectId: ProjectId; workspace: ChatWorkspace }>();
    /** How many times an edit rewrote each run's stream: an item written after one gets an id of its own, as the daemon's items do, though it takes the freed number. */
    readonly #rewrites = new Map<RunId, number>();
    /** The daemon's rules for tasks, their archive and their comments. */
    readonly #tasks: FixtureTasks;
    /** The shells, which run nothing: see `fixtureTerminals.ts`. */
    readonly #terminals: FixtureTerminals;
    /** The preview servers of the fixture project, whose terminals are among the shells: see `fixtureServers.ts`. */
    readonly #servers: FixtureServers;
    /** What the commits made here took out of each place's uncommitted files. */
    readonly #gitWrites: FixtureGitWrites;
    /** Where each place's branch stands against its upstream, which a fetch, a pull, a push and a commit move. */
    readonly #gitRemote: FixtureGitRemote;
    /** The account `gh` is signed in to, and what publishing a repository to GitHub does (`fixtureGitPublish.ts`). */
    readonly #gitPublish: FixtureGitPublish;
    readonly #gitHub: FixtureGitHubSetup;
    /** The GitLab CLI, its hosts and logins, and what publishing a project to GitLab does (`fixtureGitLabSetup.ts`). */
    readonly #gitLab: FixtureGitLab;
    readonly #toolMaintenance = new Map<DeviceToolId, NonNullable<DeviceTool['maintenance']>>();
    readonly #toolsScript: FixtureTransportOptions['tools'];
    readonly #toolInstallScript: FixtureGitHubSetupOptions['install'];
    readonly #ignoredTools = new Set<DeviceToolId>();
    readonly #installedFixtureTools = new Set<DeviceToolId>(['node', 'ripgrep', 'jq', 'git', 'gh', 'glab']);
    readonly #sshKey: FixtureSshKey;
    readonly #sudo: FixtureSudo;
    readonly #gitIdentity: FixtureGitIdentity;
    readonly #branches: FixtureGitBranches;
    readonly #hiddenStashPaths = new Map<string, ReadonlySet<string>>();
    /** Where a clone goes and how it ends, over a few folders of a fake disk. */
    readonly #gitClone: FixtureGitClone;
    readonly #branchMerges = new Map<string, { sourceCommit: string; commit: string }>();
    readonly #mergeConflicts = new Map<string, Extract<GitBranchMergeResult, { state: 'conflicts' }>>();
    readonly #archivedPullRequests = new Map<string, boolean>();
    readonly #chatPullRequests = new Map<ChatId, ChatPullRequestLink[]>();
    #chatOutputs: ChatOutput[];
    #chatImageOutputs: ChatImageOutput[];
    #ciRuns: ChatCiRun[] = fixtureCiRuns(Date.now());
    readonly #ciDismissTokens = new WeakMap<ChatCiRun, string>();
    /** The CI of the pull requests that a row has shown, by address. */
    readonly #pullRequestCi = new Map<string, { ci: CiRun; checks: GitChecks }>();
    readonly #reply: string;
    readonly #onTurn: FixtureTransportOptions['onTurn'];
    readonly #providerSignInScript: FixtureGitHubSetupOptions['signin'];
    readonly #chatCompletions: boolean;
    readonly #readSyncEnabled: boolean;
    readonly #readStates = new Map<ProjectId, ChatReadState>();
    readonly #draftSyncEnabled: boolean;
    readonly #composerDrafts = new Map<string, SyncedComposerDraft>();
    readonly #newChatDrafts = new Map<string, SyncedNewChatDraft>();
    readonly #uiOrders = new Map<ProjectId, ProjectUiOrder>();
    readonly #worktreeNames = new Map<ProjectId, WorktreeNamesDocument>();

    constructor({
        data = createFixtureData(),
        timeline = false,
        agentIsolation,
        gitWrites,
        branches,
        clone,
        gitHub,
        tools,
        gitLab,
        sshKey,
        author,
        servers,
        shell,
        reply = REPLY,
        onTurn,
        firstId = 100,
        sudo = [],
        chatCompletions = false,
        readStates,
        draftSync,
        composerDrafts,
        newChatDrafts,
        uiOrders,
    }: FixtureTransportOptions = {}) {
        this.#data = data;
        if (agentIsolation) {
            this.#agentIsolation = {
                policy: structuredClone(DEFAULT_AGENT_ISOLATION_POLICY),
                support:
                    agentIsolation === 'available'
                        ? { available: true }
                        : {
                              available: false,
                              reason: 'Install Bubblewrap on this device',
                              reasonCode: 'bubblewrap-missing',
                          },
            };
        }
        this.#toolsScript = tools;
        this.#sudo = new FixtureSudo(sudo, () =>
            this.#data.projects.forEach(project => this.#emit(project.id, { type: 'sudo.requests.changed' }))
        );
        this.#toolInstallScript = gitHub?.install;
        if (tools === 'missing') this.#installedFixtureTools.delete('node');
        if (tools === 'done' || tools === 'profile') this.#installedFixtureTools.add('bun');
        if (tools === 'ignored') this.#ignoredTools.add('bun');
        if (tools === 'profile')
            this.#toolMaintenance.set('bun', {
                state: 'done',
                action: 'install',
                message:
                    'Installed Bun 1.5.0\nCould not update ~/.zshrc\nAdd ~/.local/bin to PATH in your shell profile',
            });
        if (tools === 'running' || tools === 'failed' || tools === 'done') {
            this.#toolMaintenance.set('bun', {
                state: tools === 'running' ? 'running' : tools,
                action: 'install',
                message:
                    tools === 'failed'
                        ? 'Could not download Bun: connection interrupted'
                        : tools === 'done'
                          ? 'Installed Bun 1.5.0'
                          : 'Downloading Bun',
                log: 'Downloading the official Bun archive\nVerifying SHA-256 checksum',
            });
        }
        this.#providerSignInScript = gitHub?.signin;
        this.#timeline = timeline;
        this.#terminals = new FixtureTerminals(shell);
        this.#reply = reply;
        this.#onTurn = onTurn;
        this.#idCounter = firstId;
        this.#chatCompletions = chatCompletions;
        this.#readSyncEnabled = readStates !== undefined;
        this.#draftSyncEnabled = Boolean(draftSync || composerDrafts !== undefined || newChatDrafts !== undefined);
        if (readStates) {
            for (const [projectId, state] of Object.entries(readStates)) {
                this.#readStates.set(projectId, structuredClone(state));
            }
        }
        if (composerDrafts) {
            for (const draft of composerDrafts) {
                this.#composerDrafts.set(`${draft.projectId}\0${draft.key}`, structuredClone(draft));
            }
        }
        if (newChatDrafts) {
            for (const draft of newChatDrafts) {
                this.#newChatDrafts.set(`${draft.projectId}\0${draft.id}`, structuredClone(draft));
            }
        }
        if (uiOrders) {
            for (const [projectId, order] of Object.entries(uiOrders)) {
                this.#uiOrders.set(projectId, structuredClone(order));
            }
        }
        this.#servers = new FixtureServers(
            {
                openTerminal: (projectId, place, terminal) => {
                    const project = this.#project(projectId);
                    const workspace =
                        place.workspaceId === undefined
                            ? undefined
                            : this.#workspaceOf(project, place.workspaceId, place.folderId);

                    return this.#terminals.create(
                        project,
                        { projectId, ...place, cols: 120, rows: 30 },
                        workspace,
                        terminal
                    ).id;
                },
                closeTerminal: id => this.#terminals.close(id),
            },
            servers
        );
        this.#gitWrites = new FixtureGitWrites(gitWrites);
        this.#gitRemote = new FixtureGitRemote(gitWrites?.remote);
        const machine = fixtureMachine(gitWrites?.github);

        this.#gitPublish = new FixtureGitPublish(gitWrites, machine);
        this.#gitHub = new FixtureGitHubSetup(machine, { github: gitWrites?.github, ...gitHub }, () =>
            this.#data.projects.forEach(project => this.#emit(project.id, { type: 'github.changed' }))
        );
        this.#gitLab = new FixtureGitLab({ gitlab: gitLab, ...gitHub, publish: gitWrites?.publish }, () =>
            this.#data.projects.forEach(project => this.#emit(project.id, { type: 'gitlab.changed' }))
        );
        this.#sshKey = new FixtureSshKey(sshKey);
        this.#gitIdentity = new FixtureGitIdentity(author);
        this.#branches = new FixtureGitBranches(branches);
        this.#gitClone = new FixtureGitClone(clone);

        // `&branches=idle`: no run is working, so nothing but the tree stands in the way of a switch.
        if (this.#branches.idle) {
            for (const run of data.runs) {
                if (isTerminalRunStatus(run.status)) continue;

                run.status = 'succeeded';
                run.finishedAt = Date.now();
            }
        }

        this.#chatOutputs = [...fixtureChatOutputs(), ...structuredClone(data.chatOutputs ?? [])];
        this.#chatImageOutputs = structuredClone(data.chatImageOutputs ?? []);

        this.#tasks = new FixtureTasks(data, {
            emit: (projectId, event) => this.#emit(projectId, event),
            id: prefix => this.#id(prefix),
        });

        for (const { projectId, attachment, content } of data.attachments) {
            this.#files.set(attachment.id, {
                projectId,
                attachment,
                blob: new Blob([content], { type: attachment.mediaType }),
                sent: true,
            });
        }
    }

    #worktreeStart: import('@clowdy/protocol').WorktreeStart = 'checkout';
    #autopilotProfiles: Partial<import('@clowdy/protocol').AutopilotLevelProfiles> = {};

    #effectiveAutopilotProfiles(projectId: string) {
        const project = this.#data.projects.find(candidate => candidate.id === projectId);
        return resolveSpaceAutopilotProfiles(this.#autopilotProfiles, project?.settings.autopilotProfiles);
    }

    async getRootSnapshot(): Promise<RootSnapshot> {
        const byId = new Map(this.#data.chats.map(chat => [chat.id, chat]));
        const visible = new Set(this.#data.chats.filter(chat => chat.archivedAt === undefined).map(chat => chat.id));
        for (const id of visible) {
            const parent = byId.get(id)?.parentChatId;
            if (parent && byId.has(parent)) visible.add(parent);
        }
        const activityChats = this.#data.chats.filter(chat => visible.has(chat.id));
        const activityRuns = this.#data.runs.filter(
            run =>
                run.archivedAt === undefined &&
                (this.#data.chats.some(chat => chat.archivedAt === undefined && chat.orchestratorRunId === run.id) ||
                    (run.parentRunId !== undefined &&
                        ['running', 'waiting_background', 'waiting_user', 'queued', 'blocked'].includes(run.status)))
        );
        const readStates =
            this.#readSyncEnabled || this.#readStates.size > 0 ? Object.fromEntries(this.#readStates) : undefined;
        const keepWorkPlanIds = activeWorkPlanRunIds(activityChats, activityRuns, readStates);
        return structuredClone({
            cursor: this.#cursor,
            projects: this.#listed(),
            activity: {
                ...(this.#chatCompletions && { chatCompletions: true }),
                failureReads: true,
                chats: activityChats.map(
                    ({
                        id,
                        projectId,
                        title,
                        engine,
                        orchestratorRunId,
                        parentChatId,
                        sideChat,
                        archivedAt,
                        completion,
                        intermediateReply,
                        workPending,
                    }) => ({
                        id,
                        projectId,
                        title,
                        engine,
                        orchestratorRunId,
                        parentChatId,
                        sideChat,
                        archivedAt,
                        ...(completion && { completion }),
                        ...(intermediateReply && { intermediateReply }),
                        ...(workPending && { workPending }),
                    })
                ),
                runs: activityRuns.map(
                    ({
                        id,
                        projectId,
                        rootRunId,
                        parentRunId,
                        chatId,
                        name,
                        summary,
                        engine,
                        status,
                        awaitingUser,
                        autoAnswer,
                        finishedAt,
                        workPlan,
                    }) => ({
                        id,
                        projectId,
                        rootRunId,
                        parentRunId,
                        chatId,
                        name,
                        summary,
                        engine,
                        status,
                        awaitingUser,
                        autoAnswer,
                        finishedAt,
                        ...(keepWorkPlanIds.has(id) && workPlan && { workPlan }),
                    })
                ),
                ...((this.#readSyncEnabled || this.#readStates.size > 0) && {
                    readStates: Object.fromEntries(this.#readStates),
                }),
                ...((this.#draftSyncEnabled || this.#composerDrafts.size > 0 || this.#newChatDrafts.size > 0) && {
                    drafts: [...this.#composerDrafts.values()]
                        .filter(draft => {
                            const chat = byId.get(draft.chatId);
                            return (
                                chat &&
                                chat.archivedAt === undefined &&
                                (syncedComposerDocHasContent(draft.doc) ||
                                    draft.files.length > 0 ||
                                    draft.reply !== undefined)
                            );
                        })
                        .map(({ projectId, chatId, key, updatedAt }) => ({ projectId, chatId, key, updatedAt })),
                    newDrafts: [...this.#newChatDrafts.values()].map(draft => {
                        const firstLine = syncedComposerDocText(draft.doc)
                            .split('\n')
                            .map(line => line.trim())
                            .find(Boolean);
                        const title = !firstLine
                            ? ''
                            : firstLine.length > 60
                              ? `${firstLine.slice(0, 59)}…`
                              : firstLine;
                        return {
                            id: draft.id,
                            projectId: draft.projectId,
                            title,
                            hasContent:
                                syncedComposerDocHasContent(draft.doc) ||
                                draft.files.length > 0 ||
                                draft.attachments.length > 0 ||
                                draft.reply !== undefined,
                            updatedAt: draft.updatedAt,
                        };
                    }),
                }),
            },
            home: '/Users/dev',
            worktreeStart: this.#worktreeStart,
            autopilotProfiles: this.#autopilotProfiles,
            delegation: this.#delegation,
            memory: this.#memory,
            threadLimits: this.#threadLimits,
            runConcurrency: this.#runConcurrency,
            workflowMaxConcurrentAgents: this.#workflowMaxConcurrentAgents,
        });
    }

    async updateChatReadState(projectId: ProjectId, update: ChatReadUpdate): Promise<ChatReadState> {
        this.#project(projectId);
        if (update.seedSince === undefined && update.since === undefined && update.seen === undefined) {
            throw new TransportError('At least one of seedSince, since, or seen is required', 400);
        }

        const validatedSeen: Array<[string, string]> = [];
        for (const [targetKey, generationId] of Object.entries(update.seen ?? {})) {
            const chatId = chatIdFromReadTargetKey(targetKey);
            if (!chatId) throw new TransportError(`Invalid chat read target key: ${targetKey}`, 400);
            const chat = this.#data.chats.find(
                candidate => candidate.id === chatId && candidate.projectId === projectId
            );
            if (!chat) throw new TransportError(`No such chat: ${chatId}`, 404);
            validatedSeen.push([targetKey, generationId]);
        }

        const current = this.#readStates.get(projectId);
        const next: ChatReadState = {
            ...(current?.since !== undefined && { since: current.since }),
            seen: { ...(current?.seen ?? {}) },
        };
        let changed = false;

        if (update.seedSince !== undefined && next.since === undefined) {
            next.since = update.seedSince;
            changed = true;
        }
        if (update.since !== undefined) {
            next.since = update.since;
            changed = true;
        }
        if (validatedSeen.length > 0) {
            for (const [targetKey, generationId] of validatedSeen) {
                next.seen[targetKey] = generationId;
            }
            changed = true;
        }

        if (changed) {
            this.#readStates.set(projectId, next);
            this.#emit(projectId, { type: 'chatRead.upserted', readState: structuredClone(next) });
        }

        return structuredClone(next);
    }

    async upsertComposerDraft(
        projectId: ProjectId,
        draftKey: string,
        body: SyncedComposerDraftInput
    ): Promise<SyncedComposerDraft> {
        this.#project(projectId);
        if (!isValidComposerDraftKey(draftKey, body.chatId)) {
            throw new TransportError('Invalid composer draft key', 400);
        }
        const chat = this.#data.chats.find(
            candidate => candidate.id === body.chatId && candidate.projectId === projectId
        );
        if (!chat) throw new TransportError(`No such chat: ${body.chatId}`, 404);

        const mapKey = `${projectId}\0${draftKey}`;
        const existing = this.#composerDrafts.get(mapKey);
        const draft: SyncedComposerDraft = {
            key: draftKey,
            projectId,
            chatId: body.chatId,
            doc: structuredClone(body.doc),
            files: structuredClone(body.files),
            ...(body.reply !== undefined && { reply: structuredClone(body.reply) }),
            revision: (existing?.revision ?? 0) + 1,
            updatedAt: Date.now(),
        };
        this.#composerDrafts.set(mapKey, draft);
        this.#emit(projectId, { type: 'composerDraft.upserted', draft: structuredClone(draft) });
        return structuredClone(draft);
    }

    async deleteComposerDraft(projectId: ProjectId, draftKey: string): Promise<void> {
        this.#project(projectId);
        const chatId = chatIdFromComposerDraftKey(draftKey);
        if (!chatId) throw new TransportError('Invalid composer draft key', 400);
        const chat = this.#data.chats.find(candidate => candidate.id === chatId && candidate.projectId === projectId);
        if (!chat) throw new TransportError(`No such chat: ${chatId}`, 404);

        const mapKey = `${projectId}\0${draftKey}`;
        if (this.#composerDrafts.delete(mapKey)) {
            this.#emit(projectId, { type: 'composerDraft.deleted', chatId, key: draftKey });
        }
    }

    async upsertNewChatDraft(
        projectId: ProjectId,
        draftId: string,
        body: SyncedNewChatDraftInput
    ): Promise<SyncedNewChatDraft> {
        this.#project(projectId);
        if (!/^[A-Za-z0-9_-]{1,200}$/.test(draftId)) {
            throw new TransportError('Invalid new-chat draft id', 400);
        }
        const annotationKey = newChatAnnotationDraftKey(projectId, draftId);
        if (this.#annotationBindings.has(JSON.stringify([projectId, annotationKey]))) {
            throw new TransportError('This draft already belongs to a chat', 409);
        }
        if (this.#discardedAnnotationDrafts.has(`${projectId}\0${annotationKey}`)) {
            throw new TransportError('This draft was discarded', 409);
        }

        const mapKey = `${projectId}\0${draftId}`;
        const existing = this.#newChatDrafts.get(mapKey);
        const draft: SyncedNewChatDraft = {
            id: draftId,
            projectId,
            folderId: body.folderId,
            workspace: structuredClone(body.workspace),
            doc: structuredClone(body.doc),
            files: structuredClone(body.files),
            attachments: structuredClone(body.attachments),
            ...(body.reply !== undefined && { reply: structuredClone(body.reply) }),
            ...(body.engine !== undefined && { engine: body.engine }),
            ...(body.model !== undefined && { model: body.model }),
            ...(body.effort !== undefined && { effort: body.effort }),
            ...(body.fast !== undefined && { fast: body.fast }),
            ...(body.taskId !== undefined && { taskId: body.taskId }),
            revision: (existing?.revision ?? 0) + 1,
            updatedAt: Date.now(),
        };
        this.#newChatDrafts.set(mapKey, draft);
        this.#emit(projectId, { type: 'newChatDraft.upserted', draft: structuredClone(draft) });
        return structuredClone(draft);
    }

    async deleteNewChatDraft(projectId: ProjectId, draftId: string): Promise<void> {
        this.#project(projectId);
        if (!/^[A-Za-z0-9_-]{1,200}$/.test(draftId)) {
            throw new TransportError('Invalid new-chat draft id', 400);
        }

        const mapKey = `${projectId}\0${draftId}`;
        if (this.#newChatDrafts.delete(mapKey)) {
            this.#emit(projectId, { type: 'newChatDraft.deleted', draftId });
        }
    }

    async saveProjectUiOrder(projectId: ProjectId, order: ProjectUiOrderInput): Promise<ProjectUiOrder> {
        this.#project(projectId);
        const parsed = projectUiOrderInputSchema.safeParse(order);
        if (!parsed.success) {
            throw new TransportError('Invalid UI order', 400);
        }

        const existing = this.#uiOrders.get(projectId);
        const saved: ProjectUiOrder = {
            ...structuredClone(parsed.data),
            revision: (existing?.revision ?? 0) + 1,
            updatedAt: Date.now(),
        };
        this.#uiOrders.set(projectId, saved);
        this.#emit(projectId, { type: 'projectOrder.upserted', uiOrder: structuredClone(saved) });
        return structuredClone(saved);
    }

    async saveProjectWorktreeNames(projectId: ProjectId, update: WorktreeNamesUpdate): Promise<WorktreeNamesDocument> {
        this.#project(projectId);
        const parsed = worktreeNamesUpdateSchema.safeParse(update);
        if (!parsed.success) throw new TransportError('Invalid worktree names', 400);

        const current = this.#worktreeNames.get(projectId) ?? { names: [], revision: 0 };
        const names = applyWorktreeNames(current.names, parsed.data, current.revision + 1);
        if (names.length === current.names.length && names.every((name, index) => name === current.names[index]))
            return structuredClone(current);

        const saved = { names, revision: current.revision + 1 };
        this.#worktreeNames.set(projectId, saved);
        this.#emit(projectId, { type: 'worktreeNames.upserted', worktreeNames: structuredClone(saved) });
        return structuredClone(saved);
    }

    async getFolderRemovalPreview(projectId: ProjectId, folderId: FolderId): Promise<FolderRemovalPreview> {
        const project = this.#data.projects.find(candidate => candidate.id === projectId);
        if (!project?.folders.some(folder => folder.id === folderId)) throw new TransportError('No such folder');
        const chats = this.#data.chats.filter(chat => chat.projectId === projectId);
        const removed = new Set([folderId]);
        const affected = chatsForRemovedFolders(chats, mainFolder(project).id, removed);
        const key = fixtureFolderArchiveKey(project.id, removed, affected);
        const archiveToken = this.#id('archive');
        this.#folderRemovalTokens.set(folderId, { key, token: archiveToken });
        return { chatCount: affected.length, archiveToken, archiveRetention: this.#archiveRetention };
    }

    async getProjectsInfo(projectId?: ProjectId): Promise<ProjectInfo[]> {
        const { chats, tasks, git } = this.#data;

        return structuredClone(
            this.#listed()
                .filter(project => projectId === undefined || project.id === projectId)
                .map(project => {
                    // The worktrees the project's chats work in, and those `workspace.open` answered that no chat works in (yet), as the daemon reads them: whether each is made, and the branch it
                    // has now.
                    const workspaces = new Map<string, ProjectWorkspaceInfo>();
                    const rows = [
                        ...chats
                            .filter(chat => chat.projectId === project.id)
                            .flatMap(chat => (chat.workspace ? [chat.workspace] : [])),
                        ...[...this.#opened.values()]
                            .filter(entry => entry.projectId === project.id)
                            .map(entry => entry.workspace),
                    ];

                    for (const workspace of rows) {
                        workspaces.set(workspace.id, {
                            workspaceId: workspace.id,
                            exists: workspace.ready,
                            ...(workspace.ready && workspace.branch !== undefined && { branch: workspace.branch }),
                        });
                    }

                    return {
                        projectId: project.id,
                        folders: project.folders.map(folder => ({
                            folderId: folder.id,
                            exists: true,
                            ...git[folder.path],
                            ...(this.#folderSetups.has(folder.path) && { setup: this.#folderSetups.get(folder.path) }),
                            chats: chats.filter(chat => chat.projectId === project.id && chat.folderId === folder.id)
                                .length,
                        })),
                        chats: chats.filter(chat => chat.projectId === project.id).length,
                        tasks: tasks.filter(task => task.projectId === project.id).length,
                        activeRuns: this.#activeRuns(project.id),
                        ...(workspaces.size > 0 && { workspaces: [...workspaces.values()] }),
                    };
                })
        );
    }

    async getFolderGit(projectId: ProjectId, folderId: FolderId): Promise<FolderGit> {
        const folder = this.#project(projectId).folders.find(candidate => candidate.id === folderId);

        if (!folder) throw new TransportError(`No such folder: ${folderId}`, 404);

        return structuredClone(
            fixtureFolderGit(
                folder.path,
                this.#data.git[folder.path],
                folder.settings?.baseBranch,
                this.#data.worktreeEdits?.[folder.path]
            )
        );
    }

    async getProjectWorktrees(
        projectId: ProjectId,
        options: { fresh?: boolean; folderId?: FolderId; path?: string; workspaceId?: string } = {}
    ): Promise<FolderWorktrees[]> {
        const groups = structuredClone(fixtureProjectWorktrees(this.#project(projectId), this.#data));
        if (options.folderId === undefined || options.path === undefined) return groups;
        return groups
            .filter(group => group.folderId === options.folderId)
            .map(group => ({
                ...group,
                worktrees: group.worktrees.filter(
                    row =>
                        row.path === options.path ||
                        (options.workspaceId !== undefined && row.workspaceId === options.workspaceId)
                ),
            }));
    }

    async getGitHead(projectId: ProjectId, place: PlaceRef): Promise<{ branch?: string; detached?: boolean }> {
        const { head, workspace } = this.#gitPlace(projectId, place);
        const git = fixtureGitStatus(head, workspace, this.#gitWrites.settledOf(place.workspaceId ?? ''));
        if (!git.isRepository) return {};
        return git.head.kind === 'detached'
            ? { branch: git.head.commit.slice(0, 7), detached: true }
            : { branch: git.head.name };
    }

    async getGitStatus(projectId: ProjectId, place: PlaceRef): Promise<GitStatus> {
        const { folder, head, workspace } = this.#gitPlace(projectId, place);

        const remotePlace = this.#remotePlace(head, workspace, place);
        const upstream = this.#gitRemote.upstreamOf(remotePlace);
        const { lastFetchedAt, hasOrigin, head: script } = this.#gitRemote;

        const status = fixtureGitStatus(head, workspace, this.#gitWrites.settledOf(place.workspaceId ?? ''), {
            ...(upstream && { upstream }),
            ...(lastFetchedAt !== undefined && { lastFetchedAt }),
            ...(!hasOrigin && { origin: false }),
            ...(script && { head: script }),
        });

        const chosen = workspace ? workspace.comparisonBase : folder.settings?.baseBranch;
        if (chosen && status.isRepository && status.base.state === 'ready') status.base.name = chosen;
        if (status.isRepository && status.head.kind === 'branch') {
            const updated = this.#gitRemote.updatedHeadOf(remotePlace);
            if (updated) {
                status.head.commit = updated.commit;
                if (status.base.state === 'ready') status.base.behind = 0;
            }
            const key = `${projectId}/${place.folderId}/${status.head.name}`;
            const merged = this.#branchMerges.get(key);
            const pending = this.#mergeConflicts.get(key);

            if (merged) status.head.commit = merged.commit;
            if (pending) {
                if (pending.operation === 'rebase') status.rebasing = true;
                else status.merging = { conflicts: pending.conflicts };
                status.entries = [
                    { path: 'notes.md', staged: 'added' },
                    { path: 'src/booking/price.ts', staged: 'modified' },
                    { path: 'src/limits.ts', unstaged: 'conflicted' },
                ];
            }
        }

        if (!workspace) {
            if (
                status.isRepository &&
                status.head.kind === 'branch' &&
                status.base.state === 'ready' &&
                status.base.ahead === 0 &&
                status.base.behind === 0 &&
                status.base.name.replace(/^origin\//, '') === status.head.name
            )
                status.atDefaultBase = true;
            const result = this.#branches.dirtied(status);
            if (result.isRepository) {
                const hidden = this.#hiddenStashPaths.get(this.#stashPlaceKey(projectId, place));
                if (hidden) result.entries = result.entries.filter(entry => !hidden.has(entry.path));
            }
            return structuredClone(result);
        }

        if (status.isRepository && status.head.kind === 'branch' && head && !head.detached) {
            const checkout = this.#branches.list(this.#branchPlace(projectId, folder, head, undefined));
            const target = checkout.local.find(branch => branch.current)?.name;
            if (target && target !== status.head.name) {
                const sourceKey = `${projectId}/${folder.id}/${status.head.name}`;
                const targetKey = `${projectId}/${folder.id}/${target}`;
                const sourceCommit =
                    this.#branchMerges.get(sourceKey)?.commit ??
                    this.#gitRemote.updatedHeadOf(remotePlace)?.commit ??
                    mergeCommitId(`refs/heads/${sourceKey}`);
                const merged = this.#branchMerges.get(targetKey);
                status.mainWorktree = {
                    branch: target,
                    ahead: merged?.sourceCommit === sourceCommit ? 0 : FIXTURE_GIT_COMMITS.length,
                };
            }
        }

        if (status.isRepository) {
            const hidden = this.#hiddenStashPaths.get(this.#stashPlaceKey(projectId, place));
            if (hidden) status.entries = status.entries.filter(entry => !hidden.has(entry.path));
        }

        if (this.#branches.merged && status.isRepository && status.base.state === 'ready')
            status.base = { ...status.base, ahead: 0, commits: [] };

        return structuredClone(status);
    }

    /** The place as the fixture's remote keeps it: a checkout is level with its upstream, a worktree's branch is not published until a push says so. */
    #remotePlace(
        head: { branch?: string; detached?: true } | undefined,
        workspace: Pick<ChatWorkspace, 'branch'> | undefined,
        place: PlaceRef
    ): FixtureRemotePlace {
        const branch =
            head?.detached || this.#gitRemote.head === 'detached'
                ? undefined
                : workspace
                  ? (workspace.branch ?? 'clowdy/ab12cd34')
                  : head?.branch;

        return { key: `${place.folderId}/${place.workspaceId ?? ''}`, branch, worktree: workspace !== undefined };
    }

    /** Runs a fetch, a pull or a push in a place, judged as the daemon judges it: a folder that is no repository is `400`. */
    async #remote(action: GitRemoteAction, projectId: ProjectId, place: PlaceRef): Promise<GitRemoteResult> {
        const { head, workspace } = this.#gitPlace(projectId, place);

        if (!head?.branch) throw new TransportError('The folder is not the root of a git repository', 400);

        return structuredClone(await this.#gitRemote.run(action, this.#remotePlace(head, workspace, place)));
    }

    fetchGit(projectId: ProjectId, place: PlaceRef): Promise<GitRemoteResult> {
        return this.#remote('fetch', projectId, place);
    }

    async syncGit(
        projectId: ProjectId,
        place: PlaceRef,
        target: GitSyncTarget,
        onProgress?: (progress: GitSyncProgress) => void
    ): Promise<GitSyncResult> {
        const { folder, head, workspace } = this.#gitPlace(projectId, place);
        let remotePlace = this.#remotePlace(head, workspace, place);
        const { branch, commit } = target;

        if (target.destination && branch !== remotePlace.branch) {
            const listing = this.#branches.list(this.#branchPlace(projectId, folder, head, workspace));
            const holder = listing.local.find(local => local.name === branch)?.heldBy;
            if (!holder) throw new TransportError(`Check out ${branch} before syncing it`, 409);

            remotePlace = {
                branch,
                key:
                    holder.workspaceId !== undefined || holder.main
                        ? `${folder.id}/${holder.workspaceId ?? ''}`
                        : `${projectId}/${folder.id}/${branch}`,
                worktree: holder.workspaceId !== undefined,
            };
        }

        if (remotePlace.branch !== branch || this.#gitRemote.head !== undefined)
            throw new TransportError(`Switch to ${branch} to sync it`, 409);

        return this.#gitRemote.sync(remotePlace, branch, commit ?? 'a'.repeat(40), onProgress);
    }

    async getGitCloneTarget(
        url: string,
        folder?: string,
        signal?: AbortSignal,
        space?: GitCloneSpace
    ): Promise<GitCloneTarget> {
        signal?.throwIfAborted();

        return structuredClone(this.#gitClone.target(url, folder, space));
    }

    async listDirectories(path?: string, signal?: AbortSignal): Promise<DirectoryListing> {
        signal?.throwIfAborted();
        const home = '/Users/dev';
        const target = !path || path === '~' ? home : path.startsWith('~/') ? `${home}/${path.slice(2)}` : path;
        const normalized = target.replace(/\/+$/, '') || '/';
        const parent = normalized === '/' ? null : normalized.slice(0, normalized.lastIndexOf('/')) || '/';
        const knownDirs: Record<string, string[]> = {
            '/': ['Users', 'srv', 'tmp'],
            '/Users': ['dev'],
            '/Users/dev': ['car-rental', 'code', 'projects'],
            '/Users/dev/code': ['api', 'web'],
            '/Users/dev/projects': ['clowdy'],
            '/srv': ['apps', 'repos'],
        };
        const entries = (knownDirs[normalized] ?? []).map(name => ({
            name,
            path: normalized === '/' ? `/${name}` : `${normalized}/${name}`,
        }));
        return { path: normalized, parent, home, entries };
    }

    cloneGit(
        request: GitCloneRequest,
        onProgress?: (progress: GitCloneProgress) => void,
        signal?: AbortSignal
    ): Promise<string> {
        return this.#gitClone.clone(request, onProgress, signal).then(path => {
            this.#folderSetups.delete(request.path);
            this.#data.git[path] ??= { branch: 'main', remoteUrl: request.url };
            return path;
        });
    }

    pullGit(projectId: ProjectId, place: PlaceRef): Promise<GitRemoteResult> {
        return this.#remote('pull', projectId, place);
    }

    async pushGit(
        projectId: ProjectId,
        place: PlaceRef,
        expectedHead?: GitPushRequest['expectedHead'],
        _expectedRepository?: GitPushRequest['expectedRepository']
    ): Promise<GitRemoteResult> {
        if (expectedHead) {
            const { head, workspace } = this.#gitPlace(projectId, place);
            const { branch } = this.#remotePlace(head, workspace, place);

            if (branch !== expectedHead.branch)
                throw new TransportError(`The checkout switched from ${expectedHead.branch}`, 409);
        }

        return this.#remote('push', projectId, place);
    }

    updateGit(projectId: ProjectId, place: PlaceRef): Promise<GitRemoteResult> {
        return this.#remote('update', projectId, place);
    }

    abortGit(projectId: ProjectId, place: PlaceRef): Promise<GitRemoteResult> {
        return this.#remote('abort', projectId, place);
    }

    /** The place as the fixture's branches keep it: the folder's head, or the worktree's branch. */
    #branchPlace(
        projectId: ProjectId,
        folder: { id: FolderId; path: string },
        head: { branch?: string; detached?: true } | undefined,
        workspace: Pick<ChatWorkspace, 'branch'> | undefined
    ): FixtureBranchPlace {
        const worktrees = [
            ...[...this.#opened.values()].flatMap(entry => (entry.projectId === projectId ? [entry.workspace] : [])),
            ...this.#data.chats.flatMap(chat =>
                chat.projectId === projectId && chat.workspace ? [chat.workspace] : []
            ),
        ].filter(candidate => candidate.ready && candidate.folderId === folder.id);

        return {
            key: `${projectId}/${folder.id}`,
            branch: head?.detached ? undefined : head?.branch,
            mainPath: folder.path,
            worktree: workspace !== undefined,
            ...(workspace && { worktreeBranch: workspace.branch ?? 'clowdy/ab12cd34' }),
            worktrees,
        };
    }

    async getGitBranches(projectId: ProjectId, place: PlaceRef): Promise<GitBranches> {
        const { folder, head, workspace } = this.#gitPlace(projectId, place);

        if (!head?.branch) return { isRepository: false };

        return structuredClone(this.#branches.list(this.#branchPlace(projectId, folder, head, workspace)));
    }

    async deleteGitBranch(
        projectId: ProjectId,
        place: PlaceRef,
        request: GitBranchDeleteRequest
    ): Promise<GitBranchDeleteResult> {
        const { folder, head, workspace } = this.#gitPlace(projectId, place);
        if (!head?.branch) throw new TransportError('The folder is not the root of a git repository', 400);

        const branchPlace = this.#branchPlace(projectId, folder, head, workspace);
        if (workspace) {
            const status = await this.getGitStatus(projectId, place);
            if (status.isRepository) branchPlace.changes = status.entries.length;
        }

        return this.#branches.deleteBranch(branchPlace, request, branch =>
            this.switchGitBranch(projectId, place, branch)
        );
    }

    async branchMergeGit(
        projectId: ProjectId,
        place: PlaceRef,
        request: GitBranchMergeRequest
    ): Promise<GitBranchMergeResult> {
        const { folder, head, workspace } = this.#gitPlace(projectId, place);
        const branches = this.#branches.list(this.#branchPlace(projectId, folder, head, workspace));
        const current = branches.local.find(branch => branch.current)?.name;

        if (current === undefined || this.#gitRemote.head !== undefined)
            throw new TransportError('Switch to a branch with commits first', 400);

        const target = 'target' in request ? request.target : request.direction === 'from' ? current : request.branch;
        const destination = branches.local.find(branch => branch.name === target);

        if (!destination) throw new TransportError(`No such local branch: ${target}`, 400);

        const refKey = (branch: string) => `${projectId}/${folder.id}/${branch}`;
        const key = refKey(target);
        const merged = this.#branchMerges.get(key);
        const pending = this.#mergeConflicts.get(key);
        const holder = destination.heldBy;
        const targetPath = target === current ? (workspace?.path ?? folder.path) : holder?.path;
        const workspaceId = target === current ? place.workspaceId : holder?.workspaceId;
        const remotePlace: FixtureRemotePlace = {
            key: workspaceId !== undefined || targetPath === folder.path ? `${folder.id}/${workspaceId ?? ''}` : key,
            branch: target,
            worktree: workspaceId !== undefined,
        };

        if (request.action === 'push') {
            if (merged?.commit !== request.commit) throw new TransportError(`${target} moved since the merge`, 409);

            await this.#gitRemote.run('push', remotePlace);
            return { state: 'pushed', target };
        }

        if (request.action === 'abort') {
            if (
                pending?.commit !== request.commit ||
                pending.sourceCommit !== request.sourceCommit ||
                pending.operation !== request.operation
            )
                throw new TransportError('The merge is no longer in progress', 409);

            this.#mergeConflicts.delete(key);
            return { state: 'aborted', target, ...(request.operation && { operation: request.operation }) };
        }

        if (request.current !== current) throw new TransportError('The current branch changed', 409);
        if (request.strategy === 'rebase' && request.direction === 'into')
            throw new TransportError('Open the destination branch to rebase it', 400);

        const isRemote = request.remote === true;
        const source = request.direction === 'into' ? current : isRemote ? `origin/${request.branch}` : request.branch;
        const available = isRemote ? branches.origin : branches.local;

        if (
            (isRemote && (request.direction === 'into' || !this.#gitRemote.hasOrigin)) ||
            !available?.some(branch => branch.name === request.branch)
        )
            throw new TransportError(`No such branch: ${request.branch}`, 400);

        const sourceCommit =
            (isRemote ? undefined : this.#branchMerges.get(refKey(source))?.commit) ??
            (source === current
                ? this.#gitRemote.updatedHeadOf(this.#remotePlace(head, workspace, place))?.commit
                : undefined) ??
            mergeCommitId(refKey(isRemote ? `refs/remotes/${source}` : `refs/heads/${source}`));
        const targetCommit = merged?.commit ?? mergeCommitId(refKey(`refs/heads/${target}`));
        const outgoingConflict = request.direction === 'into' && this.#branches.mergeConflict;
        const relationship =
            source === target || merged?.sourceCommit === sourceCommit
                ? 'up-to-date'
                : outgoingConflict || source === 'origin/main' || source === 'origin/feature/search'
                  ? 'merge-commit'
                  : 'fast-forward';
        const mode =
            relationship !== 'up-to-date' && (request.strategy === 'squash' || request.strategy === 'rebase')
                ? request.strategy
                : relationship;
        const squashConflict = mode === 'squash' && (outgoingConflict || source === 'origin/feature/search');
        const preview: GitBranchMergePreview = {
            state: 'preview',
            source,
            target,
            sourceCommit,
            targetCommit,
            mode,
            commits: mode === 'up-to-date' ? 0 : FIXTURE_GIT_COMMITS.length,
            commitList:
                mode === 'up-to-date' || (mode === 'rebase' && relationship !== 'merge-commit')
                    ? []
                    : FIXTURE_GIT_COMMITS,
            ...(mode === 'rebase' && { replayCommits: relationship === 'merge-commit' ? 2 : 0 }),
            ...(targetPath && { targetPath }),
            ...(targetPath &&
                (mode === 'squash' ||
                    (request.direction === 'into' &&
                        mode === 'merge-commit' &&
                        request.strategy !== 'fast-forward-only')) && {
                    conflictCheck: outgoingConflict || squashConflict ? 'conflicts' : 'clean',
                }),
        };

        if (request.action === 'preview') return preview;

        const allowMoved = request.recheck === true || request.autoUpdateSource === true;
        if (!allowMoved && (request.sourceCommit !== sourceCommit || request.targetCommit !== targetCommit))
            throw new TransportError('The branches moved since the preview', 409);

        if (mode === 'up-to-date') return { state: 'done', target, commit: targetCommit, canPush: false };
        if (request.strategy === 'fast-forward-only' && mode !== 'fast-forward')
            throw new TransportError(`Can't fast-forward ${target} because the branches have diverged`, 409);
        if (!targetPath) throw new TransportError(`Check out ${target} before merging into it`, 409);
        if (outgoingConflict || squashConflict)
            throw new TransportError(
                `Can't ${mode === 'squash' ? 'squash' : 'merge'} into ${target} because the branches conflict`,
                409,
                `In a chat on ${target}, use Merge from branch to merge ${source} and resolve the conflicts`,
                { mergeConflict: { source, target, strategy: mode === 'squash' ? 'squash' : 'merge' } }
            );

        const status =
            target === current || workspaceId !== undefined || holder?.main
                ? await this.getGitStatus(projectId, { folderId: folder.id, workspaceId })
                : undefined;

        if (pending || (status?.isRepository && (status.entries.length > 0 || status.merging)))
            throw new TransportError('Finish the changes in the destination checkout first', 409);

        if (source === 'origin/feature/search' && targetPath) {
            const result = {
                state: 'conflicts',
                target,
                commit: targetCommit,
                sourceCommit,
                targetPath,
                conflicts: 1,
                ...(mode === 'rebase' && { operation: 'rebase' as const }),
            } as const;
            this.#mergeConflicts.set(key, result);
            return result;
        }

        const commit = mode === 'fast-forward' ? sourceCommit : mergeCommitId(`${targetCommit}+${sourceCommit}`);
        this.#branchMerges.set(key, { sourceCommit, commit });

        this.#gitRemote.committed(remotePlace);

        return { state: 'done', target, commit, canPush: this.#gitRemote.hasOrigin };
    }

    async createGitBranch(
        projectId: ProjectId,
        place: PlaceRef,
        branch: string,
        create: NonNullable<GitSwitchRequest['create']>
    ): Promise<GitSwitchResult> {
        const { folder, head, workspace } = this.#gitPlace(projectId, place);
        if (!head?.branch) throw new TransportError('The folder is not the root of a git repository', 400);
        return this.#branches.switch(this.#branchPlace(projectId, folder, head, workspace), { branch, create }, true);
    }

    async switchGitBranch(
        projectId: ProjectId,
        place: PlaceRef,
        branch: string,
        create?: GitSwitchRequest['create'],
        dirtyPolicy?: GitSwitchRequest['dirtyPolicy']
    ): Promise<GitSwitchResult> {
        const { folder, head, workspace } = this.#gitPlace(projectId, place);

        if (!head?.branch) throw new TransportError('The folder is not the root of a git repository', 400);

        const branchPlace = this.#branchPlace(projectId, folder, head, workspace);

        if (workspace) {
            const status = await this.getGitStatus(projectId, place);

            if (status.isRepository) branchPlace.changes = status.entries.length;
        }

        const answer = structuredClone(
            await this.#branches.switch(branchPlace, {
                branch,
                ...(create && { create }),
                ...(dirtyPolicy && { dirtyPolicy }),
            })
        );

        if (answer.head.kind === 'branch') {
            const name = answer.head.name;

            if (workspace) {
                workspace.branch = name;
                for (const chat of this.#data.chats) {
                    if (chat.workspace?.id === workspace.id) chat.workspace.branch = name;
                }

                const opened = this.#opened.get(workspace.id);

                if (opened) opened.workspace.branch = name;
            } else {
                this.#data.git[folder.path] = {
                    ...(head.remoteUrl !== undefined && { remoteUrl: head.remoteUrl }),
                    branch: name,
                };
            }
        }

        return answer;
    }

    /** The place of a managed stash request, as the fixture's branches know it. */
    #stashPlace(projectId: ProjectId, place: PlaceRef) {
        const { folder, head, workspace } = this.#gitPlace(projectId, place);

        if (!head?.branch) throw new TransportError('The folder is not the root of a git repository', 400);

        return {
            ...this.#branchPlace(projectId, folder, head, workspace),
            ...(workspace && { changes: this.#uncommittedFiles(projectId, place).length }),
        };
    }

    async listGitStashes(projectId: ProjectId, place: PlaceRef): Promise<GitManagedStash[]> {
        return this.#branches.listStashes(this.#stashPlace(projectId, place));
    }

    #stashPlaceKey(projectId: ProjectId, place: PlaceRef): string {
        return `${projectId}/${place.folderId}/${place.workspaceId ?? ''}`;
    }

    async saveGitStash(projectId: ProjectId, request: GitSaveStashRequest): Promise<GitManagedStash> {
        const status = await this.getGitStatus(projectId, request);
        if (
            status.isRepository !== true ||
            status.head.kind !== 'branch' ||
            status.head.name !== request.branch ||
            status.head.commit !== request.commit
        )
            throw new TransportError('The checkout changed', 409);
        if (request.paths?.some(path => !status.entries.some(entry => entry.path === path)))
            throw new TransportError('A selected file is no longer changed', 400);
        const stash = this.#branches.saveStash(
            this.#stashPlace(projectId, request),
            request.branch,
            status.entries.length > 0,
            request.paths
        );
        const key = this.#stashPlaceKey(projectId, request);
        const paths = request.paths ?? (request.workspaceId ? FIXTURE_UNCOMMITTED_PATHS : []);
        this.#hiddenStashPaths.set(key, new Set([...(this.#hiddenStashPaths.get(key) ?? []), ...paths]));
        return stash;
    }

    async getGitStashFile(
        projectId: ProjectId,
        place: PlaceRef,
        stash: GitManagedStash,
        path: string
    ): Promise<GitFileSides> {
        this.#branches.stashDiff(this.#stashPlace(projectId, place), stash);
        const sides =
            path === 'notes.md'
                ? {
                      state: 'text' as const,
                      original: null,
                      modified: '# Notes\n\nAsk about weekend prices\n',
                      revision: stash.oid,
                  }
                : path === 'src/limits.ts'
                  ? {
                        state: 'text' as const,
                        original: 'export const MAX_DAYS = 30;\nexport const MIN_AGE = 21;\n',
                        modified: 'export const MAX_DAYS = 45;\nexport const MIN_AGE = 21;\n',
                        revision: stash.oid,
                    }
                  : path === 'src/booking/price.ts'
                    ? {
                          state: 'text' as const,
                          original:
                              'export function price(days: number, rate: number): number {\n    return days * rate;\n}\n',
                          modified:
                              'export function price(days: number, rate: number): number {\n    const weekly = days >= 7 ? 0.9 : 1;\n    return Math.round(days * rate * weekly);\n}\n',
                          revision: stash.oid,
                      }
                    : undefined;
        if (!sides) throw new TransportError('Saved file does not exist', 404);
        return { ...sides, revision: stash.oid };
    }

    async getGitStashDiff(projectId: ProjectId, place: PlaceRef, stash: GitManagedStash): Promise<GitStashDiff> {
        return this.#branches.stashDiff(this.#stashPlace(projectId, place), stash);
    }

    async restoreGitStash(projectId: ProjectId, place: PlaceRef, stash: GitManagedStash): Promise<void> {
        const target = this.#stashPlace(projectId, place);
        const { files } = this.#branches.stashDiff(target, stash);
        this.#branches.restoreStash(target, stash);
        const key = this.#stashPlaceKey(projectId, place);
        const hidden = this.#hiddenStashPaths.get(key);
        if (hidden) this.#hiddenStashPaths.set(key, new Set([...hidden].filter(path => !files.includes(path))));
    }

    async deleteGitStash(projectId: ProjectId, place: PlaceRef, stash: GitManagedStash): Promise<void> {
        this.#branches.deleteStash(this.#stashPlace(projectId, place), stash);
    }

    async getGitHistory(
        projectId: ProjectId,
        place: PlaceRef,
        options?: { ref?: string; offset?: number; limit?: number; query?: string }
    ): Promise<GitHistoryResult> {
        const { head, workspace } = this.#gitPlace(projectId, place);

        if (!head?.branch) return { isRepository: false };

        const all = workspace ? [...FIXTURE_GIT_COMMITS, ...FIXTURE_HISTORY_COMMITS] : [...FIXTURE_HISTORY_COMMITS];
        const startIndex = options?.ref ? all.findIndex(commit => commit.sha.startsWith(options.ref!)) : 0;
        const sliced = startIndex >= 0 ? all.slice(startIndex) : [];
        const q = options?.query?.trim().toLowerCase() ?? '';
        const filtered =
            q === ''
                ? sliced
                : sliced.filter(
                      commit =>
                          commit.subject.toLowerCase().includes(q) ||
                          (commit.body?.toLowerCase().includes(q) ?? false) ||
                          commit.author.toLowerCase().includes(q) ||
                          commit.sha.toLowerCase().startsWith(q)
                  );
        const offset = options?.offset ?? 0;
        const limit = options?.limit ?? 50;
        const page = filtered.slice(offset, offset + limit);

        return {
            isRepository: true,
            refCommit: sliced[0]?.sha,
            commits: structuredClone(page),
            ...(filtered.length > offset + limit && { nextOffset: offset + limit }),
        };
    }

    async getGitAvatar(_email: string): Promise<Blob | undefined> {
        return undefined;
    }

    async getGitChanges(projectId: ProjectId, place: PlaceRef, scope: GitScope): Promise<GitChanges> {
        const { head, workspace } = this.#gitPlace(projectId, place);
        const branch = workspace?.branch ?? head?.branch;
        const merging = this.#mergeConflicts.has(`${projectId}/${place.folderId}/${branch}`);
        const committed = merging ? new Set<string>() : this.#gitWrites.committedOf(place.workspaceId ?? '');
        // A checkout that has uncommitted files (`&branches=dirty`) has the worktree's, in the scopes that list them.
        const dirtyCheckout =
            workspace === undefined && this.#branches.dirty && (scope === 'all' || scope === 'uncommitted');
        const discarded = this.#fixtureHiddenPaths(projectId, place);
        const found = fixtureGitChanges(
            head,
            workspace !== undefined || dirtyCheckout,
            dirtyCheckout ? 'uncommitted' : scope,
            committed,
            discarded
        );
        const changes =
            dirtyCheckout && found?.isRepository
                ? { ...found, scope, ...(scope === 'all' && { baseState: 'ready' as const }) }
                : found;

        // A run whose trees git has pruned is `unavailable`, a commit the repository does not have is `not_found`.
        if (!changes && turnScopeTrees(scope))
            throw new TransportError('The changes of that run are no longer in the repository', 503);

        if (!changes) throw new TransportError(`Commit ${scope.slice('commit:'.length)} does not exist`, 404);

        if (merging && changes.isRepository && (scope === 'all' || scope === 'uncommitted')) {
            changes.files = changes.files.map(file =>
                file.path === 'src/limits.ts' ? { ...file, kind: 'conflicted' } : file
            );
        }

        return structuredClone(changes);
    }

    async getGitFile(
        projectId: ProjectId,
        place: PlaceRef,
        scope: GitScope,
        path: string,
        _oldPath?: string,
        from?: string
    ): Promise<GitFileSides> {
        const { head, workspace } = this.#gitPlace(projectId, place);

        if (!head?.branch) throw new TransportError('The folder is not the root of a git repository', 400);

        // The fixture draws no diff of its own, so a start is only judged as the daemon judges it: a hash, of a commit the repository has.
        if (from !== undefined && !/^[0-9a-f]{7,64}$/i.test(from))
            throw new TransportError('The start of the comparison is not a hash', 400);

        if (from !== undefined && !fixtureHasCommit(from))
            throw new TransportError(`Commit ${from} does not exist`, 404);

        const sides = (workspace !== undefined || this.#branches.dirty) && fixtureGitFile(scope, path);

        if (!sides) throw new TransportError(`Changed file ${path} does not exist`, 404);

        return structuredClone(sides);
    }

    async getGitViewed(projectId: ProjectId, place: PlaceRef, scope: GitScope): Promise<GitViewedMark[]> {
        const marks = [...this.#viewedIn(projectId, place, scope)].map(([path, revision]) => ({ path, revision }));

        // In the order of the bytes of the paths, as the daemon lists them.
        return marks.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    }

    async setGitViewed(
        projectId: ProjectId,
        place: PlaceRef,
        scope: GitScope,
        path: string,
        revision: string
    ): Promise<GitViewedMark> {
        const problem = fixtureViewedProblem(path, revision);

        if (problem) throw new TransportError(problem, 400);

        this.#viewedIn(projectId, place, scope).set(path, revision);

        return { path, revision };
    }

    async clearGitViewed(projectId: ProjectId, place: PlaceRef, scope: GitScope, path: string): Promise<void> {
        const problem = fixtureViewedProblem(path, 'a');

        if (problem) throw new TransportError(problem, 400);

        this.#viewedIn(projectId, place, scope).delete(path);
    }

    /**
     * The marks of viewed files of a scope of a place (the revision of each file by path), judged as the daemon judges the request: the place is the project's, a folder that is no
     * repository is `400`, a commit the fixture's repository does not have is `404`. Kept in memory under the place and the scope (the fixture's base never changes), so a file
     * ticked in the tab stays ticked while the page is open.
     */
    #viewedIn(projectId: ProjectId, place: PlaceRef, scope: GitScope): Map<string, string> {
        const { head } = this.#gitPlace(projectId, place);

        if (!head?.branch) throw new TransportError('The folder is not the root of a git repository', 400);

        if (scope.startsWith('commit:') && !fixtureHasCommit(scope.slice('commit:'.length)))
            throw new TransportError(`Commit ${scope.slice('commit:'.length)} does not exist`, 404);

        const key = `${projectId}/${place.folderId}/${place.workspaceId ?? ''}/${scope}`;
        const kept = this.#viewed.get(key) ?? new Map<string, string>();

        this.#viewed.set(key, kept);

        return kept;
    }

    async commitGit(
        projectId: ProjectId,
        place: PlaceRef,
        paths: string[],
        message: string,
        options?: { conclude?: true }
    ): Promise<GitCommitResult> {
        if (options?.conclude) {
            if (message.trim() === '') throw new TransportError('Write a message for the commit', 400);

            const subject = message.trim().split('\n')[0]!.trim();

            return { sha: 'a'.repeat(40), shortSha: 'aaaaaaa', subject };
        }
        const committed = structuredClone(
            await this.#gitWrites.commit(place.workspaceId ?? '', this.#uncommitted(projectId, place), paths, message)
        );
        const { head, workspace } = this.#gitPlace(projectId, place);

        // A commit puts the branch one ahead of its upstream.
        this.#gitRemote.committed(this.#remotePlace(head, workspace, place));

        return committed;
    }

    async discardGit(projectId: ProjectId, place: PlaceRef, paths: string[]): Promise<GitDiscardResult> {
        const { head } = this.#gitPlace(projectId, place);

        if (!head?.branch) throw new TransportError('The folder is not the root of a git repository', 400);

        return structuredClone(
            await this.#gitWrites.discard(place.workspaceId ?? '', this.#uncommittedFiles(projectId, place), paths)
        );
    }

    async initGit(projectId: ProjectId, place: PlaceRef): Promise<GitInitResult> {
        const { folder, head, workspace } = this.#gitPlace(projectId, place);

        if (workspace) throw new TransportError('A worktree is already a git repository', 409);

        if (head?.branch) throw new TransportError(`${folder.path} is already a git repository`, 409);

        const result = await this.#gitWrites.init();

        // The fixtures keep no files: the folder now has a branch, as a repository has, and what the fixtures say of a checkout is what it shows.
        this.#data.git[folder.path] = { branch: result.branch };

        return structuredClone(result);
    }

    async getGitHubAccount(): Promise<GitHubAccountResult> {
        return structuredClone(await this.#gitPublish.account());
    }

    getGitHubAppStatus(): Promise<GitHubAppStatus> {
        return this.#gitHub.readApp();
    }

    async startGitHubAppAuthorization(): Promise<void> {
        this.#gitHub.authorizeApp();
    }

    async cancelGitHubAppAuthorization(): Promise<void> {
        this.#gitHub.cancelApp();
    }

    async disconnectGitHubApp(): Promise<GitHubAppDisconnectResult> {
        this.#gitHub.disconnectApp();
        return { revokeUrl: 'https://github.com/settings/apps/authorizations' };
    }

    async getGitHubRepositoryAccess(projectId: ProjectId, place: PlaceRef): Promise<GitHubRepositoryAccess> {
        const status = await this.getGitStatus(projectId, place);
        if (!status.isRepository || !status.origin) return { state: 'not_github' };
        const { head } = this.#gitPlace(projectId, place);
        const found =
            head?.remoteUrl &&
            /^(?:git@github\.com:|https:\/\/github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?$/.exec(head.remoteUrl);
        if (!found) return { state: 'not_github' };
        return this.#gitHub.repositoryAccess(found[1]!, found[2]!);
    }

    async setGitHubRepositoryAccessMode(
        projectId: ProjectId,
        place: PlaceRef,
        mode: GitHubRepositoryAccessMode,
        repository: { owner: string; name: string }
    ): Promise<GitHubRepositoryAccess> {
        const access = await this.getGitHubRepositoryAccess(projectId, place);
        if (
            !('owner' in access) ||
            `${access.owner}/${access.name}`.toLowerCase() !== `${repository.owner}/${repository.name}`.toLowerCase()
        )
            throw new TransportError("The folder's origin no longer names this repository", 409);
        this.#gitHub.setRepositoryMode(access.owner, access.name, mode);
        return this.getGitHubRepositoryAccess(projectId, place);
    }

    /** Simulates returning from GitHub after granting a repository, without live account access */
    grantFixtureGitHubRepository(owner: string, name: string): void {
        this.#gitHub.grantRepository(owner, name);
    }

    getGitHubSetup(): Promise<GitHubSetup> {
        return this.#gitHub.read();
    }

    async installGitHubTool(tool: GitHubToolId): Promise<void> {
        this.#gitHub.install(tool);
    }

    async startGitHubSignIn(): Promise<void> {
        this.#gitHub.signIn();
    }

    async cancelGitHubSignIn(): Promise<void> {
        this.#gitHub.cancelSignIn();
    }

    getGitLabSetup(): Promise<GitLabSetup> {
        return this.#gitLab.read();
    }

    async installGitLab(): Promise<void> {
        this.#gitLab.install();
    }

    async startGitLabSignIn(host: string): Promise<void> {
        this.#gitLab.signIn(host);
    }

    async cancelGitLabSignIn(): Promise<void> {
        this.#gitLab.cancelSignIn();
    }

    addGitLabHost(host: string): Promise<GitLabSetup> {
        return this.#gitLab.addHost(host);
    }

    removeGitLabHost(host: string): Promise<GitLabSetup> {
        return this.#gitLab.removeHost(host);
    }

    async getDeviceTools(): Promise<DeviceTools> {
        const [github, gitlab] = await Promise.all([this.#gitHub.read(), this.#gitLab.read()]);
        const entry = (
            id: DeviceToolId,
            name: string,
            programs: string[],
            installGuide: string,
            extra: Partial<DeviceTool> = {}
        ): DeviceTool => {
            const installed = this.#installedFixtureTools.has(id);
            const ignored = this.#ignoredTools.has(id);
            return {
                id,
                name,
                programs,
                installed,
                ...(installed && extra.version && { version: extra.version }),
                ...(ignored && { ignored: true }),
                ...(!installed && extra.canInstall && { canInstall: true, installCommand: extra.installCommand }),
                installGuide,
                ...(extra.required && { required: true }),
                ...(extra.note && { note: extra.note }),
                ...(extra.noteMessage && { noteMessage: extra.noteMessage }),
                ...(!installed && extra.licenseUrl && { licenseUrl: extra.licenseUrl }),
                ...(this.#toolMaintenance.has(id) && { maintenance: this.#toolMaintenance.get(id) }),
                ...(this.#toolsScript === 'no_installer' && { canInstall: false, installCommand: undefined }),
                ...(this.#toolsScript === 'partial' &&
                    id === 'bun' && {
                        canInstall: false,
                        installCommand: undefined,
                        note: 'Bun is managed by asdf (~/.asdf/shims/bun). Install or select a version there instead.',
                    }),
            };
        };
        const fromSourceControl = (
            id: 'git' | 'gh' | 'glab',
            programs: string[],
            tool: GitHubSetup['git'] | GitHubSetup['gh'] | GitLabSetup['glab']
        ): DeviceTool => ({
            id,
            name: tool.name,
            programs,
            installed: tool.installed,
            ...(tool.version && { version: tool.version }),
            ...(this.#ignoredTools.has(id) && { ignored: true }),
            ...(tool.canInstall && { canInstall: true, installCommand: tool.installCommand }),
            installGuide: tool.installGuide,
            ...(tool.maintenance && { maintenance: tool.maintenance }),
        });

        return {
            tools: [
                entry('node', 'Node.js', ['node', 'npm', 'npx'], 'https://nodejs.org/en/download', {
                    required: true,
                    version: '26.15.1',
                    canInstall: true,
                }),
                entry('bun', 'Bun', ['bun', 'bunx'], 'https://bun.com/docs/installation', {
                    version: '1.5.0',
                    canInstall: true,
                    installCommand: 'curl -fsSL https://bun.com/install | bash',
                }),
                entry('pnpm', 'pnpm', ['pnpm', 'pnpx'], 'https://pnpm.io/installation', {
                    version: '12.31.0',
                    canInstall: true,
                    installCommand: 'curl -fsSL https://get.pnpm.io/install.sh | env PNPM_NO_MODIFY_PATH=1 sh -',
                }),
                entry('python', 'Python', ['python3', 'python', 'pip3', 'pip'], 'https://www.python.org/downloads/', {
                    version: '3.15.3',
                    canInstall: true,
                    installCommand: 'uv python install --default',
                }),
                entry('uv', 'uv', ['uv', 'uvx'], 'https://docs.astral.sh/uv/getting-started/installation/', {
                    version: '0.14.0',
                    canInstall: true,
                    installCommand: 'curl -LsSf https://astral.sh/uv/install.sh | env UV_NO_MODIFY_PATH=1 sh',
                }),
                entry('ripgrep', 'ripgrep', ['rg'], 'https://github.com/BurntSushi/ripgrep#installation', {
                    version: '16.0.0',
                    canInstall: true,
                }),
                entry('jq', 'jq', ['jq'], 'https://jqlang.org/download/', {
                    version: '1.8.2',
                    canInstall: true,
                }),
                entry('java', 'Java', ['java', 'javac'], 'https://adoptium.net/installation/', {
                    version: '25.0.5',
                    canInstall: true,
                }),
                entry('go', 'Go', ['go', 'gofmt'], 'https://go.dev/doc/install', {
                    version: '1.27.5',
                    canInstall: true,
                }),
                entry('rust', 'Rust', ['rustc', 'cargo', 'rustup'], 'https://rustup.rs/', {
                    version: '1.94.0',
                    canInstall: true,
                    installCommand:
                        "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal",
                }),
                entry('docker', 'Docker', ['docker'], 'https://docs.docker.com/get-docker/', {
                    version: '27.5.1',
                    canInstall: true,
                    installCommand: 'brew install --cask docker-desktop',
                    note: 'Docker Desktop has its own license terms and may require administrator rights',
                    noteMessage: { key: 'daemon_tool_docker_desktop' },
                }),
                entry('xcode', 'Xcode', ['xcodebuild'], 'https://apps.apple.com/app/xcode/id497799835', {
                    version: '27.3',
                    note: 'Install from the App Store with your Apple ID',
                    noteMessage: { key: 'daemon_tool_xcode' },
                }),
                entry('cocoapods', 'CocoaPods', ['pod'], 'https://guides.cocoapods.org/using/getting-started.html', {
                    version: '1.17.0',
                    canInstall: true,
                    installCommand: 'brew install cocoapods',
                }),
                entry(
                    'android',
                    'Android SDK',
                    ['adb', 'sdkmanager', 'avdmanager'],
                    'https://developer.android.com/tools/agents/android-cli',
                    {
                        version: '37.0.3',
                        canInstall: true,
                        installCommand: 'android sdk install platform-tools cmdline-tools/latest',
                        licenseUrl: 'https://developer.android.com/studio/terms',
                    }
                ),
                entry('flutter', 'Flutter and Dart', ['flutter', 'dart'], 'https://docs.flutter.dev/install', {
                    version: '3.50.4',
                    canInstall: true,
                    installCommand: 'git clone --filter=blob:none -b stable https://github.com/flutter/flutter.git',
                }),
                entry(
                    'ruby',
                    'Ruby',
                    ['ruby', 'gem', 'bundle'],
                    'https://www.ruby-lang.org/en/documentation/installation/',
                    { version: '4.1.0', canInstall: true, installCommand: 'brew install ruby' }
                ),
                entry('php', 'PHP', ['php'], 'https://www.php.net/manual/en/install.php', {
                    version: '8.6.1',
                    canInstall: true,
                    installCommand: 'brew install php',
                }),
                entry('dotnet', '.NET SDK', ['dotnet'], 'https://dotnet.microsoft.com/download', {
                    version: '10.0.405',
                    canInstall: true,
                    installCommand:
                        "curl --proto '=https' --tlsv1.2 -fsSL https://dot.net/v1/dotnet-install.sh | bash -s -- --channel LTS --install-dir ~/.dotnet",
                }),
                fromSourceControl('git', ['git'], github.git),
                fromSourceControl('gh', ['gh'], github.gh),
                fromSourceControl('glab', ['glab'], gitlab.glab),
            ],
        };
    }

    async installDeviceTool(tool: DeviceToolId, _licenseAccepted?: boolean): Promise<void> {
        if (tool === 'git' || tool === 'gh') {
            this.#gitHub.install(tool);
            return;
        }
        if (tool === 'glab') {
            this.#gitLab.install();
            return;
        }
        this.#toolMaintenance.set(tool, {
            state: 'running',
            action: 'install',
            message: `Downloading ${tool}`,
            log: 'Downloading the official archive\nVerifying SHA-256 checksum',
        });
        const changed = () => this.#data.projects.forEach(project => this.#emit(project.id, { type: 'tools.changed' }));
        changed();
        if (this.#toolInstallScript === 'running') return;
        setTimeout(() => {
            if (this.#toolInstallScript === 'failed') {
                this.#toolMaintenance.set(tool, {
                    state: 'failed',
                    action: 'install',
                    message: `Could not download ${tool}: connection interrupted`,
                    log: 'Downloading the official archive\nConnection interrupted',
                });
            } else {
                this.#installedFixtureTools.add(tool);
                this.#toolMaintenance.set(tool, {
                    state: 'done',
                    action: 'install',
                    message: `Installed ${tool}`,
                    log: 'SHA-256 checksum verified\nInstallation complete',
                });
            }
            changed();
        }, 1200);
    }

    async ignoreDeviceTool(tool: DeviceToolId, ignored: boolean): Promise<void> {
        if (ignored) this.#ignoredTools.add(tool);
        else this.#ignoredTools.delete(tool);
        this.#data.projects.forEach(project => this.#emit(project.id, { type: 'tools.changed' }));
    }

    async getGitIdentity(): Promise<GitIdentitySetup> {
        return structuredClone(this.#gitIdentity.read());
    }

    async saveGitIdentity(identity: GitIdentity): Promise<GitIdentitySetup> {
        return structuredClone(this.#gitIdentity.save(identity));
    }

    async getSshKey(type?: SshKeyType): Promise<SshKeySetup> {
        return structuredClone(this.#sshKey.read(type));
    }

    async createSshKey(type?: SshKeyType): Promise<SshKeySetup> {
        return structuredClone(this.#sshKey.create(type));
    }

    async rotateSshKey(request: SshKeyRotation): Promise<SshKeySetup> {
        return structuredClone(this.#sshKey.rotate(request));
    }

    async getGitLabAccount(host: string): Promise<GitLabAccountResult> {
        return structuredClone(await this.#gitLab.account(host));
    }

    async publishGit(
        projectId: ProjectId,
        place: PlaceRef,
        request: Omit<GitPublishRequest, 'folderId' | 'workspaceId'>
    ): Promise<GitPublishResult> {
        const status = await this.getGitStatus(projectId, place);

        if (!status.isRepository) throw new TransportError('The folder is not the root of a git repository', 400);

        if (status.origin) throw new TransportError('The repository already has an origin', 409);

        const { head: position, merging, rebasing } = status;

        if (position.kind === 'detached') throw new TransportError('HEAD is detached, switch to a branch first', 409);

        if (position.kind === 'unborn') throw new TransportError('The branch has no commits yet', 409);

        if (rebasing) throw new TransportError('A rebase is in progress', 409);

        if (merging) throw new TransportError('A merge is in progress', 409);

        const { folder, head, workspace } = this.#gitPlace(projectId, place);
        const remotePlace = this.#remotePlace(head, workspace, place);

        const target = {
            folderPath: folder.path,
            branch: position.name,
            // The repository is on GitHub or GitLab: the folder has `origin` from here on, whether the push goes through or not.
            onCreated: (remote: string) => {
                this.#data.git[folder.path] = { ...this.#data.git[folder.path], remoteUrl: remote };
                this.#gitRemote.originAdded();
            },
        };
        const result =
            request.provider === 'gitlab'
                ? await this.#gitLab.publish(request, target)
                : await this.#gitPublish.publish(request, target);

        this.#gitRemote.published(remotePlace);

        return structuredClone(result);
    }

    async generateGitMessage(
        projectId: ProjectId,
        place: PlaceRef,
        paths: string[],
        signal?: AbortSignal
    ): Promise<GitMessage> {
        const agent = commitMessageAgent(this.#data.agents);
        if (!writesCommitMessages(agent)) throw new TransportError("Couldn't write the message", agent ? 503 : 400);

        return structuredClone(
            await this.#gitWrites.message(place.workspaceId ?? '', this.#uncommitted(projectId, place), paths, signal)
        );
    }

    async createGitPullRequest(
        projectId: ProjectId,
        place: PlaceRef,
        target: GitPullRequestCreateTarget,
        signal?: AbortSignal
    ): Promise<{ url: string }> {
        signal?.throwIfAborted();
        const status = await this.getGitStatus(projectId, place);
        if (
            !status.isRepository ||
            status.head.kind !== 'branch' ||
            status.head.name !== target.branch ||
            status.head.commit !== target.commit ||
            (!target.destination &&
                (status.base.state !== 'ready' ||
                    status.base.name !== target.base.name ||
                    status.base.commit !== target.base.commit))
        )
            throw new TransportError('The branch changed. Refresh and try again', 409);
        if (target.destination) {
            const preview = await this.branchMergeGit(projectId, place, {
                action: 'preview',
                direction: 'into',
                current: target.branch,
                branch: target.base.name,
            });
            if (preview.state !== 'preview' || preview.targetCommit !== target.base.commit)
                throw new TransportError('The destination changed. Refresh and try again', 409);
        }
        const { folder, head, workspace } = this.#gitPlace(projectId, place);
        const info = fixtureGitPullRequest(head, this.#data.pullRequests[folder.path], workspace);
        if (!info || !info.isRepository || info.access !== 'ready')
            throw new TransportError(
                info?.isRepository && info.provider === 'gitlab'
                    ? 'Sign in to GitLab with glab and try again'
                    : 'Sign in to GitHub with gh and try again',
                503
            );
        if (info.pullRequest?.state === 'open' || info.pullRequest?.state === 'draft')
            throw new TransportError(
                info.provider === 'gitlab'
                    ? 'A merge request already exists for this branch'
                    : 'A PR already exists for this branch',
                409
            );
        const scripts = this.#data.pullRequests[folder.path] ?? {};
        this.#data.pullRequests[folder.path] = { ...scripts, [workspace ? 'worktree' : 'checkout']: 'open' };
        const path = info.provider === 'gitlab' ? '-/merge_requests' : 'pull';
        return { url: `https://${info.repo!.host}/${info.repo!.owner}/${info.repo!.name}/${path}/128` };
    }

    /** The paths the place's uncommitted changes list now (the fixture's checkout is clean; the worktree has files, less what was committed or discarded). */
    #uncommitted(projectId: ProjectId, place: PlaceRef): string[] {
        return this.#uncommittedFiles(projectId, place).map(file => file.path);
    }

    /** The files the place's uncommitted changes list now. */
    #uncommittedFiles(projectId: ProjectId, place: PlaceRef): GitChangedFile[] {
        const { head, workspace } = this.#gitPlace(projectId, place);
        const changes = fixtureGitChanges(
            head,
            workspace !== undefined,
            'uncommitted',
            this.#gitWrites.committedOf(place.workspaceId ?? ''),
            this.#fixtureHiddenPaths(projectId, place)
        );

        return changes?.isRepository ? changes.files : [];
    }

    #fixtureHiddenPaths(projectId: ProjectId, place: PlaceRef): ReadonlySet<string> {
        const discarded = this.#gitWrites.discardedOf(place.workspaceId ?? '');
        const hidden = this.#hiddenStashPaths.get(this.#stashPlaceKey(projectId, place));
        return hidden ? new Set([...discarded, ...hidden]) : discarded;
    }

    async getGitPullRequest(
        projectId: ProjectId,
        place: PlaceRef,
        _destination?: string,
        _destinationFresh?: boolean
    ): Promise<GitPullRequestInfo> {
        const { folder, head, workspace } = this.#gitPlace(projectId, place);
        const answer = fixtureGitPullRequest(head, this.#data.pullRequests[folder.path], workspace);

        if (!answer) throw new TransportError(FIXTURE_PULL_REQUEST_UNAVAILABLE, 503);

        const pr = answer.isRepository ? answer.pullRequest : undefined;

        if (!pr) return structuredClone(answer);

        return structuredClone({ ...answer, pullRequest: { ...pr, checks: this.#knownCi(pr).checks } });
    }

    /** The CI of a pull request that an answer names, the same for every answer after it. */
    #knownCi(pr: GitPullRequest): { ci: CiRun; checks: GitChecks } {
        const known = this.#pullRequestCi.get(pr.url) ?? {
            ci: fixturePullRequestCi(pr, Date.now()),
            checks: pr.checks,
        };
        this.#pullRequestCi.set(pr.url, known);

        return known;
    }

    async getPullRequestCi(_projectId: ProjectId, url: string): Promise<{ ci?: CiRun }> {
        const known = this.#pullRequestCi.get(url);

        return structuredClone({ ...(known && { ci: known.ci }) });
    }

    async rerunPullRequestCi(projectId: ProjectId, url: string): Promise<void> {
        const known = this.#pullRequestCi.get(url);

        if (!known) throw new TransportError('There are no failed jobs to run again', 409);

        const { failing, ...rest } = known.checks;
        const checks = { ...rest, state: 'pending' as const, failing: 0, pending: rest.pending + failing };

        this.#pullRequestCi.set(url, { ci: restartedFixtureCi(known.ci), checks });
        this.#emit(projectId, { type: 'pullRequest.ci.changed', url, checks });
    }

    async getPullRequestTitle(_projectId: ProjectId, url: string): Promise<{ title?: string }> {
        const known = Object.values(this.#data.branchPullRequests ?? {})
            .flatMap(branches => Object.values(branches).flat())
            .find(request => request.url === url);

        return { ...(known && { title: known.title }) };
    }

    async getGitBranchPullRequests(
        projectId: ProjectId,
        folderId: FolderId,
        branch: string,
        view: GitBranchPullRequestView = 'history'
    ): Promise<GitBranchPullRequests> {
        const { folder, head } = this.#gitPlace(projectId, { folderId });
        const workspace = branch === head?.branch ? undefined : { branch };
        const answer = fixtureGitPullRequest(head, this.#data.pullRequests[folder.path], workspace);

        if (!answer) throw new TransportError(FIXTURE_PULL_REQUEST_UNAVAILABLE, 503);
        if (!answer.isRepository) return { branch, access: 'no_remote', pullRequests: [] };

        const { access, repo, pullRequest, provider } = answer;
        if (pullRequest) this.#knownCi(pullRequest);
        const explicit = this.#data.branchPullRequests?.[folder.path]?.[branch];
        const history = explicit ?? (pullRequest ? [pullRequest] : []);
        const pullRequests =
            repo && access === 'ready'
                ? history
                      .map(
                          ({
                              number,
                              title,
                              url,
                              state,
                              base,
                              head,
                              updatedAt,
                              commitCount,
                              archived,
                              movedPast,
                          }: GitPullRequestSummary) => ({
                              number,
                              title,
                              url,
                              state,
                              base,
                              head,
                              updatedAt,
                              ...(commitCount !== undefined && { commitCount }),
                              ...(state === 'merged' && movedPast && { movedPast: true as const }),
                              ...((state === 'merged' || state === 'closed') &&
                                  (this.#archivedPullRequests.get(this.#pullRequestKey(repo, number)) ?? archived) && {
                                      archived: true as const,
                                  }),
                          })
                      )
                      .sort((a, b) => b.number - a.number)
                : [];

        const latest = view === 'badge' ? latestBranchPullRequest(pullRequests) : undefined;
        return structuredClone({
            branch,
            ...(provider && { provider }),
            access,
            repo,
            pullRequests: view === 'badge' ? (latest ? [latest] : []) : pullRequests,
        });
    }

    async setGitPullRequestArchived(
        projectId: ProjectId,
        { folderId, branch, number, archived, repo }: GitPullRequestArchiveRequest
    ): Promise<GitBranchPullRequests> {
        const history = await this.getGitBranchPullRequests(projectId, folderId, branch);
        const pr = history.pullRequests.find(candidate => candidate.number === number);

        if (!pr || !history.repo) throw new TransportError('PR not found', 404);
        if (this.#pullRequestKey(history.repo, number) !== this.#pullRequestKey(repo, number))
            throw new TransportError("The folder's origin has changed", 409);
        if (archived && pr.state !== 'merged' && pr.state !== 'closed')
            throw new TransportError('Only merged or closed PRs can be archived', 409);

        this.#archivedPullRequests.set(this.#pullRequestKey(history.repo, number), archived);

        return this.getGitBranchPullRequests(projectId, folderId, branch);
    }

    #pullRequestKey(repo: NonNullable<GitBranchPullRequests['repo']>, number: number): string {
        return `${repo.host}/${repo.owner}/${repo.name}#${number}`.toLowerCase();
    }

    #rootChatId(projectId: ProjectId, chatId: ChatId): ChatId {
        let current = this.#data.chats.find(candidate => candidate.id === chatId && candidate.projectId === projectId);
        if (!current) throw new TransportError('Chat not found', 404);
        const seen = new Set<ChatId>();
        while (current.parentChatId && !seen.has(current.id)) {
            seen.add(current.id);
            const parent = this.#data.chats.find(
                candidate => candidate.id === current!.parentChatId && candidate.projectId === projectId
            );
            if (!parent) break;
            current = parent;
        }
        return current.id;
    }

    async getChatPullRequests(projectId: ProjectId, chatId: ChatId): Promise<{ items: ChatPullRequestItem[] }> {
        const rootId = this.#rootChatId(projectId, chatId);
        const links = this.#chatPullRequests.get(rootId) ?? [];
        const items: ChatPullRequestItem[] = links.map(link => ({
            link,
            pr: {
                number: link.number,
                title: link.branch ? `${link.branch} (#${link.number})` : `#${link.number}`,
                url: link.url,
                state: 'open',
                base: '',
                head: link.branch ?? '',
                updatedAt: link.createdAt,
            },
        }));
        return { items: structuredClone(items) };
    }

    async linkChatPullRequest(
        projectId: ProjectId,
        chatId: ChatId,
        url: string,
        branch?: string
    ): Promise<{ link: ChatPullRequestLink }> {
        const chat = this.#data.chats.find(candidate => candidate.id === chatId && candidate.projectId === projectId);
        if (!chat) throw new TransportError('Chat not found', 404);
        const parsed = parsePullRequestUrl(url);
        if (!parsed) throw new TransportError('Enter a valid GitHub PR or GitLab MR HTTPS URL', 400);
        const rootId = this.#rootChatId(projectId, chatId);
        const current = this.#chatPullRequests.get(rootId) ?? [];
        const existing = current.find(entry => entry.url === parsed.url);
        const link: ChatPullRequestLink = existing
            ? { ...existing, ...(branch && { branch }) }
            : {
                  id: `cpr_${current.length + 1}`,
                  projectId,
                  chatId: rootId,
                  repo: parsed.repo,
                  number: parsed.number,
                  url: parsed.url,
                  ...(branch && { branch }),
                  ...(chat.id !== rootId && { sourceChatId: chat.id, sourceTitle: chat.title }),
                  provider: parsed.provider,
                  createdAt: Date.now(),
              };
        this.#chatPullRequests.set(rootId, [link, ...current.filter(entry => entry.url !== parsed.url)]);
        this.#emit(projectId, { type: 'chat.pullRequests.changed', chatId: rootId });
        return { link: structuredClone(link) };
    }

    async unlinkChatPullRequest(projectId: ProjectId, chatId: ChatId, url: string): Promise<{ removed: boolean }> {
        const rootId = this.#rootChatId(projectId, chatId);
        const normalized = parsePullRequestUrl(url)?.url ?? url.trim();
        const current = this.#chatPullRequests.get(rootId) ?? [];
        const next = current.filter(entry => entry.url !== normalized && entry.id !== normalized);
        this.#chatPullRequests.set(rootId, next);
        const removed = next.length !== current.length;
        if (removed) this.#emit(projectId, { type: 'chat.pullRequests.changed', chatId: rootId });
        return { removed };
    }

    async getChatOutputs(
        projectId: ProjectId,
        chatId: ChatId
    ): Promise<{ outputs: ChatOutput[]; images?: ChatImageOutput[] }> {
        const rootId = this.#rootChatId(projectId, chatId);
        const outputs = this.#chatOutputs.filter(output => output.chatId === rootId);
        const images = this.#chatImageOutputs.filter(output => output.chatId === rootId);
        return { outputs: structuredClone(outputs), images: structuredClone(images) };
    }

    async removeChatOutput(projectId: ProjectId, chatId: ChatId, outputId: string): Promise<{ removed: boolean }> {
        const rootId = this.#rootChatId(projectId, chatId);
        const nextOutputs = this.#chatOutputs.filter(output => output.chatId !== rootId || output.id !== outputId);
        const nextImages = this.#chatImageOutputs.filter(output => output.chatId !== rootId || output.id !== outputId);
        const removed =
            nextOutputs.length !== this.#chatOutputs.length || nextImages.length !== this.#chatImageOutputs.length;
        this.#chatOutputs = nextOutputs;
        this.#chatImageOutputs = nextImages;
        if (removed) this.#emit(projectId, { type: 'chat.outputs.changed', chatId: rootId });
        return { removed };
    }

    async getChatCi(projectId: ProjectId, chatId: ChatId): Promise<{ runs: ChatCiRun[] }> {
        const rootId = this.#rootChatId(projectId, chatId);
        const runs = this.#ciRuns.filter(
            run => run.chatId === rootId && (chatId === rootId || run.sourceChatId === chatId)
        );
        return {
            runs: structuredClone(
                runs.map(run => {
                    if (run.settling || !isCiFinished(run.state)) return run;
                    const token =
                        this.#ciDismissTokens.get(run) ??
                        `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll('-', '');
                    this.#ciDismissTokens.set(run, token);
                    return { ...run, dismissToken: token };
                })
            ),
        };
    }

    async rerunChatCi(projectId: ProjectId, chatId: ChatId, id: string): Promise<void> {
        const rootId = this.#rootChatId(projectId, chatId);
        this.#ciRuns = this.#ciRuns.map(run => {
            return run.id === id && run.chatId === rootId ? restartedFixtureCi(run) : run;
        });
        this.#emit(projectId, { type: 'chat.ci.changed', chatId: rootId });
    }

    /** The folder a git read names and what the fixture's git says of it, and the worktree when the read names one (judged as the daemon judges a place). */
    #gitPlace(projectId: ProjectId, { folderId, workspaceId }: PlaceRef) {
        const project = this.#project(projectId);
        const folder = project.folders.find(candidate => candidate.id === folderId);

        if (!folder) throw new TransportError(`Folder ${folderId} does not exist`, 404);

        return {
            folder,
            head: this.#data.git[folder.path],
            workspace: workspaceId === undefined ? undefined : this.#workspaceOf(project, workspaceId, folderId),
        };
    }

    async getChatWorkspaceRemoval(chatId: ChatId): Promise<ChatWorkspaceRemoval> {
        const chat = this.#data.chats.find(candidate => candidate.id === chatId);

        if (!chat) throw new TransportError(`No such chat: ${chatId}`, 404);

        return this.#removal(chat);
    }

    #isStandaloneWorktree(path: string): boolean {
        return Object.values(this.#data.worktreeEdits ?? {}).some(edits =>
            edits.created.some(tree => tree.path === path)
        );
    }

    /** The worktree of the chat as the folder's list has it, and the folder. */
    #listedWorktree(chat: Chat) {
        const { workspace } = chat;
        const project = this.#data.projects.find(candidate => candidate.id === chat.projectId);
        const folder = project?.folders.find(candidate => candidate.id === workspace?.folderId);
        const row =
            project &&
            fixtureProjectWorktrees(project, this.#data)
                .find(group => group.folderId === folder?.id)
                ?.worktrees.find(worktree => worktree.path === workspace?.path);

        return { folder, row };
    }

    /**
     * What removing the chat's worktree with it would take, as the daemon says it: offered for the last active chat of a worktree Clowdy made, for a chat or on its own. Archived
     * chats do not hold it. A worktree the fixture does not list is a clean one whose work is merged.
     */
    #removal(chat: Chat): ChatWorkspaceRemoval {
        const { workspace } = chat;

        if (!workspace) return { removable: false };

        const { folder, row } = this.#listedWorktree(chat);
        const branch = workspace.branch ?? row?.branch;
        const place = { path: workspace.path, ...(branch !== undefined && { branch }) };
        const blocked = (blockedReason: string, eligible: boolean): ChatWorkspaceRemoval => ({
            removable: false,
            ...place,
            eligible,
            blockedReason,
        });

        if (chat.sideChat) return blocked('Side chats do not own a worktree', false);
        if (!workspace.managed) return blocked('Clowdy did not make this worktree', false);

        const below = new Set([chat.id, ...this.#threadsBelow(chat).map(thread => thread.id)]);
        const other = this.#data.chats.find(
            each =>
                !each.sideChat &&
                each.workspace?.id === workspace.id &&
                each.archivedAt === undefined &&
                !below.has(each.id)
        );

        if (other) return blocked(`The chat "${other.title}" works in this worktree too`, false);
        if (!workspace.ready) return blocked('The worktree is gone from the disk', false);
        if (!folder) return blocked('The folder of this worktree is gone', true);
        if (row?.locked !== undefined) return blocked('The worktree is locked', true);
        const busyLinked = this.#data.chats.some(
            each => each.workspace?.id === workspace.id && !below.has(each.id) && this.#isChatBusy(each)
        );
        if (row?.active || busyLinked) return blocked('A run is still working in this worktree', true);
        if (row?.blocked === 'other-space') return blocked('Another space or folder has chats in this worktree', true);

        const head = this.#data.git[folder.path];
        const git = fixtureFolderGit(
            folder.path,
            head,
            folder.settings?.baseBranch,
            this.#data.worktreeEdits?.[folder.path]
        );

        if (!git.isRepository) return blocked("Couldn't read the worktree from git", true);

        const read =
            branch === undefined || row?.missing
                ? undefined
                : fixtureGitPullRequest(head, this.#data.pullRequests[folder.path], { branch });
        const found = read?.isRepository ? read.pullRequest : undefined;
        const pullRequest = found?.head === branch ? found : undefined;
        const base = row?.base ?? git.defaultBranch;
        const changes = row?.changes ?? 0;
        const submodules = row?.submodules ?? false;
        const missing = row?.missing ?? false;
        const branchIntegrated = (row?.merged ?? true) || pullRequest?.state === 'merged';
        const isBaseBranch =
            branch !== undefined &&
            [base, git.defaultBranch, folder.settings?.baseBranch].some(
                name => name === branch || name === `origin/${branch}`
            );
        const open = pullRequest?.state === 'open' || pullRequest?.state === 'draft';
        // A branch with a pull request was pushed.
        const hasOriginBranch =
            branch !== undefined &&
            (pullRequest !== undefined ||
                Boolean(git.branches.some(each => each.remote && each.name === `origin/${branch}`)));
        const safe = changes === 0 && !submodules && branchIntegrated && !open && !isBaseBranch;

        return {
            removable: safe && !missing,
            ...place,
            eligible: true,
            safe,
            changes,
            submodules,
            missing,
            ...(base !== undefined && { base }),
            branchIntegrated,
            isBaseBranch,
            stranded: branch === undefined && !branchIntegrated,
            hasOriginBranch,
            unpushed: branch !== undefined && !branchIntegrated && !hasOriginBranch,
            ...(pullRequest && {
                pullRequest: {
                    number: pullRequest.number,
                    title: pullRequest.title,
                    url: pullRequest.url,
                    state: pullRequest.state,
                },
            }),
        };
    }

    /** Why `chat.delete` or `chat.setArchived` may not remove the chat's worktree, as the daemon refuses it; nothing when it may, or when it was not asked to. */
    #removalProblem(
        chat: Chat,
        command: Pick<Extract<CommandInput, { type: 'chat.delete' }>, 'removeWorkspace' | 'workspaceRemoval'>
    ): Outcome | undefined {
        const { removeWorkspace, workspaceRemoval: options } = command;

        if (removeWorkspace !== true)
            return options && fail('invalid', 'The choices of a worktree removal need removeWorkspace');

        const removal = this.#removal(chat);

        if (!removal.eligible || removal.blockedReason !== undefined)
            return fail('conflict', removal.blockedReason ?? 'This chat has no worktree to remove');

        if (!options) return removal.removable ? undefined : fail('conflict', 'The worktree cannot be removed');

        if (!options.discard && removal.changes)
            return fail('conflict', 'The worktree has changes that are not committed');

        if (!options.discard && removal.submodules) return fail('conflict', 'The worktree has submodules checked out');

        return options.deleteBranch && removal.isBaseBranch
            ? fail('conflict', `${removal.branch} is a base or default branch and cannot be deleted`)
            : undefined;
    }

    /** The worktree goes, and its branch unless it is kept. The chats that still point at it, archived ones, are told that it is gone. */
    #removeChatWorktree(chat: Chat, deleteBranch: boolean): void {
        const { workspace } = chat;
        const { folder, row } = this.#listedWorktree(chat);

        if (!workspace || !folder) return;

        const edits = this.#worktreeEdits(folder.path);
        const branch = workspace.branch ?? row?.branch;

        edits.removed.push(workspace.path);
        if (branch !== undefined) (deleteBranch ? edits.deleted : edits.kept).push(branch);
        this.#opened.delete(workspace.id);

        for (const linked of this.#data.chats.filter(each => each.workspace?.id === workspace.id)) {
            if (linked.sideChat) {
                linked.folderId = linked.folderId ?? workspace.folderId;
                delete linked.workspace;
                delete linked.lastRun;
            } else {
                linked.workspace = { ...linked.workspace!, ready: false };
            }
            this.#emit(linked.projectId, { type: 'chat.upserted', chat: linked });
        }
    }

    #worktreeEdits(path: string) {
        const edits = (this.#data.worktreeEdits ??= {});

        return (edits[path] ??= { created: [], removed: [], deleted: [], kept: [] });
    }

    #createWorktree(command: Extract<CommandInput, { type: 'workspace.create' }>): Outcome {
        const project = this.#data.projects.find(candidate => candidate.id === command.projectId);

        if (!project) return fail('not_found', `Space ${command.projectId} does not exist`);

        const problem = branchPrefixProblem(command.branchPrefix) ?? branchNameProblem(command.branchName);

        if (problem) return fail('invalid', problem);

        const folder = project.folders.find(candidate => candidate.id === command.folderId);

        if (!folder) return fail('invalid', `Folder ${command.folderId} does not belong to space ${project.id}`);

        const group = fixtureProjectWorktrees(project, this.#data).find(candidate => candidate.folderId === folder.id);
        const edits = this.#worktreeEdits(folder.path);
        const git = fixtureFolderGit(folder.path, this.#data.git[folder.path], folder.settings?.baseBranch, edits);

        if (!git.isRepository)
            return fail('invalid', 'A worktree needs the root of a git repository, and this folder is not one');

        const branch = `${branchPrefixOf(command.branchPrefix)}/${command.branchName}`;

        if (
            group?.worktrees.some(worktree => worktree.branch === branch) ||
            git.branches.some(candidate => !candidate.remote && candidate.name === branch)
        )
            return fail('conflict', `The branch name ${branch} is taken`);

        const id = this.#id('wks');
        const path = `${FIXTURE_WORKSPACES_ROOT}/${id}/${group?.name ?? 'folder'}`;

        edits.deleted = edits.deleted.filter(name => name !== branch);
        edits.created.push({ path, branch });
        this.#opened.set(id, {
            projectId: project.id,
            workspace: { id, path, branch, folderId: folder.id, managed: true, ready: true },
        });

        return ok({ path, branch });
    }

    /**
     * `workspace.remove` as the daemon answers it, from what `getProjectWorktrees` describes: a worktree the folder's repository lists goes, and the reads then answer as if git no
     * longer had it (`FixtureData.removed`). Refused, in the daemon's words, for the folder's own checkout, a locked worktree, one a chat works in and a changed tree without
     * `discard`; the branch goes only with `deleteBranch` and otherwise stays as a local branch. A row `workspace.open` answered for it goes with it. The fixtures keep no files, so
     * a changed tree is what `changes` and `submodules` say.
     */
    #removeWorktree(command: Extract<CommandInput, { type: 'workspace.remove' }>): Outcome {
        const data = this.#data;
        const project = data.projects.find(candidate => candidate.id === command.projectId);

        if (!project) return fail('not_found', `Space ${command.projectId} does not exist`);

        const folder = project.folders.find(candidate => candidate.id === command.folderId);

        if (!folder) return fail('invalid', `Folder ${command.folderId} does not belong to space ${command.projectId}`);

        if (!command.path.startsWith('/')) return fail('invalid', 'The path of a worktree must be absolute');

        const group = fixtureProjectWorktrees(project, data).find(candidate => candidate.folderId === folder.id);

        if (!group?.isRepository)
            return fail('invalid', 'A worktree needs the root of a git repository, and this folder is not one');

        const listed = group.worktrees.find(candidate => candidate.path === command.path);
        const linkedHere = data.chats.filter(
            chat =>
                chat.projectId === project.id &&
                chat.workspace?.folderId === folder.id &&
                chat.workspace.path === command.path
        );
        if (
            command.forgetMissing &&
            (!command.chatDisposition ||
                command.expectedChatIds === undefined ||
                command.deleteBranch ||
                command.discard ||
                command.tidy)
        )
            return fail(
                'invalid',
                'Finishing a missing worktree requires confirmed chats and leaves files and branch untouched'
            );
        const mainLinkedHere = linkedHere.filter(chat => !chat.sideChat);
        if (command.forgetMissing && listed) return fail('conflict', 'Git lists this worktree again');
        if (!listed && (!command.forgetMissing || !mainLinkedHere.length))
            return fail('conflict', 'Git does not list it as a worktree of the folder');
        if (
            command.forgetMissing &&
            data.chats.some(chat => {
                const place = chat.workspace;
                return (
                    place &&
                    place.id !== linkedHere[0]?.workspace?.id &&
                    (place.path === command.path || place.path.startsWith(`${command.path}/`))
                );
            })
        )
            return fail('conflict', 'Another space or folder has chats in this worktree');
        const worktree = listed ?? {
            path: command.path,
            head: '',
            main: false,
            missing: true,
            changes: 0,
            submodules: false,
            managed: false,
            chats: mainLinkedHere.map(chat => ({
                id: chat.id,
                title: chat.title,
                archived: chat.archivedAt !== undefined,
            })),
        };

        if (
            command.expectedBranch &&
            (worktree.branch !== command.expectedBranch.name || worktree.headOid !== command.expectedBranch.commit)
        )
            return fail('conflict', 'The branch changed. Try again');

        if (command.expectedChatIds !== undefined && !command.chatDisposition) {
            return fail('invalid', 'Expected chats require a chat disposition');
        }

        if (command.tidy && (command.discard || command.chatDisposition === 'delete')) {
            return fail('invalid', 'Tidy up cannot discard changes or delete chats');
        }
        if (command.tidy && command.chatDisposition === 'archive' && command.expectedChatIds === undefined) {
            return fail('invalid', 'Tidy up requires the confirmed chat IDs when archiving');
        }

        const linked = data.chats.filter(chat => worktree.chats.some(each => each.id === chat.id));
        const affected = [
            ...new Map(
                linked.flatMap(chat => [chat, ...this.#threadsBelow(chat)]).map(chat => [chat.id, chat])
            ).values(),
        ];
        if (command.expectedChatIds !== undefined) {
            const expected = new Set(command.expectedChatIds);
            if (expected.size !== affected.length || affected.some(chat => !expected.has(chat.id))) {
                return fail('conflict', 'The chats linked to this worktree changed. Try again');
            }
        }
        const depths = new Map(affected.map(chat => [chat.id, this.#threadsBelow(chat).length]));
        affected.sort((a, b) => (depths.get(a.id) ?? 0) - (depths.get(b.id) ?? 0));
        const busy = worktree.chats.find(chat => !chat.archived);

        if (busy && !command.chatDisposition)
            return fail('conflict', `The chat "${busy.title}" works in this worktree`);
        const sideChatsHere = linkedHere.filter(chat => chat.sideChat);
        if ((command.chatDisposition ? affected : linked).some(chat => this.#isChatBusy(chat))) {
            return fail('conflict', 'The agents of this chat or of its threads are still working. Stop them first.');
        }
        if (sideChatsHere.some(chat => this.#isChatBusy(chat))) {
            return fail('conflict', 'A run is still working in this worktree');
        }

        if (worktree.active) return fail('conflict', 'A run is still working in this worktree');

        if (worktree.main) return fail('conflict', "That is the folder's own checkout");

        if (
            worktree.blocked === 'main' ||
            data.projects.some(each =>
                each.folders.some(
                    candidate => candidate.path === worktree.path || candidate.path.startsWith(`${worktree.path}/`)
                )
            )
        ) {
            return fail('conflict', 'That is another folder of the space');
        }
        if (worktree.blocked === 'other-space') {
            return fail('conflict', 'Another space or folder has chats in this worktree');
        }
        if (
            command.deleteBranch &&
            worktree.branch &&
            group.worktrees.some(each => each.path !== worktree.path && each.branch === worktree.branch)
        ) {
            return fail('conflict', 'The branch is checked out in another worktree');
        }

        if (command.tidy) {
            if (worktree.missing || worktree.merged !== true || worktree.base === undefined) {
                return fail('conflict', 'The worktree is not present and merged into its base');
            }
            if (
                command.deleteBranch &&
                worktree.branch !== undefined &&
                (worktree.branch === worktree.base ||
                    worktree.branch === worktree.base.slice(worktree.base.indexOf('/') + 1))
            ) {
                return fail('conflict', 'The base branch cannot be deleted by Tidy up');
            }
        }

        if (worktree.locked !== undefined) return fail('conflict', 'The worktree is locked');

        if (!worktree.missing && command.discard !== true && (worktree.changes > 0 || worktree.submodules)) {
            return fail(
                'conflict',
                worktree.changes > 0
                    ? 'The worktree has changes that are not committed'
                    : 'The worktree has submodules checked out'
            );
        }

        if (command.chatDisposition === 'archive') {
            const now = Date.now();
            for (const chat of affected) {
                if (chat.archivedAt === undefined) {
                    chat.archivedAt = now;
                    this.#emit(chat.projectId, { type: 'chat.upserted', chat });
                }
            }
        } else if (command.chatDisposition === 'delete') {
            this.#deleteChats(affected);
        }

        for (const sideChat of sideChatsHere) {
            sideChat.folderId = sideChat.folderId ?? folder.id;
            delete sideChat.workspace;
            delete sideChat.lastRun;
            this.#emit(sideChat.projectId, { type: 'chat.upserted', chat: sideChat });
        }

        const edits = this.#worktreeEdits(folder.path);
        const deleted = command.deleteBranch === true && worktree.branch !== undefined;

        if (listed) edits.removed.push(worktree.path);

        if (worktree.branch !== undefined) (deleted ? edits.deleted : edits.kept).push(worktree.branch);

        for (const [id, opened] of this.#opened) {
            if (opened.workspace.path === worktree.path) this.#opened.delete(id);
        }

        return ok({ path: worktree.path, branchDeleted: deleted });
    }

    async getProjectSnapshot(projectId: ProjectId, query?: ProjectSnapshotQuery): Promise<ProjectSnapshot> {
        const project = this.#project(projectId);
        const data = this.#data;
        const omitTasks = query?.omitTasks === true;
        const chatIds = new Set(data.chats.filter(chat => chat.projectId === projectId).map(chat => chat.id));
        const runIds = new Set(data.runs.filter(run => run.projectId === projectId).map(run => run.id));

        return structuredClone({
            cursor: this.#cursor,
            project,
            statuses: omitTasks ? [] : (data.statuses[projectId] ?? DEFAULT_STATUSES),
            labels: omitTasks ? [] : data.labels.filter(label => label.projectId === projectId),
            chats: data.chats.filter(chat => chat.projectId === projectId),
            // Like the daemon, which leaves the archive out: `getArchivedTasks` pages it.
            tasks: omitTasks
                ? []
                : data.tasks.filter(task => task.projectId === projectId && task.archivedAt === undefined),
            runs: data.runs
                .filter(run => run.projectId === projectId)
                .map(({ result, ...run }) =>
                    query?.omitResults && run.parentRunId
                        ? { ...run, ...(result && { hasResult: true }) }
                        : { ...run, ...(result !== undefined && { result }) }
                ),
            chatTaskLinks: data.chatTaskLinks.filter(link => chatIds.has(link.chatId)),
            runTaskLinks: data.runTaskLinks.filter(link => runIds.has(link.runId)),
            ...((this.#draftSyncEnabled || this.#composerDrafts.size > 0 || this.#newChatDrafts.size > 0) && {
                composerDrafts: [...this.#composerDrafts.values()].filter(draft => draft.projectId === projectId),
                newChatDrafts: [...this.#newChatDrafts.values()].filter(draft => draft.projectId === projectId),
            }),
            ...(this.#uiOrders.has(projectId) && { uiOrder: structuredClone(this.#uiOrders.get(projectId)!) }),
            worktreeNames: this.#worktreeNames.get(projectId) ?? { names: [], revision: 0 },
        });
    }

    subscribe(
        cursor: number,
        onEvent: (event: ClowdyEvent) => void,
        onStatus: (status: FeedStatus) => void
    ): () => void {
        let active = true;
        // Events arrive on their own turn, as they would over the network.
        const deliver = (event: ClowdyEvent) => queueMicrotask(() => active && onEvent(event));

        this.#subscribers.add(deliver);
        this.#log.filter(event => event.cursor > cursor).forEach(deliver);
        queueMicrotask(() => active && onStatus('connected'));

        if (this.#timeline && !this.#timelineStarted) {
            this.#timelineStarted = true;
            this.#runTimeline();
        }

        return () => {
            active = false;
            this.#subscribers.delete(deliver);
        };
    }

    async command(command: CommandInput): Promise<CommandResult> {
        const requestId = crypto.randomUUID();
        // A chat on a branch of the folder's checkout waits for the switch, as the daemon's does (`&branches=slow` makes it take a while).
        const outcome =
            command.type === 'chat.create' && command.workspace?.mode === 'main'
                ? await this.#createOnBranch(command, command.workspace.branch)
                : this.#apply(command);

        return outcome.ok
            ? { ok: true, requestId, data: outcome.data }
            : { ok: false, requestId, error: outcome.error };
    }

    async getChildResults(runId: RunId): Promise<Record<RunId, string>> {
        return Object.fromEntries(
            this.#data.runs.flatMap(run => (run.parentRunId === runId && run.result ? [[run.id, run.result]] : []))
        );
    }

    async getPromptSuggestion(): Promise<null> {
        return null;
    }

    async getItems(target: StreamTarget, afterSeq = 0): Promise<StreamItem[]> {
        const runId =
            'runId' in target
                ? target.runId
                : this.#data.chats.find(chat => chat.id === target.chatId)?.orchestratorRunId;

        return structuredClone((runId ? (this.#data.items[runId] ?? []) : []).filter(item => item.seq > afterSeq));
    }

    /**
     * `chat.create` with `{ mode: 'main', branch }`, as the daemon answers it: the agent and the folder are judged first, then the folder's checkout is switched with the rules of the
     * Changes sidebar's switch (`switchGitBranch`: the same refusals, in the same words, as `conflict` with `details.hint`), and only then is the chat made, as the folder's own checkout
     * with no worktree; a refusal makes no chat. The answer carries the switch's `warning` when it had one.
     */
    async #createOnBranch(command: Extract<CommandInput, { type: 'chat.create' }>, branch: string): Promise<Outcome> {
        const project = this.#data.projects.find(candidate => candidate.id === command.projectId);

        if (!project) return fail('not_found', `Space ${command.projectId} does not exist`);

        const refused = this.#refuseEngine(command.engine);

        if (refused) return refused;

        const folder =
            command.folderId === undefined
                ? mainFolder(project)
                : project.folders.find(candidate => candidate.id === command.folderId);

        if (!folder) return fail('invalid', `Folder ${command.folderId} does not belong to space ${command.projectId}`);

        let warning: string | undefined;

        try {
            ({ warning } = await this.switchGitBranch(project.id, { folderId: folder.id }, branch));
        } catch (error) {
            if (!(error instanceof TransportError)) throw error;

            return fail(
                error.status === 409 ? 'conflict' : 'invalid',
                error.message,
                error.hint === undefined ? undefined : { hint: error.hint }
            );
        }

        const { workspace: _branch, ...own } = command;
        const made = this.#apply(own);

        return made.ok && warning !== undefined ? ok({ ...(made.data as object), warning }) : made;
    }

    #taskFiles = new Map<string, import('@clowdy/protocol').TaskAttachment>();
    #taskEvents = new Map<TaskId, TaskEvent[]>();

    #statusNameOf(projectId: ProjectId, statusId: string): string {
        const statuses = this.#data.statuses[projectId] ?? DEFAULT_STATUSES;
        return statuses.find(status => status.id === statusId)?.name ?? statusId;
    }

    #ensureTaskEvents(task: Task): TaskEvent[] {
        let list = this.#taskEvents.get(task.id);
        if (!list) {
            list = [
                {
                    id: `evt_created_${task.id}`,
                    taskId: task.id,
                    actor: task.createdBy,
                    kind: 'created',
                    createdAt: task.createdAt,
                },
            ];
            if (task.id === 't-32') {
                list.push({
                    id: 'evt_demo_t32_status',
                    taskId: task.id,
                    actor: { kind: 'run', runId: 'r-orch-1' },
                    kind: 'edited',
                    field: 'status',
                    from: 'To do',
                    to: 'In progress',
                    createdAt: task.createdAt + 60_000,
                });
            }
            this.#taskEvents.set(task.id, list);
        }
        return list;
    }

    #appendTaskEvent(task: Task, entry: Omit<TaskEvent, 'id' | 'taskId'>): void {
        const list = this.#ensureTaskEvents(task);
        list.push({
            id: this.#id('evt'),
            taskId: task.id,
            ...entry,
        });
    }

    #recordUpdateEvents(before: Task, after: Task): void {
        const now = after.updatedAt;
        const push = (field: TaskEventField, from?: string, to?: string) =>
            this.#appendTaskEvent(after, {
                actor: { kind: 'user' },
                kind: 'edited',
                field,
                ...(from !== undefined && { from }),
                ...(to !== undefined && { to }),
                createdAt: now,
            });
        if (before.title !== after.title) push('title', before.title, after.title);
        if (before.description !== after.description) push('description');
        if (before.statusId !== after.statusId) {
            push(
                'status',
                this.#statusNameOf(after.projectId, before.statusId),
                this.#statusNameOf(after.projectId, after.statusId)
            );
        }
        if (before.priority !== after.priority) push('priority', before.priority, after.priority);
        if (before.estimate !== after.estimate) push('estimate', before.estimate, after.estimate);
        if (before.assigneeUserId !== after.assigneeUserId) {
            push('assignee', before.assigneeUserId, after.assigneeUserId);
        }
        if (before.parentId !== after.parentId) {
            const parentKey = (id: string | undefined) =>
                id ? this.#data.tasks.find(candidate => candidate.id === id)?.key : undefined;
            push('parent', parentKey(before.parentId), parentKey(after.parentId));
        }
        if ((before.labelIds ?? []).join() !== (after.labelIds ?? []).join()) push('labels');
        if (before.dependsOn.join() !== after.dependsOn.join()) push('dependencies');
        if (JSON.stringify(before.references ?? []) !== JSON.stringify(after.references ?? [])) push('references');
    }
    #removedTaskFiles = new Map<string, import('@clowdy/protocol').TaskAttachment>();
    #taskDemoSeeded = false;
    async uploadTaskAttachment(taskId: TaskId, file: File): Promise<import('@clowdy/protocol').TaskAttachment> {
        const attachment: import('@clowdy/protocol').TaskAttachment = {
            id: crypto.randomUUID(),
            taskId,
            name: file.name,
            mediaType: file.type,
            size: file.size,
            createdAt: Date.now(),
            createdBy: { kind: 'user' },
        };
        this.#taskFiles.set(attachment.id, attachment);
        const task = this.#data.tasks.find(task => task.id === taskId);
        if (task) this.#emit(task.projectId, { type: 'task.attachment.upserted', attachment });
        return attachment;
    }
    async getTaskAttachment(_taskId: TaskId, _attachmentId: string): Promise<Blob> {
        return new Blob(
            [
                '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="#ed8c6a"/><text x="28" y="105" font-size="28">Task panel</text></svg>',
            ],
            { type: 'image/svg+xml' }
        );
    }

    async getTaskDetail(taskId: TaskId): Promise<TaskDetail> {
        const data = this.#data;
        const task = data.tasks.find(candidate => candidate.id === taskId);

        // Like the daemon, which answers 404 for a task it does not have.
        if (!task) throw new TransportError(`No such task: ${taskId}`, 404);

        if (!this.#taskDemoSeeded && taskId === data.tasks[0]?.id) {
            this.#taskDemoSeeded = true;
            for (const file of [
                { id: 'att_demo_image', name: 'Task panel.png', mediaType: 'image/png', size: 153600 },
                { id: 'att_demo_pdf', name: 'Product brief.pdf', mediaType: 'application/pdf', size: 3072 },
            ])
                this.#taskFiles.set(file.id, { ...file, taskId, createdAt: 1, createdBy: { kind: 'user' } });
        }
        return structuredClone({
            taskId,
            task,
            attachments: [...this.#taskFiles.values()].filter(file => file.taskId === taskId),
            events: this.#ensureTaskEvents(task),
            chatIds: data.chatTaskLinks.filter(link => link.taskId === taskId).map(link => link.chatId),
            runIds: data.runTaskLinks.filter(link => link.taskId === taskId).map(link => link.runId),
            artifacts: data.artifacts.filter(artifact => artifact.taskId === taskId),
        });
    }

    async getTaskDetailByKey(projectId: ProjectId, key: string): Promise<TaskDetail> {
        const project = this.#project(projectId);
        const match = /^(.+)-(\d+)$/.exec(key);
        // As the daemon reads a key: the project's own prefix in any case and a number it has, the archived tasks included; anything else is a 404.
        const task =
            match && match[1].toUpperCase() === project.taskPrefix.toUpperCase()
                ? this.#data.tasks.find(
                      candidate => candidate.projectId === projectId && candidate.number === Number(match[2])
                  )
                : undefined;

        if (!task) throw new TransportError(`No such task: ${key}`, 404);

        return this.getTaskDetail(task.id);
    }

    async getTaskComments(taskId: TaskId, page?: PageQuery): Promise<TaskCommentsPage> {
        return this.#tasks.commentsPage(taskId, page);
    }

    async getArchivedTasks(projectId: ProjectId, page?: PageQuery): Promise<TaskArchivePage> {
        return this.#tasks.archivedPage(projectId, page);
    }

    async getDocsTree(projectId: ProjectId, workspaceId?: WorkspaceId): Promise<DocsTree> {
        const project = this.#project(projectId);
        const workspace = workspaceId === undefined ? undefined : this.#workspaceOf(project, workspaceId);

        // Every fixture folder exists; one with no source has none, and reading does not make one. The worktree's folder lists the worktree's documents.
        return project.folders.map(folder => {
            const root = this.#rootOf(folder, workspace);

            return {
                folderId: folder.id,
                sources: docsSources({
                    work: this.#data.work?.[root] ?? this.#data.work?.[folder.path],
                    documents: this.#data.docs[root] ?? this.#data.docs[folder.path],
                    briefback: this.#data.briefback[root] ?? this.#data.briefback[folder.path],
                }),
            };
        });
    }

    async getProjectFiles(
        projectId: ProjectId,
        query: string,
        limit = 40,
        workspaceId?: WorkspaceId
    ): Promise<ProjectFileMatch[]> {
        const words = query.toLowerCase().split(/\s+/).filter(Boolean);
        const project = this.#data.projects.find(candidate => candidate.id === projectId);

        if (!project) return [];

        const workspace = workspaceId === undefined ? undefined : this.#workspaceOf(project, workspaceId);

        // Like the daemon: every folder's files (the worktree's in place of its folder's), including visible doc dot-folders, the folder's name counting as part of the path when there are several.
        const names = folderNames(project.folders);
        const several = project.folders.length > 1;
        const found = project.folders.flatMap((folder, index) => {
            const root = this.#rootOf(folder, workspace);
            const work = Object.keys(this.#data.work?.[root] ?? this.#data.work?.[folder.path] ?? {}).map(
                path => `.clowdy/work/${path}`
            );
            const docs = Object.keys(this.#data.docs[root] ?? this.#data.docs[folder.path] ?? {}).map(
                path => `.clowdy/docs/${path}`
            );
            const briefback = Object.keys(this.#data.briefback[root] ?? this.#data.briefback[folder.path] ?? {}).map(
                path => `.briefback/${path}`
            );
            const paths = [
                ...new Set([
                    ...(this.#data.files[root] ?? this.#data.files[folder.path] ?? []),
                    ...work,
                    ...docs,
                    ...briefback,
                ]),
            ];

            return paths.map(path => ({
                folderId: folder.id,
                path,
                searched: several ? `${names[index]}/${path}` : path,
            }));
        });

        return found
            .filter(file => words.every(word => file.searched.toLowerCase().includes(word)))
            .slice(0, limit)
            .map(({ folderId, path }) => ({ folderId, path }));
    }

    async resolvePath(projectId: ProjectId, place: PlaceRef, path: string): Promise<ResolvedPath> {
        const project = this.#project(projectId);
        const folder = project.folders.find(candidate => candidate.id === place.folderId);

        if (!folder) throw new TransportError(`Folder ${place.folderId} does not exist`, 404);

        const workspace =
            place.workspaceId === undefined ? undefined : this.#workspaceOf(project, place.workspaceId, place.folderId);
        const root = this.#rootOf(folder, workspace).replace(/\/+$/, '');
        const written = path === '~' ? '/Users/dev' : path.startsWith('~/') ? `/Users/dev/${path.slice(2)}` : path;
        const absolute = written.startsWith('/') ? written : `${root}/${written}`;
        const parts: string[] = [];

        for (const part of absolute.split('/')) {
            if (part === '..') parts.pop();
            else if (part && part !== '.') parts.push(part);
        }

        const resolved = `/${parts.join('/')}`;

        // The fixture models only its project trees, so it cannot decide whether another path exists.
        if (resolved !== root && !resolved.startsWith(`${root}/`))
            throw new TransportError('Path is outside the fixture filesystem', 503);

        const relative = resolved === root ? '' : resolved.slice(root.length + 1);
        if (!relative) return { path: resolved, kind: 'directory', relative };

        const entries = await this.fileSystem(projectId, place.folderId, place.workspaceId).list('');
        const entry = entries.find(candidate => candidate.path === relative);

        return entry ? { path: resolved, kind: entry.kind, relative } : { path: resolved, kind: null, relative: null };
    }

    async getImageAtPath(projectId: ProjectId, place: PlaceRef, path: string, signal?: AbortSignal): Promise<Blob> {
        const resolved = await this.resolvePath(projectId, place, path);
        if (resolved.kind !== 'file' || resolved.relative === null) throw new TransportError('Image not found', 404);
        const file = await this.fileSystem(projectId, place.folderId, place.workspaceId).read(
            resolved.relative,
            signal
        );
        if (file.kind === 'binary') return file.blob;
        return new Blob([file.text], { type: /\.svg$/i.test(resolved.relative) ? 'image/svg+xml' : 'text/plain' });
    }

    async getFileAtPath(projectId: ProjectId, place: PlaceRef, path: string, signal?: AbortSignal): Promise<Blob> {
        const resolved = await this.resolvePath(projectId, place, path);
        if (resolved.kind !== 'file' || resolved.relative === null) throw new TransportError('File not found', 404);
        const file = await this.fileSystem(projectId, place.folderId, place.workspaceId).read(
            resolved.relative,
            signal
        );
        return file.kind === 'binary' ? file.blob : new Blob([file.text], { type: 'application/octet-stream' });
    }

    async createFilePreview(projectId: ProjectId, place: PlaceRef, path: string): Promise<{ url: string }> {
        if (!isSafeRelativePath(path) || path.includes('\\') || path.includes(':') || /^~(?:\/|$)/.test(path))
            throw new TransportError('The preview path must be relative to the folder', 400);
        await this.getFileAtPath(projectId, place, path);
        const encoded = path.split('/').map(encodeURIComponent).join('/');
        return { url: `http://127.0.0.1:41999/p/fixture/${encoded}` };
    }

    fileSystem(projectId: ProjectId, folderId: FolderId, workspaceId?: WorkspaceId): ProjectFileSystem {
        const project = this.#project(projectId);
        const folder = project.folders.find(candidate => candidate.id === folderId);

        if (!folder) throw new TransportError(`Folder ${folderId} does not exist`, 404);

        const workspace = workspaceId === undefined ? undefined : this.#workspaceOf(project, workspaceId, folderId);
        const key = workspaceId ?? folderId;
        let fileSystem = this.#fileSystems.get(key);

        if (!fileSystem) {
            // The folder's documents are files like the others, below the roots of their sources: `.clowdy/work`, `.clowdy/docs`, `.briefback`.
            const below = (root: string, files: Record<string, string> | undefined) =>
                Object.entries(files ?? {}).map(([path, text]) => [`${root}/${path}`, text] as const);
            const root = this.#rootOf(folder, workspace);
            const documents = Object.fromEntries([
                ...below('.clowdy/work', this.#data.work?.[root] ?? this.#data.work?.[folder.path]),
                ...below('.clowdy/docs', this.#data.docs[root] ?? this.#data.docs[folder.path]),
                ...below('.briefback', this.#data.briefback[root] ?? this.#data.briefback[folder.path]),
            ]);

            // The folder lists the servers of `fixtureServers.ts` in the launch file a project has; one that lists none has no such file.
            const launchFile = this.#servers.launchFile(projectId);

            fileSystem = new MemoryFileSystem({
                ...fixtureFileContents(this.#data.files[root] ?? this.#data.files[folder.path] ?? []),
                ...documents,
                ...(this.#data.binaryFiles?.[root] ?? this.#data.binaryFiles?.[folder.path]),
                ...(launchFile !== undefined && { '.clowdy/launch.json': launchFile }),
            });
            this.#fileSystems.set(key, fileSystem);
        }

        return fileSystem;
    }

    async uploadAttachment(projectId: ProjectId, file: File): Promise<Attachment> {
        this.#project(projectId);

        if (file.size > MAX_ATTACHMENT_BYTES) throw new TransportError(`${file.name} is over the size limit`, 413);

        const attachment: Attachment = {
            id: this.#id('a'),
            name: file.name,
            mediaType: file.type || 'application/octet-stream',
            size: file.size,
        };

        this.#files.set(attachment.id, { projectId, attachment, blob: file, sent: false });

        return structuredClone(attachment);
    }

    async getToolImage(_runId: RunId, _itemId: string, imageId: string): Promise<Blob> {
        if (!imageId.startsWith(FIXTURE_SHOT_PREFIX) && !imageId.startsWith(FIXTURE_GEN_PREFIX))
            throw new Error('Image not found');

        return fixtureScreenshot(imageId);
    }

    async getAttachment(projectId: ProjectId, attachmentId: string): Promise<Blob> {
        const stored = this.#files.get(attachmentId);

        if (stored?.projectId !== projectId) throw new TransportError('No such attachment', 404);

        return stored.blob;
    }

    async getProjectIcon(projectId: ProjectId): Promise<Blob | undefined> {
        const project = this.#data.projects.find(candidate => candidate.id === projectId);
        // Like the daemon: the main folder's icon, and none for the personal space.
        const svg = project && !project.personal ? this.#data.icons[mainFolder(project).path] : undefined;

        return svg === undefined ? undefined : new Blob([svg], { type: 'image/svg+xml' });
    }

    async deleteAttachment(projectId: ProjectId, attachmentId: string): Promise<void> {
        const stored = this.#files.get(attachmentId);

        if (stored?.projectId !== projectId) throw new TransportError('No such attachment', 404);

        if (stored.sent) throw new TransportError('The file was sent already', 409);

        this.#files.delete(attachmentId);
    }

    readonly #annotationBindings = new Map<string, string>();
    readonly #annotationDraftStates = new Map<string, import('./transport').AnnotationDraftState>();

    async getAnnotationDraftState(
        projectId: ProjectId,
        draftId: string
    ): Promise<import('./transport').AnnotationDraftState> {
        this.#project(projectId);
        const boundChatId = this.#annotationBindings.get(JSON.stringify([projectId, draftId]));
        const state = this.#annotationDraftStates.get(JSON.stringify([projectId, boundChatId ?? draftId]));
        return structuredClone({ ...(state ?? { revision: 0, annotations: [] }), ...(boundChatId && { boundChatId }) });
    }

    async replaceAnnotationDraftState(
        projectId: ProjectId,
        draftId: string,
        state: import('./transport').AnnotationDraftState
    ): Promise<import('./transport').AnnotationDraftState> {
        this.#project(projectId);
        const boundChatId = this.#annotationBindings.get(JSON.stringify([projectId, draftId]));
        const key = JSON.stringify([projectId, boundChatId ?? draftId]);
        const current = this.#annotationDraftStates.get(key);
        if ((current?.revision ?? 0) !== state.revision) throw new TransportError('Draft changed', 409);
        const next = structuredClone({ ...state, revision: state.revision + 1 });
        this.#annotationDraftStates.set(key, next);
        return structuredClone(next);
    }

    async deleteAnnotationDraft(projectId: ProjectId, draftId: string): Promise<void> {
        this.#project(projectId);
        const state = await this.getAnnotationDraftState(projectId, draftId);
        if (state.boundChatId) throw new TransportError('This draft belongs to a chat', 409);
        if (state.annotations.length) throw new TransportError('This draft has browser comments', 409);
        const prefix = `${projectId}\0${draftId}\0`;
        if ([...this.#annotationPins].some(([key, state]) => key.startsWith(prefix) && state === 'active'))
            throw new TransportError('A capture is still in progress', 409);
        this.#discardedAnnotationDrafts.add(`${projectId}\0${draftId}`);
        const parsed = parseNewChatDraftKey(projectId, draftId);
        if (parsed && !parsed.ask && this.#newChatDrafts.delete(`${projectId}\0${parsed.id}`)) {
            this.#emit(projectId, { type: 'newChatDraft.deleted', draftId: parsed.id });
        }
    }

    async getAnnotationDraft(
        projectId: ProjectId,
        draftId: string
    ): Promise<import('./transport').AnnotationDraftStatus> {
        this.#project(projectId);
        const chatId = this.#annotationBindings.get(JSON.stringify([projectId, draftId]));
        if (chatId) return { state: 'bound', chatId };
        return { state: this.#discardedAnnotationDrafts.has(`${projectId}\0${draftId}`) ? 'discarded' : 'unbound' };
    }

    async acquireAnnotationCapture(projectId: ProjectId, draftId: string, pinId: string): Promise<void> {
        this.#project(projectId);
        if (this.#discardedAnnotationDrafts.has(`${projectId}\0${draftId}`))
            throw new TransportError('Draft was discarded', 409);
        const key = `${projectId}\0${draftId}\0${pinId}`;
        if (this.#annotationPins.get(key) === 'released') throw new TransportError('Capture was released', 409);
        this.#annotationPins.set(key, 'active');
    }

    async releaseAnnotationCapture(
        projectId: ProjectId,
        draftId: string,
        pinId: string,
        discard = false
    ): Promise<void> {
        this.#project(projectId);
        const key = `${projectId}\0${draftId}\0${pinId}`;
        if (this.#annotationUploads.has(key)) throw new TransportError('This capture is still uploading', 409);
        if (discard && this.#annotationPins.get(key) === 'active') {
            const image = this.#annotationPinImages.get(key);
            if (image) this.#files.delete(image);
        }
        this.#annotationPins.set(key, 'released');
    }

    async getAnnotationCaptureStatus(
        projectId: ProjectId,
        draftId: string,
        pinId: string
    ): Promise<'active' | 'inactive' | 'missing'> {
        this.#project(projectId);
        const status = this.#annotationPins.get(`${projectId}\0${draftId}\0${pinId}`);
        return status === 'released' ? 'inactive' : (status ?? 'missing');
    }

    async getAnnotationCapture(projectId: ProjectId, draftId: string, pinId: string): Promise<Attachment | null> {
        this.#project(projectId);
        const key = `${projectId}\0${draftId}\0${pinId}`;
        if (this.#annotationPins.get(key) !== 'active') throw new TransportError('Capture is not active', 409);
        const image = this.#annotationPinImages.get(key);
        return image ? structuredClone(this.#files.get(image)!.attachment) : null;
    }

    async cancelAnnotationCapture(projectId: ProjectId, draftId: string, pinId: string): Promise<void> {
        this.#project(projectId);
        const key = `${projectId}\0${draftId}\0${pinId}`;
        if (this.#annotationUploads.has(key)) throw new TransportError('This capture is still uploading', 409);
        if (this.#annotationPinImages.has(key)) throw new TransportError('This capture already has an image', 409);
        this.#annotationPins.set(key, 'released');
    }

    async uploadAnnotationImage(projectId: ProjectId, draftId: string, pinId: string, file: File): Promise<Attachment> {
        const key = `${projectId}\0${draftId}\0${pinId}`;
        if (this.#annotationPins.get(key) !== 'active') throw new TransportError('Capture is not active', 409);
        if (file.size > MAX_BROWSER_COMMENT_IMAGE_BYTES) throw new TransportError('Image exceeds the size limit', 413);
        const verify = async (id: string): Promise<Attachment> => {
            const stored = this.#files.get(id)!;
            if (
                file.name !== stored.attachment.name ||
                (file.type || 'application/octet-stream') !== stored.attachment.mediaType ||
                file.size !== stored.attachment.size
            )
                throw new TransportError('This capture already has a different image', 409);
            const current = new Uint8Array(await file.arrayBuffer());
            const previous = new Uint8Array(await stored.blob.arrayBuffer());
            if (!current.every((byte, index) => byte === previous[index]))
                throw new TransportError('This capture already has a different image', 409);
            return structuredClone(stored.attachment);
        };
        const imageId = this.#annotationPinImages.get(key);
        if (imageId) return verify(imageId);
        const existing = this.#annotationUploads.get(key);
        if (existing) return verify((await existing).id);
        const upload = this.uploadAttachment(projectId, file).then(image => {
            this.#annotationPinImages.set(key, image.id);
            this.#annotationImageDraft.set(image.id, `${projectId}\0${draftId}`);
            return image;
        });
        this.#annotationUploads.set(key, upload);
        try {
            return await upload;
        } finally {
            this.#annotationUploads.delete(key);
        }
    }

    async getAnnotationImage(projectId: ProjectId, draftId: string, imageId: string): Promise<Blob> {
        if (this.#annotationImageDraft.get(imageId) !== `${projectId}\0${draftId}`)
            throw new TransportError('No such image', 404);
        return this.getAttachment(projectId, imageId);
    }

    async getSkills(projectId?: ProjectId): Promise<SkillCatalog> {
        if (projectId !== undefined) this.#project(projectId);

        const entries = this.#data.skills
            .filter(skill => skill.projectId === undefined || skill.projectId === projectId)
            .map(({ projectId: _projectId, ...entry }) => entry);

        const active = this.#systemSkillsEnabled ? entries : entries.filter(entry => entry.source !== 'system');

        return structuredClone({
            entries,
            systemEnabled: this.#systemSkillsEnabled,
            tokens: catalogTokens(active),
            warnings: this.#data.skillWarnings,
        });
    }

    async getMcp(projectId?: ProjectId): Promise<McpCatalog> {
        const project = projectId !== undefined ? this.#project(projectId) : undefined;
        const servers = this.#data.mcpServers.filter(entry =>
            projectId === undefined
                ? entry.scope === 'global'
                : entry.scope === 'project' && entry.projectId === projectId
        );
        const inheritedCount =
            projectId === undefined
                ? 0
                : this.#data.mcpServers.filter(entry => entry.scope === 'global' && entry.enabled).length;
        const folderIds = new Set(project?.folders.map(folder => folder.id));
        const activeAgents = new Set(
            this.#data.agents.filter(agent => agent.enabled && agent.status !== 'missing').map(agent => agent.id)
        );
        const providerConfigs = this.#data.mcpProviderConfigs.filter(
            config =>
                activeAgents.has(config.providerId) &&
                (projectId === undefined
                    ? config.folderId === undefined
                    : config.folderId !== undefined && folderIds.has(config.folderId))
        );
        return structuredClone({
            servers,
            inheritedCount,
            providerConfigs,
            warnings: [],
            configPath: '/Users/dev/.clowdy/.mcp.json',
        });
    }

    async createMcpProviderConfig(input: {
        providerId: string;
        projectId?: ProjectId;
        folderId?: string;
    }): Promise<{ path: string }> {
        if (input.providerId === 'clowdy') {
            if (input.projectId !== undefined) {
                const project = this.#project(input.projectId);
                const folder =
                    (input.folderId ? project.folders.find(candidate => candidate.id === input.folderId) : undefined) ??
                    project.folders[0];
                if (!folder) throw new TransportError('Folder not found', 404);
                return { path: `${folder.path}/.clowdy/.mcp.json` };
            }
            return { path: '/Users/dev/.clowdy/.mcp.json' };
        }
        const project = input.projectId !== undefined ? this.#project(input.projectId) : undefined;
        const folderIds = new Set(project?.folders.map(folder => folder.id));
        const activeAgents = new Set(
            this.#data.agents.filter(agent => agent.enabled && agent.status !== 'missing').map(agent => agent.id)
        );
        const match = this.#data.mcpProviderConfigs.find(
            config =>
                activeAgents.has(config.providerId) &&
                config.providerId === input.providerId &&
                (input.projectId === undefined
                    ? config.folderId === undefined
                    : config.folderId !== undefined &&
                      folderIds.has(config.folderId) &&
                      (input.folderId === undefined || config.folderId === input.folderId))
        );
        if (!match) throw new TransportError(`Provider config ${input.providerId} not found`, 404);
        match.exists = true;
        return { path: match.path };
    }

    async probeMcp(input: import('@clowdy/protocol').McpProbeInput): Promise<import('@clowdy/protocol').McpAuthResult> {
        const entry = this.#data.mcpServers.find(server => server.id === input.id);
        const auth: import('@clowdy/protocol').McpServerAuthState =
            entry?.auth ??
            (entry?.transport === 'http' && entry.url?.includes('oauth')
                ? { status: 'unauthorized', detail: 'Sign in required', checkedAt: Date.now() }
                : { status: 'none', checkedAt: Date.now() });
        if (entry) entry.auth = auth;
        return { auth };
    }

    async startMcpOAuth(
        input: import('@clowdy/protocol').McpOAuthStartInput
    ): Promise<import('@clowdy/protocol').McpOAuthStartResult> {
        const state = `fixture-state-${input.id}`;
        return {
            authorizeUrl: `https://auth.example.com/authorize?state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(input.redirectUri)}`,
            state,
        };
    }

    async finishMcpOAuth(
        input: import('@clowdy/protocol').McpOAuthFinishInput
    ): Promise<import('@clowdy/protocol').McpAuthResult> {
        const id = input.state.replace(/^fixture-state-/, '');
        const entry = this.#data.mcpServers.find(server => server.id === id);
        const auth: import('@clowdy/protocol').McpServerAuthState = { status: 'authorized', checkedAt: Date.now() };
        if (entry) entry.auth = auth;
        return { auth };
    }

    async signOutMcp(
        input: import('@clowdy/protocol').McpOAuthSignOutInput
    ): Promise<import('@clowdy/protocol').McpAuthResult> {
        const entry = this.#data.mcpServers.find(server => server.id === input.id);
        const auth: import('@clowdy/protocol').McpServerAuthState = {
            status: 'unauthorized',
            detail: 'Sign in required',
            checkedAt: Date.now(),
        };
        if (entry) entry.auth = auth;
        return { auth };
    }

    #globalPermission: GlobalPermissionPresetId = DEFAULT_GLOBAL_PERMISSION;
    #sleepMode: SleepMode = DEFAULT_SLEEP_MODE;
    #agentIsolation: AgentIsolationSettings | undefined;
    #browserSiteAccess: BrowserSiteAccess = 'ask';
    #browserEnabled = true;
    #browserRevision = crypto.randomUUID();

    async getBrowserSettings(): Promise<BrowserSettings> {
        this.#browserRevision = crypto.randomUUID();
        return { siteAccess: this.#browserSiteAccess, enabled: this.#browserEnabled, revision: this.#browserRevision };
    }
    async setBrowserSiteAccess(siteAccess: BrowserSiteAccess, revision: string): Promise<BrowserSettings> {
        if (revision !== this.#browserRevision) throw new Error('Browser settings changed, reload and try again');
        this.#browserSiteAccess = siteAccess;
        this.#browserRevision = crypto.randomUUID();
        return { siteAccess, enabled: this.#browserEnabled, revision: this.#browserRevision };
    }
    async setBrowserEnabled(enabled: boolean, revision: string): Promise<BrowserSettings> {
        if (revision !== this.#browserRevision) throw new Error('Browser settings changed, reload and try again');
        this.#browserEnabled = enabled;
        this.#browserRevision = crypto.randomUUID();
        return { siteAccess: this.#browserSiteAccess, enabled, revision: this.#browserRevision };
    }
    #gitAutoSync: boolean | undefined;
    #gitSmartMode: boolean | undefined;
    #gitAutoUpdateInterval: GitAutoUpdateInterval | undefined;
    #worktreeCleanupDelay: WorktreeCleanupDelay | undefined;
    #pullRequestAttribution: boolean | undefined;
    #pullRequestAttributionConflict = false;

    async getGitAutoSync(): Promise<{ enabled: boolean }> {
        return { enabled: this.#gitAutoSync ?? true };
    }

    async setGitAutoSync(enabled: boolean, migrate = false): Promise<{ enabled: boolean }> {
        if (!migrate || this.#gitAutoSync === undefined) this.#gitAutoSync = enabled;
        return this.getGitAutoSync();
    }

    async getGitSmartMode(): Promise<GitSmartModeSettings> {
        return {
            enabled: this.#gitSmartMode ?? true,
            autoUpdateInterval: this.#gitAutoUpdateInterval ?? DEFAULT_GIT_AUTO_UPDATE_INTERVAL,
        };
    }

    async getWorktreeCleanup(): Promise<WorktreeCleanupSettings> {
        return { delay: this.#worktreeCleanupDelay ?? DEFAULT_WORKTREE_CLEANUP_DELAY };
    }

    async setWorktreeCleanup(delay: WorktreeCleanupDelay): Promise<WorktreeCleanupSettings> {
        this.#worktreeCleanupDelay = delay;
        return this.getWorktreeCleanup();
    }

    async setGitSmartMode(update: GitSmartModeUpdate): Promise<GitSmartModeSettings> {
        const migrate = update.migrate ?? false;
        if (update.enabled !== undefined && (!migrate || this.#gitSmartMode === undefined)) {
            this.#gitSmartMode = update.enabled;
        }
        if (update.autoUpdateInterval !== undefined && (!migrate || this.#gitAutoUpdateInterval === undefined)) {
            this.#gitAutoUpdateInterval = update.autoUpdateInterval;
        }
        return this.getGitSmartMode();
    }

    async getPullRequestAttribution(): Promise<{ enabled: boolean }> {
        if (this.#pullRequestAttributionConflict) {
            throw new TransportError(
                'PR attribution preferences conflict; resolve this in Source Control settings',
                409
            );
        }
        return { enabled: this.#pullRequestAttribution ?? true };
    }

    async setPullRequestAttribution(enabled: boolean, migrate = false): Promise<{ enabled: boolean }> {
        if (migrate && !enabled && this.#pullRequestAttribution === true) {
            this.#pullRequestAttributionConflict = true;
            throw new TransportError(
                'PR attribution preferences conflict; resolve this in Source Control settings',
                409
            );
        }
        if (!migrate) this.#pullRequestAttributionConflict = false;
        if (!migrate || this.#pullRequestAttribution === undefined) this.#pullRequestAttribution = enabled;
        return this.getPullRequestAttribution();
    }

    async getPowerSettings(): Promise<PowerSettings> {
        return { sleepMode: this.#sleepMode };
    }

    async getAgentIsolationSettings(): Promise<AgentIsolationSettings> {
        if (!this.#agentIsolation) throw new TransportError('Unknown route', 404);
        return structuredClone(this.#agentIsolation);
    }

    async setAgentIsolationPolicy(policy: AgentIsolationPolicy): Promise<AgentIsolationSettings> {
        const settings = await this.getAgentIsolationSettings();
        settings.policy = structuredClone(policy);
        this.#agentIsolation = settings;
        return structuredClone(settings);
    }

    async setSleepMode(sleepMode: SleepMode): Promise<PowerSettings> {
        this.#sleepMode = sleepMode;
        return this.getPowerSettings();
    }

    /** A database the way the real one is before it is compacted: mostly free pages, which a compaction returns. */
    #database: DatabaseInfo = {
        fileBytes: 3_500_000_000,
        walBytes: 3_000_000,
        freeBytes: 2_100_000_000,
        usedBytes: 1_400_000_000,
        reclaims: false,
        activeRuns: 0,
        diskFreeBytes: 80_000_000_000,
        compactNeedsBytes: 3_214_000_000,
    };

    readonly #usageSourceId = crypto.randomUUID();

    /** Forty days of made-up work, the same on every read. Spaces are the fixture's own, plus one that was removed. */
    async getUsage(): Promise<UsageStatistics> {
        const kept = 40;
        const wave = (index: number, step: number) => 0.55 + 0.45 * Math.sin(index * step) * Math.cos(index * 0.7);
        const spaces = this.#data.projects.slice(0, 4);
        const shares = [...spaces.map(({ id }, index) => ({ id, share: [0.62, 0.21, 0.09, 0.05][index]! }))];
        shares.push({ id: 'prj_removed', share: 0.03 });
        const models = [
            { engine: 'antigravity', model: 'gemini-4-hydrogen', share: 0.29, cost: 0 },
            { engine: 'codex', model: 'gpt-6.2-sol', share: 0.25, cost: 0 },
            { engine: 'claude', model: 'claude-opus-5-6', share: 0.2, cost: 0.62 },
            { engine: 'claude', model: 'claude-opus-5-5', share: 0.14, cost: 0.34 },
            { engine: 'codex', model: 'gpt-6.1-sol', share: 0.07, cost: 0 },
            { engine: 'claude', model: 'claude-sonnet-5-6', share: 0.03, cost: 0.03 },
            { engine: 'claude', model: 'claude-haiku-5-5', share: 0.02, cost: 0.01 },
        ];

        return {
            sourceId: this.#usageSourceId,
            startedAt: Date.now() - (kept - 1) * DAY_MS,
            counts: Array.from({ length: kept }, (_, index) => {
                const day = new Date();
                day.setDate(day.getDate() - (kept - 1 - index));
                const period = day.toLocaleDateString('en-CA');
                return shares.flatMap(({ id: projectId, share }, spaceIndex) => {
                    const pullRequests = Math.round(6 * wave(index, 1.4) * share);
                    return [
                        {
                            period,
                            projectId,
                            chats: Math.round(70 * wave(index, 1.7) * share),
                            threads: Math.round(43 * wave(index, 1.7) * share),
                            messages: Math.round(230 * wave(index, 1.1) * share),
                            runs: Math.round(150 * wave(index, 0.8) * share),
                            worktrees: Math.round(9 * wave(index, 2.1) * share),
                            pullRequests,
                            agentPullRequests: Math.round(pullRequests * 0.65),
                        },
                        ...models.map(({ engine, model, ...part }, modelIndex) => {
                            // Each day has another order of models and Spaces.
                            const tokens =
                                wave(index, 1.3) * share * part.share * 2 * wave(index + modelIndex, 1.9 + spaceIndex);
                            return {
                                period,
                                projectId,
                                engine,
                                model,
                                inputTokens: Math.round(1.4e9 * tokens),
                                cacheInputTokens: Math.round(1.4e9 * tokens),
                                cacheReadTokens: Math.round(1.36e9 * tokens),
                                outputTokens: Math.round(5e6 * tokens),
                                costUsd: 240 * wave(index, 0.9) * share * part.cost,
                            };
                        }),
                    ];
                });
            }).flat(),
            spaceNames: Object.fromEntries(spaces.map(({ id, name }) => [id, name])),
        };
    }

    async getDatabaseInfo(): Promise<DatabaseInfo> {
        return {
            ...this.#database,
            activeRuns: this.#data.runs.filter(run => ACTIVE_RUN_STATUSES.includes(run.status)).length,
        };
    }

    /** Like the daemon: refused while a run is at work, else the free pages are gone and the file is what is in use. */
    async compactDatabase(): Promise<DatabaseCompactResult> {
        const before = await this.getDatabaseInfo();

        if (before.activeRuns > 0) {
            throw new TransportError("Agents are still at work, so the database can't be compacted yet", 409);
        }

        const sizeOf = ({ fileBytes, walBytes, freeBytes, usedBytes }: DatabaseInfo) => ({
            fileBytes,
            walBytes,
            freeBytes,
            usedBytes,
        });

        this.#database = {
            ...this.#database,
            fileBytes: this.#database.usedBytes,
            walBytes: 0,
            freeBytes: 0,
            reclaims: true,
        };

        return { before: sizeOf(before), after: sizeOf(await this.getDatabaseInfo()), durationMs: 7_000 };
    }

    #backendWorker: WorkerBackendState = { memberships: [], links: [] };
    #spaceFolderPaths = new Map<string, Map<string, string>>();
    #folderSetups = new Map<string, FolderSetupState>();

    async discoverSpaceFolders(
        request: WorkerSpaceFolderDiscoveryRequest,
        signal?: AbortSignal
    ): Promise<WorkerSpaceFolderDiscoveryResult> {
        signal?.throwIfAborted();
        const paths = this.#spaceFolderPaths.get(JSON.stringify([request.backendId, request.spaceId]));
        return {
            folders: request.folders.map(folder => ({
                folderId: folder.id,
                ...(paths?.get(folder.id) && { linkedPath: paths.get(folder.id) }),
                candidates: [],
            })),
        };
    }

    async attachSpaceFolders(request: WorkerSpaceFolderAttachRequest): Promise<WorkerSpaceFolderAttachResult> {
        if (!this.#backendWorker.memberships.some(item => item.backendId === request.backendId)) {
            throw new TransportError('This computer is not paired with that backend', 400);
        }
        const key = JSON.stringify([request.backendId, request.spaceId]);
        const paths = new Map(this.#spaceFolderPaths.get(key));
        for (const folder of request.folders) paths.set(folder.id, folder.path);
        const linked = this.#backendWorker.links.find(
            item => item.backendId === request.backendId && item.spaceId === request.spaceId
        );
        const project = linked && this.#data.projects.find(item => item.id === linked.projectId);
        const roots = [...new Set(paths.values())];
        const result = await this.command(
            project
                ? {
                      type: 'project.update',
                      projectId: project.id,
                      folders: [
                          ...project.folders.map(folder => ({ id: folder.id })),
                          ...roots
                              .filter(path => !project.folders.some(folder => folder.path === path))
                              .map(path => ({ path })),
                      ],
                  }
                : { type: 'project.add', name: request.spaceName, folders: roots }
        );
        if (!result.ok) throw new TransportError(result.error.message, 400);
        const attached = (result.data as { project: Project }).project;
        await this.linkProjectToBackend(attached.id, { backendId: request.backendId, spaceId: request.spaceId });
        this.#spaceFolderPaths.set(key, paths);
        for (const folder of request.folders) {
            if (folder.git && folder.create) this.#folderSetups.set(folder.path, { cloneUrl: folder.git.url });
        }
        return { projectId: attached.id };
    }

    async resetSpaceFolder(request: WorkerSpaceFolderResetRequest): Promise<WorkerSpaceFolderResetResult> {
        const [folder] = request.folders;
        const key = JSON.stringify([request.backendId, request.spaceId]);
        const paths = this.#spaceFolderPaths.get(key);
        const link = this.#backendWorker.links.find(
            item => item.backendId === request.backendId && item.spaceId === request.spaceId
        );
        const project = this.#data.projects.find(item => item.id === link?.projectId);
        const current = project?.folders.find(item => item.path === folder.previousPath);
        if (!project || !current || !paths || !folder.git || paths.get(folder.id) !== folder.previousPath)
            throw new TransportError('The folder binding changed', 409);
        const { path, blocked } = this.#gitClone.target(folder.git.url, undefined, request);
        if (!path || blocked) throw new TransportError(blocked ?? 'Could not choose the default folder', 409);
        if (path !== current.path) {
            const result = await this.command({
                type: 'project.update',
                projectId: project.id,
                folders: project.folders.map(({ id }) => (id === current.id ? { id, path } : { id })),
                expectedFolders: project.folders.map(({ id, path }) => ({ id, path })),
            });
            if (!result.ok) throw new TransportError(result.error.message, 409);
            paths.set(folder.id, path);
            this.#folderSetups.set(path, { cloneUrl: folder.git.url });
        }
        return { projectId: project.id, path };
    }

    /** Nothing is found on the disk of the fixture: every folder that has no place yet gets an empty one. */
    async placeSpaceFolders(request: WorkerSpaceFolderPlaceRequest): Promise<WorkerSpaceFolderPlaceResult> {
        const key = JSON.stringify([request.backendId, request.spaceId]);
        const placed = request.folders
            .filter(folder => !this.#spaceFolderPaths.get(key)?.has(folder.id))
            .map(folder => ({ ...folder, path: `/Users/dev/Clowdy/Projects/${folder.name}` }));
        for (const { path, git } of placed) this.#folderSetups.set(path, git ? { cloneUrl: git.url } : {});
        if (placed.length) await this.attachSpaceFolders({ ...request, folders: placed });
        const link = this.#backendWorker.links.find(
            item => item.backendId === request.backendId && item.spaceId === request.spaceId
        );
        return {
            ...(link && { projectId: link.projectId }),
            folders: request.folders.map(folder => {
                const path = this.#spaceFolderPaths.get(key)?.get(folder.id);
                return {
                    folderId: folder.id,
                    path,
                    ...(path && this.#folderSetups.has(path) && { origin: 'placed' as const }),
                };
            }),
        };
    }

    async getBackendWorker(): Promise<WorkerBackendState> {
        return structuredClone(this.#backendWorker);
    }

    /** The fixture has no backend to ask: every Space it is linked to is there. */
    async verifyBackendWorkerLinks(): Promise<WorkerBackendState> {
        return this.getBackendWorker();
    }

    async listPhysicalClientTrustRequests(): Promise<WorkerPhysicalClientTrustRequests> {
        return { requests: [] };
    }

    async showPhysicalClientTrustCode(): Promise<WorkerPhysicalClientTrustCode> {
        throw new TransportError('No pending client confirmation request', 404);
    }

    async pairBackendWorker(request: WorkerBackendPairRequest): Promise<WorkerBackendPairResult> {
        const backendId = `backend_${request.url}`;
        const machineId = `machine_fixture_${this.#backendWorker.memberships.length + 1}`;

        this.#backendWorker.memberships = [
            ...this.#backendWorker.memberships.filter(membership => membership.backendId !== backendId),
            { backendId, url: request.url, machineId, pinnedCa: request.ca !== undefined },
        ];

        return {
            backendId,
            machine: {
                id: machineId,
                name: request.name ?? 'This computer',
                ownerUserId: 'user_fixture',
                platform: 'darwin',
                arch: 'arm64',
            },
        };
    }

    async leaveBackendWorker(backendId: string): Promise<void> {
        for (const key of this.#spaceFolderPaths.keys()) {
            if (JSON.parse(key)[0] === backendId) this.#spaceFolderPaths.delete(key);
        }
        this.#backendWorker = {
            memberships: this.#backendWorker.memberships.filter(membership => membership.backendId !== backendId),
            links: this.#backendWorker.links.filter(link => link.backendId !== backendId),
        };
    }

    async linkProjectToBackend(projectId: string, request: WorkerBackendLinkRequest): Promise<WorkerBackendLink> {
        const link = { projectId, ...request };

        this.#backendWorker.links = [...this.#backendWorker.links.filter(item => item.projectId !== projectId), link];

        return link;
    }

    #releaseChannel: ReleaseChannel = 'stable';

    async getServerReleaseChannel(): Promise<ServerReleaseChannel | null> {
        return { channel: this.#releaseChannel };
    }

    async setServerReleaseChannel(channel: ReleaseChannel): Promise<ServerReleaseChannel | null> {
        this.#releaseChannel = channel;
        return this.getServerReleaseChannel();
    }

    #archiveRetention: ArchiveRetention = DEFAULT_ARCHIVE_RETENTION;

    async getArchiveRetention(): Promise<ArchiveRetentionSettings> {
        return { value: this.#archiveRetention };
    }

    async setArchiveRetention(value: ArchiveRetention): Promise<ArchiveRetentionSettings> {
        this.#archiveRetention = value;
        return this.getArchiveRetention();
    }

    /** Like the daemon: a chat counts with its threads when the whole branch of the tree has been archived for longer than `value` days. Nothing is deleted. */
    async previewArchiveRetention(value: ArchiveRetention): Promise<ArchiveRetentionPreview> {
        if (value === 'never') return { value, chats: 0 };

        const cutoff = Date.now() - value * DAY_MS;
        const old = (chat: Chat) => chat.archivedAt !== undefined && chat.archivedAt < cutoff;
        const chats = this.#data.chats
            .filter(chat => chat.parentChatId === undefined)
            .map(root => [root, ...this.#threadsBelow(root)])
            .filter(subtree => subtree.every(old))
            .reduce((total, subtree) => total + subtree.length, 0);

        return { value, chats };
    }

    async getHealth(): Promise<Health> {
        return {
            ok: true,
            protocol: PROTOCOL_VERSION,
            version: FIXTURE_DAEMON_VERSION,
            pid: 0,
            startedAt: this.#startedAt,
            ...(this.#agentIsolation && { agentIsolation: true, distro: 'ubuntu' }),
        };
    }

    async getAgents(): Promise<AgentInfo[]> {
        return structuredClone(this.#data.agents);
    }

    async sudoRequests(): Promise<SudoApprovalRequest[]> {
        return this.#sudo.list();
    }

    async answerSudoRequest(id: string, answer: SudoApprovalAnswer): Promise<void> {
        this.#sudo.answer(id, answer);
    }

    /** Puts other sudo questions in the place of the ones that wait, and announces it. */
    setSudoRequests(requests: readonly SudoApprovalRequest[]): void {
        this.#sudo.set(requests);
    }

    async getAgentModels(agentId: string): Promise<AgentModels> {
        return structuredClone(
            this.#data.agentModels[agentId] ?? {
                state: 'unavailable',
                models: [],
                detail: `Clowdy cannot list the models of ${agentId}`,
            }
        );
    }

    async listTerminals(projectId?: ProjectId): Promise<TerminalInfo[]> {
        return this.#terminals.list(projectId);
    }

    async createTerminal(request: TerminalCreate): Promise<TerminalInfo> {
        try {
            const project = this.#project(request.projectId);

            return this.#terminals.create(
                project,
                request,
                request.workspaceId === undefined
                    ? undefined
                    : this.#workspaceOf(project, request.workspaceId, request.folderId)
            );
        } catch (error) {
            throw error instanceof TransportError ? error : new TransportError((error as Error).message, 404);
        }
    }

    /** A shell in the personal space; the fixture runs nothing, so the sign-in command is not typed. */
    async createSignInTerminal(agentId: string, size: { cols: number; rows: number }): Promise<TerminalInfo> {
        const agent = this.#agent(agentId);

        if (!agent) throw new TransportError(`There is no agent called "${agentId}"`, 404);

        if (!agent.canSignInInTerminal)
            throw new TransportError(`${agent.name} has no sign-in to run in a terminal`, 400);

        const project = this.#project(FIXTURE_PERSONAL_PROJECT_ID);

        return this.#terminals.create(project, { projectId: project.id, folderId: project.folders[0].id, ...size });
    }

    async closeTerminal(terminalId: TerminalId): Promise<void> {
        this.#terminals.close(terminalId);
    }

    openTerminal(terminalId: TerminalId, handlers: TerminalStreamHandlers): TerminalStream {
        return this.#terminals.open(terminalId, handlers);
    }

    async listServers(projectId: ProjectId, place: PlaceRef): Promise<ServerList> {
        this.#serverPlace(projectId, place);

        return structuredClone(this.#servers.list(projectId, place));
    }

    async startServer(projectId: ProjectId, place: PlaceRef, name: string): Promise<ServerInfo> {
        this.#serverPlace(projectId, place);

        return structuredClone(this.#servers.start(projectId, place, name));
    }

    async stopServer(projectId: ProjectId, place: PlaceRef, name: string): Promise<ServerInfo> {
        this.#serverPlace(projectId, place);

        return structuredClone(this.#servers.stop(projectId, place, name));
    }

    /** The place of a request about servers is the project's: `404` for a folder or a worktree that is not, `503` for a worktree not made yet. */
    #serverPlace(projectId: ProjectId, { folderId, workspaceId }: PlaceRef): void {
        const project = this.#project(projectId);

        if (!project.folders.some(candidate => candidate.id === folderId))
            throw new TransportError(`Folder ${folderId} does not exist`, 404);

        if (workspaceId !== undefined) this.#workspaceOf(project, workspaceId, folderId);
    }

    /* --------------------------------- Events --------------------------------- */

    #emit(projectId: ProjectId, data: EventData): void {
        const event: ClowdyEvent = structuredClone({ cursor: ++this.#cursor, at: Date.now(), projectId, data });

        this.#log.push(event);
        this.#subscribers.forEach(deliver => deliver(event));
    }

    /** What an agent runs on: its own choice, else the global one, else Full access where it has no such preset, as the daemon works it out. */
    #settlePermissions(agent: AgentInfo): void {
        const { permissions } = agent;

        if (!permissions) return;

        permissions.global = this.#globalPermission;
        permissions.effective =
            permissions.value ??
            followedPreset(
                permissions.presets.map(preset => preset.id),
                this.#globalPermission
            );
    }

    /** Tells every project's clients to refetch the agents, as the daemon does. */
    #agentsChanged(): void {
        this.#data.projects.forEach(project => this.#emit(project.id, { type: 'agents.changed' }));
    }

    #later(ms: number, action: () => void): void {
        setTimeout(action, ms);
    }

    #id(prefix: string): string {
        return `${prefix}-${++this.#idCounter}`;
    }

    #project(projectId: ProjectId): Project {
        const project = this.#data.projects.find(candidate => candidate.id === projectId);

        if (!project) throw new TransportError(`No such space: ${projectId}`, 404);

        return project;
    }

    /**
     * The worktree a request names, as the daemon judges it: one the project's chats work in or `workspace.open` answered, a checkout of a folder of the project (and of
     * `folderId` when the request names one), and made. `not_found` for the first two, `unavailable` while the chat's first turn has not made it yet.
     */
    #workspaceOf(project: Project, workspaceId: WorkspaceId, folderId?: FolderId): ChatWorkspace {
        const opened = this.#opened.get(workspaceId);
        const workspace =
            this.#data.chats.find(chat => chat.projectId === project.id && chat.workspace?.id === workspaceId)
                ?.workspace ?? (opened?.projectId === project.id ? opened.workspace : undefined);

        if (
            !workspace ||
            !project.folders.some(folder => folder.id === workspace.folderId) ||
            (folderId !== undefined && workspace.folderId !== folderId)
        )
            throw new TransportError(`No such workspace: ${workspaceId}`, 404);

        if (!workspace.ready) throw new TransportError('The worktree is not made yet', 503);

        return workspace;
    }

    /** Where a folder's files are read: the worktree's path when the request is for a worktree of that folder, else the folder's own. */
    #rootOf(folder: { id: FolderId; path: string }, workspace: ChatWorkspace | undefined): string {
        return workspace?.folderId === folder.id ? workspace.path : folder.path;
    }

    /** The daemon refuses an agent it does not know when a chat is made or changed; one that is switched off waits for the first message. */
    #refuseEngine(engine: string | undefined): Outcome | undefined {
        return engine && !this.#data.agents.some(agent => agent.id === engine)
            ? fail('unavailable', `The ${engine} engine is not available in this daemon`)
            : undefined;
    }

    #saveRun(run: Run): void {
        if (run.status === 'running') run.activeSince ??= Date.now();

        this.#emit(run.projectId, { type: 'run.upserted', run });
    }

    /** Adds or replaces a stream item (by id) and announces it. */
    #saveItem(run: Run, item: StreamItem): void {
        const items = (this.#data.items[run.id] ??= []);
        const index = items.findIndex(candidate => candidate.id === item.id);

        if (index === -1) items.push(item);
        else items[index] = item;

        this.#emit(run.projectId, { type: 'stream.item', item });
    }

    /**
     * Appends an item, as the daemon does: a message of the person's own that starts a turn (the first item, or the one after a final answer that holds a
     * point) offers Edit, for an agent that can fork (`canEdit`).
     */
    #appendItem(run: Run, body: StreamItemBody): StreamItem {
        const items = (this.#data.items[run.id] ??= []);
        const seq = (items.at(-1)?.seq ?? 0) + 1;
        const rewrites = this.#rewrites.get(run.id) ?? 0;
        const previous = items.findLast(candidate => candidate.body.kind !== 'note');
        const opens =
            body.kind === 'user' &&
            body.from === undefined &&
            FORKABLE_ENGINES.has(run.engine) &&
            (previous === undefined || previous.canFork === true);
        const item: StreamItem = {
            id: `${run.id}-${seq}${rewrites > 0 ? `-r${rewrites}` : ''}`,
            runId: run.id,
            seq,
            at: Date.now(),
            body,
            ...(opens && { canEdit: true }),
        };

        this.#saveItem(run, item);

        return item;
    }

    /** The turn ended: its final answer holds a rewind point and offers Fork (`canFork`), as the daemon's driver stamps it, when the stream's story ends with it. */
    #markRewindPoint(run: Run): void {
        const last = this.#data.items[run.id]?.findLast(item => item.body.kind !== 'note');

        if (last?.body.kind === 'assistant' && FORKABLE_ENGINES.has(run.engine))
            this.#saveItem(run, { ...last, canFork: true });
    }

    /** Streams a reply into one item in three steps, the way an engine's text arrives. */
    #streamReply(run: Run, text: string): void {
        const words = text.split(' ');
        const cut = (share: number) => words.slice(0, Math.ceil(words.length * share)).join(' ');
        const item = this.#appendItem(run, { kind: 'assistant', text: cut(0.3), done: false });

        this.#later(350, () =>
            this.#saveItem(run, { ...item, body: { kind: 'assistant', text: cut(0.7), done: false } })
        );
        this.#later(700, () => this.#saveItem(run, { ...item, body: { kind: 'assistant', text, done: true } }));
    }

    #agent(id: string): AgentInfo | undefined {
        return this.#data.agents.find(agent => agent.id === id);
    }

    #updateAgent({
        id,
        enabled,
        settings,
        contextLimit,
        path,
        env,
        permission,
    }: Extract<CommandInput, { type: 'agent.update' }>): Outcome {
        const agent = this.#agent(id);

        if (!agent) return fail('not_found', `There is no agent called "${id}"`);

        // A preset the agent does not offer is refused before anything changes, as the daemon does.
        if (permission && !agent.permissions?.presets.some(preset => preset.id === permission))
            return fail('invalid', `${agent.name} has no preset called "${permission}"`);

        if (enabled !== undefined) {
            agent.enabled = enabled;

            // A program that is not there stays not there; only a ready agent and a switched-off one trade places.
            if (agent.status === 'ready' || agent.status === 'disabled') agent.status = enabled ? 'ready' : 'disabled';
        }

        for (const [settingId, value] of Object.entries(settings ?? {})) {
            const setting = agent.settings?.find(candidate => candidate.id === settingId);

            if (!setting) return fail('invalid', `${agent.name} has no setting called "${settingId}"`);

            setting.value = value;
        }

        if (contextLimit !== undefined) {
            const limit = agent.contextLimit;

            if (!limit || (contextLimit !== 'auto' && !limit.options.includes(contextLimit)))
                return fail('invalid', `${agent.name} has no context limit called "${contextLimit}"`);

            agent.contextLimit = { ...limit, value: contextLimit };
        }

        // `value` is the person's choice only: `null` takes it back, and the agent follows the global choice.
        if (agent.permissions && permission !== undefined) {
            if (permission === null) delete agent.permissions.value;
            else agent.permissions.value = permission;

            this.#settlePermissions(agent);
        }

        // What the person changed about how the agent starts, kept as the daemon keeps it: a path they chose (`null` goes
        // back to looking for the program) and the variables, which replace the saved set.
        if (path === null) {
            agent.path = FIXTURE_PROGRAMS[id];
            agent.overrides = withoutEmpty({ ...agent.overrides, path: undefined });
        } else if (path !== undefined) {
            agent.path = path;
            agent.overrides = { ...agent.overrides, path };
        }

        if (env !== undefined) agent.overrides = withoutEmpty({ ...agent.overrides, env });

        this.#agentsChanged();

        return ok({ id });
    }

    /** A sign-in that starts, prints its link, and ends a few seconds later with the agent signed in. */
    #startSignIn(id: string): Outcome {
        const agent = this.#agent(id);

        if (!agent) return fail('not_found', `There is no agent called "${id}"`);

        if (!agent.canSignIn)
            return fail(
                'invalid',
                `${agent.name} has to be signed in from a terminal: ${agent.login ?? 'see its documentation'}`
            );

        if (agent.signInSession?.step === 'starting' || agent.signInSession?.step === 'waiting')
            return fail('conflict', 'A sign-in is already running');

        const startedAt = Date.now();
        const session = { step: 'starting' as const, startedAt };

        agent.signInSession = session;
        this.#agentsChanged();

        const running = () =>
            agent.signInSession?.startedAt === startedAt &&
            (agent.signInSession.step === 'starting' || agent.signInSession.step === 'waiting');

        this.#later(SIGN_IN_LINK_MS, () => {
            if (!running()) return;

            agent.signInSession = {
                step: 'waiting',
                startedAt,
                url: FIXTURE_SIGN_IN_LINKS[id] ?? 'https://example.com/sign-in',
                // Pasted-code logins need a submitted code, device logins show their one-time code.
                ...(['claude', 'antigravity'].includes(id) && { pasteCode: { hint: 'the code the page shows' } }),
                ...(['copilot', 'kimi', 'hermes'].includes(id) && { code: 'ABCD-1234' }),
            };
            this.#agentsChanged();
        });
        this.#later(SIGN_IN_DONE_MS, () => {
            if (!running() || this.#providerSignInScript === 'running') return;
            if (this.#providerSignInScript === 'failed') {
                agent.signInSession = { step: 'failed', startedAt, message: 'The sign-in page could not be reached' };
                this.#agentsChanged();
                return;
            }
            if (agent.signInSession?.pasteCode) return;

            agent.signInSession = { step: 'done', startedAt };
            agent.signIn = {
                status: 'signed-in',
                account: {
                    email: 'dev@example.com',
                    method: 'subscription',
                    plan: agent.signIn?.account?.plan ?? 'Pro',
                },
                checkedAt: Date.now(),
            };
            this.#agentsChanged();
        });

        return ok({ id });
    }

    /** The fixture takes any code for a sign-in that asked for one, and ends it signed in a moment later; it keeps nothing of what was pasted. */
    #submitSignInCode(id: string, code: string): Outcome {
        const agent = this.#agent(id);
        const session = agent?.signInSession;

        if (!agent || !session?.pasteCode || (session.step !== 'waiting' && session.step !== 'starting'))
            return fail('invalid', `${agent?.name ?? id} is not waiting for a code`);

        if (code.trim().length < 8) {
            agent.signInSession = {
                ...session,
                pasteCode: { ...session.pasteCode, sent: true, reply: 'The code is incomplete, paste the full code' },
            };
            this.#agentsChanged();
            return ok({ id });
        }
        agent.signInSession = { ...session, pasteCode: { ...session.pasteCode, sent: true, reply: undefined } };
        this.#agentsChanged();
        this.#later(SIGN_IN_LINK_MS, () => {
            if (agent.signInSession?.startedAt !== session.startedAt || agent.signInSession.step !== 'waiting') return;

            agent.signInSession = { step: 'done', startedAt: session.startedAt };
            agent.signIn = {
                status: 'signed-in',
                account: {
                    email: 'dev@example.com',
                    method: 'subscription',
                    plan: agent.signIn?.account?.plan ?? 'Pro',
                },
                checkedAt: Date.now(),
            };
            this.#agentsChanged();
        });

        return ok({ id });
    }

    #cancelSignIn(id: string): Outcome {
        const agent = this.#agent(id);

        if (!agent) return fail('not_found', `There is no agent called "${id}"`);

        if (agent.signInSession?.step === 'starting' || agent.signInSession?.step === 'waiting') {
            agent.signInSession = {
                step: 'cancelled',
                startedAt: agent.signInSession.startedAt,
                message: 'Sign-in cancelled',
            };
            this.#agentsChanged();
        }

        return ok({ id });
    }

    #runTimeline(): void {
        const run = this.#data.runs.find(candidate => candidate.id === FIXTURE_LIVE_RUN_ID);
        const items = run && this.#data.items[run.id];
        const tool = items?.find(item => item.id === FIXTURE_LIVE_TOOL_ID);
        const text = items?.find(item => item.id === FIXTURE_LIVE_TEXT_ID);

        if (!run || !tool || !text || tool.body.kind !== 'tool') return;

        const toolBody = tool.body;
        const say = (message: string, done: boolean) =>
            this.#saveItem(run, { ...text, at: Date.now(), body: { kind: 'assistant', text: message, done } });

        this.#later(2500, () =>
            this.#saveItem(run, { ...tool, body: { ...toolBody, state: 'done', output: '0 errors, 0 warnings' } })
        );
        this.#later(3500, () =>
            say('Checking confirmation handling. The confirmation view reads the saved booking', false)
        );
        this.#later(4500, () =>
            say(
                'Checking confirmation handling. The confirmation view reads the saved booking, so a reload keeps it.',
                true
            )
        );
        this.#later(6000, () => {
            const parent = this.#data.runs.find(candidate => candidate.id === run.parentRunId);
            const call =
                parent &&
                this.#data.items[parent.id]?.find(
                    item => item.body.kind === 'tool' && item.body.toolCallId === run.parentToolCallId
                );

            // The sub-agent is done: its run ends and the call that started it returns its report, as a session reports a sub-agent.
            if (run.status !== 'running') return;

            run.status = 'succeeded';
            run.result = 'The form is one view now, and the typecheck passes.';
            run.finishedAt = Date.now();
            this.#saveRun(run);

            if (parent && call?.body.kind === 'tool')
                this.#saveItem(parent, { ...call, body: { ...call.body, state: 'done', output: run.result } });
        });
    }

    /* -------------------------------- Commands -------------------------------- */

    #apply(command: CommandInput): Outcome {
        const data = this.#data;

        switch (command.type) {
            case 'task.attachment.remove': {
                const attachment = this.#taskFiles.get(command.attachmentId);
                const task = data.tasks.find(task => task.id === command.taskId);
                if (!attachment || attachment.taskId !== command.taskId || !task)
                    return fail('not_found', 'No such attachment');
                this.#taskFiles.delete(attachment.id);
                this.#removedTaskFiles.set(attachment.id, attachment);
                this.#emit(task.projectId, {
                    type: 'task.attachment.deleted',
                    taskId: task.id,
                    attachmentId: attachment.id,
                });
                return ok({ taskId: task.id, attachmentId: attachment.id });
            }
            case 'task.attachment.add': {
                const attachment = this.#removedTaskFiles.get(command.attachmentId);
                const task = data.tasks.find(task => task.id === command.taskId);
                if (!attachment || !task) return fail('not_found', 'No such attachment');
                const restored = { ...attachment, taskId: task.id };
                this.#taskFiles.set(restored.id, restored);
                this.#emit(task.projectId, { type: 'task.attachment.upserted', attachment: restored });
                return ok({ attachment: restored });
            }
            case 'project.add': {
                const paths = command.folders ?? [];

                if (paths.length === 0 && command.name === undefined)
                    return fail('invalid', 'A space without folders needs a name: its new folder is named after it');

                if (new Set(paths).size !== paths.length) return fail('invalid', 'A folder is listed twice');

                const known =
                    paths.length > 0 &&
                    data.projects.find(
                        project =>
                            project.folders.length === paths.length &&
                            project.folders.every(folder => paths.includes(folder.path))
                    );

                if (known) return ok({ project: structuredClone(known), existing: true });

                const name = command.name ?? paths[0]?.split(/[\\/]/).filter(Boolean).at(-1) ?? (paths[0] || 'Space');

                return this.#addProject(
                    name,
                    paths.length > 0 ? paths : [`/Users/dev/Clowdy/projects/${name.toLowerCase().replace(/\W+/g, '-')}`]
                );
            }
            case 'project.update': {
                const project = data.projects.find(candidate => candidate.id === command.projectId);

                if (!project) return fail('not_found', 'No such space');

                if (command.folders?.length === 0) return fail('invalid', 'A space needs at least one folder');

                const expected = command.expectedFolders;
                if (
                    command.folders &&
                    expected &&
                    (expected.length !== project.folders.length ||
                        expected.some(
                            (folder, index) =>
                                folder.id !== project.folders[index]?.id || folder.path !== project.folders[index]?.path
                        ))
                ) {
                    return fail('conflict', 'The space folders changed. Try again');
                }

                // `{ id }` keeps a folder, `{ id, path }` keeps it at another place (its chats stay with it), `{ path }` adds one.
                const folders = command.folders?.map(entry => {
                    if (!('id' in entry))
                        return (
                            project.folders.find(folder => folder.path === entry.path) ?? {
                                id: this.#id('fld'),
                                path: entry.path,
                            }
                        );

                    const kept = project.folders.find(folder => folder.id === entry.id);

                    return kept && 'path' in entry ? { id: kept.id, path: entry.path } : kept;
                });

                if (folders?.some(folder => folder === undefined))
                    return fail('invalid', "A folder is not one of the space's");

                const nextFolders = (folders as Project['folders'] | undefined) ?? project.folders;

                if (new Set(nextFolders.map(folder => folder.path)).size !== nextFolders.length)
                    return fail('invalid', 'A folder is listed twice');

                const renamed = command.name !== undefined && command.name !== project.name;
                const refoldered =
                    nextFolders.map(folder => `${folder.id}:${folder.path}`).join('|') !==
                    project.folders.map(folder => `${folder.id}:${folder.path}`).join('|');

                if (project.personal && renamed) return fail('conflict', 'The personal space cannot be renamed');

                if (project.personal && command.settings?.icon !== undefined)
                    return fail('conflict', 'The personal space has no icon of its own');

                if (
                    (mainFolder({ folders: nextFolders }).id !== mainFolder(project).id ||
                        mainFolder({ folders: nextFolders }).path !== mainFolder(project).path) &&
                    this.#activeRuns(project.id) > 0
                )
                    return fail('conflict', 'The agents of this space are still working. Stop them first.');

                const kept = new Set(nextFolders.map(folder => folder.id));
                const removed = new Set(
                    project.folders.filter(folder => !kept.has(folder.id)).map(folder => folder.id)
                );
                const archives = removed.size
                    ? chatsForRemovedFolders(
                          data.chats.filter(chat => chat.projectId === project.id),
                          mainFolder(project).id,
                          removed
                      )
                    : [];
                const token = command.folderArchiveToken;
                const preview = this.#folderRemovalTokens.get([...removed][0] ?? '');
                if (
                    token === undefined
                        ? archives.length > 0
                        : token !== preview?.token ||
                          preview.key !== fixtureFolderArchiveKey(project.id, removed, archives)
                ) {
                    return fail('conflict', 'The chats in the removed folders changed. Reopen the confirmation');
                }
                if (archives.some(chat => this.#isChatBusy(chat))) {
                    return fail('conflict', 'The agents of this chat are still working. Stop the chat first.');
                }

                const settings: Project['settings'] = { ...project.settings };
                const choice = command.settings;
                const engineChanged = choice?.engine !== undefined && (choice.engine ?? undefined) !== settings.engine;
                const modelChanged = choice?.model !== undefined && (choice.model ?? undefined) !== settings.model;

                if (engineChanged) delete settings.model;
                if (engineChanged || modelChanged) delete settings.effort;

                for (const [key, value] of Object.entries(command.settings ?? {})) {
                    if (key === 'autopilotProfiles') {
                        if (value === null) delete settings.autopilotProfiles;
                        else if (value !== undefined) {
                            const normalized = normalizeAutopilotProfiles(
                                value as Project['settings']['autopilotProfiles']
                            );
                            if (Object.keys(normalized).length > 0) settings.autopilotProfiles = normalized;
                            else delete settings.autopilotProfiles;
                        }
                        continue;
                    }
                    if (value === null) delete settings[key as keyof Project['settings']];
                    else if (value !== undefined) Object.assign(settings, { [key]: value });
                }

                Object.assign(project, { name: command.name ?? project.name, folders: nextFolders, settings });
                this.#emit(project.id, {
                    type: 'project.upserted',
                    project,
                    statuses: data.statuses[project.id] ?? DEFAULT_STATUSES,
                });

                if (refoldered) {
                    const now = Date.now();
                    const archivedIds = new Set(archives.map(chat => chat.id));
                    for (const chat of data.chats) {
                        if (
                            chat.projectId !== project.id ||
                            (!archivedIds.has(chat.id) && (chat.folderId === undefined || kept.has(chat.folderId)))
                        )
                            continue;

                        if (archivedIds.has(chat.id)) chat.archivedAt = now;
                        if (chat.folderId !== undefined && !kept.has(chat.folderId)) {
                            delete chat.folderId;
                            delete chat.workspace;
                        }
                        this.#emit(project.id, { type: 'chat.upserted', chat: structuredClone(chat) });
                    }

                    // Like the daemon: the project's skills come from its folders.
                    this.#emit(project.id, { type: 'skills.changed' });
                }

                // Like the daemon: `{ project }`.
                return ok({ project: structuredClone(project) });
            }
            case 'workspace.setComparisonBase': {
                const project = data.projects.find(candidate => candidate.id === command.projectId);
                if (!project) return fail('not_found', 'No such space');
                const opened = this.#opened.get(command.workspaceId);
                const matching = data.chats.filter(
                    chat => chat.projectId === project.id && chat.workspace?.id === command.workspaceId
                );
                if (!matching.length && opened?.projectId !== project.id) return fail('not_found', 'No such worktree');
                const name = command.baseBranch.trim();
                if (!name) return fail('invalid', 'The base branch is empty');
                if (opened?.projectId === project.id) opened.workspace.comparisonBase = name;
                for (const chat of matching) {
                    chat.workspace!.comparisonBase = name;
                    this.#emit(project.id, { type: 'chat.upserted', chat: structuredClone(chat) });
                }
                return ok({ baseBranch: name });
            }
            case 'project.updateFolder': {
                const project = data.projects.find(candidate => candidate.id === command.projectId);
                const outcome = applyFolderSettings(project, command.folderId, command.settings);

                if (project && outcome.ok)
                    this.#emit(project.id, {
                        type: 'project.upserted',
                        project,
                        statuses: data.statuses[project.id] ?? DEFAULT_STATUSES,
                    });

                return outcome;
            }
            case 'project.delete': {
                const project = data.projects.find(candidate => candidate.id === command.projectId);

                if (!project) return fail('not_found', 'No such space');

                const expected = command.expectedFolders;
                if (
                    expected &&
                    (expected.length !== project.folders.length ||
                        expected.some(
                            (folder, index) =>
                                folder.id !== project.folders[index]?.id || folder.path !== project.folders[index]?.path
                        ))
                ) {
                    return fail('conflict', 'The space folders changed. Try again');
                }

                if (project.personal) return fail('conflict', 'The personal space cannot be removed');

                if (this.#activeRuns(project.id) > 0)
                    return fail('conflict', 'The agents of this space are still working. Stop them first.');

                const runIds = new Set(data.runs.filter(run => run.projectId === project.id).map(run => run.id));

                data.projects = data.projects.filter(candidate => candidate.id !== project.id);
                data.chats = data.chats.filter(chat => chat.projectId !== project.id);
                const taskIds = new Set(data.tasks.filter(task => task.projectId === project.id).map(task => task.id));

                data.tasks = data.tasks.filter(task => task.projectId !== project.id);
                data.comments = data.comments.filter(comment => !taskIds.has(comment.taskId));
                data.runs = data.runs.filter(run => run.projectId !== project.id);
                data.runTaskLinks = data.runTaskLinks.filter(link => !runIds.has(link.runId));
                data.artifacts = data.artifacts.filter(artifact => artifact.projectId !== project.id);
                runIds.forEach(runId => delete data.items[runId]);
                delete data.statuses[project.id];
                data.labels = data.labels.filter(label => label.projectId !== project.id);
                for (const { backendId, spaceId } of this.#backendWorker.links.filter(
                    link => link.projectId === project.id
                ))
                    this.#spaceFolderPaths.delete(JSON.stringify([backendId, spaceId]));
                this.#backendWorker.links = this.#backendWorker.links.filter(link => link.projectId !== project.id);
                // Not the documents and files: as with the daemon, they live in the folders, which stay (and another project may have them).
                this.#emit(project.id, { type: 'project.deleted' });

                return ok({ projectId: project.id });
            }
            case 'project.reorder': {
                const unknown = command.projectIds.find(id => !data.projects.some(project => project.id === id));

                if (unknown !== undefined) return fail('invalid', `No such space: ${unknown}`);

                const named = [...new Set(command.projectIds)].flatMap(
                    id => data.projects.find(project => project.id === id && !project.personal) ?? []
                );
                const rest = data.projects.filter(project => !project.personal && !named.includes(project));
                const ordered = [...data.projects.filter(project => project.personal), ...named, ...rest];

                data.projects = ordered;
                ordered.forEach((project, index) => {
                    if (project.personal || project.position === index) return;

                    project.position = index;
                    this.#emit(project.id, {
                        type: 'project.upserted',
                        project,
                        statuses: data.statuses[project.id] ?? DEFAULT_STATUSES,
                    });
                });

                return ok({ projects: structuredClone(ordered) });
            }

            case 'workspace.open': {
                const project = data.projects.find(candidate => candidate.id === command.projectId);

                if (!project) return fail('not_found', `Space ${command.projectId} does not exist`);

                const folder =
                    project.folders.find(candidate => candidate.id === command.folderId) ??
                    (command.folderId === undefined ? mainFolder(project) : undefined);

                if (!folder)
                    return fail('invalid', `Folder ${command.folderId} does not belong to space ${command.projectId}`);

                const known = [
                    ...data.chats.flatMap(chat => (chat.workspace ? [chat.workspace] : [])),
                    ...[...this.#opened.values()].map(entry => entry.workspace),
                ];
                const made = fixtureChatWorkspace(
                    { mode: 'existing', path: command.path },
                    {
                        projectName: project.name,
                        folder,
                        chatId: '',
                        head: data.git[folder.path],
                        known,
                        edits: data.worktreeEdits?.[folder.path],
                        found: data.worktrees?.[folder.path],
                    }
                );

                if ('error' in made) return fail('invalid', made.error);

                const workspace = structuredClone(made.workspace);

                // The row is the same one `chat.create` finds by the path: the id is the worktree's, with or without a chat.
                if (!this.#opened.has(workspace.id))
                    this.#opened.set(workspace.id, { projectId: project.id, workspace });

                // Like the daemon: `{ workspace }`.
                return ok({ workspace });
            }
            case 'workspace.create':
                return this.#createWorktree(command);
            case 'workspace.remove':
                return this.#removeWorktree(command);
            case 'chat.create': {
                const refused = this.#refuseEngine(command.engine);

                if (refused) return refused;

                // Like the daemon: a folder the project does not have is refused.
                if (
                    command.folderId &&
                    !data.projects
                        .find(candidate => candidate.id === command.projectId)
                        ?.folders.some(folder => folder.id === command.folderId)
                ) {
                    return fail('invalid', `Folder ${command.folderId} does not belong to space ${command.projectId}`);
                }

                const project = data.projects.find(candidate => candidate.id === command.projectId);
                const task = command.taskId ? data.tasks.find(candidate => candidate.id === command.taskId) : undefined;

                // Like the daemon: a chat for a task is refused when the task is gone, in another space, archived or being worked on.
                if (command.taskId) {
                    if (!task) return fail('not_found', `Task ${command.taskId} does not exist`);

                    if (task.projectId !== command.projectId)
                        return fail('invalid', `Task ${task.key} belongs to another space`);

                    if (task.archivedAt !== undefined)
                        return fail('invalid', `Task ${task.key} is archived: restore it first`);

                    const assigned = new Set(
                        data.runTaskLinks
                            .filter(link => link.taskId === task.id && link.relation === 'assigned')
                            .map(link => link.runId)
                    );

                    if (data.runs.some(run => assigned.has(run.id) && !isTerminalRunStatus(run.status)))
                        return fail('already_running', `${task.key} already has an active run`);
                }

                const id = this.#id('c');
                let workspace: Chat['workspace'];

                // Like the daemon: a worktree of the chat's folder (the main one when none is named), refused where the folder is no repository, the base is no ref or the path is no worktree.
                // The folder's own checkout on a branch has no worktree and is `#createOnBranch`'s.
                if (command.workspace && command.workspace.mode !== 'main' && project) {
                    const folder =
                        project.folders.find(candidate => candidate.id === command.folderId) ?? mainFolder(project);
                    const made = fixtureChatWorkspace(command.workspace, {
                        projectName: project.name,
                        folder,
                        chatId: id,
                        head: data.git[folder.path],
                        known: [
                            ...data.chats.flatMap(chat => (chat.workspace ? [chat.workspace] : [])),
                            ...[...this.#opened.values()].map(entry => entry.workspace),
                        ],
                        edits: data.worktreeEdits?.[folder.path],
                        found: data.worktrees?.[folder.path],
                    });

                    if ('error' in made) return fail('invalid', made.error);

                    workspace = structuredClone(made.workspace);

                    if (command.workspace.mode === 'new') {
                        const repository = fixtureFolderGit(
                            folder.path,
                            data.git[folder.path],
                            folder.settings?.baseBranch,
                            data.worktreeEdits?.[folder.path]
                        );
                        const start = repository.isRepository
                            ? this.#worktreeStart === 'checkout' && !repository.detached
                                ? (repository.branch ?? repository.defaultBranch)
                                : repository.defaultBranch
                            : undefined;
                        this.#bases.set(workspace.id, command.workspace.base ?? start ?? 'origin/main');
                    }
                }

                const now = Date.now();
                const profiles = this.#effectiveAutopilotProfiles(command.projectId);
                const autopilotPolicy = command.autopilotPolicy
                    ? resolveAutopilotPolicy(
                          command.autopilotPolicy,
                          chatModeForAutopilotLevel(command.autopilotPolicy.level),
                          profiles
                      )
                    : resolveAutopilotPolicy(undefined, command.mode ?? 'autopilot', profiles);
                const chat: Chat = {
                    id,
                    projectId: command.projectId,
                    ...(command.sideChat && { sideChat: true }),
                    title: command.title ?? task?.title ?? 'New chat',
                    mode: chatModeForAutopilotLevel(autopilotPolicy.level),
                    autopilotPolicy,
                    ...(command.engine && { engine: command.engine }),
                    ...(command.model && { model: command.model }),
                    ...(command.effort && { effort: command.effort }),
                    ...(command.fast && { fast: true }),
                    ...(command.folderId && { folderId: command.folderId }),
                    ...(workspace && { workspace }),
                    createdAt: now,
                    updatedAt: now,
                };

                data.chats.push(chat);
                this.#emit(chat.projectId, { type: 'chat.upserted', chat, creationRequestId: command.requestId });

                if (task) {
                    const link = { chatId: id, taskId: task.id };

                    data.chatTaskLinks.push(link);
                    this.#emit(chat.projectId, { type: 'link.chatTask', link, present: true });
                }

                if (command.annotationDraft) {
                    const draft = command.annotationDraft.draftId;
                    const key = JSON.stringify([chat.projectId, draft]);
                    const state = this.#annotationDraftStates.get(key);
                    this.#annotationBindings.set(key, id);
                    if (state)
                        this.#annotationDraftStates.set(JSON.stringify([chat.projectId, id]), {
                            revision: state.revision + 1,
                            annotations: state.annotations.map(item => ({
                                ...item,
                                owner: { ...item.owner, draftId: id },
                            })),
                        });
                    const parsed = parseNewChatDraftKey(chat.projectId, draft);
                    if (parsed && !parsed.ask && this.#newChatDrafts.delete(`${chat.projectId}\0${parsed.id}`)) {
                        this.#emit(chat.projectId, { type: 'newChatDraft.deleted', draftId: parsed.id });
                    }
                }
                // Like the daemon: `{ chat }`.
                return ok({ chat: structuredClone(chat) });
            }
            case 'chat.move':
            case 'chat.moveToNewWorktree': {
                const chat = data.chats.find(candidate => candidate.id === command.chatId);
                if (!chat) return fail('not_found', 'No such chat');
                if (chat.parentChatId || chat.sideChat || chat.workflowRunId || chat.archivedAt !== undefined)
                    return fail('invalid', 'Only a chat in the active root list can be moved');
                if (chat.folderId !== command.expected.folderId || chat.workspace?.id !== command.expected.workspaceId)
                    return fail('conflict', 'The chat’s working folder has changed');
                if (
                    chat.queue?.length ||
                    this.#isChatBusy(chat) ||
                    this.#threadsBelow(chat).some(thread => this.#isChatBusy(thread))
                )
                    return fail('conflict', 'Stop the chat and its threads first');
                const project = data.projects.find(candidate => candidate.id === chat.projectId);
                if (!project) return fail('not_found', 'No such space');
                const folderId =
                    command.type === 'chat.move' ? command.folderId : (chat.folderId ?? mainFolder(project).id);
                const folder = project.folders.find(folder => folder.id === folderId);
                if (!folder) return fail('not_found', 'No such folder');
                let created: { path: string; branch: string } | undefined;
                if (command.type === 'chat.moveToNewWorktree') {
                    const result = this.#createWorktree({
                        ...command,
                        type: 'workspace.create',
                        projectId: project.id,
                        folderId,
                    });
                    if (!result.ok) return result;
                    created = result.data as { path: string; branch: string };
                }
                const path = command.type === 'chat.move' ? command.worktreePath : created?.path;
                if (path) {
                    const tree = fixtureProjectWorktrees(project, data)
                        .find(group => group.folderId === folder.id)
                        ?.worktrees.find(tree => tree.path === path && !tree.main && !tree.missing);
                    if (!tree) return fail('not_found', 'No such worktree');
                    const shared =
                        data.chats.find(
                            chat => chat.workspace?.folderId === folder.id && chat.workspace.path === tree.path
                        )?.workspace ??
                        [...this.#opened.values()].find(
                            entry =>
                                entry.projectId === project.id &&
                                entry.workspace.folderId === folder.id &&
                                entry.workspace.path === tree.path
                        )?.workspace;
                    chat.workspace = shared ?? {
                        id: this.#id('wks'),
                        folderId: folder.id,
                        path: tree.path,
                        branch: tree.branch,
                        managed: false,
                        ready: true,
                    };
                } else {
                    delete chat.workspace;
                }
                chat.folderId = folder.id;
                delete chat.lastRun;
                this.#emit(chat.projectId, { type: 'chat.upserted', chat: structuredClone(chat) });
                return ok({ ...created, chat: structuredClone(chat) });
            }
            case 'chat.promote': {
                const chat = data.chats.find(candidate => candidate.id === command.chatId);
                if (!chat) return fail('not_found', 'No such chat');
                if (!chat.parentChatId && !chat.sideChat) return ok({ chat: structuredClone(chat) });
                if (chat.parentChatId) {
                    if (chat.queue?.some(item => item.command === 'compact'))
                        return fail('conflict', 'Remove the queued compact request before moving this chat');
                    if (this.#isChatBusy(chat) || this.#threadsBelow(chat).some(thread => this.#isChatBusy(thread)))
                        return fail('conflict', 'Stop the chat and its threads first');
                    const parent = data.chats.find(candidate => candidate.id === chat.parentChatId);
                    const parentRun = parent && data.runs.find(candidate => candidate.id === parent.orchestratorRunId);
                    delete chat.parentChatId;
                    if (chat.sideChat) delete chat.sideChat;
                    this.#emit(chat.projectId, { type: 'chat.upserted', chat: structuredClone(chat) });
                    if (parent && parentRun) {
                        const old = parent.queue
                            ?.flatMap(item => (item.from?.kind === 'threadNotice' ? item.from.threads : []))
                            .find(item => item.chatId === chat.id);
                        if (parent.archivedAt !== undefined && !parent.queuePaused) parent.queuePaused = 'stopped';
                        this.#deliverNotice(parent, parentRun, {
                            chatId: chat.id,
                            title: chat.title,
                            outcome: 'moved',
                            ...(old?.text && { text: old.text }),
                        });
                    }
                    return ok({ chat: structuredClone(chat) });
                }
                delete chat.sideChat;
                this.#emit(chat.projectId, { type: 'chat.upserted', chat: structuredClone(chat) });
                return ok({ chat: structuredClone(chat) });
            }
            case 'chat.rename':
            case 'chat.setMode': {
                const chat = data.chats.find(candidate => candidate.id === command.chatId);

                if (!chat) return fail('not_found', 'No such chat');

                if (command.type === 'chat.rename') chat.title = command.title;
                else {
                    chat.mode = command.mode;
                    if (chat.autopilotPolicy) {
                        chat.autopilotPolicy = resolveAutopilotPolicy(
                            chat.autopilotPolicy,
                            command.mode,
                            this.#effectiveAutopilotProfiles(chat.projectId)
                        );
                    }
                }

                chat.updatedAt = Date.now();
                this.#emit(chat.projectId, { type: 'chat.upserted', chat });

                return ok();
            }
            case 'chat.setAutopilot': {
                const chat = data.chats.find(candidate => candidate.id === command.chatId);

                if (!chat) return fail('not_found', 'No such chat');

                const normalizedInput = normalizeAutopilotPolicy(command.policy) ?? command.policy;
                const previousActive =
                    chat.autopilotPolicy?.level && chat.autopilotPolicy.level !== 'off'
                        ? chat.autopilotPolicy.level
                        : (chat.autopilotPolicy?.lastActiveLevel ?? 'safe');
                const lastActiveLevel =
                    normalizedInput.level === 'off'
                        ? (normalizedInput.lastActiveLevel ?? previousActive)
                        : normalizedInput.level;
                const normalized = resolveAutopilotPolicy(
                    { ...normalizedInput, lastActiveLevel },
                    chatModeForAutopilotLevel(normalizedInput.level),
                    this.#effectiveAutopilotProfiles(chat.projectId)
                );
                chat.autopilotPolicy = normalized;
                chat.mode = chatModeForAutopilotLevel(normalized.level);
                chat.updatedAt = Date.now();
                this.#emit(chat.projectId, { type: 'chat.upserted', chat });

                return ok({ chat: structuredClone(chat) });
            }
            case 'chat.setModel': {
                const chat = data.chats.find(candidate => candidate.id === command.chatId);

                if (!chat) return fail('not_found', 'No such chat');

                const refused = this.#refuseEngine(command.engine);

                if (refused) return refused;

                // The daemon's rules (`setChatModel`): the provider is fixed by the first message, another provider brings its own models, a new model its own levels.
                const switched = (command.engine ?? chat.engine) !== chat.engine;

                if (switched && chat.orchestratorRunId)
                    return fail('conflict', 'The provider of a chat is fixed once its first message was sent');

                const model = named(command.model, switched ? undefined : chat.model);
                const effort = named(command.effort, switched || model !== chat.model ? undefined : chat.effort);

                const fast = command.fast ?? (!switched && model === chat.model && chat.fast);

                // Nothing changes silently: a call that changes nothing announces nothing and does not move the chat up the list.
                if (
                    switched ||
                    model !== chat.model ||
                    effort !== chat.effort ||
                    Boolean(fast) !== Boolean(chat.fast)
                ) {
                    delete chat.model;
                    delete chat.effort;
                    delete chat.fast;

                    if (command.engine) chat.engine = command.engine;
                    if (model) chat.model = model;
                    if (effort) chat.effort = effort;
                    if (fast) chat.fast = true;

                    chat.updatedAt = Date.now();
                    this.#emit(chat.projectId, { type: 'chat.upserted', chat });
                }

                // The orchestrator's next turn reads its own row.
                const run = data.runs.find(candidate => candidate.id === chat.orchestratorRunId);

                if (run && (run.model !== chat.model || run.effort !== chat.effort || run.fast !== chat.fast)) {
                    delete run.model;
                    delete run.effort;
                    delete run.fast;

                    if (chat.model) run.model = chat.model;
                    if (chat.effort) run.effort = chat.effort;
                    if (chat.fast) run.fast = true;

                    this.#saveRun(run);
                }

                return ok({ chat: structuredClone(chat) });
            }
            case 'chat.dismissCi': {
                const chat = data.chats.find(candidate => candidate.id === command.chatId);
                if (!chat) return fail('not_found', 'No such chat');
                const rootId = this.#rootChatId(chat.projectId, chat.id);
                const run = this.#ciRuns.find(
                    each =>
                        each.id === command.ciRunId &&
                        each.chatId === rootId &&
                        (chat.id === rootId || each.sourceChatId === chat.id)
                );
                if (
                    !run ||
                    run.settling ||
                    !isCiFinished(run.state) ||
                    this.#ciDismissTokens.get(run) !== command.token
                )
                    return ok({ dismissed: false });

                this.#ciRuns = this.#ciRuns.filter(each => each !== run);
                this.#emit(chat.projectId, { type: 'chat.ci.changed', chatId: rootId });
                return ok({ dismissed: true });
            }
            case 'chat.compact': {
                const chat = data.chats.find(candidate => candidate.id === command.chatId);

                if (!chat) return fail('not_found', 'No such chat');

                const run = data.runs.find(candidate => candidate.id === chat.orchestratorRunId);

                if (!run) return fail('invalid', 'This chat has no conversation to compact yet');

                const agent = data.agents.find(candidate => candidate.id === run.engine);

                if (agent && (!agent.enabled || agent.status === 'disabled')) {
                    return fail('unavailable', `${agent.name} is switched off in Clowdy`);
                }

                // While the orchestrator works, Compact waits in the queue until it has finished; asking again changes nothing.
                if (!isTerminalRunStatus(run.status)) {
                    if (!chat.queue?.some(isCompact)) {
                        chat.queue = placeQueued(chat.queue ?? [], {
                            id: this.#id('q'),
                            mode: 'queue',
                            command: 'compact',
                            text: COMPACT_TEXT,
                            content: agent?.canCompact ? '/compact' : COMPACT_TEXT,
                            createdAt: Date.now(),
                        });
                        this.#emit(chat.projectId, { type: 'chat.upserted', chat });
                    }

                    return ok({ chatId: chat.id, runId: run.id });
                }

                // A compact item that waited in a held queue is this same request.
                if (chat.queue?.some(isCompact)) {
                    this.#setQueue(
                        chat,
                        chat.queue.filter(item => !isCompact(item))
                    );
                    this.#emit(chat.projectId, { type: 'chat.upserted', chat });
                }

                this.#resetCompact(chat, run);

                return ok({ chatId: chat.id, runId: run.id });
            }
            case 'chat.setArchived': {
                const chat = data.chats.find(candidate => candidate.id === command.chatId);

                if (!chat) return fail('not_found', 'No such chat');

                if (!command.archived && (command.removeWorkspace || command.workspaceRemoval))
                    return fail('invalid', 'A chat that is brought back keeps its worktree');

                const problem = this.#removalProblem(chat, command);

                if (problem) return problem;

                if (command.archived && chat.archivedAt === undefined) {
                    const threads = this.#threadsBelow(chat);

                    if (this.#isChatBusy(chat))
                        return fail('conflict', 'The agents of this chat are still working. Stop the chat first.');

                    if (threads.some(thread => this.#isChatBusy(thread)))
                        return fail('conflict', 'A thread of this chat is still working. Stop it first.');

                    // Like the daemon: the threads go with it, each before its parent, so no thread is ever listed without its parent.
                    const now = Date.now();

                    for (const archived of [
                        ...threads.filter(thread => thread.archivedAt === undefined).reverse(),
                        chat,
                    ]) {
                        archived.archivedAt = now;
                        this.#emit(archived.projectId, { type: 'chat.upserted', chat: archived });
                    }
                } else if (!command.archived && chat.archivedAt !== undefined) {
                    delete chat.archivedAt;
                    this.#emit(chat.projectId, { type: 'chat.upserted', chat });
                }

                if (command.removeWorkspace)
                    this.#removeChatWorktree(chat, command.workspaceRemoval?.deleteBranch ?? !command.workspaceRemoval);

                return ok({ chat: structuredClone(chat) });
            }
            case 'chat.delete': {
                const chat = data.chats.find(candidate => candidate.id === command.chatId);

                if (!chat) return fail('not_found', 'No such chat');

                const problem = this.#removalProblem(chat, command);

                if (problem) return problem;

                // Like the daemon: the threads below go with it, archived ones too, once no agent of any of them works.
                const gone = [...this.#threadsBelow(chat).reverse(), chat];

                if (gone.some(candidate => this.#isChatBusy(candidate)))
                    return fail(
                        'conflict',
                        'The agents of this chat or of its threads are still working. Stop them first.'
                    );

                if (command.removeWorkspace)
                    this.#removeChatWorktree(chat, command.workspaceRemoval?.deleteBranch ?? !command.workspaceRemoval);

                this.#deleteChats(gone);

                return ok({ chatId: chat.id });
            }
            case 'chat.send':
                return this.#sendMessage(
                    command.chatId,
                    command.text,
                    command.attachmentIds ?? [],
                    command.mode === 'handoff' ? 'queue' : (command.mode ?? 'queue'),
                    command.reply,
                    command.annotations,
                    command.annotationRevision,
                    command.sessionHandoff,
                    command.queueAfter,
                    command.quotes
                );
            case 'chat.removeQueued':
                return this.#removeQueued(command.chatId, command.itemId, command.keepFiles === true);
            case 'chat.moveQueued':
                return this.#changeQueued(command.chatId, command.itemId, (chat, item) =>
                    placeQueued(chat.queue ?? [], item, command.index)
                );
            case 'chat.sendQueued':
                return this.#sendQueued(command.chatId, command.itemId);
            case 'chat.fork':
                return this.#forkChat(command.chatId, command.itemId);
            case 'chat.retrySetup':
                return this.#retrySetup(command.chatId, command.skipFailed === true);
            case 'chat.edit':
                return this.#editMessage(
                    command.chatId,
                    command.itemId,
                    command.text,
                    command.attachmentIds ?? [],
                    command.reply,
                    command.quotes
                );

            case 'task.location.add':
            case 'task.location.update':
            case 'task.location.remove': {
                const task = data.tasks.find(item => item.id === command.taskId);
                if (!task) return fail('not_found', `Task ${command.taskId} does not exist`);
                const locations = task.locations ?? [];
                const previous =
                    command.type === 'task.location.add'
                        ? undefined
                        : locations.find(item => item.id === command.locationId);
                if (command.type !== 'task.location.add' && !previous)
                    return fail('not_found', `Task location ${command.locationId} does not exist`);
                if (command.type === 'task.location.remove') {
                    const remaining = locations.filter(item => item.id !== command.locationId);
                    if (remaining.length) task.locations = remaining;
                    else delete task.locations;
                    this.#emit(task.projectId, { type: 'task.upserted', task });
                    return ok({ task });
                }
                const chatId = command.chatId ?? previous!.chatId;
                const path = command.path ?? previous!.path;
                if (command.chatId !== undefined) {
                    const chat = data.chats.find(item => item.id === chatId);
                    if (!chat) return fail('not_found', `Chat ${chatId} does not exist`);
                    if (chat.projectId !== task.projectId) return fail('invalid', 'The chat belongs to another space');
                }
                if (
                    command.path !== undefined &&
                    (!/^(?:\/|[a-zA-Z]:[\\/])/.test(path) || path.includes('\0') || path.length > 4096)
                )
                    return fail('invalid', 'The checkout path must be an absolute path');
                const prUrl = command.prUrl === null ? undefined : (command.prUrl ?? previous?.prUrl);
                if (command.prUrl != null) {
                    try {
                        const url = new URL(command.prUrl);
                        if (url.protocol !== 'https:' || !url.hostname || url.username || url.password)
                            return fail('invalid', 'The PR URL must be HTTPS without credentials');
                    } catch {
                        return fail('invalid', 'The PR URL is invalid');
                    }
                }
                const location = {
                    id: previous?.id ?? this.#id('loc'),
                    taskId: task.id,
                    chatId,
                    path,
                    ...(prUrl !== undefined && { prUrl }),
                };
                task.locations = previous
                    ? locations.map(item => (item.id === location.id ? location : item))
                    : [...locations, location];
                this.#emit(task.projectId, { type: 'task.upserted', task });
                return ok({ task, location });
            }
            case 'task.create': {
                const outcome = this.#tasks.create(command);
                if (outcome.ok) {
                    const created = (outcome.data as { task: Task }).task;
                    this.#ensureTaskEvents(created);
                }
                return outcome;
            }
            case 'task.update': {
                const existing = this.#data.tasks.find(candidate => candidate.id === command.taskId);
                const before = existing ? structuredClone(existing) : undefined;
                if (existing) this.#ensureTaskEvents(existing);
                const outcome = this.#tasks.update(command);
                if (outcome.ok && before) {
                    const after = (outcome.data as { task: Task }).task;
                    this.#recordUpdateEvents(before, after);
                }
                return outcome;
            }
            case 'task.delete': {
                const outcome = this.#tasks.delete(command);
                if (outcome.ok) this.#taskEvents.delete(command.taskId);
                return outcome;
            }
            case 'task.label.create':
                return this.#tasks.createLabel(command);
            case 'task.label.update':
                return this.#tasks.updateLabel(command);
            case 'task.label.delete':
                return this.#tasks.deleteLabel(command);
            case 'task.archive': {
                const outcome = this.#tasks.archive(command);
                if (outcome.ok) {
                    const { archived } = outcome.data as { archived: string[] };
                    for (const id of archived) {
                        const member = this.#data.tasks.find(candidate => candidate.id === id);
                        if (member) {
                            this.#appendTaskEvent(member, {
                                actor: { kind: 'user' },
                                kind: 'archived',
                                createdAt: member.archivedAt ?? Date.now(),
                            });
                        }
                    }
                }
                return outcome;
            }
            case 'task.unarchive': {
                const outcome = this.#tasks.unarchive(command);
                if (outcome.ok) {
                    const { restored } = outcome.data as { restored: string[] };
                    const now = Date.now();
                    for (const id of restored) {
                        const member = this.#data.tasks.find(candidate => candidate.id === id);
                        if (member) {
                            this.#appendTaskEvent(member, {
                                actor: { kind: 'user' },
                                kind: 'restored',
                                createdAt: now,
                            });
                        }
                    }
                }
                return outcome;
            }
            case 'task.start':
                return this.#startTask(command.taskId, command.force === true);
            case 'task.comment.add':
                return this.#tasks.addComment(command);
            case 'task.comment.edit':
                return this.#tasks.editComment(command);
            case 'task.comment.delete':
                return this.#tasks.deleteComment(command);

            case 'run.cancel':
                return this.#cancelRun(command.runId);
            case 'run.cancelQuestion': {
                const run = this.#data.runs.find(candidate => candidate.id === command.runId);
                const item = this.#data.items[command.runId]?.find(
                    candidate => candidate.body.kind === 'question' && candidate.body.questionId === command.questionId
                );
                if (!run || !item || item.body.kind !== 'question') return fail('not_found', 'No such question');
                if (run.status !== 'waiting_user' || item.body.state !== undefined || item.body.answer !== undefined)
                    return fail('conflict', 'This question is no longer open');
                const { autoAnswerAt: _autoAnswerAt, ...rest } = item.body;
                this.#saveItem(run, { ...item, body: { ...rest, state: 'dismissed' } });
                this.#endRun(run);
                return ok({ runId: command.runId });
            }
            case 'run.cancelQuestionTimeout': {
                const run = this.#data.runs.find(candidate => candidate.id === command.runId);
                const item = this.#data.items[command.runId]?.find(
                    candidate => candidate.body.kind === 'question' && candidate.body.questionId === command.questionId
                );
                if (!run || !item || item.body.kind !== 'question') return fail('not_found', 'No such question');
                if (run.status !== 'waiting_user' || item.body.state !== undefined || item.body.answer !== undefined) {
                    return ok({ runId: command.runId });
                }
                if (item.body.autoAnswerAt !== undefined) {
                    const { autoAnswerAt: _autoAnswerAt, ...rest } = item.body;
                    this.#saveItem(run, { ...item, body: rest });
                    delete run.autoAnswer;
                    this.#saveRun(run);
                }
                return ok({ runId: command.runId });
            }
            case 'run.setArchived':
                return this.#setRunArchived(command.runId, command.archived);
            case 'run.stopAgents':
                return this.#stopAgents(command.runId);
            case 'run.stopBackground':
                return this.#stopBackground(command.runId, command.itemId);
            case 'run.answer':
            case 'run.answerWithNote':
                return this.#answerQuestion(command.runId, command.questionId, {
                    answer: command.answer,
                    attachmentIds: command.attachmentIds ?? [],
                    answers: command.answers,
                    ...(command.type === 'run.answerWithNote' && { note: command.note }),
                });

            case 'run.decide':
                return this.#decideApproval(command.runId, command.approvalId, command.decision);

            case 'skills.setEnabled': {
                if (command.name === 'clowdy:*') {
                    if (this.#systemSkillsEnabled !== command.enabled) {
                        this.#systemSkillsEnabled = command.enabled;
                        data.projects.forEach(project => this.#emit(project.id, { type: 'skills.changed' }));
                    }

                    return ok({ name: command.name, enabled: command.enabled });
                }

                const skill = data.skills.find(candidate => candidate.name === command.name);

                if (!skill) return fail('not_found', `Skill ${command.name} does not exist`);

                if (skill.source === 'project') return fail('invalid', 'Project skills cannot be switched off');

                if (skill.enabled !== command.enabled) {
                    skill.enabled = command.enabled;
                    data.projects.forEach(project => this.#emit(project.id, { type: 'skills.changed' }));
                }

                return ok({ name: command.name, enabled: command.enabled });
            }
            case 'mcp.upsert': {
                if (command.projectId !== undefined && !data.projects.some(p => p.id === command.projectId)) {
                    return fail('not_found', `Space ${command.projectId} does not exist`);
                }
                const scope = command.projectId ? 'project' : 'global';
                const inScope = data.mcpServers.filter(item =>
                    scope === 'global'
                        ? item.scope === 'global'
                        : item.scope === 'project' && item.projectId === command.projectId
                );
                const lower = command.server.name.trim().toLowerCase();
                if (inScope.some(item => item.name.toLowerCase() === lower && item.id !== command.server.id)) {
                    return fail(
                        'conflict',
                        `An MCP server named "${command.server.name.trim()}" already exists in this scope`
                    );
                }
                const existing = command.server.id ? inScope.find(item => item.id === command.server.id) : undefined;
                if (command.server.id && !existing) {
                    return fail('not_found', `MCP server ${command.server.id} does not exist`);
                }
                const entry: McpServerEntry = {
                    id: existing?.id ?? `mcp_${crypto.randomUUID()}`,
                    name: command.server.name.trim(),
                    transport: command.server.transport,
                    enabled: command.server.enabled ?? existing?.enabled ?? true,
                    ...(command.server.transport === 'stdio'
                        ? {
                              command: command.server.command?.trim(),
                              ...(command.server.args?.length && { args: command.server.args }),
                              ...(command.server.env &&
                                  Object.keys(command.server.env).length > 0 && { env: command.server.env }),
                          }
                        : {
                              url: command.server.url?.trim(),
                              ...(command.server.headers &&
                                  Object.keys(command.server.headers).length > 0 && {
                                      headers: command.server.headers,
                                  }),
                          }),
                    scope,
                    ...(command.projectId && { projectId: command.projectId }),
                };
                if (existing) {
                    const index = data.mcpServers.indexOf(existing);
                    data.mcpServers[index] = entry;
                } else {
                    data.mcpServers.push(entry);
                }
                const targets = command.projectId
                    ? data.projects.filter(p => p.id === command.projectId)
                    : data.projects;
                targets.forEach(project => this.#emit(project.id, { type: 'mcp.changed' }));
                return ok({ server: structuredClone(entry) });
            }
            case 'mcp.setEnabled': {
                const entry = data.mcpServers.find(item =>
                    command.projectId === undefined
                        ? item.scope === 'global' && item.id === command.id
                        : item.scope === 'project' && item.projectId === command.projectId && item.id === command.id
                );
                if (!entry) return fail('not_found', `MCP server ${command.id} does not exist`);
                if (entry.enabled !== command.enabled) {
                    entry.enabled = command.enabled;
                    const targets = command.projectId
                        ? data.projects.filter(p => p.id === command.projectId)
                        : data.projects;
                    targets.forEach(project => this.#emit(project.id, { type: 'mcp.changed' }));
                }
                return ok({ id: command.id, enabled: command.enabled });
            }
            case 'mcp.remove': {
                const index = data.mcpServers.findIndex(item =>
                    command.projectId === undefined
                        ? item.scope === 'global' && item.id === command.id
                        : item.scope === 'project' && item.projectId === command.projectId && item.id === command.id
                );
                if (index === -1) return fail('not_found', `MCP server ${command.id} does not exist`);
                data.mcpServers.splice(index, 1);
                const targets = command.projectId
                    ? data.projects.filter(p => p.id === command.projectId)
                    : data.projects;
                targets.forEach(project => this.#emit(project.id, { type: 'mcp.changed' }));
                return ok({ id: command.id });
            }
            case 'agent.add':
            case 'agent.remove':
                return fail('unavailable', 'The demo data cannot add or remove agents');
            case 'agent.update':
                return this.#updateAgent(command);
            case 'settings.setWorkflowConcurrency':
                this.#workflowMaxConcurrentAgents = command.value;
                return ok({ value: command.value });
            case 'settings.setThreadLimit':
                this.#threadLimits = { ...this.#threadLimits, [command.key]: command.value };
                return ok({ value: command.value });
            case 'settings.setRunConcurrency':
                this.#runConcurrency = { ...this.#runConcurrency, [command.key]: command.value };
                return ok({ value: command.value });
            case 'settings.setDelegation':
                this.#delegation = structuredClone(command.settings);
                return ok({ settings: command.settings });
            case 'settings.setWorktreeStart':
                this.#worktreeStart = command.value;
                data.projects.forEach(project =>
                    this.#emit(project.id, { type: 'settings.worktreeStart.changed', value: command.value })
                );
                return ok({ value: command.value });
            case 'settings.setLocalWork':
                if (!command.enabled) this.#terminals.list().forEach(({ id }) => this.#terminals.close(id));
                return ok({ enabled: command.enabled });
            case 'settings.setAutopilotProfiles':
                this.#autopilotProfiles = normalizeAutopilotProfiles(structuredClone(command.profiles));
                data.projects.forEach(project =>
                    this.#emit(project.id, {
                        type: 'settings.autopilotProfiles.changed',
                        profiles: structuredClone(this.#autopilotProfiles),
                    })
                );
                return ok({ profiles: structuredClone(this.#autopilotProfiles) });
            case 'settings.takePreferences': {
                if (command.delegation) this.#delegation = takeDelegation(this.#delegation, command.delegation);
                if (command.autopilotProfiles)
                    this.#autopilotProfiles = normalizeAutopilotProfiles(
                        takeAutopilotProfiles(this.#autopilotProfiles, command.autopilotProfiles)
                    );
                return ok({
                    ...(command.delegation && { delegation: structuredClone(this.#delegation) }),
                    ...(command.autopilotProfiles && { autopilotProfiles: structuredClone(this.#autopilotProfiles) }),
                });
            }
            case 'settings.setBranchPrefix':
                return ok({ prefix: branchPrefixOf(command.prefix) });
            case 'settings.setMemory':
                this.#memory = {
                    enabled: command.enabled ?? this.#memory.enabled,
                    personalBackendId:
                        command.personalBackendId === undefined
                            ? this.#memory.personalBackendId
                            : command.personalBackendId,
                };
                return ok({ memory: { ...this.#memory } });
            case 'agents.setPermission': {
                this.#globalPermission = command.preset;
                data.agents.forEach(agent => this.#settlePermissions(agent));
                this.#agentsChanged();

                return ok({ preset: command.preset });
            }
            case 'agents.setSharedSetting': {
                for (const agent of data.agents) {
                    const setting = agent.settings?.find(candidate => candidate.id === command.id);
                    if (setting) setting.value = command.enabled;
                }
                data.projects.forEach(project => this.#emit(project.id, { type: 'agents.changed' }));
                return ok({ id: command.id, enabled: command.enabled });
            }
            case 'agents.setCommitMessageProvider': {
                for (const agent of data.agents) {
                    const setting = agent.settings?.find(candidate => candidate.id === COMMIT_MESSAGE_SETTING_ID);
                    if (setting) setting.value = agent.id === command.provider;
                }

                this.#agentsChanged();

                return ok({ provider: command.provider });
            }
            case 'agents.setChatTitleProvider': {
                const writers = data.agents.filter(agent => agent.chatTitles);

                if (command.provider !== null && !writers.some(agent => agent.id === command.provider))
                    return fail('invalid', 'The selected agent cannot write chat titles');

                for (const agent of writers) agent.chatTitles = { selected: agent.id === command.provider };

                this.#agentsChanged();

                return ok({ provider: command.provider });
            }
            case 'agents.setImageGeneration': {
                const capable = data.agents.filter(agent => agent.imageGeneration);
                const { choice } = command;

                if (choice.mode === 'provider') {
                    if (!capable.some(agent => agent.id === choice.provider))
                        return fail('invalid', 'The selected agent cannot generate images');
                    if (choice.fallback && choice.fallback === choice.provider)
                        return fail('invalid', 'Fallback cannot be the same as the chosen provider');
                }
                if (choice.mode !== 'off' && choice.fallback && !capable.some(agent => agent.id === choice.fallback))
                    return fail('invalid', 'The selected fallback agent cannot generate images');

                for (const agent of capable) {
                    agent.imageGeneration = { ...agent.imageGeneration, choice };
                }

                this.#agentsChanged();

                return ok({ choice });
            }
            case 'agent.maintain': {
                const agent = data.agents.find(candidate => candidate.id === command.id);
                if (command.mode === 'global' && !agent?.canInstallGlobally)
                    return fail('invalid', 'Global installation is not available');
                if (
                    !agent ||
                    (command.action === 'install'
                        ? !(command.mode === 'global' ? agent.canInstallGlobally : agent.canInstall)
                        : !agent.canUpdate)
                )
                    return fail('invalid', 'Automatic installation is not available');
                if (agent.maintenance?.state === 'running')
                    return fail('conflict', 'An installation is already running');
                agent.maintenance = { state: 'running', action: command.action };
                this.#agentsChanged();
                setTimeout(() => {
                    if (agent.maintenance?.state !== 'running') return;
                    const latest = agent.release?.state === 'available' ? agent.release.latestVersion : undefined;
                    // A copy the person installed is updated by its own CLI, which reports the change.
                    agent.maintenance = {
                        state: 'done',
                        action: command.action,
                        ...(agent.updateCommand &&
                            latest && {
                                message: agent.version
                                    ? `Updated from ${agent.version} to ${latest}`
                                    : `Updated to ${latest}`,
                            }),
                    };
                    if (agent.updateCommand && latest) agent.version = latest;
                    if (command.action === 'install' && agent.installCommand) {
                        agent.maintenance = { state: 'done', action: 'install', message: 'Installed' };
                        delete agent.installCommand;
                    }
                    if (command.action === 'install') {
                        agent.status = 'ready';
                        agent.path = '/fixture/managed-client';
                        agent.canInstall = false;
                        agent.canUpdate = true;
                        delete agent.installGuide;
                    }
                    if (agent.release?.state === 'available')
                        agent.release = { state: 'current', latestVersion: agent.release.latestVersion };
                    this.#agentsChanged();
                }, 100);
                return ok({ id: command.id });
            }
            case 'agents.installNode': {
                const waiting = data.agents.filter(candidate => candidate.node);
                if (waiting.some(candidate => candidate.node?.job?.state === 'running'))
                    return fail('invalid', 'Node.js is already being installed');
                for (const candidate of waiting)
                    candidate.node = { ...candidate.node!, job: { state: 'running', message: 'Downloading Node.js' } };
                this.#agentsChanged();
                setTimeout(() => {
                    for (const candidate of waiting) {
                        const { canInstall: _offered, found: _found, ...node } = candidate.node!;
                        candidate.node = {
                            ...node,
                            state: 'ready',
                            job: { state: 'done', message: 'Installed Node.js 24.12.0' },
                        };
                    }
                    this.#agentsChanged();
                }, 100);
                return ok();
            }
            case 'agent.signIn':
                return this.#startSignIn(command.id);
            case 'agent.cancelSignIn':
                return this.#cancelSignIn(command.id);
            case 'agent.submitSignInCode':
                return this.#submitSignInCode(command.id, command.code);
            case 'agents.refresh': {
                const now = Date.now();

                for (const agent of data.agents) {
                    if (command.failedOnly && agent.signIn?.status !== 'unknown' && agent.usage?.state !== 'error') {
                        continue;
                    }

                    if (agent.signIn) agent.signIn.checkedAt = now;

                    if (agent.usage?.state === 'ok') agent.usage.fetchedAt = now;
                }

                this.#agentsChanged();

                return ok();
            }
        }
    }

    /** The projects as the daemon lists them: the personal space first, then in the person's order. */
    #listed(): Project[] {
        return [...this.#data.projects].sort(
            (a, b) => Number(b.personal === true) - Number(a.personal === true) || a.position - b.position
        );
    }

    /** Runs of the project that have not finished: what stops it from being removed or moved. */
    #activeRuns(projectId: ProjectId): number {
        return this.#data.runs.filter(run => run.projectId === projectId && !isTerminalRunStatus(run.status)).length;
    }

    /** The runs of a chat: its orchestrator and every run of its tree (native sub-agents). A thread's runs are its own chat's, not its parent's. */
    #runsOfChat(chat: Chat): Run[] {
        return this.#data.runs.filter(
            run =>
                run.chatId === chat.id ||
                (chat.orchestratorRunId !== undefined && run.rootRunId === chat.orchestratorRunId)
        );
    }

    /** Drops the chats with their runs and history, deepest first. */
    #deleteChats(gone: Chat[]): void {
        const data = this.#data;
        for (const deleted of gone) {
            const runIds = new Set(this.#runsOfChat(deleted).map(run => run.id));

            data.chats = data.chats.filter(candidate => candidate.id !== deleted.id);
            data.runs = data.runs.filter(run => !runIds.has(run.id));
            data.chatTaskLinks = data.chatTaskLinks.filter(link => link.chatId !== deleted.id);
            data.runTaskLinks = data.runTaskLinks.filter(link => !runIds.has(link.runId));
            runIds.forEach(runId => delete data.items[runId]);
            this.#emit(deleted.projectId, { type: 'chat.deleted', chatId: deleted.id, runIds: [...runIds] });
        }

        // Standalone rows outlive the last chat; other rows are opened again when needed.
        for (const deleted of gone) {
            const workspace = deleted.workspace;

            if (
                workspace &&
                !this.#isStandaloneWorktree(workspace.path) &&
                !data.chats.some(candidate => candidate.workspace?.id === workspace.id)
            )
                this.#opened.delete(workspace.id);
        }
    }

    /** An agent of the chat still works: what the daemon refuses an archive or a delete for. */
    #isChatBusy(chat: Chat): boolean {
        return this.#runsOfChat(chat).some(run => !isTerminalRunStatus(run.status));
    }

    /** Every thread below the chat, at any depth and archived ones too, each after its parent. */
    #threadsBelow(chat: Chat): Chat[] {
        const found: Chat[] = [];
        const seen = new Set([chat.id]);

        for (let index = -1; index < found.length; index++) {
            const parentId = index < 0 ? chat.id : found[index].id;

            for (const thread of this.#data.chats.filter(
                candidate => candidate.parentChatId === parentId && !seen.has(candidate.id)
            )) {
                seen.add(thread.id);
                found.push(thread);
            }
        }

        return found;
    }

    /**
     * A thread's turn ended: its parent is told, as the daemon does. A parent at rest (also one that waits for its background work) starts a turn with
     * the notice at once; a busy one, or one whose queue is held, gets it in its queue, merged with the notices already waiting there (the latest of
     * a thread wins). Nothing for a turn that said nothing, and nothing for a parent in the archive.
     */
    #notifyParent(thread: Chat, run: Run): void {
        const parent = this.#data.chats.find(candidate => candidate.id === thread.parentChatId);
        const parentRun = parent && this.#data.runs.find(candidate => candidate.id === parent.orchestratorRunId);
        const said = this.#data.items[run.id]?.findLast(item => item.body.kind === 'assistant')?.body;
        const text = said?.kind === 'assistant' ? said.text.trim().slice(0, NOTICE_TEXT_MAX) : '';

        if (!parent || !parentRun || parent.archivedAt !== undefined || text === '') return;

        const open = run.status === 'waiting_background' ? (run.background ?? []).map(item => item.title) : [];
        const notice: ThreadNotice = {
            chatId: thread.id,
            title: thread.title,
            outcome: 'finished',
            text,
            ...(open.length > 0 && { background: open }),
        };

        this.#deliverNotice(parent, parentRun, notice);
    }

    #deliverNotice(parent: Chat, parentRun: Run, notice: ThreadNotice): void {
        if (!parent.queuePaused && (parentRun.status === 'failed' || parentRun.status === 'interrupted'))
            parent.queuePaused = 'failed';
        if (!parent.queuePaused && parentRun.status === 'cancelled') parent.queuePaused = 'stopped';
        if (!isBusyRunStatus(parentRun.status) && !parent.queuePaused && !parent.queue?.length) {
            this.#startTurn(
                parent,
                parentRun,
                { kind: 'user', text: '', from: { kind: 'threadNotice', threads: [notice] } },
                NOTICE_REPLY
            );

            return;
        }

        const waiting =
            parent.queue?.find(
                item =>
                    item.from?.kind === 'threadNotice' &&
                    item.from.threads.some(entry => entry.chatId === notice.chatId)
            ) ?? parent.queue?.find(item => item.from?.kind === 'threadNotice');
        const earlier = waiting?.from?.kind === 'threadNotice' ? waiting.from.threads : [];
        const threads = earlier.some(entry => entry.chatId === notice.chatId)
            ? earlier.map(entry => (entry.chatId === notice.chatId ? notice : entry))
            : [...earlier, notice];
        const summary = noticeSummary(threads);
        const item: QueuedMessage = {
            id: waiting?.id ?? this.#id('q'),
            mode: waiting?.mode ?? 'queue',
            text: summary,
            content: `${summary}.`,
            from: { kind: 'threadNotice', threads },
            createdAt: waiting?.createdAt ?? Date.now(),
        };

        parent.queue = waiting
            ? (parent.queue ?? []).map(entry => (entry.id === item.id ? item : entry))
            : placeQueued(parent.queue ?? [], item);
        this.#emit(parent.projectId, { type: 'chat.upserted', chat: parent });
        if (!parent.queuePaused && !isBusyRunStatus(parentRun.status)) this.#later(0, () => this.#settleQueue(parent));
    }

    #addProject(name: string, paths: readonly string[]): Outcome {
        const prefix =
            name
                .replace(/[^a-z]/gi, '')
                .slice(0, 3)
                .toUpperCase() || 'TSK';
        const position = Math.max(0, ...this.#data.projects.map(candidate => candidate.position)) + 1;
        const folders = paths.map(path => ({ id: this.#id('fld'), path }));
        const project: Project = {
            id: this.#id('p'),
            name,
            folders,
            taskPrefix: prefix,
            settings: {},
            createdAt: Date.now(),
            position,
        };

        this.#data.projects.push(project);
        this.#data.statuses[project.id] = DEFAULT_STATUSES;
        // Like the daemon, a space starts with its `Blocked` label.
        this.#tasks.ensureBlockedLabel(project.id);
        this.#emit(project.id, { type: 'project.upserted', project, statuses: DEFAULT_STATUSES });

        // Like the daemon: `{ project }`.
        return ok({ project: structuredClone(project) });
    }

    #sendMessage(
        chatId: string,
        rawText: string,
        attachmentIds: string[],
        mode: QueuedMessageMode | 'idle',
        reply?: ReplyReference,
        annotations: import('@clowdy/protocol').BrowserAnnotation[] = [],
        annotationRevision?: number,
        sessionHandoff?: Extract<CommandInput, { type: 'chat.send' }>['sessionHandoff'],
        queueAfter?: readonly string[],
        quotes: import('@clowdy/protocol').QuoteReference[] = []
    ): Outcome {
        const data = this.#data;
        const chat = data.chats.find(candidate => candidate.id === chatId);
        const text = rawText.trim();

        if (!chat) return fail('not_found', 'No such chat');

        const existing = data.runs.find(candidate => candidate.id === chat.orchestratorRunId);
        if (mode === 'idle') {
            if ((existing && !isTerminalRunStatus(existing.status)) || chat.queue?.length)
                return fail('conflict', 'Wait for the chat to finish before sending another message');
            mode = 'queue';
        }
        const destination = sessionHandoff && data.agents.find(agent => agent.id === sessionHandoff.engine);
        if (sessionHandoff) {
            if (chat.workflowRunId !== undefined) return fail('invalid', 'This chat cannot switch providers');
            if (!existing || !isTerminalRunStatus(existing.status))
                return fail('conflict', 'Wait for the current turn to finish before switching providers');
            if (existing.engine === sessionHandoff.engine)
                return fail('conflict', 'This chat is already using the selected provider');
            if (!destination?.enabled || destination.status !== 'ready' || destination.signIn?.status === 'signed-out')
                return fail('unavailable', 'The selected provider is unavailable');
        }

        if (!text && attachmentIds.length === 0 && !annotations.length && !quotes.length)
            return fail('invalid', 'The message is empty');
        const annotationKey = JSON.stringify([chat.projectId, chatId]);
        const annotationState = this.#annotationDraftStates.get(annotationKey) ?? { revision: 0, annotations: [] };
        if (
            annotationRevision !== undefined &&
            (annotationState.revision !== annotationRevision ||
                JSON.stringify(annotationState.annotations) !== JSON.stringify(annotations))
        )
            return fail('conflict', 'Browser comments changed');

        const files: StoredFile[] = [];

        for (const id of new Set(attachmentIds)) {
            const stored = this.#files.get(id);

            if (stored?.projectId !== chat.projectId) return fail('not_found', `No such attachment: ${id}`);

            if (stored.sent) return fail('conflict', `${stored.attachment.name} was sent already`);

            files.push(stored);
        }

        if (files.reduce((sum, stored) => sum + stored.attachment.size, 0) > MAX_ATTACHMENTS_BYTES_PER_MESSAGE)
            return fail('invalid', 'The files are over the size limit of one message');

        for (const stored of files) stored.sent = true;
        if (annotations.length)
            this.#annotationDraftStates.set(annotationKey, { revision: annotationState.revision + 1, annotations: [] });

        const attachments = files.map(stored => structuredClone(stored.attachment));
        chat.updatedAt = Date.now();

        // A busy orchestrator gets the message later: it waits in the chat's queue, and a steer is taken a moment later, as an agent would.
        if (existing && isBusyRunStatus(existing.status)) {
            const item: QueuedMessage = {
                id: this.#id('q'),
                mode,
                text,
                ...(reply && { reply }),
                ...(attachments.length > 0 && { attachments }),
                ...(annotations.length && { annotations }),
                ...(quotes.length && { quotes }),
                content: text,
                createdAt: Date.now(),
            };

            const queue = chat.queue ?? [];

            chat.queue = placeQueued(queue, item, queueAfter && indexAfter(queue, mode, queueAfter));
            this.#emit(chat.projectId, { type: 'chat.upserted', chat });

            if (mode === 'steer') this.#later(STEER_MS, () => this.#takeSteer(chat.id, item.id));

            return ok({ chatId: chat.id, runId: existing.id });
        }

        let run = existing;

        if (run && sessionHandoff && destination && run.engine !== destination.id) {
            const { engine, model, effort, fast } = sessionHandoff;
            Object.assign(chat, { engine, model, effort, fast });
            Object.assign(run, { engine, model, effort, fast });
            delete run.context;
            delete run.sessionId;
            for (const item of data.items[run.id] ?? []) {
                if (item.canEdit || item.canFork)
                    this.#saveItem(run, { ...item, canEdit: undefined, canFork: undefined });
            }
            this.#appendItem(run, {
                kind: 'session-handoff',
                reason: 'provider',
                engine,
                providerName: destination.name,
            });
        }

        if (!run) {
            const number = data.runs.filter(candidate => candidate.role === 'orchestrator').length + 1;
            const id = this.#id('r-orch');

            run = {
                id,
                projectId: chat.projectId,
                rootRunId: id,
                chatId: chat.id,
                role: 'orchestrator',
                name: `Orchestrator ${String(number).padStart(2, '0')}`,
                summary: chat.title,
                status: 'running',
                engine: chat.engine ?? 'fake',
                ...(chat.model && { model: chat.model }),
                ...(chat.effort && { effort: chat.effort }),
                ...(chat.fast && { fast: true }),
                createdAt: Date.now(),
                startedAt: Date.now(),
            };
            data.runs.push(run);
            this.#saveRun(run);
            chat.orchestratorRunId = id;
        }

        if (chat.queuePaused === 'stopped') delete chat.queuePaused;
        this.#emit(chat.projectId, { type: 'chat.upserted', chat });
        this.#startTurn(chat, run, {
            kind: 'user',
            text,
            ...(reply && { reply }),
            ...(attachments.length > 0 && { attachments }),
            ...(annotations.length && { annotations }),
            ...(quotes.length && { quotes }),
        });

        return ok({ chatId: chat.id, runId: run.id });
    }

    /**
     * `chat.fork` as the daemon does it, the agent's own part left out: the new chat has the history through the answer (new ids, the same numbers, time and
     * flags, a file of its own for each file a message carries, a call that still ran shown as stopped), the source's agent, model, level and mode, no queue,
     * no thread, a run at rest, and `forkedFrom`. Native sub-agents' runs are not copied. The source may be working.
     */
    #forkChat(chatId: string, itemId: string): Outcome {
        const data = this.#data;
        const chat = data.chats.find(candidate => candidate.id === chatId);

        if (!chat) return fail('not_found', 'No such chat');

        const source = data.runs.find(candidate => candidate.id === chat.orchestratorRunId);

        if (!source) return fail('invalid', 'This chat has no conversation to fork yet');

        const answer = (data.items[source.id] ?? []).find(item => item.id === itemId);

        if (!answer) return fail('not_found', `Message ${itemId} does not exist`);

        if (!answer.canFork) return fail('invalid', 'This message cannot be forked');

        const now = Date.now();
        const id = this.#id('c');
        const runId = this.#id('r-orch');
        const number =
            data.runs.filter(candidate => candidate.role === 'orchestrator' && candidate.origin !== 'native').length +
            1;
        const title = forkTitle(chat.title);
        const run: Run = {
            id: runId,
            projectId: chat.projectId,
            rootRunId: runId,
            chatId: id,
            role: 'orchestrator',
            name: `Orchestrator ${String(number).padStart(2, '0')}`,
            summary: title,
            status: 'succeeded',
            engine: source.engine,
            ...(source.model && { model: source.model }),
            ...(source.effort && { effort: source.effort }),
            ...(source.fast && { fast: true }),
            sessionId: this.#id('fork-session'),
            ...(answer.body.kind === 'assistant' && { result: answer.body.text }),
            createdAt: now,
            startedAt: now,
            finishedAt: now,
        };
        const copiedFiles = new Map<string, Attachment>();
        const copyFile = (file: Attachment): Attachment => {
            const existing = copiedFiles.get(file.id);
            if (existing) return existing;

            const stored = this.#files.get(file.id);
            if (!stored) return file;

            const own: Attachment = { ...file, id: this.#id('a') };
            this.#files.set(own.id, { ...stored, attachment: own, sent: true });
            copiedFiles.set(file.id, own);

            return own;
        };
        const copied = (data.items[source.id] ?? [])
            .filter(item => item.seq <= answer.seq)
            .map((item): StreamItem => {
                const copy = structuredClone(item);
                const body = copy.body;

                if (body.kind === 'user' && body.attachments) {
                    body.attachments = body.attachments.map(copyFile);
                } else if (body.kind === 'question') {
                    if (body.attachments) body.attachments = body.attachments.map(copyFile);
                    for (const answer of Object.values(body.answers ?? {})) {
                        if (answer.attachments) answer.attachments = answer.attachments.map(copyFile);
                        if (answer.note?.attachments) answer.note.attachments = answer.note.attachments.map(copyFile);
                    }
                    if (body.note?.attachments) body.note.attachments = body.note.attachments.map(copyFile);
                } else if (body.kind === 'tool' && body.state === 'running') {
                    Object.assign(body, { state: 'error', error: STOPPED_TOOL });
                }

                return { ...copy, id: `${runId}-${item.seq}`, runId };
            });
        const made: Chat = {
            id,
            projectId: chat.projectId,
            title,
            mode: chat.mode,
            ...(source.engine && { engine: source.engine }),
            ...(source.model && { model: source.model }),
            ...(source.effort && { effort: source.effort }),
            ...(source.fast && { fast: true }),
            // The copy works where its source does: the same folder and the same worktree.
            ...(chat.folderId && { folderId: chat.folderId }),
            ...(chat.workspace && { workspace: structuredClone(chat.workspace) }),
            orchestratorRunId: runId,
            forkedFrom: { chatId: chat.id, atSeq: answer.seq },
            createdAt: now,
            updatedAt: now,
        };

        data.runs.push(run);
        data.items[runId] = copied;
        data.chats.push(made);
        this.#saveRun(run);
        this.#emit(made.projectId, { type: 'chat.upserted', chat: made });

        return ok({ chat: structuredClone(made) });
    }

    /**
     * `chat.edit` as the daemon does it, the agent's own part left out: a chat at rest is rewritten from a message of the person's that starts a turn. The
     * stream from it on is cut with the sub-agent runs it started and the files of its messages, except the files the new message carries on, the run takes
     * a new session (none for the first message of the chat) and forgets its context reading, `stream.truncated` is announced, and the new text goes as an
     * ordinary turn, so the new message takes the freed number under a new id. Everything is checked before anything changes.
     */
    #editMessage(
        chatId: string,
        itemId: string,
        rawText: string,
        attachmentIds: string[],
        reply?: ReplyReference,
        quotes?: import('@clowdy/protocol').QuoteReference[]
    ): Outcome {
        const data = this.#data;
        const chat = data.chats.find(candidate => candidate.id === chatId);

        if (!chat) return fail('not_found', 'No such chat');

        const run = data.runs.find(candidate => candidate.id === chat.orchestratorRunId);

        if (!run) return fail('invalid', 'This chat has no conversation to edit yet');

        const items = data.items[run.id] ?? [];
        const edited = items.find(item => item.id === itemId);

        if (!edited) return fail('not_found', `Message ${itemId} does not exist`);

        if (!edited.canEdit) return fail('invalid', 'This message cannot be edited');

        if (!isTerminalRunStatus(run.status)) return fail('conflict', 'Stop the agent to edit this message');

        if (!rawText.trim() && attachmentIds.length === 0 && !quotes?.length)
            return fail('invalid', 'The message is empty');

        const dropped = items.filter(item => item.seq >= edited.seq);
        const droppedFiles = new Set(
            dropped.flatMap(({ body }) => {
                if (body.kind === 'user') return (body.attachments ?? []).map(file => file.id);
                if (body.kind === 'question')
                    return [
                        ...(body.attachments ?? []),
                        ...Object.values(body.answers ?? {}).flatMap(answer => answer.note?.attachments ?? []),
                        ...(body.note?.attachments ?? []),
                    ].map(file => file.id);
                return [];
            })
        );

        // What the message carries is checked as a send checks it, except that the files of the dropped messages may go on in it.
        for (const id of new Set(attachmentIds)) {
            const stored = this.#files.get(id);

            if (stored?.projectId !== chat.projectId) return fail('not_found', `No such attachment: ${id}`);

            if (stored.sent && !droppedFiles.has(id))
                return fail('conflict', `${stored.attachment.name} was sent already`);
        }

        const calls = new Set(dropped.flatMap(item => (item.body.kind === 'tool' ? [item.body.toolCallId] : [])));
        const started = data.runs.filter(
            candidate =>
                candidate.parentRunId === run.id &&
                (candidate.parentToolCallId !== undefined
                    ? calls.has(candidate.parentToolCallId)
                    : candidate.createdAt >= edited.at)
        );
        const removed = new Set(started.map(candidate => candidate.id));

        // The sub-agents of those are theirs to go with them.
        for (const candidate of data.runs) {
            if (candidate.parentRunId !== undefined && removed.has(candidate.parentRunId)) removed.add(candidate.id);
        }

        data.items[run.id] = items.filter(item => item.seq < edited.seq);
        data.runs = data.runs.filter(candidate => !removed.has(candidate.id));
        data.runTaskLinks = data.runTaskLinks.filter(link => !removed.has(link.runId));
        removed.forEach(runId => delete data.items[runId]);
        this.#rewrites.set(run.id, (this.#rewrites.get(run.id) ?? 0) + 1);

        for (const id of droppedFiles) {
            const stored = this.#files.get(id);

            if (!stored) continue;

            if (attachmentIds.includes(id)) stored.sent = false;
            else this.#files.delete(id);
        }

        this.#emit(run.projectId, {
            type: 'stream.truncated',
            runId: run.id,
            fromSeq: edited.seq,
            removedRunIds: [...removed],
        });

        delete run.context;

        if (items.some(item => item.seq < edited.seq && item.body.kind !== 'note'))
            run.sessionId = this.#id('fork-session');
        else delete run.sessionId;

        this.#saveRun(run);

        // A fork's divider follows the last item it inherited: a cut into that history ends it where the cut begins, as the daemon moves `forkedFrom.atSeq`.
        if (chat.forkedFrom && chat.forkedFrom.atSeq >= edited.seq)
            chat.forkedFrom = { ...chat.forkedFrom, atSeq: edited.seq - 1 };

        return this.#sendMessage(
            chat.id,
            rawText,
            attachmentIds,
            'queue',
            reply,
            [],
            undefined,
            undefined,
            undefined,
            quotes
        );
    }

    /** `chat.retrySetup` as the daemon does it: the turn that failed in its setup goes on with its own message, after a setup that works now or without what failed. */
    #retrySetup(chatId: string, skipFailed: boolean): Outcome {
        const chat = this.#data.chats.find(candidate => candidate.id === chatId);
        const run = this.#data.runs.find(candidate => candidate.id === chat?.orchestratorRunId);

        if (!chat) return fail('not_found', 'No such chat');
        if (run && !isTerminalRunStatus(run.status)) return fail('conflict', 'The agent is working already');

        const items = (run && this.#data.items[run.id]) ?? [];
        const item = items.findLast(({ body }) => body.kind !== 'error');

        if (run?.status !== 'failed' || item?.body.kind !== 'tool' || item.body.name !== 'workspace')
            return fail('invalid', 'The last turn of this chat did not fail while its worktree was prepared');
        if (skipFailed && !item.body.setup?.canContinue)
            return fail('invalid', 'The worktree is not ready to work in. Try the setup again');

        const fromSeq = skipFailed ? item.seq + 1 : item.seq;

        this.#data.items[run.id] = items.filter(({ seq }) => seq < fromSeq);
        this.#rewrites.set(run.id, (this.#rewrites.get(run.id) ?? 0) + 1);
        this.#emit(run.projectId, { type: 'stream.truncated', runId: run.id, fromSeq, removedRunIds: [] });
        delete run.error;

        if (skipFailed) {
            const { error: _, ...body } = item.body;

            item.body = { ...body, state: 'done', setup: fixtureSetup('skipped', item.at) };
            this.#emit(run.projectId, { type: 'stream.item', item: structuredClone(item) });
            if (chat.workspace) chat.workspace.ready = true;
        }

        this.#startTurn(chat, run, undefined);

        return ok({ chatId, runId: run.id });
    }

    /** A turn of a chat's orchestrator: the message that starts it, a canned reply, and the end of the turn, after which the queue gives the next one. */
    #startTurn(chat: Chat, run: Run, body: StreamItemBody | undefined, reply = this.#reply): void {
        const turn = (this.#turns.get(run.id) ?? 0) + 1;

        this.#turns.set(run.id, turn);

        if (run.status !== 'running') {
            if (isTerminalRunStatus(run.status)) delete run.activeSince;
            run.status = 'running';
            run.statusReason = undefined;
            delete run.finishedAt;
            this.#saveRun(run);
        }

        if (body) this.#appendItem(run, body);
        this.#prepareWorkspace(chat, run);

        const end = () => {
            if (this.#turns.get(run.id) !== turn || run.status !== 'running') return;

            this.#endTurn(chat, run);
        };

        if (this.#onTurn?.({ chat, run, message: body, end })) return;

        this.#later(400, () => this.#streamReply(run, reply));
        this.#later(TURN_MS, end);
    }

    /**
     * The first turn of a chat that works in a worktree makes it, as the daemon's `Prepare workspace` does: a step of the chat's stream with git's lines as its log, and the
     * worktree is ready once it is over. At once here: the fixture has no time for a step that takes seconds. Nothing for a worktree that is made, or a chat in the folder itself.
     */
    #prepareWorkspace(chat: Chat, run: Run): void {
        const { workspace } = chat;

        if (!workspace || workspace.ready) return;

        const base = this.#bases.get(workspace.id) ?? 'origin/main';

        this.#appendItem(run, {
            kind: 'tool',
            toolCallId: this.#id('tc-workspace'),
            name: 'workspace',
            state: 'done',
            input: { path: workspace.path, ...(workspace.branch && { branch: workspace.branch }), base },
            output: fixtureWorkspaceLog(workspace, base),
            setup: fixtureSetup('done', Date.now()),
        });
        workspace.ready = true;
        this.#emit(chat.projectId, { type: 'chat.upserted', chat });
    }

    /**
     * The turn is over. A session that has background work open stays alive and waits for it, as the daemon's driver does, so a message
     * sent meanwhile reaches the same orchestrator; otherwise the run is done. The queue gives the next message in both cases, and the parent of a
     * thread is told when the turn `said` something.
     */
    #endTurn(chat: Chat, run: Run, said = true): void {
        this.#markRewindPoint(run);

        if ((run.background?.length ?? 0) > 0) {
            run.status = 'waiting_background';
            run.statusReason = 'Waiting for background work';
        } else {
            run.status = 'succeeded';
            run.finishedAt = Date.now();
        }

        this.#saveRun(run);

        if (said && chat.parentChatId !== undefined) this.#notifyParent(chat, run);

        this.#settleQueue(chat);
    }

    #resetCompact(chat: Chat, run: Run): void {
        const agent = this.#data.agents.find(candidate => candidate.id === run.engine);

        if (agent?.canCompact) {
            this.#startCompact(chat, run);
            return;
        }

        delete run.context;
        delete run.failureCode;
        delete run.error;
        delete run.statusReason;
        delete run.statusReasonMessage;
        run.status = 'succeeded';
        this.#saveRun(run);
        this.#appendItem(run, {
            kind: 'session-handoff',
            reason: 'compact',
            engine: run.engine,
            providerName: agent?.name ?? run.engine,
        });
    }

    /**
     * A compact turn: the agent's compaction call, running, then done with what it saved and a lower reading (Claude's report), and the end of the turn,
     * after which the queue gives the next one. No bubble: the person wrote nothing.
     */
    #startCompact(chat: Chat, run: Run): void {
        const turn = (this.#turns.get(run.id) ?? 0) + 1;
        const before = run.context?.used;
        const toolCallId = this.#id('tc-compact');
        const input = { title: 'Compact conversation' };

        this.#turns.set(run.id, turn);
        if (isTerminalRunStatus(run.status)) delete run.activeSince;
        run.status = 'running';
        run.statusReason = undefined;
        delete run.finishedAt;
        this.#saveRun(run);

        const item = this.#appendItem(run, { kind: 'tool', toolCallId, name: 'compact', input, state: 'running' });

        this.#later(COMPACT_MS, () => {
            if (this.#turns.get(run.id) !== turn || run.status !== 'running') return;

            const after = before === undefined ? undefined : Math.round(before / 4);
            const output = JSON.stringify({
                trigger: 'manual',
                ...(before !== undefined && { preTokens: before, postTokens: after }),
                durationMs: COMPACT_MS,
            });

            this.#saveItem(run, {
                ...item,
                body: { kind: 'tool', toolCallId, name: 'compact', input, state: 'done', output },
            });

            if (run.context && after !== undefined) run.context = { ...run.context, used: after };

            // A compaction says nothing, so a thread's parent is not told.
            this.#endTurn(chat, run, false);
        });
    }

    /**
     * The orchestrator rests: steers it did not take go first as next turns, and a queue that is not paused gives it its head. A compact item waits for
     * an orchestrator that has finished, and the messages behind it go first meanwhile.
     */
    #settleQueue(chat: Chat): void {
        const run = this.#data.runs.find(candidate => candidate.id === chat.orchestratorRunId);
        const queue = (chat.queue ?? []).map(item =>
            item.mode === 'steer' ? { ...item, mode: 'queue' as const } : item
        );

        if (!run || isBusyRunStatus(run.status) || queue.length === 0) return;

        chat.queue = queue;

        const next = chat.queuePaused
            ? undefined
            : queue.find(item => !isCompact(item) || isTerminalRunStatus(run.status));

        if (!next) {
            this.#emit(chat.projectId, { type: 'chat.upserted', chat });

            return;
        }

        this.#dispatch(chat, run, next);
    }

    /** Takes a message out of the queue and makes it the orchestrator's next turn; sending a message from the queue lets a paused one flow again. */
    #dispatch(chat: Chat, run: Run, item: QueuedMessage): void {
        this.#setQueue(
            chat,
            (chat.queue ?? []).filter(entry => entry.id !== item.id)
        );
        delete chat.queuePaused;
        this.#emit(chat.projectId, { type: 'chat.upserted', chat });

        if (isCompact(item)) {
            const agent = this.#data.agents.find(candidate => candidate.id === run.engine);

            this.#resetCompact(chat, run);
            if (!agent?.canCompact && chat.queue?.length) {
                this.#settleQueue(chat);
            }
        } else
            this.#startTurn(chat, run, userBody(item), item.from?.kind === 'threadNotice' ? NOTICE_REPLY : this.#reply);
    }

    /** The agent took a steer: it leaves the queue, and its bubble goes where the agent got it. */
    #takeSteer(chatId: string, itemId: string): void {
        const chat = this.#data.chats.find(candidate => candidate.id === chatId);
        const run = this.#data.runs.find(candidate => candidate.id === chat?.orchestratorRunId);
        const item = chat?.queue?.find(entry => entry.id === itemId && entry.mode === 'steer');

        if (!chat || !item || run?.status !== 'running') return;

        this.#setQueue(
            chat,
            (chat.queue ?? []).filter(entry => entry.id !== itemId)
        );
        this.#emit(chat.projectId, { type: 'chat.upserted', chat });
        this.#appendItem(run, userBody(item));
        this.#later(300, () => this.#streamReply(run, 'Noted. I will take that into account.'));
    }

    #setQueue(chat: Chat, queue: QueuedMessage[]): void {
        if (queue.length > 0) {
            chat.queue = queue;

            return;
        }

        delete chat.queue;
        delete chat.queuePaused;
    }

    #changeQueued(
        chatId: string,
        itemId: string,
        change: (chat: Chat, item: QueuedMessage) => QueuedMessage[]
    ): Outcome {
        const chat = this.#data.chats.find(candidate => candidate.id === chatId);
        const item = chat?.queue?.find(entry => entry.id === itemId);

        if (!chat || !item) return fail('not_found', `Queued message ${itemId} does not exist`);

        this.#setQueue(chat, change(chat, item));
        this.#emit(chat.projectId, { type: 'chat.upserted', chat });

        return ok({ chat: structuredClone(chat) });
    }

    #removeQueued(chatId: string, itemId: string, keepFiles: boolean): Outcome {
        return this.#changeQueued(chatId, itemId, (chat, item) => {
            if (keepFiles && item.annotations?.length) {
                const key = JSON.stringify([chat.projectId, chat.id]);
                const current = this.#annotationDraftStates.get(key) ?? { revision: 0, annotations: [] };
                this.#annotationDraftStates.set(key, {
                    revision: current.revision + 1,
                    annotations: [...item.annotations, ...current.annotations],
                });
            }
            for (const attachment of item.attachments ?? []) {
                const stored = this.#files.get(attachment.id);

                if (stored && keepFiles) stored.sent = false;
                else this.#files.delete(attachment.id);
            }

            return (chat.queue ?? []).filter(entry => entry.id !== itemId);
        });
    }

    #sendQueued(chatId: string, itemId: string): Outcome {
        const chat = this.#data.chats.find(candidate => candidate.id === chatId);
        const item = chat?.queue?.find(entry => entry.id === itemId);
        const run = this.#data.runs.find(candidate => candidate.id === chat?.orchestratorRunId);

        if (!chat || !item || !run) return fail('not_found', `Queued message ${itemId} does not exist`);

        // A compact item steers nothing: it keeps its place while the orchestrator works, and goes only once it has finished.
        if (isCompact(item)) {
            if (isBusyRunStatus(run.status)) return ok({ chatId: chat.id, runId: run.id });

            if (!isTerminalRunStatus(run.status))
                return fail(
                    'conflict',
                    'The orchestrator is waiting for background work. Compact the chat when it has finished'
                );

            this.#dispatch(chat, run, item);

            return ok({ chatId: chat.id, runId: run.id });
        }

        if (isBusyRunStatus(run.status)) {
            this.#setQueue(chat, placeQueued(chat.queue ?? [], { ...item, mode: 'steer' }));
            this.#emit(chat.projectId, { type: 'chat.upserted', chat });
            this.#later(STEER_MS, () => this.#takeSteer(chat.id, item.id));
        } else {
            chat.updatedAt = Date.now();
            this.#dispatch(chat, run, item);
        }

        return ok({ chatId: chat.id, runId: run.id });
    }

    #startTask(taskId: TaskId, force: boolean): Outcome {
        const data = this.#data;
        const task = data.tasks.find(candidate => candidate.id === taskId);

        if (!task) return fail('not_found', 'No such task');

        // Like the daemon: an archived task takes no new work until it is restored.
        if (task.archivedAt !== undefined) return fail('invalid', `Task ${task.key} is archived: restore it first`);

        const runIds = new Set(
            data.runTaskLinks
                .filter(link => link.taskId === taskId && link.relation === 'assigned')
                .map(link => link.runId)
        );

        if (!force && data.runs.some(run => runIds.has(run.id) && !isTerminalRunStatus(run.status)))
            return fail('already_running', `${task.key} already has an active run`);

        // Like the daemon: the task opens a chat named after it, and the chat's orchestrator is the run assigned to the task.
        const number = data.runs.filter(candidate => candidate.role === 'orchestrator').length + 1;
        const id = this.#id('r-orch');
        const now = Date.now();
        const chat: Chat = {
            id: this.#id('c'),
            projectId: task.projectId,
            title: task.title,
            mode: 'autopilot',
            engine: 'fake',
            orchestratorRunId: id,
            createdAt: now,
            updatedAt: now,
        };
        const run: Run = {
            id,
            projectId: task.projectId,
            rootRunId: id,
            chatId: chat.id,
            role: 'orchestrator',
            name: `Orchestrator ${String(number).padStart(2, '0')}`,
            summary: task.title,
            status: 'running',
            engine: 'fake',
            createdAt: now,
            startedAt: now,
        };
        const link = { runId: id, taskId, relation: 'assigned' as const };
        const chatLink = { chatId: chat.id, taskId };
        data.chats.push(chat);
        data.runs.push(run);
        data.runTaskLinks.push(link);
        data.chatTaskLinks.push(chatLink);
        this.#emit(task.projectId, { type: 'chat.upserted', chat });
        this.#saveRun(run);
        this.#emit(task.projectId, { type: 'link.chatTask', link: chatLink, present: true });
        this.#emit(task.projectId, { type: 'link.runTask', link, present: true });

        this.#appendItem(run, { kind: 'user', text: `Work on ${task.key}: ${task.title}.` });
        this.#later(500, () => this.#streamReply(run, `I will start on ${task.key} by reading the code around it.`));
        this.#later(2500, () => {
            run.status = 'succeeded';
            run.result = `Finished ${task.key}.`;
            run.finishedAt = Date.now();
            this.#saveRun(run);
        });

        // Like the daemon: `{ runId, chatId }`.
        return ok({ runId: run.id, chatId: chat.id });
    }

    #cancelRun(runId: RunId): Outcome {
        const data = this.#data;
        const target = data.runs.find(candidate => candidate.id === runId);

        if (!target) return fail('not_found', 'No such run');

        // Like the daemon: a sub-agent of a session is stopped alone when its session can end it, and refused when it cannot.
        if (target.origin === 'native' && !isTerminalRunStatus(target.status)) {
            if (!target.canStopAlone)
                return fail('conflict', 'A sub-agent runs inside its parent run; cancel the parent run instead');

            this.#endRun(target);

            return ok({ cancelled: [runId] });
        }

        const cancelled = this.#subtree(runId);

        for (const run of data.runs.filter(
            candidate => cancelled.has(candidate.id) && !isTerminalRunStatus(candidate.status)
        )) {
            this.#endRun(run);
        }

        return ok({ cancelled: [...cancelled] });
    }

    /**
     * Like the daemon's `run.setArchived`: only a native sub-agent goes away, and not while it or a sub-agent it started works. Archiving takes the sub-agents it
     * started along, each before the one that started it; bringing one back brings only that one. What is set already changes nothing and is not announced. A run
     * that is put away or brought back is no activity: no chat moves.
     */
    #setRunArchived(runId: RunId, archived: boolean): Outcome {
        const { runs } = this.#data;
        const target = runs.find(candidate => candidate.id === runId);

        if (!target) return fail('not_found', 'No such run');

        if (target.origin !== 'native') return fail('invalid', 'Only a sub-agent can be archived');

        if (archived && target.archivedAt === undefined) {
            const started = this.#subtree(runId);
            const subtree = runs.filter(candidate => started.has(candidate.id));

            if (subtree.some(candidate => !isTerminalRunStatus(candidate.status)))
                return fail('conflict', 'A working sub-agent cannot be archived');

            // The sub-agents it started come first, so no sub-agent is ever listed below one that is away.
            const now = Date.now();

            for (const away of [...subtree.filter(candidate => candidate !== target).reverse(), target]) {
                if (away.archivedAt !== undefined) continue;

                away.archivedAt = now;
                this.#emit(away.projectId, { type: 'run.upserted', run: away });
            }
        } else if (!archived && target.archivedAt !== undefined) {
            delete target.archivedAt;
            this.#emit(target.projectId, { type: 'run.upserted', run: target });
        }

        return ok({ run: structuredClone(target) });
    }

    /** Like the daemon's `run.stopAgents`: the sub-agents of the orchestrator's session that can stop alone stop; the orchestrator itself goes on, and so does its queue. */
    #stopAgents(runId: RunId): Outcome {
        const data = this.#data;

        if (!data.runs.some(candidate => candidate.id === runId)) return fail('not_found', 'No such run');

        const stopped: RunId[] = [];

        for (const id of this.#subtree(runId)) {
            const run = data.runs.find(candidate => candidate.id === id)!;

            if (id !== runId && run.canStopAlone && !isTerminalRunStatus(run.status)) {
                this.#endRun(run);
                stopped.push(id);
            }
        }

        return ok({ stopped });
    }

    /**
     * Like the daemon's `run.stopBackground`: one background command that its agent lets be stopped alone leaves the run's list and the stream says it was
     * stopped; the run and its other work go on. `stopped: false` for an item that is gone, cannot be stopped alone, or belongs to a run that ended.
     */
    #stopBackground(runId: RunId, itemId: string): Outcome {
        const run = this.#data.runs.find(candidate => candidate.id === runId);

        if (!run) return fail('not_found', 'No such run');

        const item = run.background?.find(candidate => candidate.id === itemId);

        if (!item?.canStopAlone || item.kind === 'subagent' || isTerminalRunStatus(run.status))
            return ok({ stopped: false });

        const rest = (run.background ?? []).filter(candidate => candidate.id !== itemId);

        if (rest.length > 0) run.background = rest;
        else delete run.background;

        this.#saveRun(run);
        this.#appendItem(run, { kind: 'note', text: `Background command stopped: ${item.title}` });

        return ok({ stopped: true });
    }

    /** The run and every run below it. */
    #subtree(runId: RunId): Set<RunId> {
        const { runs } = this.#data;
        const found = new Set([runId]);

        for (let size = 0; size !== found.size; ) {
            size = found.size;
            runs.filter(run => run.parentRunId && found.has(run.parentRunId)).forEach(run => found.add(run.id));
        }

        return found;
    }

    /** A run is cancelled: what it had open in the background ends with it, a call it left running is stopped, and a stopped orchestrator holds its chat's queue. */
    #endRun(run: Run): void {
        const data = this.#data;

        run.status = 'cancelled';
        run.statusReason = undefined;
        // A run that ended has nothing open in the background: stopping it ends that work too.
        delete run.background;
        delete run.autoAnswer;
        run.finishedAt = Date.now();
        this.#saveRun(run);

        // A sub-agent that stopped leaves its parent's list of open work.
        const parent =
            run.origin === 'native' ? data.runs.find(candidate => candidate.id === run.parentRunId) : undefined;

        if (parent?.background && run.parentToolCallId) {
            parent.background = parent.background.filter(item => item.id !== run.parentToolCallId);
            this.#saveRun(parent);
        }

        for (const item of data.items[run.id] ?? []) {
            if (item.body.kind === 'tool' && item.body.state === 'running')
                this.#saveItem(run, { ...item, body: { ...item.body, state: 'error', error: STOPPED_TOOL } });
        }

        // Stop holds the queue of the chat whose orchestrator it stopped.
        const chat = data.chats.find(candidate => candidate.orchestratorRunId === run.id);

        if (chat?.queue?.length) {
            chat.queuePaused = 'stopped';
            this.#settleQueue(chat);
        }
    }

    #answerQuestion(
        runId: RunId,
        questionId: string,
        input: {
            answer?: string;
            attachmentIds: string[];
            answers?: Record<string, { answer: string; attachmentIds?: string[]; note?: QuestionNoteInput }>;
            note?: QuestionNoteInput;
        }
    ): Outcome {
        const run = this.#data.runs.find(candidate => candidate.id === runId);
        const item = this.#data.items[runId]?.find(
            candidate => candidate.body.kind === 'question' && candidate.body.questionId === questionId
        );

        if (!run || !item || item.body.kind !== 'question') return fail('not_found', 'No such question');
        if (run.status !== 'waiting_user' || item.body.state !== undefined || item.body.answer !== undefined)
            return fail('conflict', 'This question is no longer open');

        const claimedFiles = new Set<StoredFile>();
        const claimFiles = (ids: readonly string[]): Attachment[] | Outcome => {
            const files: StoredFile[] = [];
            const seenInCall = new Set<string>();
            for (const id of ids) {
                if (seenInCall.has(id)) return fail('invalid', 'A file is listed more than once');
                seenInCall.add(id);
                const stored = this.#files.get(id);
                if (stored?.projectId !== run.projectId) return fail('not_found', `No such attachment: ${id}`);
                if (stored.sent) return fail('conflict', `${stored.attachment.name} was sent already`);
                if (claimedFiles.has(stored))
                    return fail('invalid', 'A file cannot be attached to both an answer and the note');
                files.push(stored);
            }
            for (const stored of files) claimedFiles.add(stored);
            return files.map(stored => structuredClone(stored.attachment));
        };

        let answer = '';
        let attachments: Attachment[] = [];
        let storedAnswers:
            | Record<
                  string,
                  { answer: string; attachments?: Attachment[]; note?: { text: string; attachments?: Attachment[] } }
              >
            | undefined;

        if (input.answers) {
            const questions = item.body.questions;
            if (!questions?.length) return fail('invalid', 'This question does not take per-question answers');
            const seenFiles = new Set<string>();
            storedAnswers = {};
            const allFiles: Attachment[] = [];

            for (const q of questions) {
                const entry = input.answers[q.id];
                if (!entry) return fail('invalid', `Missing answer for question: ${q.id}`);
                const words = entry.answer.trim();
                const ids = entry.attachmentIds ?? [];
                if (!words && ids.length === 0) return fail('invalid', 'The answer is empty');
                for (const id of ids) {
                    if (seenFiles.has(id))
                        return fail('invalid', 'A file cannot be attached to more than one question');
                    seenFiles.add(id);
                }
                const claimed = claimFiles(ids);
                if (!Array.isArray(claimed)) return claimed;
                allFiles.push(...claimed);

                const entryNoteText = entry.note?.text.trim() ?? '';
                const entryNoteIds = entry.note?.attachmentIds ?? [];
                const entryNoteFiles = claimFiles(entryNoteIds);
                if (!Array.isArray(entryNoteFiles)) return entryNoteFiles;
                const entryNote =
                    entryNoteText || entryNoteFiles.length > 0
                        ? { text: entryNoteText, ...(entryNoteFiles.length > 0 && { attachments: entryNoteFiles }) }
                        : undefined;

                storedAnswers[q.id] = {
                    answer: words,
                    ...(claimed.length > 0 && { attachments: claimed }),
                    ...(entryNote && { note: entryNote }),
                };
            }

            attachments = allFiles;
            answer =
                questions.length === 1
                    ? storedAnswers[questions[0]!.id]!.answer
                    : questions
                          .map(q => {
                              const entry = storedAnswers![q.id]!;
                              const text = entry.answer || `[files: ${entry.attachments?.map(f => f.name).join(', ')}]`;
                              return `${q.prompt}: ${text}`;
                          })
                          .join('\n');
        } else {
            const words = (input.answer ?? '').trim();
            if (!words && input.attachmentIds.length === 0) return fail('invalid', 'The answer is empty');
            const claimed = claimFiles(input.attachmentIds);
            if (!Array.isArray(claimed)) return claimed;
            attachments = claimed;
            answer = input.answer ?? '';
            if (item.body.questions?.length === 1) {
                storedAnswers = {
                    [item.body.questions[0]!.id]: {
                        answer,
                        ...(attachments.length > 0 && { attachments }),
                    },
                };
            }
        }

        const noteText = input.note?.text.trim() ?? '';
        const noteFiles = claimFiles(input.note?.attachmentIds ?? []);
        if (!Array.isArray(noteFiles)) return noteFiles;
        const note =
            noteText || noteFiles.length
                ? { text: noteText, ...(noteFiles.length > 0 && { attachments: noteFiles }) }
                : undefined;

        for (const file of claimedFiles) file.sent = true;
        this.#saveItem(run, {
            ...item,
            body: {
                ...item.body,
                answer,
                ...(storedAnswers && { answers: storedAnswers }),
                ...(attachments.length > 0 && { attachments }),
                ...(note && { note }),
            },
        });

        // The run goes on only when no card is left to answer: a request for permission that still waits keeps it waiting, as it does in the daemon, which counts both.
        if (!this.#hasOpenCard(runId)) {
            run.status = 'running';
            run.statusReason = undefined;
            this.#saveRun(run);
            this.#later(500, () =>
                this.#streamReply(run, `Thanks. I will go with "${answer || 'your files'}" and continue.`)
            );
        }

        return ok();
    }

    /** A question without an answer, or a request for permission that is open: what keeps a run in `waiting_user`. */
    #hasOpenCard(runId: RunId): boolean {
        return (this.#data.items[runId] ?? []).some(
            candidate =>
                (candidate.body.kind === 'approval' && candidate.body.state === 'open') ||
                (candidate.body.kind === 'question' && candidate.body.answer === undefined)
        );
    }

    #decideApproval(runId: RunId, approvalId: string, decision: ApprovalDecision): Outcome {
        const run = this.#data.runs.find(candidate => candidate.id === runId);
        const items = this.#data.items[runId] ?? [];
        const item = items.find(
            candidate => candidate.body.kind === 'approval' && candidate.body.approvalId === approvalId
        );

        if (!run || !item || item.body.kind !== 'approval') return fail('not_found', 'No such approval');

        if (item.body.state !== 'open') return fail('conflict', 'This approval has already been decided or withdrawn');

        if (!item.body.decisions.includes(decision)) return fail('invalid', 'The agent did not offer that answer');

        this.#saveItem(run, { ...item, body: { ...item.body, state: 'decided', decision } });

        // The run goes back to work when no card is left to answer, a question's included.
        if (run.status === 'waiting_user' && !this.#hasOpenCard(runId)) {
            run.status = 'running';
            run.statusReason = undefined;
            this.#saveRun(run);
        }

        return ok({ runId });
    }
}
