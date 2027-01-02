import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { parseVersion } from '../engine/acp/discovery';
import { buildAgentEnv } from '../engine/acp/env';
import { killTree } from '../process/kill';
import { windowsPowerShell } from '../process/powershell';
import { wingetInstall } from '../process/winget';
import { neutralDir } from './neutralDir';
import {
    chooseNode,
    highestMinNode,
    installNodeYourself,
    installPrivateNode,
    NEEDS_NODE_AND_NPM,
    nodeNeededMessage,
    withNodeFirst,
} from './node-runtime';
import {
    installCommand,
    outputLog,
    outputTail,
    runInstaller,
    runUpdater,
    SECRET_NAMES,
    updateCommand,
    windowsInstallCommand,
} from './updater';

import type { AgentInfo, AgentMaintenance, AgentNode, AgentNodeJob, TerminalInfo } from '@clowdy/protocol';
import type { AgentRegistry } from '../engine/acp/registry';
import type { RunOptions, RunResult } from '../process/run';
import type { NodeChoice } from './node-runtime';
import type { Provider } from './types';
import type { UpdaterTarget } from './updater';

/** What an update of the person's own copy came to stays on its card this long, then the card is quiet again. */
const KEEP_DONE_MS = 10 * 60_000;

/** Compare only stable versions; unknown channels must never be silently replaced. */
function stableParts(value: string | undefined): number[] | undefined {
    if (!value || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) return undefined;
    const parts = value.split('.').map(Number);
    return parts.every(Number.isSafeInteger) ? parts : undefined;
}

/** npm lifecycle hooks were skipped. Do not publish a package that needs them to work. */
function requireNoInstallScripts(modules: string): void {
    let entries = 0;
    const inspectModules = (dir: string, depth: number): void => {
        if (depth > 32 || !lstatSync(dir).isDirectory()) throw new Error('The package layout is unsupported');
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (++entries > 10000) throw new Error('The package layout is too large to verify');
            if (entry.name.startsWith('.')) continue;
            const path = join(dir, entry.name);
            if (entry.isSymbolicLink()) throw new Error('The installer returned an unsupported package link');
            if (!entry.isDirectory()) continue;
            if (entry.name.startsWith('@')) {
                inspectModules(path, depth + 1);
                continue;
            }
            const manifestPath = join(path, 'package.json');
            const stat = lstatSync(manifestPath);
            if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('The package metadata is invalid');
            const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
            if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
                throw new Error('The package metadata is invalid');
            const scripts = 'scripts' in manifest ? manifest.scripts : undefined;
            if (scripts !== undefined && (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)))
                throw new Error('The package metadata is invalid');
            if (
                (scripts && ['preinstall', 'install', 'postinstall'].some(key => Object.hasOwn(scripts, key))) ||
                existsSync(join(path, 'binding.gyp'))
            )
                throw new Error('This release requires an unsupported setup step; use the installation guide');
            const nested = join(path, 'node_modules');
            if (existsSync(nested)) inspectModules(nested, depth + 1);
        }
    };
    inspectModules(modules, 0);
}

/** Managed versions are immutable: running agents keep their original program and files. */
export function managedProgram(dataDir: string | undefined, id: string, binary: string): string | undefined {
    if (!dataDir) return undefined;
    try {
        const root = join(dataDir, 'provider-clients', id);
        const versionDir = readFileSync(join(root, 'current'), 'utf8').trim();
        if (!/^[a-f0-9-]{36}$/.test(versionDir)) return undefined;
        const program = join(root, versionDir, 'node_modules', '.bin', binary);
        return existsSync(program) ? program : undefined;
    } catch {
        return undefined;
    }
}

export type OperationRunner = (
    command: {
        program: string;
        args: string[];
        cwd: string;
        env: Record<string, string>;
        title?: string;
        onOutput?: (text: string) => void;
    },
    signal: AbortSignal,
    onStart: (terminal: TerminalInfo) => void
) => Promise<number>;

export class Maintenance {
    private jobs = new Map<string, AgentMaintenance>();
    private terminals = new Map<string, TerminalInfo>();
    private completed = new Map<string, { path: string; version: string }>();
    /** When an update of the person's own copy ended well: the copy changes by itself afterwards (its own updater, the person), so no later version is held against the job. */
    private ownDone = new Map<string, number>();
    private stopper = new AbortController();
    private stopped = false;
    constructor(
        private registry: AgentRegistry,
        private providers: ReadonlyMap<string, Provider>,
        private dataDir: string | undefined,
        private announce: () => void,
        private now: () => number = Date.now,
        private fetcher: typeof fetch = fetch,
        private downloadTimeoutMs?: number,
        private operationRunner?: OperationRunner,
        private platform = process.platform,
        private onModelsStale?: (id: string) => void
    ) {}

