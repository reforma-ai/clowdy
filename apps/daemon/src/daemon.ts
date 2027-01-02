import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { hostname } from 'node:os';
import { delimiter, join } from 'node:path';
import { isTerminalRunStatus, MAX_PUSH_TITLE_LENGTH, PROTOCOL_VERSION } from '@clowdy/protocol';

import pkg from '../package.json';
import {
    actingFor,
    actingMember,
    actorChatOwner,
    getChatOwner,
    getRunOwner,
    isAutomationAccount,
    isOwnersWork,
    isSomeoneElsesWork,
    sameChatOwner,
} from './actor';
import { AttachmentsService } from './attachments/service';
import { AutomationService, type AutomationServiceOptions } from './automations';
import { closeWorkerStore, workerStoreFor } from './backend/client';
import { runTeamGit } from './backend/githubOperations';
import { automationReadiness } from './backend/worker/automationReadiness';
import { automationRuns } from './backend/worker/automationRuns';
import { WorkerChatActivity } from './backend/worker/chatActivity';
import { WorkerOriginRendezvous, workerGitResolver } from './backend/worker/github';
import { machineOwner } from './backend/worker/machineOwner';
import { defaultWorkerOps } from './backend/worker/ops';
import { OrganizationGitHub } from './backend/worker/organizationGitHub';
import { WorkerPushEvents } from './backend/worker/pushEvents';
import { DeviceRoles } from './backend/worker/roles';
import { SpaceSettingsPolicies } from './backend/worker/settings';
import { WorkerSpaceEnsurer } from './backend/worker/spaceEnsure';
import { WorkerSpaceFolders } from './backend/worker/spaceFolders';
import { createWorkerTunnelHandler } from './backend/worker/tunnel';
import { UsageSync } from './backend/worker/usageSync';
import { BackendWorker, machinePlatform } from './backend/worker/worker';
import { BrowserBroker } from './browser/broker';
import { DesktopTabs, type DesktopTabsOptions } from './browser/desktop-tabs';
import { HostedBrowser } from './browser/hosted';
import { createHostedTargetAuthority } from './browser/hostedAuthority';
import { HostedExecutions } from './browser/hostedExecution';
import { createHostedAdmissionRuntime } from './browser/hostedRuntime';
import { HostedBrowserTargets } from './browser/hostedTargets';
import { RemoteBrowserTurns } from './browser/remoteBrowserTurns';
import { RoutedBrowserControllers } from './browser/routedControllers';
import { HostedBrowserSetupService } from './browser/setup';
import { CARRY_GITHUB_ENV } from './cli/git-carry';
import { installShimOrWarn, writeAppRepositories } from './cli/shim';
import { automationRunOfChat } from './db/automationRuns';
import { getChat } from './db/chats';
import { Checkpointer } from './db/checkpointer';
import { openDatabase } from './db/connection';
import { listPendingMcpAuthItems } from './db/items';
import { readMemberProfile } from './db/memberProfiles';
import { getPersonalProject, listProjects } from './db/projects';
import { getRun } from './db/runs';
import { foldUsage } from './db/usage';
import { discoverChatPullRequest } from './domain/chatPullRequests';
import { updateItem } from './domain/items';
import { ensurePersonalProject } from './domain/projects';
import { deleteRemovedTrees, recoverRemovedTrees, stopDeletingTrees } from './domain/removedTrees';
import { reserveClone } from './domain/workspaces';
import { createEngines } from './engine';
import { readLoginPath } from './engine/acp/discovery';
import { AgentRegistry } from './engine/acp/registry';
import { AgentIsolationRunner } from './engine/agentIsolation';
import { AgentIsolationService } from './engine/agentIsolationSettings';
import { FilesService } from './files/service';
import { FilePreviewServer } from './fs/previewServer';
import { FsService } from './fs/service';
import { AgentGit } from './git/agentGit';
import { GitBranchMerge } from './git/branchMerge';
import { CiReader } from './git/ciRuns';
import { GitClone } from './git/clone';
import { isPublicGitHubRepository } from './git/cloneEngine';
import { GitWrites } from './git/commit';
import { CommitIdentity, standInFile } from './git/commitIdentity';
import { CreatePullRequests } from './git/createPullRequest';
import { GitDiscard } from './git/discard';
import { pruneDiscardCopies } from './git/discardCopies';
import { GitInit } from './git/init';
import { memberGitEnv } from './git/memberIdentity';
import { mergeGitHubPullRequest } from './git/mergePullRequest';
import { CommitMessages } from './git/message';
import { CreatePullRequests as NativeCreatePullRequests } from './git/nativeCreatePullRequest';
import { GitPublish as NativeGitPublish } from './git/nativePublish';
import { PullRequests as NativePullRequests } from './git/nativePullRequest';
import { setPrivateIndexDir } from './git/privateIndex';
import { PullRequests } from './git/pullRequest';
import { PullRequestCi } from './git/pullRequestCi';
import { GitRemote } from './git/remote';
import { SshKeyService } from './git/sshKey';
import { treeReadsAfterRest } from './git/state';
import { GitSwitch } from './git/switch';
import { WriteEnvironment } from './git/writeEnv';
import { announceGitHubChanged, announceGitLabChanged } from './github/announce';
import { GitHubApi } from './github/api';
import { GitHubAppAuth } from './github/appAuth';
import { createAppTokenStore } from './github/appWindowsStore';
import { GitHubConnection } from './github/connection';
import { GitHubGitTransport } from './github/gitTransport';
import { GitHubRepositoryModes } from './github/repositoryModes';
import { GitHubSetupService } from './github/setup';
import { gitLabCloneAccess } from './gitlab/cloneAccess';
import { Glab } from './gitlab/glab';
import { GitLabHosts } from './gitlab/hosts';
import { GitLabMergeRequests } from './gitlab/mergeRequests';
import { GitLabSetupService } from './gitlab/setup';
import { startServer } from './http/server';
import { acquireLock, writeDaemonInfo } from './instance';
import { EventLogPruner } from './maintenance/eventLog';
import { WorktreeAutoUpdate, type WorktreeAutoUpdateOptions } from './maintenance/worktreeAutoUpdate';
import { WorktreeCleanup, type WorktreeCleanupOptions } from './maintenance/worktreeCleanup';
import { McpService } from './mcp/service';
import { PowerService, type SleepBlocker } from './power';
import { inheritedEnv } from './process/env';
import { announceAgentsChanged, announceModelsChanged } from './providers/announce';
import { TextGeneration } from './providers/generate';
import { ImageGeneration } from './providers/images';
import { ModelCatalog } from './providers/models';
import { neutralDir } from './providers/neutralDir';
import { PullRequestDescriptions } from './providers/prDescription';
import { ProvidersService } from './providers/service';
import { type ArchiveRetentionOptions, ArchiveRetentionService } from './retention';
import { Autopilot } from './runs/autopilot';
import { ChatTitles } from './runs/chatTitles';
import { CiRuns, type CiSource } from './runs/ciRuns';
import { ChatCompletions } from './runs/completion';
import { RunDriver } from './runs/driver';
import { dropImageCopies, pruneImageCopies } from './runs/image-copies';
import { sendMessage } from './runs/messages';
import { ThreadNotices } from './runs/notices';
import { PrTriageService, type PullRequestTriageProvider } from './runs/prTriage';
import { PullRequestMerge } from './runs/pullRequestMerge';
import { ChatQueue } from './runs/queue';
import { RunService } from './runs/service';
import { ThreadService } from './runs/threads';
import { toolsFor } from './runs/tools';
import { ServerService } from './servers/service';
import { SkillsService } from './skills/service';
import { SshAgents } from './ssh/agents';
import { Store } from './store';
import { announceSudoRequestsChanged } from './sudo/announce';
import { SudoService } from './sudo/service';
import { runTerminalOperation } from './terminals/operation';
import { TerminalService } from './terminals/service';
import { announceToolsChanged } from './tools/announce';
import { withoutToolPaths } from './tools/paths';
import { ToolsService } from './tools/service';
import { recoverWorkflows } from './workflows';
import { validateValue } from './workflows/schema';
import { type Delay, WorkflowService } from './workflows/service';
import { WorkflowWorkers } from './workflows/workers';

