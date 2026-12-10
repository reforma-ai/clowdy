import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { isTerminalRunStatus, PROTOCOL_VERSION } from '@clowdy/protocol';

import pkg from '../package.json';
import { AttachmentsService } from './attachments/service';
import { closeWorkerStore, workerStoreFor } from './backend/client';
import { WorkerChats } from './backend/worker/chats';
import { workerGitResolver } from './backend/worker/github';
import { defaultWorkerOps } from './backend/worker/ops';
import { BackendWorker, machinePlatform } from './backend/worker/worker';
import { BrowserBroker } from './browser/broker';
import { installShimOrWarn } from './cli/shim';
import { type Config, directHostAddress } from './config';
import { openDatabase } from './db/connection';
import { isDirectAccessRevoked, readDesktopDirect, revokeDirectAccess, writeDesktopDirect } from './db/directAccess';
import { getPersonalProject, listProjects } from './db/projects';
import { ensurePersonalProject } from './domain/projects';
import { createEngines } from './engine';
import { AgentRegistry } from './engine/acp/registry';
import { FilesService } from './files/service';
import { FsService } from './fs/service';
import { GitBranchMerge } from './git/branchMerge';
import { GitClone } from './git/clone';
import { GitWrites } from './git/commit';
import { CreatePullRequests } from './git/createPullRequest';
import { GitDiscard } from './git/discard';
import { pruneDiscardCopies } from './git/discardCopies';
import { GitInit } from './git/init';
import { CommitMessages } from './git/message';
import { CreatePullRequests as NativeCreatePullRequests } from './git/nativeCreatePullRequest';
import { GitPublish as NativeGitPublish } from './git/nativePublish';
import { PullRequests as NativePullRequests } from './git/nativePullRequest';
import { PullRequests } from './git/pullRequest';
import { GitRemote } from './git/remote';
import { treeReadsAfterRest } from './git/state';
import { GitSwitch } from './git/switch';
import { WriteEnvironment } from './git/writeEnv';
import { announceGitHubChanged, announceGitLabChanged } from './github/announce';
import { GitHubAppAuth } from './github/appAuth';
import { createAppTokenStore } from './github/appWindowsStore';
import { GitHubConnection } from './github/connection';
import { GitHubGitTransport } from './github/gitTransport';
import { GitHubRepositoryModes } from './github/repositoryModes';
import { GitHubSetupService } from './github/setup';
import { Glab } from './gitlab/glab';
import { GitLabHosts } from './gitlab/hosts';
import { GitLabMergeRequests } from './gitlab/mergeRequests';
import { GitLabSetupService } from './gitlab/setup';
import { BodyTooLarge, JSON_BODY_LIMIT, readText } from './http/body';
import { startServer } from './http/server';
import { acquireLock, writeDaemonInfo } from './instance';
import { EventLogPruner } from './maintenance/eventLog';
import { PowerService, type SleepBlocker } from './power';
import { inheritedEnv } from './process/env';
import { announceAgentsChanged } from './providers/announce';
import { TextGeneration } from './providers/generate';
import { ModelCatalog } from './providers/models';
import { PullRequestDescriptions } from './providers/prDescription';
import { ProvidersService } from './providers/service';
import { type ArchiveRetentionOptions, ArchiveRetentionService } from './retention';
import { Autopilot } from './runs/autopilot';
import { ChatTitles } from './runs/chatTitles';
import { ChatCompletions } from './runs/completion';
import { RunDriver } from './runs/driver';
import { ThreadNotices } from './runs/notices';
import { ChatQueue } from './runs/queue';
import { RunService } from './runs/service';
import { ThreadService } from './runs/threads';
import { toolsFor } from './runs/tools';
import { ServerService } from './servers/service';
import { SkillsService } from './skills/service';
import { Store } from './store';
import { runTerminalOperation } from './terminals/operation';
import { TerminalService } from './terminals/service';
import { recoverWorkflows } from './workflows';
import { validateValue } from './workflows/schema';
import { type Delay, WorkflowService } from './workflows/service';
import { WorkflowWorkers } from './workflows/workers';

import type { DaemonInfo, LocalDirectStatus } from '@clowdy/protocol';
import type { BackendWorkerOptions } from './backend/worker/worker';
import type { Services } from './commands';
import type { EngineRegistry } from './engine/types';
import type { EventLogPrunerOptions } from './maintenance/eventLog';
import type { OperationRunner } from './providers/maintenance';
import type { ServerTuning } from './servers/service';

/** Set by `scripts/bundle.ts`: the version of the app bundle this daemon was built into. */
declare const __CLOWDY_BUNDLE_VERSION__: string | undefined;