    /** What a running job last printed, for the card; and when the card was last told, so a chatty installer does not flood the clients. */
    private output = new Map<string, { text: string; announcedAt: number }>();

    /** The copy (`path` and version) an update left as it was, because its CLI said there was nothing newer for it. */
    private upToDate = new Map<string, string>();

    /** The install of the private Node.js: one job for the whole environment, not one per client (`startNode`). */
    private nodeJob?: AgentNodeJob;
    private nodeDoneAt?: number;
    private nodeRun?: Promise<void>;
    /** The installs that wait for it, each told what it is doing. */
    private nodeWatchers = new Set<(message: string) => void>();

    /**
     * How a missing client is installed: Clowdy's own copy from npm where the package allows it, else the vendor's own installer. `undefined` where neither can run
     * (a platform Clowdy does not install on, a setting that forbids the managed copy and no vendor installer).
     */
    private installMode(provider: Provider | undefined): 'managed' | 'vendor' | undefined {
        const spec = provider?.managedNpm;
        const onPlatform = this.platform === 'darwin' || this.platform === 'linux';
        if (!provider || !onPlatform) return undefined;
        if (provider.installer?.preferred) return 'vendor';
        if (
            spec &&
            provider.latestRelease &&
            this.dataDir &&
            ['x64', 'arm64'].includes(process.arch) &&
            !spec.unavailable?.('install')
        )
            return 'managed';
        return provider.installer ? 'vendor' : undefined;
    }

    private windowsInstall(provider: Provider | undefined) {
        if (this.platform !== 'win32' || !this.operationRunner || !provider) return undefined;
        const winget = provider.wingetPackage && Bun.which('winget.exe');
        if (winget && provider.wingetPackage) {
            const plan = wingetInstall(winget, provider.wingetPackage, [
                ...(provider.wingetMachineDependencies ? [] : ['--scope', 'user']),
                '--no-upgrade',
                '--disable-interactivity',
            ]);
            return { kind: 'winget' as const, ...plan };
        }
        const installer = provider.windowsInstaller;
        const powershell = installer && windowsPowerShell(process.env.SystemRoot);
        if (powershell && installer && existsSync(powershell)) {
            return { kind: 'powershell' as const, powershell, installer, command: windowsInstallCommand(installer) };
        }
    }

    /**
     * What a CLI's own updater or check runs: the person's copy the registry found, and the environment of the person (minus the daemon's own and the keys of the provider
     * itself) with the variables they saved for the agent, but not the ones a run of the agent starts with: an adapter's package runner leaves optional packages out
     * (`npm_config_omit`), which would give an npm-installed client no binary. `undefined` where Clowdy does not update the copy (see `updatesItself`).
     */
    async updaterTarget(id: string): Promise<UpdaterTarget | undefined> {
        const provider = this.providers.get(id);
        const info = (await this.registry.list()).find(candidate => candidate.id === id);
        if (!info?.path || !this.updatesItself(info, provider)) return undefined;
        return {
            program: info.path,
            cwd: neutralDir(this.dataDir),
            env: buildAgentEnv({
                daemonEnv: process.env,
                path: await this.registry.pathFor(id),
                set: info.overrides?.env,
            }),
        };
    }

    /**
     * Where the CLI said it has nothing newer for the copy as it is (its own channel can be behind the vendor's release list), the card does not go on offering an update
     * to the version it just declined: that holds until the program or its version changes.
     */
    settle(info: AgentInfo): AgentInfo {
        const kept = this.upToDate.get(info.id);
        if (kept === undefined) return info;
        if (kept !== `${info.path}\0${info.version ?? ''}`) {
            this.upToDate.delete(info.id);
            return info;
        }
        return info.release?.state === 'available'
            ? { ...info, release: { state: 'current', latestVersion: info.version ?? '' } }
            : info;
    }

    /** Keeps the last of what a job's program printed, and tells the clients at most once a second. */
    private progress(id: string, action: 'install' | 'update', text: string): void {
        if (this.stopped) return;
        const kept = this.output.get(id) ?? { text: '', announcedAt: 0 };
        kept.text = `${kept.text}${text}`.slice(-4096);
        this.output.set(id, kept);
        const job = this.jobs.get(id);
        const message = outputTail(kept.text);
        if (job?.state !== 'running' || !message || Date.now() - kept.announcedAt < 1000) return;
        kept.announcedAt = Date.now();
        this.jobs.set(id, { state: 'running', action, message });
        this.announce();
    }