import type { DaemonInfo } from '@clowdy/protocol';
import type { ChatOwner } from './actor';
import type { BackendWorkerOptions } from './backend/worker/worker';
import type { HostedAdmissionRuntime } from './browser/hostedAdmission';
import type { Services } from './commands';
import type { Config } from './config';
import type { EngineRegistry } from './engine/types';
import type { EventLogPrunerOptions } from './maintenance/eventLog';
import type { OperationRunner } from './providers/maintenance';
import type { ServerTuning } from './servers/service';

/** Set by `scripts/bundle.ts`: the version of the app bundle this daemon was built into. */
declare const __CLOWDY_BUNDLE_VERSION__: string | undefined;

/** What `/v1/health` reports: the bundle's version, or the package's when the daemon runs from its sources. The app compares it with the bundle it runs. */
const VERSION = typeof __CLOWDY_BUNDLE_VERSION__ === 'string' ? __CLOWDY_BUNDLE_VERSION__ : pkg.version;
const USAGE_FOLD_INTERVAL_MS = 6 * 60 * 60_000;

export interface Daemon {
    info: DaemonInfo;
    services: Services;
    /** Aborts live work, closes the server and the database, removes `daemon.json` and the lock. */
    stop(): Promise<void>;
}

export interface DaemonOptions {
    /** Supported Linux hosted targets default on; false preserves the previous provider path. */
    enableHostedBrowserTargets?: boolean;
    /** Enables the controller on an enrolled worker when its relay negotiates execution grants. */
    enableRemoteBrowserControl?: boolean;
    /** Gives chats, terminals and git writes a stand-in SSH agent that can ask an enrolled desktop for its keys. */
    enableSshAgentRelay?: boolean;
    /** Authenticated browser admission supplied by the target-selection composition. No authority is inferred when absent. */
    browserAdmission?: HostedAdmissionRuntime;
    /** Overrides for the local desktop tabs WebSocket bridge (platform and request timeouts in tests). */
    desktopTabs?: DesktopTabsOptions;
    /** Idle timeout for hosted and desktop tab preview sessions; tests shorten it. */
    hostedBrowserIdleMs?: number;
    /** Replaces the engine registry; tests use it to script engines. */
    engines?: EngineRegistry;
    /** Replaces the agent registry; tests use it to keep the agents installed on the machine out of the run. */
    agents?: AgentRegistry;
    /** Replaces the reader of accounts and usage; tests use it to keep the real programs out of the run. */
    providers?: ProvidersService;
    /** Replaces the reader of model lists; tests use it to keep the real programs out of the run. */
    models?: ModelCatalog;
    /** Replaces the terminal service; tests use it to run a shell of their own on a PTY of their own. */
    terminals?: TerminalService;
    /** Replaces the sudo approval service; tests use it to verify sudo flows without real root passwords. */
    sudo?: SudoService;
    /** The timings of the preview servers' look at their ports and of the sweep of those whose place is gone; tests shorten them. */
    servers?: ServerTuning;
    /** Replaces the reader of pull requests; tests use it to put a `gh` of their own in the place of the person's. */
    nativePullRequests?: NativePullRequests;
    pullRequests?: Pick<PullRequests, 'read' | 'readHistory' | 'archiveHistory' | 'baseHint' | 'forget' | 'stop'> &
        Partial<Pick<PullRequests, 'clearModeCache' | 'readTriageDetails' | 'readTitle'>>;
    /** Replaces the setup of GitHub in Settings (the install of `git` and `gh`, the sign-in); tests use it to put programs of their own in the place of the person's. */
    github?: GitHubSetupService;
    /** Replaces the developer tools service; tests use it to isolate tool probing and installs. */
    tools?: ToolsService;
    /** Replaces the user's `glab`; tests use it to put a `glab` of their own in its place. */
    glab?: Glab;
    sshKey?: SshKeyService;
    /** Replaces the GitHub App connection; tests use it to put a mocked GitHub and a store of their own in the place of the real ones. */
    githubApp?: GitHubAppAuth;
    /** Stands in for `https://github.com` in the Git transport of the GitHub App; tests use a local smart-HTTP server. */
    githubGitServer?: string;
    /** Replaces the environment of the git writes and its search for the signing agent; tests use it to put an `ssh` and a shell of their own in the place of the person's. */
    gitEnvironment?: WriteEnvironment;
    /** Replaces the runner of the agents' no-tools runs (commit messages); tests use it to give a run a limit of its own. */
    textGeneration?: TextGeneration;
    imageGeneration?: Pick<ImageGeneration, 'enabled' | 'generate' | 'stop'>;
    /** The system assertion is supplied by the entry point; test daemons do not change host sleep. */
    sleepBlocker?: SleepBlocker;
    /** Replaces the retention and the timing of the event log's pruner; tests use it to prune at once. */
    eventLog?: EventLogPrunerOptions;
    heartbeatMs?: number;
    /** Timings and test hooks of the machine role's backend connections. */
    backendWorker?: Pick<BackendWorkerOptions, 'rescanMs' | 'backoffMs' | 'maxBackoffMs'> & {
        githubExecute?: Parameters<typeof workerGitResolver>[3];
    };
    /** Replaces the wait between the attempts of a workflow call and between the tries of a notice; tests use it to retry at once. */
    workflowDelay?: Delay;
    /** Timing overrides for automation runs (retries, work limit, script timeout, reminder settle). */
    automations?: AutomationServiceOptions;
    /** The timings of the sweep that deletes old archived chats; tests give it a clock of their own, or `false` to leave it unstarted. */
    archiveRetention?: ArchiveRetentionOptions | false;
    worktreeCleanup?: WorktreeCleanupOptions | false;
    worktreeAutoUpdate?: WorktreeAutoUpdateOptions | false;
    /** Reads CI in place of GitHub and GitLab; `false` leaves it unread and the timer that follows it off. */
    ciRuns?: CiSource | false;
    /** Replaces or disables background PR triage polling (tests pass a fake provider or `false`). */
    prTriage?: { triageProvider?: PullRequestTriageProvider; pollIntervalMs?: number; maxCycles?: number } | false;
    /** Called once the daemon has stopped because a client asked (`POST /v1/shutdown`); the entry point exits the process here. */
    onShutdown?: () => void;
}

