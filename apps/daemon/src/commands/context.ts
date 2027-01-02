import type { Command, CommandType, Project } from '@clowdy/protocol';
import type { ActorContext } from '../actor';
import type { AttachmentsService } from '../attachments/service';
import type { AutomationService } from '../automations/service';
import type { OrganizationGitHub } from '../backend/worker/organizationGitHub';
import type { BrowserBroker } from '../browser/broker';
import type { DesktopTabs } from '../browser/desktop-tabs';
import type { HostedBrowser } from '../browser/hosted';
import type { HostedExecutions } from '../browser/hostedExecution';
import type { HostedBrowserTargets } from '../browser/hostedTargets';
import type { RemoteBrowserTurns } from '../browser/remoteBrowserTurns';
import type { HostedBrowserSetupService } from '../browser/setup';
import type { Config } from '../config';
import type { AgentRegistry } from '../engine/acp/registry';
import type { AgentIsolationService } from '../engine/agentIsolationSettings';
import type { FilesService } from '../files/service';
import type { FilePreviewServer } from '../fs/previewServer';
import type { FsService } from '../fs/service';
import type { AgentGit } from '../git/agentGit';
import type { GitBranchMerge } from '../git/branchMerge';
import type { GitClone } from '../git/clone';
import type { GitWrites } from '../git/commit';
import type { CommitIdentity } from '../git/commitIdentity';
import type { CreatePullRequests } from '../git/createPullRequest';
import type { GitDiscard } from '../git/discard';
import type { GitInit } from '../git/init';
import type { CommitMessages } from '../git/message';
import type { GitPublish as NativeGitPublish } from '../git/nativePublish';
import type { GitPublish } from '../git/publish';
import type { PullRequests } from '../git/pullRequest';
import type { PullRequestCi } from '../git/pullRequestCi';
import type { GitRemote } from '../git/remote';
import type { SshKeyService } from '../git/sshKey';
import type { GitSwitch } from '../git/switch';
import type { GitHubAppAuth } from '../github/appAuth';
import type { GitHubConnection } from '../github/connection';
import type { GitHubRepositoryModes } from '../github/repositoryModes';
import type { GitHubSetupService } from '../github/setup';
import type { Glab } from '../gitlab/glab';
import type { GitLabHosts } from '../gitlab/hosts';
import type { GitLabSetupService } from '../gitlab/setup';
import type { McpService } from '../mcp/service';
import type { PowerService } from '../power';
import type { ModelCatalog } from '../providers/models';
import type { ProvidersService } from '../providers/service';
import type { ArchiveRetentionService } from '../retention';
import type { Autopilot } from '../runs/autopilot';
import type { CiRuns } from '../runs/ciRuns';
import type { RunDriver } from '../runs/driver';
import type { PrTriageService } from '../runs/prTriage';
import type { ChatQueue } from '../runs/queue';
import type { RunService } from '../runs/service';
import type { ThreadService } from '../runs/threads';
import type { ServerService } from '../servers/service';
import type { SkillsService } from '../skills/service';
import type { Store } from '../store';
import type { SudoService } from '../sudo/service';
import type { TerminalService } from '../terminals/service';
import type { ToolsService } from '../tools/service';
import type { WorkflowService } from '../workflows/service';