    /** A copy the person put on this machine, which the CLI's own updater can update: found by the registry (not chosen by hand), ready to run, and not Clowdy's own. */
    private updatesItself(info: AgentInfo, provider: Provider | undefined): provider is Provider {
        const managed = provider?.managedNpm;

        return (
            !!provider?.updater &&
            (this.platform === 'darwin' || this.platform === 'linux') &&
            info.status === 'ready' &&
            !!info.path &&
            !info.overrides?.path &&
            !(managed && info.path === managedProgram(this.dataDir, info.id, managed.binary))
        );
    }

    decorate(info: AgentInfo): AgentInfo {
        const provider = this.providers.get(info.id);
        const spec = provider?.managedNpm;
        const supported =
            !!this.dataDir &&
            !!spec &&
            (this.platform === 'darwin' || this.platform === 'linux') &&
            ['x64', 'arm64'].includes(process.arch);
        const installUnavailable = supported ? spec.unavailable?.('install') : undefined;
        const vendorInstall =
            !info.path && !info.overrides?.path && this.installMode(provider) === 'vendor' ? provider : undefined;
        const windowsInstall = !info.path && !info.overrides?.path ? this.windowsInstall(provider) : undefined;
        const updateUnavailable = supported ? spec.unavailable?.('update') : undefined;
        const owned =
            supported &&
            !!info.path &&
            !info.overrides?.path &&
            info.path === managedProgram(this.dataDir, info.id, spec.binary);
        const ownUpdate = this.updatesItself(info, provider);
        let job = this.jobs.get(info.id);
        const completed = this.completed.get(info.id);
        const finished = this.ownDone.get(info.id);

        if (job?.state === 'done' && finished !== undefined && this.now() - finished > KEEP_DONE_MS) {
            job = undefined;
            this.jobs.delete(info.id);
            this.ownDone.delete(info.id);
        }

        if (
            this.nodeJob?.state === 'done' &&
            this.nodeDoneAt !== undefined &&
            this.now() - this.nodeDoneAt > KEEP_DONE_MS
        )
            this.nodeJob = undefined;

        // A list obtained before publication must never be paired with the completed job.
        if (
            job?.state === 'done' &&
            completed &&
            (info.path !== completed.path || info.version !== completed.version)
        ) {
            if (!this.registry.isCurrent(info)) {
                job = { state: 'running', action: job.action };
            } else if (info.path === completed.path) {
                job = {
                    state: 'failed',
                    action: job.action,
                    message: 'The installed client could not be verified in the selected environment',
                };
                this.jobs.set(info.id, job);
                this.completed.delete(info.id);
            } else {
                // The user selected a different program after the job completed.
                job = undefined;
                this.jobs.delete(info.id);
                this.completed.delete(info.id);
            }
        }
        // What the registry found of the Node.js is kept only for a client that npm installs or updates (below).
        const { node: _found, ...plain } = info;

        return {
            ...plain,
            ...(supported &&
                !installUnavailable &&
                !info.path &&
                !info.overrides?.path && {
                    canInstall: true,
                    ...(spec.installLabel && { installLabel: spec.installLabel }),
                }),
            ...(vendorInstall && { canInstall: true, installCommand: installCommand(vendorInstall) }),
            ...(windowsInstall && { canInstall: true, installCommand: windowsInstall.command }),
            // `npm install -g` is for the person's own Node.js: without one there is nothing to install into.
            ...(!info.path &&
                !info.overrides?.path &&
                (!info.node || (info.node.state === 'ready' && !info.node.private)) &&
                this.globalPackage(provider) && { canInstallGlobally: true }),
            ...(supported &&
                spec.note &&
                (owned || (!info.path && !info.overrides?.path && !installUnavailable)) && {
                    maintenanceNote: spec.note,
                }),
            ...(!info.path && installUnavailable && !vendorInstall && { maintenanceUnavailable: installUnavailable }),
            ...(owned && updateUnavailable && { maintenanceUnavailable: updateUnavailable }),
            ...(owned &&
                !updateUnavailable &&
                (!spec.initialVersion || info.version?.split('.')[0] === spec.initialVersion.split('.')[0]) && {
                    canUpdate: true,
                }),
            ...(ownUpdate && { canUpdate: true, updateCommand: updateCommand(provider, info.path) }),
            ...(job && {
                maintenance: {
                    ...job,
                    ...(this.terminals.has(info.id) && { terminal: this.terminals.get(info.id) }),
                    ...(this.output.get(info.id)?.text && { log: outputLog(this.output.get(info.id)!.text) }),
                },
            }),
            // Only a client that npm installs or updates needs Node.js to be put in place: a vendor's script brings its own.
            ...(info.node &&
                (owned || (!info.path && this.installMode(provider) === 'managed')) && {
                    node: this.nodeView(info.node),
                }),
        };
    }

    /** Whether Clowdy can put a Node.js of its own on this machine: where it installs the clients' npm copies at all, with a data folder to keep it in. */
    private nodeInstallable(): boolean {
        return (
            !!this.dataDir && ['darwin', 'linux'].includes(process.platform) && ['x64', 'arm64'].includes(process.arch)
        );
    }