/** Wires everything and starts serving. Throws `AlreadyRunningError` when another daemon owns the data directory. */
export async function startDaemon(config: Config, options: DaemonOptions = {}): Promise<Daemon> {
    const releaseLock = acquireLock(config.dataDir);
    /** Closes what startup has made when a later step throws: it grows with the steps, and is `stop` once the services exist. */
    let undo: () => unknown = releaseLock;

    try {
        const startedAt = Date.now();
        const store = new Store(openDatabase(join(config.dataDir, 'clowdy.db')));
        const checkpointer = new Checkpointer(store.db);
        // The copies of a daemon before this one are never read again (`git/privateIndex.ts` knows them only in memory), and some are of worktrees that are gone.
        const gitIndexes = join(config.dataDir, 'git-indexes');
        rmSync(gitIndexes, { recursive: true, force: true });
        setPrivateIndexDir(gitIndexes);
        // Before the engines: runs read `config.systemSkillsDir` when they start.
        const skills = new SkillsService(store, config);
        const sudo =
            options.sudo ??
            new SudoService({
                dataDir: config.dataDir,
                announce: () => announceSudoRequestsChanged(store),
            });
        const agents =
            options.agents ??
            new AgentRegistry({ dataDir: config.dataDir, configDir: config.configDir ?? config.dataDir });
        const mcp = new McpService(store, config, agents);
        // Before the engines: the agents of sessions with shell commands get the `clowdy` command on their `PATH`.
        const shim = installShimOrWarn(config.dataDir);
        const isolation: AgentIsolationRunner = new AgentIsolationRunner(config, () => agentIsolation.policy);
        const agentIsolation = new AgentIsolationService(config.dataDir, () => isolation.support());
        const created = options.engines ? undefined : createEngines(config, agents, process.env, shim, isolation);
        const engines = options.engines ?? (created as EngineRegistry);

        undo = () => {
            created?.stop();
            sudo.stop();
            skills.stop();
            mcp.stop();
            store.db.close();
            releaseLock();
        };

        if (!engines.has(config.engine)) {
            throw new Error(
                `CLOWDY_ENGINE=${config.engine} is not an agent this daemon knows: pick fake or a registered agent ID`
            );
        }

        // Stream items say what the agent behind them can fork (`StreamItem.canFork`, `canEdit`), read from the engine when an item is listed or published.
        store.forkable = engine => engines.get(engine)?.canFork === true;

        // Before the run service and the driver: an answer to a question carries files as a message does, and both read where they are.
        const attachments = new AttachmentsService(store, config.dataDir);
        const browser = new BrowserBroker(30_000, store);
        const routedControllers =
            options.enableRemoteBrowserControl === true ? new RoutedBrowserControllers(browser) : undefined;
        const hostedTargetsEnabled = process.platform === 'linux' && options.enableHostedBrowserTargets !== false;
        const hostedExecutions = new HostedExecutions(store, undefined, {
            captureCloudGrant: hostedTargetsEnabled,
            routedControllers: routedControllers?.registry,
        });
        const remoteBrowserTurns = routedControllers
            ? new RemoteBrowserTurns(store, routedControllers.registry, hostedExecutions)
            : undefined;
        const runs = new RunService(store, config, engines, attachments, agents);
        const power = new PowerService(
            config.dataDir,
            () => runs.activeCount() > 0,
            options.sleepBlocker ?? { setAwake() {} }
        );
        const textGeneration =
            options.textGeneration ??
            new TextGeneration({
                target: id => agents.probeTarget(id),
                dataDir: config.dataDir,
                providers: agents.providerDeclarations(),
            });
        const chatTitles = new ChatTitles({ store, agents, generation: textGeneration });
        const eventLog = new EventLogPruner(store, { checkpointer, ...options.eventLog });
        // A turn asks for its tools when it starts, by which time the thread service below exists.
        // The one GitHub App connection: the only holder of the user's GitHub token, which reaches built-in source control operations through a callback and nothing else.
        const githubApp =
            options.githubApp ?? new GitHubAppAuth({ store: createAppTokenStore(join(config.dataDir, 'github-app')) });
        const githubApi = new GitHubApi({ tokens: githubApp, timeoutMs: 5_000 });
        // Native Git is the default; App transport requires an explicit repository preference.
        const githubModes = new GitHubRepositoryModes(
            store.db,
            repositories => shim && writeAppRepositories(shim, repositories)
        );
        if (shim) writeAppRepositories(shim, githubModes.appRepositories());
        const deviceNetwork = new GitHubGitTransport({
            modes: githubModes,
            tokens: githubApp,
            directory: join(config.dataDir, 'github-git'),
            server: options.githubGitServer,
        });
        // The chats of an Organization's automations use its own GitHub connection where it is allowed, and everything else the way of the device.
        const gitNetwork = new OrganizationGitHub({
            dataDir: config.dataDir,
            store,
            device: deviceNetwork,
            directory: join(config.dataDir, 'organization-git'),
            server: options.githubGitServer,
        });
        const gitAppNetwork = new GitHubGitTransport({
            modes: { read: () => 'app', write: () => {} },
            tokens: githubApp,
            directory: join(config.dataDir, 'github-git'),
            server: options.githubGitServer,
        });
        let gitRemote: GitRemote | undefined;
        let agentGit: AgentGit | undefined;
        let createPullRequests: CreatePullRequests | undefined;
        let ciRuns: CiRuns | undefined;
        let browserAdmission = options.browserAdmission;
        const sshAgents: SshAgents | undefined =
            options.enableSshAgentRelay === true
                ? new SshAgents({
                      directory: join(config.dataDir, 'ssh'),
                      local: () => gitEnvironment.ownAgent(),
                      chatTitle: chatId => getChat(store.db, chatId)?.title,
                      advertisedFile: join(config.dataDir, 'ssh-advertised-keys.json'),
                      onWake: () =>
                          backendWorker?.push({
                              projectId: 'ssh-approval',
                              chatId: 'ssh-approval',
                              kind: 'ssh-approval',
                              thread: false,
                              title: hostname().slice(0, MAX_PUSH_TITLE_LENGTH) || 'Clowdy',
                              eventId: `ssh-approval:${randomUUID()}`,
                          }),
                  })
                : undefined;
        // One environment for every write, so the signing agent found for a commit is the one a push uses.
        const gitEnvironment: WriteEnvironment =
            options.gitEnvironment ??
            new WriteEnvironment({
                // A member's commit or push does not get to ask the owner's desktop either.
                shared: () => (isOwnersWork() ? sshAgents?.socketFor({ kind: 'git' }) : undefined),
            });
        /** Commits made for a member carry the member's name, whichever way they are made. */
        const gitEnvOf = (member: ChatOwner | undefined) =>
            member ? memberGitEnv(readMemberProfile(store.db, member)) : {};
        const commitIdentity = new CommitIdentity({
            db: store.db,
            file: standInFile(config.dataDir),
            github: githubApi,
        });
        gitEnvironment.identity ??= () => {
            const member = actingMember();
            if (member) return gitEnvOf(member);
            return isSomeoneElsesWork() ? {} : commitIdentity.envForWrite();
        };
        const driver = new RunDriver({
            // A member's chat on a shared machine does not get to ask the owner's desktop.
            environment: run => {
                const member = run.chatId ? getChatOwner(store.db, run.chatId) : getRunOwner(store.db, run.id);
                if (member)
                    return {
                        ...gitEnvOf(member),
                        // The repositories of its Organization are not in the list of the device, so its git asks for each of GitHub's.
                        ...(isAutomationAccount(member) && { [CARRY_GITHUB_ENV]: '1' }),
                    };
                return {
                    ...commitIdentity.env(),
                    ...(run.chatId && sshAgents?.env({ kind: 'chat', id: run.chatId })),
                };
            },
            sudoScope:
                process.platform === 'win32'
                    ? undefined
                    : (run, signal) => {
                          // Nobody sits at an automation, and what it reads may come from a stranger, so it asks no person for their password.
                          if (run.chatId && automationRunOfChat(store.db, run.chatId)) return undefined;
                          const chat = run.chatId ? getChat(store.db, run.chatId) : undefined;
                          const scopeKey = run.chatId ? `chat:${run.chatId}` : `run:${run.id}`;
                          return sudo.registerScope(
                              scopeKey,
                              {
                                  kind: 'chat',
                                  ...(run.chatId && { id: run.chatId }),
                                  ...(chat?.title && { title: chat.title }),
                              },
                              signal,
                              {
                                  waitForDecision: work =>
                                      runs.withUserWait(run.id, 'Waiting for sudo approval', signal, work),
                              }
                          );
                      },
            beforeLaunch: runId => hostedExecutions.begin(runId),
            store,
            gitNetwork,
            config,
            runs,
            engines,
            agents,
            attachments,
            mcp,
            tools: (run, mode) =>
                toolsFor(
                    {
                        store,
                        browser,
                        browserAdmission:
                            options.browserAdmission ??
                            (run.chatId && hostedExecutions.hostedRequired({ runId: run.id, chatId: run.chatId })
                                ? browserAdmission
                                : undefined),
                        gitNetwork,
                        gitRemote,
                        agentGit,
                        organizationGitHub: gitNetwork,
                        pullRequests: createPullRequests,
                        prTriage,
                        ciRuns,
                        mcp,
                        runs,
                        threads,
                        workflows,
                        automations,
                        agents,
                        config,
                        ...(!agents.hasOwnImages(run.engine) && {
                            images: { generation: imageGeneration, attachments },
                        }),
                        directQuestionDefault: agents.questionElicitation(run.engine) === false,
                        pauseQuestion: (id, question) => driver.pauseQuestion(id, question),
                    },
                    run,
                    mode,
                    agents.taskChannel(run.engine),
                    agents.planChannel(run.engine)
                ),
            compactCommand: engine => agents.compactCommand(engine),
            chatTitles,
            onToolCall: (run, call) => ciRuns?.noticeCall(run, call),
        });
        // Before the recovery: a turn the restart interrupted holds its chat's queue.
        const queue = new ChatQueue({ store, runs, driver, attachments, agents, dataDir: config.dataDir });
        // After the queue, whose status hook it extends, and before the recovery, whose interrupted threads it tells their parents of.
        const notices = new ThreadNotices({ store, config, runs, driver, queue, attachments, agents });
        // After the notices, whose status hook it extends: it nudges an Autopilot orchestrator that stopped with its tasks still open.
        const autopilot = new Autopilot({ store, runs, driver, queue, attachments, agents, dataDir: config.dataDir });
        const completions = new ChatCompletions(store, queue, runId => driver.isCompacting(runId));
        const threads = new ThreadService({
            store,
            config,
            runs,
            driver,
            queue,
            attachments,
            agents,
            notices,
            usageOf: id => providers.usageOf(id),
            modelsOf: id => models.known(id),
        });
        // After the threads, whose selection and depth rules the workers follow. The workers take over `RunService.workerResults`, the door of the `workflow_result` tool.
        const workers = new WorkflowWorkers(
            { store, config, runs, driver, queue, attachments, agents, threads, autopilot },
            { validate: validateValue }
        );
        const workflows = new WorkflowService({
            store,
            host: workers,
            config,
            assertStartAdmission: () => runs.assertRunAdmission(),
            delay: options.workflowDelay,
        });
        const automations = new AutomationService(
            {
                store,
                config,
                runs,
                driver,
                queue,
                attachments,
                agents,
                threads,
                notices,
                workflows,
                gitNetwork,
                autopilot,
            },
            options.automations
        );
        const terminals =
            options.terminals ??
            new TerminalService({
                logsDir: join(config.dataDir, 'terminals'),
                envOf: (id, actor) =>
                    actor.owner ? (sshAgents?.env({ kind: 'terminal', id }) ?? {}) : gitEnvOf(actorChatOwner(actor)),
                onRemoved: id => sshAgents?.forget({ kind: 'terminal', id }),
            });
        // What an install runs in: a terminal of the personal space, which the person watches.
        const operationRunner: OperationRunner = async (command, signal, onStart) => {
            const project = getPersonalProject(store.db);
            if (!project) throw new Error('The personal space is not available on this machine');
            if (process.platform === 'win32' || !shim) {
                return runTerminalOperation(terminals, project, command, signal, onStart);
            }
            const scopeKey = `install:${randomUUID()}`;
            const scope = sudo.registerScope(scopeKey, { kind: 'install', title: command.title ?? 'Install' }, signal);
            const pathKey = Object.keys(command.env).find(key => /^path$/i.test(key)) ?? 'PATH';
            const existingPath = command.env[pathKey];
            const env: Record<string, string> = {
                ...command.env,
                [pathKey]: existingPath ? `${shim.dir}${delimiter}${existingPath}` : shim.dir,
                CLOWDY_CLI: shim.command,
                CLOWDY_SUDO_URL: scope.url,
                CLOWDY_SUDO_AUTH: scope.auth,
            };
            try {
                return await runTerminalOperation(terminals, project, { ...command, env }, signal, onStart);
            } finally {
                scope.dispose();
            }
        };
        const hostedBrowserSetup = new HostedBrowserSetupService({ operationRunner });
        const hostedBrowser = new HostedBrowser(signal => hostedBrowserSetup.executable(signal), {
            useSystemUser: process.env.CLOWDY_HOSTED_BROWSER === undefined,
            idleMs: options.hostedBrowserIdleMs,
        });
        const desktopTabs = new DesktopTabs(options.desktopTabs);
        const hostedBrowserTargets = hostedTargetsEnabled
            ? new HostedBrowserTargets({
                  store,
                  hosted: hostedBrowser,
                  authority: createHostedTargetAuthority(hostedExecutions),
              })
            : undefined;
        if ((hostedBrowserTargets || routedControllers) && !browserAdmission) {
            browserAdmission = createHostedAdmissionRuntime({
                executions: hostedExecutions,
                hosted: hostedBrowser,
                broker: browser,
                targets: hostedBrowserTargets,
                activateRoutedController: routedControllers
                    ? (execution, signal) => routedControllers.activate(hostedExecutions, execution, signal)
                    : undefined,
            });
        }
        const models =
            options.models ??
            new ModelCatalog({
                registry: agents,
                providers: agents.providerDeclarations(),
                db: store.db,
                cwd: neutralDir(config.dataDir),
                onChanged: id => announceModelsChanged(store, id),
            });
        const providers =
            options.providers ??
            new ProvidersService({
                registry: agents,
                providers: agents.providerDeclarations(),
                dataDir: config.dataDir,
                operationRunner,
                onSignedIn: id => models.forget(id),
                onModelsStale: id => models.forget(id),
                onUsage: (id, usage, startedAt) => runs.limits.reconcile(id, usage, startedAt),
                announce: () => announceAgentsChanged(store),
            });
        const imageGeneration = options.imageGeneration ?? new ImageGeneration({ agents, providers });
        // The images an agent looks at go with their chat, also one that was deleted while the daemon was off.
        void pruneImageCopies(store, config.dataDir).catch(() => undefined);
        const stopImageCopies = store.subscribe(events => {
            for (const { data } of events)
                if (data.type === 'chat.deleted') {
                    void dropImageCopies(config.dataDir, data.chatId);
                    sshAgents?.forget({ kind: 'chat', id: data.chatId });
                    sudo.forgetScope(`chat:${data.chatId}`);
                }
        });
        const files = new FilesService();
        // API operations follow the repository mode; new repositories publish through the existing gh login.
        // GitLab goes through the user's own `glab`, and only to GitLab.com and the hosts the user added.
        const glab = options.glab ?? new Glab();
        const gitLabHosts = new GitLabHosts(store.db, glab, () => {
            nativePullRequests.clearModeCache();
            gitPublish.forgetAccount();
        });
        const gitLabMergeRequests = new GitLabMergeRequests(glab, gitLabHosts);
        const nativePullRequests =
            options.nativePullRequests ??
            (options.pullRequests instanceof NativePullRequests
                ? options.pullRequests
                : new NativePullRequests({ gitlab: gitLabMergeRequests }));
        const useApp = async (place: import('./domain/places').Place) => {
            const route = await gitNetwork.route({ cwd: place.path, remote: 'origin' }, inheritedEnv());
            return route !== undefined && githubModes.read(route.owner, route.name) === 'app';
        };
        const forges = new PullRequests({ github: githubApp, native: nativePullRequests, useApp });
        const pullRequests = options.pullRequests ?? forges;
        const ciSource = options.ciRuns || new CiReader(forges);
        const pullRequestCi = new PullRequestCi({
            ...(options.ciRuns !== false && { source: ciSource }),
            announce: (projectId, url, checks) =>
                store.tx(() =>
                    store.emit(projectId, { type: 'pullRequest.ci.changed', url, checks }, `pullRequestCi:${url}`)
                ),
        });
        const prTriage = new PrTriageService({
            store,
            runs,
            driver,
            queue,
            attachments,
            agents,
            autopilot,
            pullRequests,
            pullRequestCi,
            merge: new PullRequestMerge({
                store,
                dataDir: config.dataDir,
                modes: githubModes,
                // A merge takes GitHub longer than a read.
                api: new GitHubApi({ tokens: githubApp, timeoutMs: 30_000 }),
                mergeWithAccount: mergeGitHubPullRequest,
            }),
            dataDir: config.dataDir,
            ...(options.prTriage !== false && options.prTriage ? options.prTriage : {}),
        });
        ciRuns = new CiRuns({
            store,
            runs,
            driver,
            queue,
            attachments,
            agents,
            autopilot,
            source: ciSource,
            pullRequestCi,
            dataDir: config.dataDir,
        });
        mcp.setOnAuthorized(event => {
            if (stopping) return;
            const callerOwner = actorChatOwner(event.actor);
            let continueServerName: string | undefined;
            store.tx(() => {
                const pending = listPendingMcpAuthItems(store.db, event.serverId, event.projectId);
                for (const item of pending) {
                    if (item.body.kind !== 'mcp_auth' || item.body.state !== 'pending') continue;
                    if (!sameChatOwner(getRunOwner(store.db, item.runId), callerOwner)) continue;
                    const { detail: _detail, ...rest } = item.body;
                    updateItem(store, item.runId, item.seq, {
                        ...rest,
                        state: 'authorized',
                        authorizedAt: event.authorizedAt,
                    });
                    if (event.continueRunId && item.runId === event.continueRunId) {
                        continueServerName = item.body.serverName;
                    }
                }
            });
            if (!event.continueRunId || !continueServerName) return;
            const serverName = continueServerName;
            const targetRun = getRun(store.db, event.continueRunId);
            const targetChat = targetRun?.chatId ? getChat(store.db, targetRun.chatId) : undefined;
            if (!targetRun || !targetChat || targetChat.archivedAt !== undefined) return;
            const continuationText =
                targetRun.status === 'waiting_background'
                    ? `Signed in to ${serverName}. Background work is still open in this session, so the server's tools will load once a fresh turn starts.`
                    : `Signed in to ${serverName}. The MCP server is now authorized and connected. Continue with the user's request.`;
            try {
                store.tx(() =>
                    sendMessage(
                        {
                            store,
                            actor: event.actor,
                            runs,
                            driver,
                            attachments,
                            agents,
                            queue,
                            config,
                            autopilot,
                            prTriage,
                            ciRuns,
                        },
                        targetChat.id,
                        {
                            text: continuationText,
                            mode: 'queue',
                            from: { kind: 'mcpAuth', serverName },
                        }
                    )
                );
            } catch (error) {
                console.warn(`[clowdy] Could not auto-continue chat ${targetChat.id} after MCP OAuth sign-in`, error);
            }
        });
        const previousOrchestratorStatus = runs.onOrchestratorStatus;
        runs.onOrchestratorStatus = run => {
            previousOrchestratorStatus(run);
            if (run.status === 'succeeded' && run.chatId) {
                const chatId = run.chatId;
                store.afterCommit(() => {
                    if (!stopping) {
                        void discoverChatPullRequest(store, pullRequests, chatId).catch(() => undefined);
                    }
                });
            }
        };
        gitRemote = new GitRemote({ store, environment: gitEnvironment, network: gitNetwork, gitLabHosts });
        agentGit = new AgentGit({
            network: gitNetwork,
            modes: githubModes,
            remote: gitRemote,
            organization: gitNetwork,
            forget: place => pullRequests.forget(place),
        });
        const gitPublish = new NativeGitPublish({
            store,
            pullRequests: nativePullRequests,
            remote: gitRemote,
            gitlab: { hosts: gitLabHosts, glab },
        });
        const announceTools = () => announceToolsChanged(store);
        // Settings uses the same native gh discovery and account reader as source control.
        const github =
            options.github ??
            new GitHubSetupService({
                pullRequests: nativePullRequests,
                publish: gitPublish,
                operationRunner,
                announce: () => {
                    announceGitHubChanged(store);
                    announceTools();
                },
            });
        const gitlab = new GitLabSetupService({
            glab,
            hosts: gitLabHosts,
            operationRunner,
            announce: () => {
                announceGitLabChanged(store);
                announceTools();
            },
            forgetAccount: () => gitPublish.forgetAccount(),
            forgetPullRequests: () => pullRequests.clearModeCache?.(),
        });
        const tools =
            options.tools ??
            new ToolsService({
                db: store.db,
                github,
                gitlab,
                operationRunner,
                announce: announceTools,
                onInstalled: () => agents.refresh(),
                searchPath: () => agents.systemPath(),
                loginPath: () =>
                    process.platform === 'win32'
                        ? Promise.resolve(undefined)
                        : readLoginPath(withoutToolPaths(process.env)),
            });
        const archiveRetention = new ArchiveRetentionService(
            store,
            () => services,
            options.archiveRetention === false ? undefined : options.archiveRetention
        );
        createPullRequests = new CreatePullRequests(
            agents,
            providers,
            new PullRequestDescriptions({
                target: id => agents.probeTarget(id),
                providers: agents.providerDeclarations(),
            }),
            githubApp,
            {
                useApp,
                native: new NativeCreatePullRequests(
                    agents,
                    providers,
                    new PullRequestDescriptions({
                        target: id => agents.probeTarget(id),
                        providers: agents.providerDeclarations(),
                    }),
                    { hosts: gitLabHosts, glab }
                ),
            }
        );
        let worktreeAutoUpdate: WorktreeAutoUpdate | undefined;
        let worktreeCleanup: WorktreeCleanup | undefined;
        const services: Services = {
            browser,
            desktopTabs,
            hostedExecutions,
            remoteBrowserTurns,
            hostedBrowserTargets,
            hostedBrowser,
            hostedBrowserSetup,
            githubApp,
            githubConnection: new GitHubConnection({
                modes: githubModes,
                modeChanged: () => pullRequests.clearModeCache?.(),
                auth: githubApp,
                network: gitNetwork,
                announce: () => {
                    commitIdentity.gitHubChanged();
                    announceGitHubChanged(store);
                },
            }),
            config,
            store,
            runs,
            power,
            agentIsolation,
            archiveRetention,
            driver,
            queue,
            autopilot,
            prTriage,
            ciRuns,
            pullRequestCi,
            threads,
            workflows,
            automations,
            files,
            fs: new FsService(files, {}, { ripgrep: config.ripgrep }),
            filePreview: new FilePreviewServer(),
            attachments,
            mcp,
            skills,
            agents,
            providers,
            models,
            terminals,
            sudo,
            servers: new ServerService({ ...options.servers, store, terminals }),
            pullRequests,
            createPullRequests,
            agentGit,
            organizationGitHub: gitNetwork,
            githubModes,
            gitWrites: new GitWrites({ store, environment: gitEnvironment }),
            gitRemote,
            gitClone: new GitClone({
                projectsDir: config.projectsDir,
                environment: gitEnvironment,
                network: gitNetwork,
                fallbacks: {
                    githubApp,
                    appNetwork: gitAppNetwork,
                    modes: githubModes,
                    onModeChanged: () => announceGitHubChanged(store),
                    findGh: () => nativePullRequests.findGh(),
                    isPublicGitHubRepository: repo => isPublicGitHubRepository(githubApi, repo),
                    gitlab: gitLabCloneAccess(glab, gitLabHosts),
                },
                reserve: (path, options) => reserveClone(store, path, options),
            }),
            gitBranchMerge: new GitBranchMerge({
                store,
                environment: gitEnvironment,
                workspacesDir: config.workspacesDir,
                network: gitNetwork,
            }),
            gitSwitch: new GitSwitch({ store, environment: gitEnvironment, network: gitNetwork }),
            gitDiscard: new GitDiscard({ store, environment: gitEnvironment }),
            gitInit: new GitInit({
                store,
                person: () => {
                    const member = actingMember();
                    return member && readMemberProfile(store.db, member);
                },
            }),
            gitPublish,
            github,
            gitlab,
            tools,
            commitIdentity,
            sshKey: options.sshKey ?? new SshKeyService(),
            glab,
            gitLabHosts,
            commitMessages: new CommitMessages({ store, agents, providers, generation: textGeneration }),
            onGitSmartModeChanged: () => worktreeAutoUpdate?.reconfigure(),
            onWorktreeCleanupChanged: () => worktreeCleanup?.reconfigure(),
        };

        // Expire legacy recovery copies in the background; new discards never create them.
        const pruning = pruneDiscardCopies(config.dataDir).catch(() => undefined);
        // Made once startup has got that far; a startup that fails before has none to close.
        let server: ReturnType<typeof startServer> | undefined;
        let backendWorker: BackendWorker | undefined;
        let backendChatActivity: WorkerChatActivity | undefined;
        let backendPushEvents: WorkerPushEvents | undefined;
        let spaceSettingsPolicies: SpaceSettingsPolicies | undefined;
        let removeInfo: (() => void) | undefined;
        let info: DaemonInfo;
        let unsubscribePower: (() => void) | undefined;
        let unsubscribeLinks: (() => void) | undefined;
        let usageSync: UsageSync | undefined;
        let usageFolding: ReturnType<typeof setInterval> | undefined;
        let stopping: Promise<void> | undefined;
        worktreeCleanup = new WorktreeCleanup(services, options.worktreeCleanup || undefined);
        worktreeAutoUpdate = new WorktreeAutoUpdate(services, options.worktreeAutoUpdate || undefined);

        const stop = () =>
            (stopping ??= (async () => {
                // Stop backend producers before any awaited shutdown can fail; their durable store stays open until runs drain.
                unsubscribeLinks?.();
                backendChatActivity?.stop();
                backendPushEvents?.stop();
                spaceSettingsPolicies?.stop();
                backendWorker?.stop();
                // First: every script is let go and nothing more is written, so a run that was working is found by `workflows.recover()` as a crash would leave it. The
                // workers' runs are still there to be stopped, and the store is still open.
                await workflows.shutdown();
                await automations.shutdown();
                remoteBrowserTurns?.stop();
                hostedExecutions.stop();
                browser.stop();
                await hostedBrowserSetup.stop();
                await hostedBrowser.stop();
                desktopTabs.stop();
                // Stop delivery timers before the store closes; pending notices remain durable.
                imageGeneration.stop();
                stopImageCopies();
                notices.stop();
                autopilot.stop();
                prTriage.stop();
                ciRuns?.stop();
                completions.stop();
                unsubscribePower?.();
                power.stop();
                // Before the store closes: a sweep in the middle of its deletes ends at the next tree.
                await worktreeAutoUpdate.stop();
                await worktreeCleanup.stop();
                await archiveRetention.stop();
                // The same for the event log's: a sweep in progress ends between two chunks.
                await eventLog.stop();
                clearInterval(usageFolding);
                usageSync?.stop();
                await server?.stop(true);
                // A clone that is stopped takes away what it made before the process may go.
                await services.gitClone.stop();
                // Before the terminals, which hang their shells up and let go of what a server's group would still hold.
                await services.servers.stopAll();
                services.terminals.stop();
                sudo.stop();
                sshAgents?.stop();
                services.pullRequests.stop();
                services.createPullRequests.stop();
                services.gitWrites.stop();
                services.gitRemote.stop();
                services.gitBranchMerge.stop();
                services.gitSwitch.stop();
                services.gitDiscard.stop();
                services.gitInit.stop();
                services.gitPublish.stop();
                services.github.stop();
                services.gitlab.stop();
                services.tools.stop();
                services.glab.stop();
                chatTitles.stop();
                services.commitMessages.stop();
                await pruning;
                await driver.stop();
                // Once more: a `workflow_run` that was still reading its script when the first call let go of the runs begins its evaluation after it, and the store closes next.
                await workflows.shutdown();
                created?.stop();
                providers.stop();
                services.models.stop();
                services.fs.stop();
                await services.filePreview.stop();
                skills.stop();
                mcp.stop();
                closeWorkerStore(config.dataDir);
                await stopDeletingTrees(store);
                await checkpointer.stop();
                store.db.close();
                removeInfo?.();
                releaseLock();
            })());

        undo = stop;
        store.committed = () => checkpointer.schedule();
        checkpointer.start();

        // Before anything may start in a worktree whose removal a crash cut short.
        await recoverRemovedTrees(store);
        await runs.recover();
        attachments.sweep();
        // Before the watchers, so the personal space is watched like any project.
        ensurePersonalProject(store, config);
        skills.watchFolders(listProjects(store.db));
        mcp.watchFolders(listProjects(store.db));
        // Between `runs.recover()` and `driver.resumeWaiting()`, and before the queues resume: see `recoverWorkflows` for why that order.
        recoverWorkflows({ store, runs, queue, workflows });
        automations.recover();
        driver.resumeWaiting();
        queue.resumePending();
        notices.recover();
        autopilot.recover();
        completions.recover();
        server = startServer({
            services,
            version: VERSION,
            startedAt,
            heartbeatMs: options.heartbeatMs,
            shutdown: () => void setTimeout(() => void stop().then(options.onShutdown), 50),
        });
        info = {
            pid: process.pid,
            port: server.port as number,
            token: config.token,
            protocol: PROTOCOL_VERSION,
            startedAt,
        };
        removeInfo = writeDaemonInfo(config.dataDir, info);
        // The runs seen at rest since the daemon started: a run that comes to rest has changed its tree as an agent does, outside any request (`treeReadsAfterRest`).
        const atRest = new Set<string>();
        unsubscribePower = store.subscribe(events => {
            for (const event of events) {
                if (event.data.type === 'run.upserted' && isTerminalRunStatus(event.data.run.status)) {
                    browser.closeRun(event.data.run.id);
                    sudo.forgetScope(
                        event.data.run.chatId ? `chat:${event.data.run.chatId}` : `run:${event.data.run.id}`
                    );
                }
            }
            treeReadsAfterRest(events, atRest);
            if (events.some(event => ['run.upserted', 'chat.deleted', 'project.deleted'].includes(event.data.type)))
                power.refresh();
        });
        power.start();
        if (options.archiveRetention !== false) archiveRetention.start();
        if (options.worktreeCleanup !== false) worktreeCleanup.start();
        if (options.worktreeAutoUpdate !== false) worktreeAutoUpdate.start();
        if (options.prTriage !== false) prTriage.start();
        if (options.ciRuns !== false) ciRuns.start();
        // Not on the start path: the first sweep waits, and each chunk yields to the event loop.
        eventLog.start();
        foldUsage(store.db);
        usageFolding = setInterval(() => foldUsage(store.db), USAGE_FOLD_INTERVAL_MS);
        usageFolding.unref();
        deleteRemovedTrees(store);
        // The machine role: one outgoing connection to each backend this machine is paired with.
        if (machinePlatform()) {
            const workerStore = workerStoreFor(config.dataDir);
            commitIdentity.account = () => machineOwner(workerStore);
            unsubscribeLinks = workerStore.subscribeLinks((projectId, link) => {
                store.tx(() =>
                    store.emit(projectId, { type: 'project.spaceLink.changed', link }, `spaceLink:${projectId}`)
                );
            });
            const originRendezvous = new WorkerOriginRendezvous(workerStore);
            services.deleteLinkedOrigin = input => originRendezvous.deleteOriginBranch(input);
            const spaceEnsurer = new WorkerSpaceEnsurer(
                services,
                workerStore,
                join(config.workspacesDir, 'backend'),
                new WorkerSpaceFolders(services, workerStore)
            );
            const deviceRoles = new DeviceRoles(services.store, workerStore, config.dataDir);
            let chatActivityRef: WorkerChatActivity | undefined;
            const pushEvents = new WorkerPushEvents(services.store, event => backendWorker?.push(event), undefined, {
                remove: event => backendWorker?.removePush(event),
                sync: event => backendWorker?.syncPush(event),
            });
            backendPushEvents = pushEvents;
            const worker = new BackendWorker(workerStore, {
                version: pkg.version,
                ...options.backendWorker,
                hostedBrowserTargets: hostedBrowserTargets !== undefined,
                remoteBrowserControl: routedControllers !== undefined,
                sshAgentRelay: sshAgents !== undefined,
                onConnected: backendId => {
                    chatActivityRef?.syncBackend(backendId);
                    void usageSync?.sync();
                    void deviceRoles.connected(backendId);
                    commitIdentity.accountsChanged();
                },
                onPushState: active => pushEvents.setActive(active),
                ops: defaultWorkerOps,
                workspaceFetch: createWorkerTunnelHandler(
                    services,
                    workerStore,
                    server.dispatch,
                    options.heartbeatMs,
                    {
                        protectedLoopbackPorts: () =>
                            [info.port, mcp.proxyPort, created?.toolBridgePort, sudo.port].filter(
                                port => port !== undefined
                            ),
                    },
                    routedControllers?.bind,
                    sshAgents?.bind,
                    automationReadiness(services, workerStore),
                    automationRuns(services)
                ),
                spaceEnsure: (membership, payload) =>
                    actingFor(payload.owner === true, () => spaceEnsurer.ensure(membership, payload)),
                githubResolve: workerGitResolver(
                    services,
                    workerStore,
                    join(config.dataDir, 'team-github-credentials'),
                    options.backendWorker?.githubExecute ??
                        (input => runTeamGit({ ...input, server: options.githubGitServer })),
                    undefined,
                    originRendezvous,
                    gitNetwork
                ),
            });
            const chatActivity = new WorkerChatActivity(services.store, workerStore, (backendId, entries) =>
                worker.chatActivity(backendId, entries)
            );
            chatActivityRef = chatActivity;
            const spacePolicies = new SpaceSettingsPolicies(config.dataDir);
            backendChatActivity = chatActivity;
            spaceSettingsPolicies = spacePolicies;
            backendWorker = worker;
            archiveRetention.usePolicies(spacePolicies.policies);
            spacePolicies.start();
            usageSync = new UsageSync(services.store, workerStore);
            usageSync.start();
            chatActivity.start();
            worker.start();
        }

        return { info, services, stop };
    } catch (error) {
        try {
            await undo();
        } catch (cleanup) {
            console.error('[clowdy] closing after a failed start failed:', cleanup);
            releaseLock();
        }

        throw error;
    }
}