/** What a command handler may use. */
export interface Services {
    /** Deletes a confirmed remote origin branch on a Space-linked project through Team GitHub when granted. */
    deleteLinkedOrigin?: (input: {
        actor: ActorContext;
        project: Project;
        folderId: string;
        record: { operationId: string; journalId: string; fingerprint: string; path: string };
        origin: { branch: string; commit: string; url: string };
        beforeEffect: () => void;
    }) => Promise<'deleted' | 'unavailable'>;
    /** Caller identity for actor-scoped queries, command ownership, and command idempotency caching. */
    actor?: ActorContext;
    browser: BrowserBroker;
    desktopTabs?: DesktopTabs;
    hostedExecutions?: HostedExecutions;
    remoteBrowserTurns?: RemoteBrowserTurns;
    /** Request-scoped authority for the exact direct command that presented a Cloud reservation. */
    stageDirectBrowserTurn?: (runId: string) => void;
    hostedBrowser?: HostedBrowser;
    hostedBrowserTargets?: HostedBrowserTargets;
    hostedBrowserSetup?: HostedBrowserSetupService;
    /** The GitHub App connection: device authorization, the repositories granted to Clowdy, and the token that only trusted daemon code receives. */
    githubApp: GitHubAppAuth;
    /** What the app shows of that connection: the device authorization, the disconnect, and whether a place's origin is granted. */
    githubConnection: GitHubConnection;
    config: Config;
    store: Store;
    runs: RunService;
    power: PowerService;
    agentIsolation: AgentIsolationService;
    /** Deletes the chats that stayed archived longer than the person chose, and says how many a choice would delete. */
    archiveRetention: ArchiveRetentionService;
    driver: RunDriver;
    /** What the person writes while a chat's orchestrator works: the queue, its turns and its steers. */
    queue: ChatQueue;
    /** The nudge to an Autopilot orchestrator that stopped with its tasks still open; the person's messages reset its count. */
    autopilot: Autopilot;
    /** Follows the CI of chats and tells their agents how it ended. */
    ciRuns: CiRuns;
    /** Reads and keeps the CI of pull requests, for the chats, the rows and the triage alike. */
    pullRequestCi: PullRequestCi;
    /** Background PR triage poller for chat-linked PRs under Autopilot delivery. */
    prTriage: PrTriageService;
    /** Threads: chats an agent of another chat starts and drives with its `thread_*` tools. */
    threads: ThreadService;
    /** Workflows: the scripts an agent starts with its `workflow_*` tools, run in a sandbox with one worker chat per call. */
    workflows: WorkflowService;
    /** Automations: durable four-block flows of agents and scripts (`automation_*`). */
    automations: AutomationService;
    files: FilesService;
    /** The files of a project's folders for the file manager. */
    fs: FsService;
    filePreview: FilePreviewServer;
    attachments: AttachmentsService;
    mcp: McpService;
    skills: SkillsService;
    agents: AgentRegistry;
    providers: ProvidersService;
    models: ModelCatalog;
    /** The shells the app's terminal runs. */
    terminals: TerminalService;
    /** Interactive sudo approval and execution for agent shells and installer operations. */
    sudo: SudoService;
    /** The preview servers of a project's places: the dev servers its launch files list, run as terminals. */
    servers: ServerService;
    /** The pull request of a place's branch, read through the person's `gh`. */
    pullRequests: Pick<PullRequests, 'read' | 'readHistory' | 'archiveHistory' | 'baseHint' | 'forget' | 'stop'> &
        Partial<Pick<PullRequests, 'readTitle'>>;
    createPullRequests: CreatePullRequests;
    /** What the daemon writes to a person's repository: the commit of the files they ticked. */
    gitWrites: GitWrites;
    /** What the daemon does between a person's branch and their `origin`: fetch, pull and push. */
    gitRemote: GitRemote;
    organizationGitHub: OrganizationGitHub;
    agentGit: AgentGit;
    githubModes: GitHubRepositoryModes;
    /** Clones a repository into a new folder, and says where a clone would go. */
    gitClone: GitClone;
    /** Previews and starts a merge between two named branches. */
    gitBranchMerge: GitBranchMerge;
    /** What the daemon does to the branch of a folder's own checkout: the switch. */
    gitSwitch: GitSwitch;
    /** The discard of the changes of single files, without recovery copies. */
    gitDiscard: GitDiscard;
    /** Makes a folder that is no repository one: `git init -b main` and an empty first commit. */
    gitInit: GitInit;
    /** Publishes a repository that has no origin to github.com through the person's own gh: the account to make it for, and the creation, `origin` and the first push. */
    gitPublish: Pick<GitPublish, 'account' | 'publish' | 'stop' | 'forgetAccount'> &
        Pick<NativeGitPublish, 'gitLabAccount'>;
    /** The install of `git` and `gh` and the sign-in to GitHub, for Settings > Source control. */
    github: GitHubSetupService;
    /** The install of `glab`, the GitLab hosts and the sign-ins to them, for Settings > Source control. */
    gitlab: GitLabSetupService;
    /** Developer tools discovery and installation for the user's account (`GET /v1/tools`). */
    tools: ToolsService;
    commitIdentity: CommitIdentity;
    sshKey: SshKeyService;
    /** The user's own `glab`, the one door to GitLab. */
    glab: Glab;
    /** GitLab.com and the self-managed GitLab hosts the user added. */
    gitLabHosts: GitLabHosts;
    /** The commit message an agent the person chose writes for the files they ticked. */
    commitMessages: CommitMessages;
    /** Notifies background auto-update maintenance when Smart mode or its interval changes. */
    onGitSmartModeChanged?: () => void;
    /** Notifies background worktree cleanup when its idle delay changes. */
    onWorktreeCleanupChanged?: () => void;
}

export type CommandOf<T extends CommandType> = Extract<Command, { type: T }>;

/** The commands that wait for an agent or for git before they change anything (a fork, an edit, the removal of a worktree): they have an `AsyncHandlers` entry and no `Handlers` one. */
export type AsyncCommandType =
    | 'chat.fork'
    | 'chat.edit'
    | 'chat.retrySetup'
    | 'chat.move'
    | 'chat.moveToNewWorktree'
    | 'workspace.create'
    | 'workspace.remove'
    | 'automation.cancel'
    | 'automation.retry';

/**
 * Commands with both a `Handlers` and an `AsyncHandlers` entry. `waitsWhen` (`commands/index.ts`) identifies the forms
 * that require the async entry even for a direct call. Network deletes use it to wait for retained sessions.
 */
export type SometimesAsyncCommandType = 'chat.create' | 'chat.setArchived' | 'chat.delete';

/**
 * One handler per command type, run inside the transaction that also stores the command's result. Handlers are
 * synchronous and publish their events through the domain functions; the returned value is the result's `data`.
 */
export type Handlers = {
    [T in Exclude<CommandType, AsyncCommandType | `task.${string}`>]: (
        services: Services,
        command: CommandOf<T>
    ) => unknown;
};

/**
 * The handlers of the commands that wait (for an agent, or for git). One does its waiting first, outside any transaction, and refuses with a `CommandError` when it must;
 * what it gives back is the part that changes the store, synchronous like any handler and run in the transaction that also stores the result
 * (`executeCommandAsync`), so everything that waited has happened before anything is written.
 */
export type AsyncHandlers = {
    [T in AsyncCommandType | SometimesAsyncCommandType]: (
        services: Services,
        command: CommandOf<T>
    ) => Promise<() => unknown>;
};