    /** What the environment has, and whether an install of the client brings Clowdy's own Node.js along. */
    private nodeView(node: AgentNode): AgentNode {
        return {
            ...node,
            ...(node.state !== 'ready' && this.nodeInstallable() && { canInstall: true }),
            ...(this.nodeJob && { job: this.nodeJob }),
        };
    }

    /**
     * Installs a Node.js of Clowdy's own (`providers/node-runtime.ts`) for the whole environment: one job, whichever card's page asked, answered at once; its state is `AgentInfo.node.job`
     * on every client that needs a Node.js. It is the fallback: where the person has a Node.js that works for a client, theirs is the one used.
     */
    startNode(): void {
        const minimum = highestMinNode([...this.providers.values()].map(provider => provider.managedNpm?.minNode));

        if (process.platform === 'win32') throw new Error(installNodeYourself(minimum));

        if (!this.nodeInstallable()) throw new Error('Automatic installation is not supported in this environment');

        if (this.nodeJob?.state === 'running') throw new Error('Node.js is already being installed');

        // How it ended is `nodeJob`.
        void this.installNode().catch(() => undefined);
    }

    /** The one install of the private Node.js: whoever asks while it runs waits for the same one. */
    private installNode(): Promise<void> {
        if (this.nodeRun) return this.nodeRun;

        this.nodeDoneAt = undefined;
        this.nodeJob = { state: 'running' };
        this.announce();
        this.nodeRun = this.runNode(
            highestMinNode([...this.providers.values()].map(provider => provider.managedNpm?.minNode))
        )
            .catch(error => {
                if (!this.stopped) {
                    this.nodeJob = { state: 'failed', message: error instanceof Error ? error.message : String(error) };
                    this.announce();
                }

                throw error;
            })
            .finally(() => {
                this.nodeRun = undefined;
            });

        return this.nodeRun;
    }

    /**
     * The Node.js and npm a managed copy is made with: the person's own where they work for this client, else Clowdy's own. Where there is neither, Clowdy's is put in place first, as a
     * part of the install the person pressed: what it does shows in that install's output.
     */
    private async nodeFor(
        id: string,
        action: 'install' | 'update',
        minNode: string | undefined
    ): Promise<Exclude<NodeChoice, { source: 'none' }>> {
        const found = await this.registry.node(minNode, true, true);

        if (found.source !== 'none') return found;

        if (!this.nodeInstallable()) throw new Error(nodeNeededMessage(found, minNode));

        const watch = (message: string) => {
            // A step can last minutes: it is not held back by the one just before it.
            const kept = this.output.get(id);

            if (kept) kept.announcedAt = 0;

            this.progress(id, action, `${message}\n`);
        };

        this.nodeWatchers.add(watch);

        // One that another client's install started: say where it is.
        if (this.nodeJob?.state === 'running' && this.nodeJob.message) watch(this.nodeJob.message);

        try {
            await this.installNode();
        } finally {
            this.nodeWatchers.delete(watch);
        }

        const choice = await this.registry.node(minNode, true, true);

        if (choice.source === 'none') throw new Error(nodeNeededMessage(choice, minNode));

        return choice;
    }

    private async runNode(minimum: string): Promise<void> {
        const { version } = await installPrivateNode({
            dataDir: this.dataDir!,
            fetcher: this.fetcher,
            signal: this.stopper.signal,
            platform: process.platform,
            arch: process.arch,
            minimum,
            path: await this.registry.path(),
            onProgress: message => {
                if (this.stopped) return;

                this.nodeJob = { state: 'running', message };
                for (const watch of this.nodeWatchers) watch(message);
                this.announce();
            },
        });

        if (this.stopped) throw new Error('The installation was interrupted');

        // Every client that starts with `node` is read again: it may run now.
        this.registry.refresh();
        this.nodeJob = { state: 'done', message: `Installed Node.js ${version}` };
        this.nodeDoneAt = this.now();
        this.announce();
    }