/** What `/v1/health` reports: the bundle's version, or the package's when the daemon runs from its sources. The app compares it with the bundle it runs. */
const VERSION = typeof __CLOWDY_BUNDLE_VERSION__ === 'string' ? __CLOWDY_BUNDLE_VERSION__ : pkg.version;

export interface Daemon {
    info: DaemonInfo;
    services: Services;
    /** Aborts live work, closes the server and the database, removes `daemon.json` and the lock. */
    stop(): Promise<void>;
}

export interface DaemonOptions {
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
    /** The timings of the preview servers' look at their ports and of the sweep of those whose place is gone; tests shorten them. */
    servers?: ServerTuning;
    /** Replaces the reader of pull requests; tests use it to put a `gh` of their own in the place of the person's. */
    nativePullRequests?: NativePullRequests;
    pullRequests?: Pick<PullRequests, 'read' | 'readHistory' | 'archiveHistory' | 'baseHint' | 'forget' | 'stop'> &
        Partial<Pick<PullRequests, 'clearModeCache'>>;
    /** Replaces the setup of GitHub in Settings (the install of `git` and `gh`, the sign-in); tests use it to put programs of their own in the place of the person's. */
    github?: GitHubSetupService;
    /** Replaces the user's `glab`; tests use it to put a `glab` of their own in its place. */
    glab?: Glab;
    /** Replaces the GitHub App connection; tests use it to put a mocked GitHub and a store of their own in the place of the real ones. */
    githubApp?: GitHubAppAuth;
    /** Replaces the environment of the git writes and its search for the signing agent; tests use it to put an `ssh` and a shell of their own in the place of the person's. */
    gitEnvironment?: WriteEnvironment;
    /** Replaces the runner of the agents' no-tools runs (commit messages); tests use it to give a run a limit of its own. */
    textGeneration?: TextGeneration;
    /** The system assertion is supplied by the entry point; test daemons do not change host sleep. */
    sleepBlocker?: SleepBlocker;
    /** Replaces the retention and the timing of the event log's pruner; tests use it to prune at once. */
    eventLog?: EventLogPrunerOptions;
    heartbeatMs?: number;
    /** Timings of the machine role's backend connections; tests shorten them. */
    backendWorker?: Pick<BackendWorkerOptions, 'rescanMs' | 'backoffMs' | 'maxBackoffMs'>;
    /** Replaces the wait between the attempts of a workflow call and between the tries of a notice; tests use it to retry at once. */
    workflowDelay?: Delay;
    /** The timings of the sweep that deletes old archived chats; tests give it a clock of their own, or `false` to leave it unstarted. */
    archiveRetention?: ArchiveRetentionOptions | false;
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
        // Before the engines: runs read `config.systemSkillsDir` when they start.
        const skills = new SkillsService(store, config);
        const agents = options.agents ?? new AgentRegistry({ dataDir: config.dataDir });
        // Before the engines: the agents of sessions with shell commands get the `clowdy` command on their `PATH`.
        const shim = installShimOrWarn(config.dataDir);
        const created = options.engines ? undefined : createEngines(config, agents, process.env, shim);
        const engines = options.engines ?? (created as EngineRegistry);