    start(id: string, action: 'install' | 'update', mode?: 'global'): void {
        const provider = this.providers.get(id);
        const onPlatform = ['darwin', 'linux'].includes(this.platform);
        const windowsInstall = action === 'install' && !mode ? this.windowsInstall(provider) : undefined;
        if (mode && (mode !== 'global' || action !== 'install' || !this.globalPackage(provider)))
            throw new Error('Global installation is not supported for this client');
        const managedCopy =
            !!provider?.managedNpm &&
            !!provider.latestRelease &&
            !!this.dataDir &&
            ['x64', 'arm64'].includes(process.arch);
        const unixAction =
            onPlatform &&
            ((mode === 'global' && !!this.globalPackage(provider)) ||
                managedCopy ||
                (action === 'update' && provider?.updater) ||
                (action === 'install' && this.installMode(provider) === 'vendor'));
        if (!provider || (!windowsInstall && !unixAction))
            throw new Error('Automatic installation is not supported in this environment');
        if (this.jobs.get(id)?.state === 'running') throw new Error('An installation is already running');
        this.completed.delete(id);
        this.ownDone.delete(id);
        this.output.delete(id);
        this.terminals.delete(id);
        this.upToDate.delete(id);
        this.jobs.set(id, { state: 'running', action });
        this.announce();
        const run =
            windowsInstall?.kind === 'winget'
                ? this.runWindowsInstall(id, provider, windowsInstall)
                : windowsInstall?.kind === 'powershell'
                  ? this.runVendorInstall(id, provider, windowsInstall)
                  : mode === 'global'
                    ? this.runGlobalInstall(id, provider)
                    : this.run(id, action, provider);
        void run.catch(error => {
            if (this.stopped) return;
            this.jobs.set(id, {
                state: 'failed',
                action,
                message: error instanceof Error ? error.message : String(error),
            });
            this.announce();
        });
    }

    private async runWindowsInstall(id: string, provider: Provider, plan: ReturnType<typeof wingetInstall>) {
        this.registry.refresh();
        const before = (await this.registry.list()).find(info => info.id === id);
        if (!before || before.path || before.overrides?.path)
            throw new Error('The selected client is already configured');
        const path = await this.registry.systemPath();
        const env = buildAgentEnv({ daemonEnv: process.env, path, scrub: [SECRET_NAMES] });
        const result = await this.terminalRunner(id)!(plan.program, plan.args, {
            cwd: neutralDir(this.dataDir),
            env,
            timeoutMs: 5 * 60_000,
            signal: this.stopper.signal,
            onStdout: text => this.progress(id, 'install', text),
        });
        if (this.stopped || result.error === 'stopped') throw new Error('The installation was interrupted');
        this.registry.refresh();
        if (result.timedOut) throw new Error('The installation timed out');
        if (result.error) throw new Error(`WinGet could not start: ${result.error}`);
        if (result.code !== 0)
            throw new Error(outputTail(result.stdout) || `WinGet ended with exit code ${result.code}`);
        const after = (await this.registry.list()).find(info => info.id === id);
        if (after?.overrides?.path) throw new Error('The selected client changed during installation');
        if (!after?.path || !after.version)
            throw new Error(`WinGet finished, but ${provider.spec.name} could not be found and verified`);
        this.jobs.set(id, { state: 'done', action: 'install', message: `Installed ${after.version}` });
        this.ownDone.set(id, this.now());
        this.onModelsStale?.(id);
        this.announce();
    }

    stop(): void {
        this.stopped = true;
        this.stopper.abort();
    }

    private async run(id: string, action: 'install' | 'update', provider: Provider): Promise<void> {
        const current = (await this.registry.list()).find(info => info.id === id);
        if (action === 'update' && current && this.updatesItself(current, provider))
            return this.runOwnUpdate(id, provider);
        if (action === 'install' && this.installMode(provider) === 'vendor') return this.runVendorInstall(id, provider);
        if (!provider.managedNpm || !provider.latestRelease || !this.dataDir)
            throw new Error('The selected client cannot be updated by Clowdy');
        const spec = provider.managedNpm;
        const reason = spec.unavailable?.(action);
        if (reason) throw new Error(reason);
        const before = (await this.registry.list()).find(info => info.id === id);
        const old = managedProgram(this.dataDir, id, spec.binary);
        if (!before || before.overrides?.path || (action === 'install' ? !!before.path : !old || before.path !== old))
            throw new Error('The selected client is not a Clowdy-managed installation');
        const version = await provider.latestRelease!(
            fetch,
            AbortSignal.any([this.stopper.signal, AbortSignal.timeout(10_000)]),
            action === 'install' ? spec.initialVersion : before.version
        );
        if (this.stopped) throw new Error('Installation interrupted');
        const newest = stableParts(version);
        if (!newest) throw new Error('The provider did not return a stable version');
        if (action === 'update') {
            if (spec.initialVersion && before.version?.split('.')[0] !== spec.initialVersion.split('.')[0])
                throw new Error('The installed client belongs to a different release line');
            const installed = stableParts(before.version);
            if (!installed) throw new Error('The installed version or release channel is unknown');
            const order = newest[0]! - installed[0]! || newest[1]! - installed[1]! || newest[2]! - installed[2]!;
            if (order <= 0) throw new Error('No newer stable release is available');
        }
        const choice = await this.nodeFor(id, action, spec.minNode);
        const path = withNodeFirst(choice, await this.registry.path());
        if (this.stopped) throw new Error('Installation interrupted');
        const npm = Bun.which('npm', { PATH: path });
        if (!npm) throw new Error(NEEDS_NODE_AND_NPM);
        const root = join(this.dataDir!, 'provider-clients', id);
        const name = randomUUID();
        const dir = join(root, name);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        try {
            // The installer does not need the daemon's credentials or the client's configuration.
            const env = Object.fromEntries(
                Object.entries(process.env).filter(
                    ([key, value]) =>
                        value !== undefined &&
                        /^(?:https?_proxy|no_proxy|ssl_cert_file|ssl_cert_dir|tmpdir|lang|lc_.*)$/i.test(key)
                )
            ) as Record<string, string>;
            const userConfig = join(dir, 'user.npmrc');
            const globalConfig = join(dir, 'global.npmrc');
            writeFileSync(userConfig, '', { mode: 0o600 });
            writeFileSync(globalConfig, '', { mode: 0o600 });
            Object.assign(env, {
                PATH: path,
                HOME: dir,
                npm_config_userconfig: userConfig,
                npm_config_globalconfig: globalConfig,
                npm_config_cache: join(dir, '.cache'),
            });
            const npmArgs = [
                'install',
                '--prefix',
                dir,
                '--no-audit',
                '--no-fund',
                '--ignore-scripts',
                `${spec.package}@${version}`,
            ];
            // Managed installs keep pipes so an escaped descendant holding output prevents publication.
            // npm skips lifecycle scripts here, so it has no interactive setup to answer.
            const installed = await this.runProcess(npm, npmArgs, dir, env, 5 * 60_000, text =>
                this.progress(id, action, text)
            );
            if (installed.code !== 0)
                throw new Error('Installation failed. Check network access and npm, then try again');
            if (spec.requireNoInstallScripts) requireNoInstallScripts(join(dir, 'node_modules'));
            if (spec.postinstall) {
                const node = Bun.which('node', { PATH: path });
                if (!node) throw new Error('Install Node.js in the selected environment, then try again');
                const packageDir = join(dir, 'node_modules', spec.package);
                const script = await this.runProcess(
                    node,
                    [join(packageDir, spec.postinstall)],
                    packageDir,
                    env,
                    60_000
                );
                if (script.code !== 0)
                    throw new Error('The provider setup failed. Check the installation guide and try again');
            }
            const executable = join(dir, 'node_modules', '.bin', spec.binary);
            if (!existsSync(executable)) throw new Error('The installer did not produce the expected client');
            const verified = await this.runProcess(executable, ['--version'], dir, env, 10_000);
            const actual = parseVersion(verified.output);
            if (verified.code !== 0 || actual !== version)
                throw new Error('The installed client did not report the expected version');
            this.registry.refresh();
            const after = (await this.registry.list()).find(info => info.id === id);
            if (!after || after.overrides?.path || (action === 'install' ? !!after.path : after.path !== old))
                throw new Error('The selected client changed during installation');
            if (this.stopped) throw new Error('Installation interrupted');
            const finalReason = spec.unavailable?.(action);
            if (finalReason) throw new Error(finalReason);
            const next = join(root, `current-${name}`);
            writeFileSync(next, name, { mode: 0o600 });
            renameSync(next, join(root, 'current'));
            this.registry.refresh();
            this.completed.set(id, { path: executable, version });
            this.jobs.set(id, { state: 'done', action });
            this.onModelsStale?.(id);
            this.announce();
        } catch (error) {
            rmSync(dir, { recursive: true, force: true });
            throw error;
        }
    }
    private terminalRunner(id: string) {
        if (!this.operationRunner) return undefined;
        const runner = this.operationRunner;
        return async (program: string, args: string[], options: RunOptions): Promise<RunResult> => {
            const timeout = AbortSignal.timeout(options.timeoutMs);
            const signal = AbortSignal.any([options.signal ?? this.stopper.signal, timeout]);
            let output = '';
            try {
                const code = await runner(
                    {
                        program,
                        args,
                        cwd: options.cwd,
                        env: options.env,
                        onOutput: text => {
                            if (output.length < (options.maxChars ?? 65536))
                                output += text.slice(0, (options.maxChars ?? 65536) - output.length);
                            options.onStdout?.(text);
                        },
                    },
                    signal,
                    terminal => {
                        this.terminals.set(id, terminal);
                        this.announce();
                    }
                );
                return { code, stdout: output, stderr: '', timedOut: false };
            } catch (error) {
                return {
                    code: null,
                    stdout: output,
                    stderr: '',
                    timedOut: timeout.aborted,
                    ...(!timeout.aborted && {
                        error:
                            error instanceof Error && error.message === 'The operation was interrupted'
                                ? 'stopped'
                                : error instanceof Error
                                  ? error.message
                                  : String(error),
                    }),
                };
            }
        };
    }