        undo = () => {
            created?.stop();
            skills.stop();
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
        const eventLog = new EventLogPruner(store, options.eventLog);
        // A turn asks for its tools when it starts, by which time the thread service below exists.
        // The one GitHub App connection: the only holder of the user's GitHub token, which reaches built-in source control operations through a callback and nothing else.
        const githubApp =
            options.githubApp ?? new GitHubAppAuth({ store: createAppTokenStore(join(config.dataDir, 'github-app')) });
        // Native Git is the default; App transport requires an explicit repository preference.
        const githubModes = new GitHubRepositoryModes(store.db);
        const gitNetwork = new GitHubGitTransport({
            modes: githubModes,
            tokens: githubApp,
            directory: join(config.dataDir, 'github-git'),
        });
        const driver = new RunDriver({
            store,
            gitNetwork,
            config,
            runs,
            engines,
            agents,
            attachments,
            tools: (run, mode) =>
                toolsFor(
                    {
                        store,
                        browser,
                        runs,
                        threads,
                        workflows,
                        config,
                        directQuestionDefault: agents.questionElicitation(run.engine) === false,
                        pauseQuestion: (id, question) => driver.pauseQuestion(id, question),
                    },
                    run,
                    mode,
                    agents.taskChannel(run.engine)
                ),
            compactCommand: engine => agents.compactCommand(engine),
            chatTitles,
        });
        // Before the recovery: a turn the restart interrupted holds its chat's queue.
        const queue = new ChatQueue({ store, runs, driver, attachments, agents });
        // After the queue, whose status hook it extends, and before the recovery, whose interrupted threads it tells their parents of.
        const notices = new ThreadNotices({ store, config, runs, driver, queue, attachments, agents });
        // After the notices, whose status hook it extends: it nudges an Autopilot orchestrator that stopped with its tasks still open.
        const autopilot = new Autopilot({ store, runs, driver, queue, attachments, agents });
        const completions = new ChatCompletions(store, queue);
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
        const workflows = new WorkflowService({ store, host: workers, config, delay: options.workflowDelay });
        const terminals = options.terminals ?? new TerminalService({ logsDir: join(config.dataDir, 'terminals') });
        // What an install runs in: a terminal of the personal space, which the person watches.
        const operationRunner: OperationRunner = (command, signal, onStart) => {
            const project = getPersonalProject(store.db);
            if (!project) throw new Error('The personal space is not available on this machine');
            return runTerminalOperation(terminals, project, command, signal, onStart);
        };
        const models =
            options.models ?? new ModelCatalog({ registry: agents, providers: agents.providerDeclarations() });
        const providers =
            options.providers ??
            new ProvidersService({
                registry: agents,
                providers: agents.providerDeclarations(),
                dataDir: config.dataDir,
                operationRunner,
                onSignedIn: id => models.forget(id),
                onUsage: (id, usage, startedAt) => runs.limits.reconcile(id, usage, startedAt),
                announce: () => announceAgentsChanged(store),
            });
        const files = new FilesService();
        // One environment for every write, so the signing agent found for a commit is the one a push uses.
        const gitEnvironment = options.gitEnvironment ?? new WriteEnvironment();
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
        const pullRequests =
            options.pullRequests ?? new PullRequests({ github: githubApp, native: nativePullRequests, useApp });
        const gitRemote = new GitRemote({ store, environment: gitEnvironment, network: gitNetwork });
        const gitPublish = new NativeGitPublish({
            store,
            pullRequests: nativePullRequests,
            remote: gitRemote,
            gitlab: { hosts: gitLabHosts, glab },
        });
        // Settings uses the same native gh discovery and account reader as source control.
        const github =
            options.github ??
            new GitHubSetupService({
                pullRequests: nativePullRequests,
                publish: gitPublish,
                operationRunner,
                announce: () => announceGitHubChanged(store),
            });
        const gitlab = new GitLabSetupService({
            glab,
            hosts: gitLabHosts,
            operationRunner,
            announce: () => announceGitLabChanged(store),
            forgetAccount: () => gitPublish.forgetAccount(),
            forgetPullRequests: () => pullRequests.clearModeCache?.(),
        });
        const archiveRetention = new ArchiveRetentionService(
            store,
            () => services,
            options.archiveRetention === false ? undefined : options.archiveRetention
        );
        const services: Services = {
            browser,
            githubApp,
            githubConnection: new GitHubConnection({
                modes: githubModes,
                modeChanged: () => pullRequests.clearModeCache?.(),
                auth: githubApp,
                network: gitNetwork,
                announce: () => announceGitHubChanged(store),
            }),
            config,
            store,
            runs,
            power,
            archiveRetention,
            driver,
            queue,
            autopilot,
            threads,
            workflows,
            files,
            fs: new FsService(files, {}, { ripgrep: config.ripgrep }),
            attachments,
            skills,
            agents,
            providers,
            models,
            terminals,
            servers: new ServerService({ ...options.servers, store, terminals }),
            pullRequests,
            createPullRequests: new CreatePullRequests(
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
            ),
            gitWrites: new GitWrites({ store, environment: gitEnvironment }),
            gitRemote,
            gitClone: new GitClone({
                projectsDir: config.projectsDir,
                environment: gitEnvironment,
                network: gitNetwork,
            }),
            gitBranchMerge: new GitBranchMerge({
                store,
                environment: gitEnvironment,
                workspacesDir: config.workspacesDir,
                network: gitNetwork,
            }),
            gitSwitch: new GitSwitch({ store, environment: gitEnvironment, network: gitNetwork }),
            gitDiscard: new GitDiscard({ store, environment: gitEnvironment }),
            gitInit: new GitInit({ store }),
            gitPublish,
            github,
            gitlab,
            glab,
            gitLabHosts,
            commitMessages: new CommitMessages({ store, agents, providers, generation: textGeneration }),
        };

        // Expire legacy recovery copies in the background; new discards never create them.
        const pruning = pruneDiscardCopies(config.dataDir).catch(() => undefined);
        // Made once startup has got that far; a startup that fails before has none to close.
        let server: ReturnType<typeof startServer> | undefined;
        let directServer: ReturnType<typeof startServer> | undefined;
        let directClosing: Promise<void> | undefined;
        let backendWorker: BackendWorker | undefined;
        let backendChats: WorkerChats | undefined;
        let removeInfo: (() => void) | undefined;
        let info: DaemonInfo;
        let unsubscribePower: (() => void) | undefined;
        let stopping: Promise<void> | undefined;

        const stop = () =>
            (stopping ??= (async () => {
                // First: every script is let go and nothing more is written, so a run that was working is found by `workflows.recover()` as a crash would leave it. The
                // workers' runs are still there to be stopped, and the store is still open.
                await workflows.shutdown();
                browser.stop();
                // Stop delivery timers before the store closes; pending notices remain durable.
                notices.stop();
                autopilot.stop();
                completions.stop();
                unsubscribePower?.();
                power.stop();
                // Before the store closes: a sweep in the middle of its deletes ends at the next tree.
                await archiveRetention.stop();
                // The same for the event log's: a sweep in progress ends between two chunks.
                await eventLog.stop();
                await directServer?.stop(true);
                await directClosing;
                await server?.stop(true);
                // A clone that is stopped takes away what it made before the process may go.
                await services.gitClone.stop();
                // Before the terminals, which hang their shells up and let go of what a server's group would still hold.
                await services.servers.stopAll();
                services.terminals.stop();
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
                skills.stop();
                backendChats?.stop();
                backendWorker?.stop();
                closeWorkerStore(config.dataDir);
                store.db.close();
                removeInfo?.();
                releaseLock();
            })());

        undo = stop;

        await runs.recover();
        attachments.sweep();
        // Before the watchers, so the personal space is watched like any project.
        ensurePersonalProject(store, config);
        skills.watchFolders(listProjects(store.db));
        // Between `runs.recover()` and `driver.resumeWaiting()`, and before the queues resume: see `recoverWorkflows` for why that order.
        recoverWorkflows({ store, runs, queue, workflows });
        driver.resumeWaiting();
        queue.resumePending();
        notices.recover();
        autopilot.recover();
        completions.recover();
        let desktopDirect = config.direct ? undefined : readDesktopDirect(store.db);
        let directStatus: LocalDirectStatus = config.direct
            ? { status: 'managed-by-env', host: config.direct.host, port: config.direct.port }
            : { status: 'off' };
        const publishDirect = () => {
            if (!info) return;
            info.directAddress = directServer
                ? { host: directServer.hostname!, port: directServer.port as number }
                : null;
            removeInfo = writeDaemonInfo(config.dataDir, info);
        };
        const closeDirect = async () => {
            const listener = directServer;
            directServer = undefined;
            if (listener) directClosing = Promise.resolve(listener.stop(true));
            await directClosing;
            publishDirect();
        };
        const openDirect = () => {
            if (stopping) return;
            const direct = config.direct ?? desktopDirect;
            if (!direct) return;
            try {
                directServer = startServer({
                    services,
                    version: VERSION,
                    startedAt,
                    heartbeatMs: options.heartbeatMs,
                    shutdown: () => void setTimeout(() => void stop().then(options.onShutdown), 50),
                    direct,
                });
                if (!config.direct) directStatus = { status: 'on', host: direct.host, port: direct.port };
            } catch {
                if (config.direct) throw new Error('Could not start the configured Direct listener');
                directStatus = {
                    status: 'failed',
                    host: direct.host,
                    port: direct.port,
                    reason: 'Could not listen on this address and port; check that the address is available and the port is free',
                };
            }
            publishDirect();
        };
        // Serialize listener changes, including requests whose bodies arrive out of order.
        let directMutation: Promise<unknown> = Promise.resolve();
        const mutateDirect = (operation: () => Promise<Response>) => {
            const result = directMutation.then(operation);
            directMutation = result.catch(() => undefined);
            return result;
        };
        const unavailable = () =>
            new Response(JSON.stringify({ error: 'Incoming access is managed by the server configuration' }), {
                status: 409,
            });
        server = startServer({
            services,
            version: VERSION,
            startedAt,
            heartbeatMs: options.heartbeatMs,
            shutdown: () => void setTimeout(() => void stop().then(options.onShutdown), 50),
            localRoutes: [
                { method: 'GET', pattern: /^\/v1\/local\/direct$/, handle: () => Response.json(directStatus) },
                {
                    method: 'POST',
                    pattern: /^\/v1\/local\/direct\/enable$/,
                    handle: request =>
                        mutateDirect(async () => {
                            if (stopping) return new Response(null, { status: 503 });
                            if (config.direct) return unavailable();
                            if (desktopDirect) return new Response(null, { status: 409 });
                            let body: { host?: unknown; port?: unknown };
                            try {
                                body = JSON.parse(await readText(request, JSON_BODY_LIMIT));
                            } catch (error) {
                                if (error instanceof BodyTooLarge) throw error;
                                return new Response(null, { status: 400 });
                            }
                            if (stopping) return new Response(null, { status: 503 });
                            const host = typeof body?.host === 'string' ? directHostAddress(body.host) : undefined;
                            const port = body?.port;
                            if (
                                !host ||
                                typeof port !== 'number' ||
                                !Number.isInteger(port) ||
                                port < 1 ||
                                port > 65535
                            )
                                return new Response(null, { status: 400 });
                            const key = randomBytes(32).toString('hex');
                            desktopDirect = { host, port, digest: createHash('sha256').update(key).digest('hex') };
                            writeDesktopDirect(store.db, desktopDirect);
                            openDirect();
                            return Response.json({ host, port, key });
                        }),
                },
                {
                    method: 'POST',
                    pattern: /^\/v1\/local\/direct\/rotate$/,
                    handle: () =>
                        mutateDirect(async () => {
                            if (stopping) return new Response(null, { status: 503 });
                            if (config.direct) return unavailable();
                            if (!desktopDirect) return new Response(null, { status: 409 });
                            const key = randomBytes(32).toString('hex');
                            desktopDirect = {
                                ...desktopDirect,
                                digest: createHash('sha256').update(key).digest('hex'),
                            };
                            writeDesktopDirect(store.db, desktopDirect);
                            await closeDirect();
                            openDirect();
                            return Response.json({ key });
                        }),
                },
                {
                    method: 'POST',
                    pattern: /^\/v1\/local\/direct\/revoke$/,
                    handle: () =>
                        mutateDirect(async () => {
                            if (stopping) return new Response(null, { status: 503 });
                            if (config.direct) revokeDirectAccess(store.db, config.direct.token ?? config.token);
                            else {
                                writeDesktopDirect(store.db, undefined);
                                desktopDirect = undefined;
                                directStatus = { status: 'off' };
                            }
                            await closeDirect();
                            return new Response(null, { status: 204 });
                        }),
                },
            ],
        });
        if (!config.direct || !isDirectAccessRevoked(store.db, config.direct.token ?? config.token)) openDirect();
        info = {
            pid: process.pid,
            port: server.port as number,
            token: config.token,
            protocol: PROTOCOL_VERSION,
            startedAt,
            directAddress: directServer ? { host: directServer.hostname!, port: directServer.port as number } : null,
        };
        removeInfo = writeDaemonInfo(config.dataDir, info);
        // The runs seen at rest since the daemon started: a run that comes to rest has changed its tree as an agent does, outside any request (`treeReadsAfterRest`).
        const atRest = new Set<string>();
        unsubscribePower = store.subscribe(events => {
            for (const event of events) {
                if (event.data.type === 'run.upserted' && isTerminalRunStatus(event.data.run.status))
                    browser.closeRun(event.data.run.id);
            }
            treeReadsAfterRest(events, atRest);
            if (events.some(event => ['run.upserted', 'chat.deleted', 'project.deleted'].includes(event.data.type)))
                power.refresh();
        });
        power.start();
        if (options.archiveRetention !== false) archiveRetention.start();
        // Not on the start path: the first sweep waits, and each chunk yields to the event loop.
        eventLog.start();
        // The machine role: one outgoing connection to each backend this machine is paired with.
        if (machinePlatform()) {
            const workerStore = workerStoreFor(config.dataDir);
            // Chats a backend routes here run through this daemon's own commands, queue and agents.
            const chats = new WorkerChats(services, workerStore, WorkerChats.managedRootOf(config.workspacesDir));
            const worker = new BackendWorker(workerStore, {
                version: pkg.version,
                ...options.backendWorker,
                ops: { ...defaultWorkerOps, ...chats.ops },
                githubResolve: workerGitResolver(
                    services,
                    workerStore,
                    join(config.dataDir, 'team-github-credentials')
                ),
            });
            chats.deliver = row => worker.transcript(row);
            backendChats = chats;
            backendWorker = worker;
            archiveRetention.usePolicies(chats.policies);
            chats.start();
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