    /**
     * Updates a copy the person installed with the CLI's own updater, and reads the version again to say what changed. The registry looks afresh first, so a copy that updated itself
     * a moment ago is not reported as updated by this run.
     */
    private async runOwnUpdate(id: string, provider: Provider): Promise<void> {
        this.registry.refresh();
        const before = (await this.registry.list()).find(info => info.id === id);
        const target = before && (await this.updaterTarget(id));
        if (!before || !target || target.program !== before.path)
            throw new Error('The selected client cannot be updated by Clowdy');
        const run = await runUpdater(
            provider,
            target,
            this.stopper.signal,
            text => this.progress(id, 'update', text),
            this.terminalRunner(id)
        );
        if (this.stopped) throw new Error('The update was interrupted');
        this.registry.refresh();
        const after = (await this.registry.list()).find(info => info.id === id);
        if (!run.ok) throw new Error(run.message);
        if (!after?.path || !after.version) throw new Error('The client could not be read after the update');
        const unchanged = after.version === before.version;
        if (unchanged) this.upToDate.set(id, `${after.path}\0${after.version ?? ''}`);
        const message = unchanged
            ? run.message || 'Already up to date'
            : before.version
              ? `Updated from ${before.version} to ${after.version}`
              : `Updated to ${after.version}`;
        this.jobs.set(id, { state: 'done', action: 'update', message });
        this.ownDone.set(id, this.now());
        if (!unchanged) this.onModelsStale?.(id);
        this.announce();
    }

    /**
     * Installs a missing client with the vendor's own installer. The button is the consent, so nothing is asked first; the person sees what runs on the card
     * (`installCommand`), the installer's last line while it runs, and its own words if it fails. The registry looks again afterwards: a client that was not found
     * where the installer says it put it is a failure, whatever the exit code was.
     */
    private async runVendorInstall(
        id: string,
        provider: Provider,
        windows?: { powershell: string; installer: NonNullable<Provider['windowsInstaller']> }
    ): Promise<void> {
        const interpreter = windows ? 'PowerShell' : provider.installer!.shell;
        this.registry.refresh();
        const before = (await this.registry.list()).find(info => info.id === id);
        if (!before || before.path || before.overrides?.path) throw new Error('The client is already installed');
        const path = await this.registry.path();
        const shell = windows?.powershell ?? Bun.which(interpreter, { PATH: path });
        if (!shell) throw new Error(`Install ${interpreter} in the selected environment, then try again`);
        // A script from the internet gets the home folder, the search path and the proxy, and no key or token of the person's, whichever provider's.
        const env = buildAgentEnv({
            daemonEnv: process.env,
            path,
            scrub: [SECRET_NAMES],
        });
        const run = await runInstaller(provider, {
            shell,
            env,
            fetcher: this.fetcher,
            signal: this.stopper.signal,
            ...(this.downloadTimeoutMs !== undefined && { downloadTimeoutMs: this.downloadTimeoutMs }),
            onOutput: text => this.progress(id, 'install', text),
            runner: this.terminalRunner(id),
            ...(windows && { windows: windows.installer }),
        });
        if (this.stopped) throw new Error('The installation was interrupted');
        this.registry.refresh();
        const after = (await this.registry.list()).find(info => info.id === id);
        if (!run.ok) throw new Error(run.message);
        if (windows && after?.overrides?.path) throw new Error('The selected client changed during installation');
        if (!after?.path || (windows && !after.version))
            throw new Error(
                `The installer finished, but ${provider.spec.programs[0]} was not found${run.message ? `: ${run.message}` : ''}`
            );
        this.jobs.set(id, {
            state: 'done',
            action: 'install',
            message: after.version ? `Installed ${after.version}` : 'Installed',
        });
        this.ownDone.set(id, this.now());
        this.onModelsStale?.(id);
        this.announce();
    }

    /** Only commands explicitly documented by the vendor are offered. */
    private globalPackage(provider: Provider | undefined): string | undefined {
        if (!this.operationRunner || !['darwin', 'linux'].includes(this.platform)) return undefined;
        const packages: Record<string, string> = {
            // https://developers.openai.com/cookbook/examples/codex/using_goals_in_codex
            codex: '@openai/codex',
            // https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli
            copilot: '@github/copilot',
            // https://github.com/MoonshotAI/kimi-code/blob/main/docs/en/guides/getting-started.md
            kimi: '@moonshot-ai/kimi-code',
            // https://opencode.ai/docs/
            opencode: '@opencode/cli',
            // https://github.com/earendil-works/pi/blob/stable/packages/coding-agent/README.md
            pi: '@earendil-works/pi-coding-agent',
        };
        const name = provider && packages[provider.spec.id];
        return name && provider?.managedNpm?.package === name ? name : undefined;
    }

    private async runGlobalInstall(id: string, provider: Provider): Promise<void> {
        this.registry.refresh();
        const before = (await this.registry.list()).find(info => info.id === id);
        if (!before || before.path || before.overrides?.path) throw new Error('The client is already installed');
        const path = await this.registry.systemPath();
        const system = await this.registry.systemNode();
        if (!system.node || !system.npm)
            throw new Error('Install Node.js and npm in the selected environment, then try again');
        const minimum = provider.managedNpm?.minNode;
        const choice = chooseNode(system, undefined, minimum, true);
        if (choice.source === 'none') throw new Error(nodeNeededMessage(choice, minimum));
        const npm = system.npm;
        const env = buildAgentEnv({ daemonEnv: process.env, path, scrub: [SECRET_NAMES] });
        const runner = this.terminalRunner(id)!;
        const args = [
            'install',
            '-g',
            ...(provider.spec.id === 'pi' ? ['--ignore-scripts'] : []),
            this.globalPackage(provider)!,
        ];
        const result = await runner(npm, args, {
            cwd: neutralDir(this.dataDir),
            env,
            timeoutMs: 5 * 60_000,
            signal: this.stopper.signal,
            onStdout: text => this.progress(id, 'install', text),
        });
        if (this.stopped) throw new Error('The installation was interrupted');
        if (result.error === 'stopped') throw new Error('The installation was interrupted');
        if (result.error) throw new Error(`npm could not start: ${result.error}`);
        if (result.timedOut) throw new Error('The installation timed out');
        if (result.code !== 0)
            throw new Error(
                `Installation failed: ${outputTail(result.stdout) || result.error || 'Check npm and its permissions, then try again'}`
            );
        this.registry.refresh();
        const after = (await this.registry.list()).find(info => info.id === id);
        if (after?.overrides?.path) throw new Error('The selected client changed during installation');
        if (!after?.path || after.path === managedProgram(this.dataDir, id, provider.managedNpm!.binary))
            throw new Error(
                `The installer finished, but ${provider.spec.programs[0]} was not found; check that the npm global binary directory is on PATH`
            );
        this.jobs.set(id, {
            state: 'done',
            action: 'install',
            message: after.version ? `Installed ${after.version}` : 'Installed',
        });
        this.ownDone.set(id, this.now());
        this.onModelsStale?.(id);
        this.announce();
    }

    /** Starts no shell, bounds execution and kills the process group if stopped or timed out. */
    private runProcess(
        command: string,
        args: string[],
        cwd: string,
        env: Record<string, string>,
        timeout: number,
        onOutput?: (text: string) => void
    ): Promise<{ code: number | null; output: string }> {
        if (this.stopped) return Promise.reject(new Error('Installation interrupted'));
        return new Promise((resolve, reject) => {
            const child = spawn(command, args, {
                cwd,
                env,
                stdio: ['ignore', 'pipe', 'pipe'],
                detached: true,
                windowsHide: true,
            });
            let output = '';
            let aborted = false;
            let pipesOpen = false;
            const signal = AbortSignal.any([this.stopper.signal, AbortSignal.timeout(timeout)]);
            const cancel = () => {
                aborted = true;
                if (child.pid) killTree(child.pid, 'SIGKILL');
            };
            signal.addEventListener('abort', cancel, { once: true });
            if (signal.aborted) cancel();
            const collect = (data: Buffer) => {
                const text = data.toString();
                onOutput?.(text);
                if (output.length < 4096) output += text.slice(0, 4096 - output.length);
            };
            child.stdout?.on('data', collect);
            child.stderr?.on('data', collect);
            child.once('error', error => {
                signal.removeEventListener('abort', cancel);
                reject(error);
            });
            // The parent can exit while a descendant still holds its pipes or writes to the install.
            // Stop its group before accepting the result, including after a successful exit.
            child.once('exit', () => {
                if (child.pid && process.platform !== 'win32') killTree(child.pid, 'SIGKILL');
                // A process outside the group can still hold a pipe. Preserve normal buffered output,
                // but do not let an inherited descriptor keep the job running indefinitely.
                const drain = setTimeout(() => {
                    pipesOpen = true;
                    child.stdout?.destroy();
                    child.stderr?.destroy();
                }, 1000);
                drain.unref();
                child.once('close', () => clearTimeout(drain));
            });
            child.once('close', code => {
                signal.removeEventListener('abort', cancel);
                if (aborted) reject(new Error(this.stopped ? 'Installation interrupted' : 'Installation timed out'));
                else if (pipesOpen) reject(new Error('Installation interrupted'));
                else resolve({ code, output });
            });
        });
    }
}
