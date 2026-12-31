import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve, win32 } from 'node:path';

import { conflict, errorMessage, invalid } from '../errors';
import { inheritedEnv } from '../process/env';
import { runProgram } from '../process/run';
import { outputLog, outputTail, SECRET_NAMES } from '../providers/updater';
import { type FetchLike, installArchiveTool } from './archive';
import {
    MANAGED_TOOL_BY_ID,
    MANAGED_TOOLS,
    type ManagedToolId,
    parseToolVersion,
    SOURCE_CONTROL_PROGRAMS,
    TOOL_NOTE_MESSAGES,
    type ToolCatalogEntry,
} from './catalog';
import { readIgnoredTools, writeIgnoredTool } from './ignored';
import { detectMachine, type LibcInfo, type ToolMachine } from './machine';
import {
    ensureShellProfilePath,
    ensureToolsWorkDir,
    formatManualPathLine,
    recordClowdyInstalledDirs,
    shellProfileTarget,
    withToolPaths,
} from './paths';
import { type ToolInstallPlan, toolInstallPlan } from './plans';
import { findAndroidSdk, flutterSdkOf } from './sdks';

import type { Database } from 'bun:sqlite';
import type {
    AgentMaintenance,
    DeviceTool,
    DeviceToolId,
    DeviceTools,
    GitHubSetup,
    GitLabSetup,
    MessageDescriptor,
    TerminalInfo,
} from '@clowdy/protocol';
import type { RunResult } from '../process/run';
import type { OperationRunner } from '../providers/maintenance';

type Env = Record<string, string | undefined>;

const KEEP_DONE_MS = 10 * 60_000;
const INSTALL_TIMEOUT_MS = 20 * 60_000;
const PROBE_TIMEOUT_MS = 10_000;
const PROGRESS_EVERY_MS = 1000;
/** Short TTL for idle reads so Check again still picks up tools installed outside Clowdy. */
const PROBE_CACHE_TTL_MS = 3000;

interface ProbedManaged {
    installed: boolean;
    version?: string;
    plan?: ToolInstallPlan;
    /** Explanation when an existing incomplete tool or version manager shim blocks offering an install. */
    blocked?: Blocked;
}

interface Blocked {
    note: string;
    message: MessageDescriptor;
}

interface Probe {
    installed: boolean;
    version?: string;
    blocked?: Blocked;
    /** What a program that is there said when it did not run. */
    failure?: string;
}

const XCODE_APP = '/Applications/Xcode.app';
const XCODE_NOT_SELECTED: Blocked = {
    note: `Xcode is installed, but the command line uses other tools. Run sudo xcode-select -s ${XCODE_APP} in a terminal.`,
    message: { key: 'daemon_tool_xcode_not_selected', values: { path: XCODE_APP } },
};

interface Job {
    state: AgentMaintenance['state'];
    message?: string;
    terminal?: TerminalInfo;
    output: string;
    announcedAt: number;
    doneAt?: number;
}

export interface ToolsServiceOptions {
    db: Database;
    /** Delegated source control services so `git`, `gh` and `glab` share one install job everywhere. */
    github: {
        read(): Promise<GitHubSetup>;
        install(tool: 'git' | 'gh'): Promise<void>;
    };
    gitlab: {
        read(): Promise<GitLabSetup>;
        install(): Promise<void>;
    };
    operationRunner?: OperationRunner;
    announce: () => void;
    /** Called after an install finishes so agent discovery refreshes its cached PATH. */
    onInstalled?: () => void;
    /** Returns the user's own search PATH (login shell + daemon + user tool dirs, excluding private Node). */
    searchPath?: () => Promise<string>;
    /** Reads the user's login shell PATH to decide whether a shell profile PATH block is needed. */
    loginPath?: () => Promise<string | undefined>;
    env?: () => Env;
    platform?: NodeJS.Platform;
    arch?: string;
    home?: string;
    root?: boolean;
    libcInfo?: LibcInfo;
    fetcher?: FetchLike;
    now?: () => number;
}

function isFile(path: string): boolean {
    try {
        return existsSync(path) && statSync(path).isFile();
    } catch {
        return false;
    }
}

function windowsCandidates(dir: string, name: string): string[] {
    if (/\.(exe|cmd|bat|com)$/i.test(name)) return [win32.join(dir, name)];
    return [
        win32.join(dir, `${name}.exe`),
        win32.join(dir, `${name}.cmd`),
        win32.join(dir, `${name}.bat`),
        win32.join(dir, name),
    ];
}

/** What a program that would not start says of it: its first lines, before a stack trace. */
function whyNotRunning(output: string): string | undefined {
    const lines = output
        .split('\n')
        .map(line => line.trim())
        .filter(line => line && !/^at\s/.test(line));
    return lines.slice(0, 2).join(' ').slice(0, 300) || undefined;
}

/** Lists every executable matching `name` across `searchPath`, in PATH order without duplicates. */
function findAllOnPath(name: string, searchPath: string, platform: NodeJS.Platform): string[] {
    const sepChar = platform === 'win32' ? win32.delimiter : delimiter;
    const found: string[] = [];
    const seen = new Set<string>();

    const primary = Bun.which(name, { PATH: searchPath });
    if (primary) {
        seen.add(primary);
        found.push(primary);
    }

    for (const dir of searchPath.split(sepChar).filter(Boolean)) {
        const candidates = platform === 'win32' ? windowsCandidates(dir, name) : [join(dir, name)];
        for (const candidate of candidates) {
            if (seen.has(candidate) || !isFile(candidate)) continue;
            seen.add(candidate);
            found.push(candidate);
        }
    }

    return found;
}

const SHIM_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
    { name: 'asdf', pattern: /[/\\]\.asdf[/\\]shims[/\\]/i },
    { name: 'mise', pattern: /[/\\](?:\.local[/\\]share[/\\]mise|\.mise)[/\\]shims[/\\]/i },
    { name: 'pyenv', pattern: /[/\\]\.pyenv[/\\]shims[/\\]/i },
    { name: 'nodenv', pattern: /[/\\]\.nodenv[/\\]shims[/\\]/i },
    { name: 'Volta', pattern: /[/\\]\.volta[/\\]bin[/\\]/i },
    { name: 'rtx', pattern: /[/\\]\.rtx[/\\]shims[/\\]/i },
    { name: 'goenv', pattern: /[/\\]\.goenv[/\\]shims[/\\]/i },
    { name: 'jenv', pattern: /[/\\]\.jenv[/\\]shims[/\\]/i },
    { name: 'rbenv', pattern: /[/\\]\.rbenv[/\\]shims[/\\]/i },
    { name: 'phpenv', pattern: /[/\\]\.phpenv[/\\]shims[/\\]/i },
];

/** The variable that moves a manager's folder, and where its shims are in it. */
const SHIM_HOMES: ReadonlyArray<{ name: string; variable: string; dir: string }> = [
    { name: 'asdf', variable: 'ASDF_DATA_DIR', dir: 'shims' },
    { name: 'mise', variable: 'MISE_DATA_DIR', dir: 'shims' },
    { name: 'pyenv', variable: 'PYENV_ROOT', dir: 'shims' },
    { name: 'nodenv', variable: 'NODENV_ROOT', dir: 'shims' },
    { name: 'Volta', variable: 'VOLTA_HOME', dir: 'bin' },
    { name: 'goenv', variable: 'GOENV_ROOT', dir: 'shims' },
    { name: 'jenv', variable: 'JENV_ROOT', dir: 'shims' },
    { name: 'rbenv', variable: 'RBENV_ROOT', dir: 'shims' },
    { name: 'phpenv', variable: 'PHPENV_ROOT', dir: 'shims' },
];

/** Identifies a version manager shim (asdf, mise, pyenv, nodenv, Volta, Corepack) from its path, link target or output. */
function detectVersionManagerShim(
    candidate: string,
    toolId: ManagedToolId,
    output: string,
    env: Env
): string | undefined {
    const pathsToCheck = [candidate];
    try {
        if (lstatSync(candidate).isSymbolicLink()) {
            pathsToCheck.push(resolve(dirname(candidate), readlinkSync(candidate)));
            pathsToCheck.push(realpathSync(candidate));
        }
    } catch {
        // Ignore broken symlink metadata.
    }

    for (const path of pathsToCheck) {
        for (const { name, pattern } of SHIM_PATTERNS) {
            if (pattern.test(path)) return name;
        }
        for (const { name, variable, dir } of SHIM_HOMES) {
            const base = env[variable];
            if (base && dirname(path) === resolve(base, dir)) return name;
        }
        if (toolId === 'pnpm' && /[/\\]corepack[/\\]/i.test(path)) return 'Corepack';
    }

    if (toolId === 'pnpm') {
        if (/corepack/i.test(output)) return 'Corepack';
        try {
            const head = readFileSync(candidate, 'utf8').slice(0, 512);
            if (/corepack/i.test(head)) return 'Corepack';
        } catch {
            // Binary or unreadable file.
        }
    }

    return undefined;
}

/**
 * Discovers developer tools on the machine the daemon runs on, persists per-device ignored choices,
 * installs missing tools for the user's account, and refreshes daemon search paths without a restart.
 */
export class ToolsService {
    readonly #db: Database;
    readonly #github: ToolsServiceOptions['github'];
    readonly #gitlab: ToolsServiceOptions['gitlab'];
    readonly #operationRunner: OperationRunner | undefined;
    readonly #announce: () => void;
    readonly #onInstalled: () => void;
    readonly #searchPath: (() => Promise<string>) | undefined;
    readonly #loginPath: (() => Promise<string | undefined>) | undefined;
    readonly #env: () => Env;
    readonly #platform: NodeJS.Platform;
    readonly #arch: string;
    readonly #home: string | undefined;
    readonly #root: boolean;
    readonly #libcInfo: LibcInfo | undefined;
    readonly #fetcher: FetchLike;
    readonly #now: () => number;
    /** The tools this system can have. */
    readonly #entries: readonly ToolCatalogEntry[];
    readonly #jobs = new Map<ManagedToolId, Job>();
    readonly #stopper = new AbortController();
    #probeCache?: { at: number; results: Map<ManagedToolId, ProbedManaged> };
    #probeInflight?: Promise<Map<ManagedToolId, ProbedManaged>>;
    #probeGeneration = 0;
    #wasSourceControlRunning = false;

    constructor(options: ToolsServiceOptions) {
        this.#db = options.db;
        this.#github = options.github;
        this.#gitlab = options.gitlab;
        this.#operationRunner = options.operationRunner;
        this.#announce = options.announce;
        this.#onInstalled = options.onInstalled ?? (() => {});
        this.#searchPath = options.searchPath;
        this.#loginPath = options.loginPath;
        this.#env = options.env ?? (() => process.env);
        this.#platform = options.platform ?? process.platform;
        this.#arch = options.arch ?? process.arch;
        this.#entries = MANAGED_TOOLS.filter(entry => entry.platforms?.includes(this.#platform) ?? true);
        this.#home = options.home;
        this.#root = options.root ?? (typeof process.getuid === 'function' && process.getuid() === 0);
        this.#libcInfo = options.libcInfo;
        this.#fetcher = options.fetcher ?? ((input, init) => fetch(input, init));
        this.#now = options.now ?? Date.now;
    }

    stop(): void {
        this.#stopper.abort();
    }

    /** `GET /v1/tools`: full catalog in canonical order, with installed status, versions, install plans and ignored flags. */
    async read(): Promise<DeviceTools> {
        const ignored = readIgnoredTools(this.#db);
        const [github, gitlab] = await Promise.all([this.#github.read(), this.#gitlab.read()]);

        const sourceControlRunning =
            github.git.maintenance?.state === 'running' ||
            github.gh.maintenance?.state === 'running' ||
            gitlab.glab.maintenance?.state === 'running';

        if (!sourceControlRunning && this.#wasSourceControlRunning) {
            this.#wasSourceControlRunning = false;
            this.#invalidateProbes();
        } else if (sourceControlRunning) {
            this.#wasSourceControlRunning = true;
        }

        const managedRunning = [...this.#jobs.values()].some(job => job.state === 'running');
        const probed = await this.#managedProbes(managedRunning || sourceControlRunning);

        const managed: DeviceTool[] = this.#entries.map(entry => {
            const state = probed.get(entry.id) ?? { installed: false };
            const note =
                state.blocked?.note ?? state.plan?.note ?? (state.installed || state.plan ? undefined : entry.note);
            const noteMessage = state.blocked?.message ?? (note ? TOOL_NOTE_MESSAGES[note] : undefined);
            const base: DeviceTool = {
                id: entry.id,
                name: entry.name,
                programs: [...entry.programs],
                ...(entry.required && { required: true }),
                installed: state.installed,
                ...(state.version && { version: state.version }),
                ...(ignored.has(entry.id) && { ignored: true }),
                ...(state.plan && {
                    canInstall: true,
                    ...(state.plan.kind !== 'archive' && { installCommand: state.plan.command }),
                }),
                installGuide: entry.installGuide,
                ...(note && { note }),
                ...(noteMessage && { noteMessage }),
                ...(state.plan && entry.licenseUrl && { licenseUrl: entry.licenseUrl }),
            };
            return this.#decorate(base, entry.id);
        });

        const sourceControl: DeviceTool[] = [
            this.#fromSourceControl('git', github.git, ignored),
            this.#fromSourceControl('gh', github.gh, ignored),
            this.#fromSourceControl('glab', gitlab.glab, ignored),
        ];

        return { tools: [...managed, ...sourceControl] };
    }

    /** `POST /v1/tools/install`: starts installing `tool` for the user's account and answers at once. A tool with terms is refused until the person accepted them. */
    async install(tool: DeviceToolId, licenseAccepted = false): Promise<void> {
        if (tool === 'git' || tool === 'gh') {
            await this.#github.install(tool);
            this.#wasSourceControlRunning = true;
            return;
        }
        if (tool === 'glab') {
            await this.#gitlab.install();
            this.#wasSourceControlRunning = true;
            return;
        }

        const entry = MANAGED_TOOL_BY_ID.get(tool);
        if (!entry || !this.#entries.includes(entry)) throw invalid(`Unknown tool: ${tool}`);
        // An app from before the question sends none, and the installer would accept the terms by itself.
        if (entry.licenseUrl && !licenseAccepted) {
            throw invalid(`Update Clowdy to accept the license of ${entry.name} before it is installed`, undefined, {
                key: 'daemon_tool_license',
                values: { name: entry.name },
            });
        }

        const previous = this.#jobs.get(tool);
        if (previous?.state === 'running') throw conflict(`${entry.name} is being installed already`);

        const searchPath = await this.#effectivePath();
        const cltInstalled = this.#platform === 'darwin' ? await this.#macosCltInstalled(searchPath) : true;
        const machine = this.#machine(searchPath, cltInstalled);
        const currentState = await this.#probeProgram(entry, searchPath, cltInstalled);
        if (currentState.installed) throw invalid(`${entry.name} is installed already`);
        if (currentState.blocked) throw invalid(currentState.blocked.note, undefined, currentState.blocked.message);

        const plan = this.#runnablePlan(tool, machine);
        if (!plan) throw invalid(`Clowdy has no installer for ${entry.name} on this machine`);

        const currentJob = this.#jobs.get(tool);
        if (currentJob && currentJob !== previous) throw conflict(`${entry.name} installation status has changed`);

        if (
            (tool === 'python' && this.#jobs.get('uv')?.state === 'running') ||
            (tool === 'uv' && this.#jobs.get('python')?.state === 'running')
        ) {
            throw conflict('A Python or uv installation is already running');
        }

        const job: Job = { state: 'running', output: '', announcedAt: 0 };
        this.#jobs.set(tool, job);
        this.#announce();
        void this.#runJob(entry, plan, job).catch(error => this.#fail(tool, job, errorMessage(error)));
    }

    /** `POST /v1/tools/ignore`: stores whether `tool` is ignored on this device and announces `tools.changed`. */
    setIgnored(tool: DeviceToolId, ignored: boolean): void {
        writeIgnoredTool(this.#db, tool, ignored);
        this.#announce();
    }

    #homeDir(): string {
        const env = this.#env();
        return this.#home ?? (this.#platform === 'win32' ? env.USERPROFILE : env.HOME) ?? homedir();
    }

    /**
     * Where probes run. Programs such as `rustc` read settings from their folder and every folder above it, and on Unix nobody else can put such a file into `/`,
     * unlike `/tmp` or the parent of a home folder a group shares.
     */
    #probeCwd(): string {
        if (this.#platform !== 'win32') return '/';

        const home = this.#homeDir();
        return existsSync(home) ? home : process.cwd();
    }

    async #effectivePath(): Promise<string> {
        const baseEnv = inheritedEnv(this.#env());
        const basePath = this.#searchPath ? await this.#searchPath() : baseEnv.PATH;
        const withTools = withToolPaths(
            { ...baseEnv, ...(basePath !== undefined && { PATH: basePath }) },
            { platform: this.#platform, home: this.#homeDir() }
        );
        return withTools.PATH ?? '';
    }

    #machine(searchPath: string, cltInstalled: boolean): ToolMachine {
        const machine = detectMachine({
            platform: this.#platform,
            arch: this.#arch,
            home: this.#homeDir(),
            root: this.#root,
            path: searchPath,
            env: this.#env(),
            libcInfo: this.#libcInfo,
        });
        if (cltInstalled) return machine;

        // Without the command line tools `/usr/bin/git` is a stub that opens the system's install window.
        const which = (name: string) => {
            const path = machine.which(name);
            return path === '/usr/bin/git' ? undefined : path;
        };
        return { ...machine, which };
    }

    #runnablePlan(tool: ManagedToolId, machine: ToolMachine): ToolInstallPlan | undefined {
        const plan = toolInstallPlan(tool, machine);
        if (!plan) return undefined;
        if (plan.kind !== 'archive' && !this.#operationRunner) return undefined;
        return plan;
    }

    #exec(
        program: string,
        args: readonly string[],
        searchPath: string,
        timeoutMs = PROBE_TIMEOUT_MS
    ): Promise<RunResult> {
        const env = withToolPaths(
            { ...inheritedEnv(this.#env()), PATH: searchPath },
            { platform: this.#platform, home: this.#homeDir() }
        );
        return runProgram(program, [...args], {
            env,
            cwd: this.#probeCwd(),
            timeoutMs,
            signal: this.#stopper.signal,
        });
    }

    /** Checks `xcode-select -p` on macOS so probing `/usr/bin/python3` never opens an Xcode install dialog. */
    async #macosCltInstalled(searchPath: string): Promise<boolean> {
        const xcode = Bun.which('xcode-select', { PATH: searchPath }) ?? '/usr/bin/xcode-select';
        if (!isFile(xcode)) return false;
        return (await this.#exec(xcode, ['-p'], searchPath)).code === 0;
    }

    async #probeProgram(entry: ToolCatalogEntry, searchPath: string, cltInstalled: boolean): Promise<Probe> {
        if (entry.id === 'android') return this.#probeAndroid(searchPath);

        const primaryName = entry.programs[0]!;
        const candidates = findAllOnPath(primaryName, searchPath, this.#platform);

        let workingPath: string | undefined;
        let version: string | undefined;
        let shimBlock: Blocked | undefined;
        let failure: string | undefined;

        for (const candidate of candidates) {
            if (this.#platform === 'darwin' && candidate === '/usr/bin/python3' && !cltInstalled) continue;
            // The same stub: without any developer tools it opens the install dialog.
            if (entry.id === 'xcode' && !cltInstalled) continue;

            const flutter = entry.id === 'flutter' ? flutterSdkOf(candidate) : undefined;
            if (flutter) return { installed: true, ...(flutter.version && { version: flutter.version }) };

            const run = await this.#exec(candidate, entry.versionArgs, searchPath);
            if (run.code === 0) {
                workingPath = candidate;
                version = parseToolVersion(run.stdout || run.stderr);
                break;
            }
            failure ??= whyNotRunning(run.stderr || run.stdout);

            if (entry.id === 'xcode' && existsSync(XCODE_APP)) return { installed: false, blocked: XCODE_NOT_SELECTED };

            // macOS ships a /usr/bin/java stub that exits non-zero when no JDK is installed; keep looking and allow install.
            if (this.#platform === 'darwin' && candidate === '/usr/bin/java') continue;

            if (!shimBlock) {
                const manager = detectVersionManagerShim(
                    candidate,
                    entry.id,
                    `${run.stdout}\n${run.stderr}`,
                    this.#env()
                );
                if (manager) {
                    shimBlock = {
                        note: `${entry.name} is managed by ${manager} (${candidate}). Install or select a version there instead.`,
                        message: {
                            key: 'daemon_tool_managed_by',
                            values: { name: entry.name, manager, path: candidate },
                        },
                    };
                }
            }
        }

        if (!workingPath) {
            return {
                installed: false,
                ...(shimBlock && { blocked: shimBlock }),
                ...(failure && { failure }),
            };
        }

        if (entry.requiredPrograms && entry.requiredPrograms.length > 1) {
            for (const req of entry.requiredPrograms) {
                if (req === primaryName) continue;
                const reqPath = Bun.which(req, { PATH: searchPath });
                if (!reqPath) {
                    return {
                        installed: false,
                        blocked: {
                            note: `${entry.name} is already installed at ${workingPath}, but ${req} is missing`,
                            message: {
                                key: 'daemon_tool_incomplete',
                                values: { name: entry.name, path: workingPath, program: req },
                            },
                        },
                    };
                }
            }
        }

        return { installed: true, ...(version && { version }) };
    }

    #probeAndroid(searchPath: string): Probe {
        const sdk = findAndroidSdk({
            home: this.#homeDir(),
            platform: this.#platform,
            env: this.#env(),
            programs: {
                adb: findAllOnPath('adb', searchPath, this.#platform),
                sdkmanager: findAllOnPath('sdkmanager', searchPath, this.#platform),
            },
        });
        return sdk ? { installed: true, ...(sdk.version && { version: sdk.version }) } : { installed: false };
    }

    #invalidateProbes(): void {
        this.#probeCache = undefined;
        this.#probeInflight = undefined;
        this.#probeGeneration++;
    }

    async #managedProbes(installRunning: boolean): Promise<Map<ManagedToolId, ProbedManaged>> {
        if (this.#probeCache && (installRunning || this.#now() - this.#probeCache.at < PROBE_CACHE_TTL_MS)) {
            return this.#probeCache.results;
        }

        if (this.#probeInflight) return this.#probeInflight;

        const generation = this.#probeGeneration;
        const flight = (async () => {
            const searchPath = await this.#effectivePath();
            const cltInstalled = this.#platform === 'darwin' ? await this.#macosCltInstalled(searchPath) : true;
            const machine = this.#machine(searchPath, cltInstalled);
            const entries = await Promise.all(
                this.#entries.map(async entry => {
                    const probed = await this.#probeProgram(entry, searchPath, cltInstalled);
                    const plan = probed.installed || probed.blocked ? undefined : this.#runnablePlan(entry.id, machine);
                    return [
                        entry.id,
                        {
                            installed: probed.installed,
                            ...(probed.version && { version: probed.version }),
                            ...(probed.blocked && { blocked: probed.blocked }),
                            ...(plan && { plan }),
                        } satisfies ProbedManaged,
                    ] as const;
                })
            );
            const results = new Map<ManagedToolId, ProbedManaged>(entries);
            if (this.#probeGeneration === generation) {
                this.#probeCache = { at: this.#now(), results };
            }
            return results;
        })().finally(() => {
            if (this.#probeInflight === flight) this.#probeInflight = undefined;
        });

        this.#probeInflight = flight;
        return flight;
    }

    #fromSourceControl(
        id: 'git' | 'gh' | 'glab',
        tool: GitHubSetup['git'] | GitHubSetup['gh'] | GitLabSetup['glab'],
        ignored: ReadonlySet<DeviceToolId>
    ): DeviceTool {
        return {
            id,
            name: tool.name,
            programs: [...SOURCE_CONTROL_PROGRAMS[id]],
            installed: tool.installed,
            ...(tool.version && { version: tool.version }),
            ...(ignored.has(id) && { ignored: true }),
            ...(tool.canInstall && { canInstall: true, installCommand: tool.installCommand }),
            installGuide: tool.installGuide,
            ...(tool.maintenance && { maintenance: tool.maintenance }),
        };
    }

    #decorate(tool: DeviceTool, id: ManagedToolId): DeviceTool {
        const job = this.#jobs.get(id);
        if (!job) return tool;

        if (job.state === 'done' && job.doneAt !== undefined && this.#now() - job.doneAt > KEEP_DONE_MS) {
            this.#jobs.delete(id);
            return tool;
        }
        if (job.state === 'failed' && tool.installed) {
            this.#jobs.delete(id);
            return tool;
        }

        const maintenance = {
            state: job.state,
            action: 'install',
            ...(job.message !== undefined && { message: job.message }),
            ...(job.terminal && { terminal: job.terminal }),
            ...(job.output && { log: outputLog(job.output) }),
        } as AgentMaintenance;

        return { ...tool, maintenance };
    }

    #appendOutput(job: Job, text: string, forceMessage?: string): void {
        if (this.#stopper.signal.aborted) return;

        job.output = `${job.output}${text}`.slice(-8192);
        const message = forceMessage ?? outputTail(job.output);
        if (job.state !== 'running' || !message) return;

        if (!forceMessage && this.#now() - job.announcedAt < PROGRESS_EVERY_MS) return;

        job.announcedAt = this.#now();
        job.message = message;
        this.#announce();
    }

    #fail(tool: ManagedToolId, job: Job, message: string): void {
        if (this.#stopper.signal.aborted || this.#jobs.get(tool) !== job) return;
        this.#invalidateProbes();
        job.state = 'failed';
        job.message = message;
        this.#announce();
    }

    async #runTerminalCommand(
        job: Job,
        command: { program: string; args: string[]; extraEnv?: Record<string, string> },
        searchPath: string
    ): Promise<void> {
        this.#stopper.signal.throwIfAborted();
        const signal = AbortSignal.any([this.#stopper.signal, AbortSignal.timeout(INSTALL_TIMEOUT_MS)]);
        const home = this.#homeDir();
        const workDir = ensureToolsWorkDir(home);
        const baseEnv = withToolPaths(
            {
                ...inheritedEnv(this.#env()),
                ...(this.#home && this.#platform !== 'win32' && { HOME: this.#home }),
                PATH: searchPath,
            },
            { platform: this.#platform, home }
        );
        const env = Object.fromEntries(
            Object.entries({ ...baseEnv, ...command.extraEnv }).filter(([name]) => !SECRET_NAMES.test(name))
        );

        let code: number;
        try {
            code = await this.#operationRunner!(
                {
                    program: command.program,
                    args: command.args,
                    cwd: workDir,
                    env,
                    onOutput: text => this.#appendOutput(job, text),
                },
                signal,
                terminal => {
                    job.terminal = terminal;
                    this.#announce();
                }
            );
        } catch (error) {
            const interrupted = error instanceof Error && error.message === 'The operation was interrupted';
            const tooLong = interrupted && signal.aborted && !this.#stopper.signal.aborted;
            throw new Error(
                tooLong
                    ? 'The installation took too long'
                    : interrupted
                      ? 'The installation was interrupted'
                      : errorMessage(error)
            );
        }

        if (code !== 0) {
            throw new Error(outputTail(job.output) || `The installer ended with exit code ${code}`);
        }
    }

    async #updateShellProfile(profileDirs: readonly string[] | undefined, job: Job): Promise<string | undefined> {
        if (!profileDirs || profileDirs.length === 0 || this.#platform === 'win32') return undefined;
        const env = this.#env();
        const home = this.#homeDir();
        const existingShellPath = this.#loginPath ? await this.#loginPath().catch(() => undefined) : env.PATH;
        try {
            ensureShellProfilePath({
                home,
                platform: this.#platform,
                shell: env.SHELL,
                zdotdir: env.ZDOTDIR,
                neededDirs: profileDirs,
                existingShellPath,
            });
            return undefined;
        } catch (error) {
            const target = shellProfileTarget(home, this.#platform, env.SHELL, { zdotdir: env.ZDOTDIR });
            const manualLine = formatManualPathLine(profileDirs, home, target.kind);
            const warning = `Couldn't update ${target.file} (${errorMessage(error)}). Add this line to your shell profile: ${manualLine}`;
            this.#appendOutput(job, `${warning}\n`);
            return warning;
        }
    }

    /** Only macOS has stubs that hide an installed tool (`/usr/bin/java`, `/usr/bin/python3`). Elsewhere the system's own programs stay first. */
    #recordInstalledDirs(tool: ManagedToolId, profileDirs: readonly string[] | undefined): void {
        if (this.#platform !== 'darwin' || (tool !== 'java' && tool !== 'python')) return;
        if (!profileDirs || profileDirs.length === 0) return;
        try {
            recordClowdyInstalledDirs(this.#homeDir(), profileDirs);
        } catch {
            // Best-effort: tool is installed and usable via appended PATH even if metadata write fails.
        }
    }

    async #runJob(entry: ToolCatalogEntry, plan: ToolInstallPlan, job: Job): Promise<void> {
        const searchPath = await this.#effectivePath();
        const machine = this.#machine(searchPath, true);
        let profileWarning: string | undefined;

        if (plan.kind === 'archive') {
            const signal = AbortSignal.any([this.#stopper.signal, AbortSignal.timeout(INSTALL_TIMEOUT_MS)]);
            await installArchiveTool({
                tool: plan.tool,
                machine,
                fetcher: this.#fetcher,
                signal,
                path: searchPath,
                onProgress: message => this.#appendOutput(job, `${message}\n`, message),
            });
            this.#recordInstalledDirs(entry.id, plan.profileDirs);
            profileWarning = await this.#updateShellProfile(plan.profileDirs, job);
        } else if (plan.kind === 'uv-python') {
            let currentPath = searchPath;
            let uvBin = Bun.which('uv', { PATH: currentPath });

            if (!uvBin) {
                const uvPlan = this.#runnablePlan('uv', machine);
                if (!uvPlan || (uvPlan.kind !== 'script' && uvPlan.kind !== 'command')) {
                    throw new Error('Clowdy cannot install uv on this machine to set up Python');
                }
                this.#appendOutput(job, 'Installing uv\n', 'Installing uv');
                await this.#runTerminalCommand(
                    job,
                    {
                        program: uvPlan.program,
                        args: uvPlan.args,
                        ...(uvPlan.kind === 'script' && uvPlan.extraEnv && { extraEnv: uvPlan.extraEnv }),
                    },
                    currentPath
                );
                profileWarning = await this.#updateShellProfile(uvPlan.profileDirs, job);
                this.#onInstalled();
                currentPath = await this.#effectivePath();
                uvBin = Bun.which('uv', { PATH: currentPath });
                if (!uvBin) throw new Error('The uv installer finished, but uv was not found');
            }

            this.#appendOutput(job, 'Installing Python\n', 'Installing Python');
            await this.#runTerminalCommand(
                job,
                // Without this uv follows a `.python-version` or `uv.toml` of any folder above, an old pin of the home folder included.
                { program: uvBin, args: ['python', 'install', '--default'], extraEnv: { UV_NO_CONFIG: '1' } },
                currentPath
            );
            this.#recordInstalledDirs(entry.id, plan.profileDirs);
            profileWarning = (await this.#updateShellProfile(plan.profileDirs, job)) ?? profileWarning;
        } else {
            await this.#runTerminalCommand(
                job,
                {
                    program: plan.program,
                    args: plan.args,
                    ...(plan.kind === 'script' && plan.extraEnv && { extraEnv: plan.extraEnv }),
                },
                searchPath
            );
            this.#recordInstalledDirs(entry.id, plan.profileDirs);
            profileWarning = await this.#updateShellProfile(plan.profileDirs, job);
        }

        this.#stopper.signal.throwIfAborted();
        this.#onInstalled();
        this.#invalidateProbes();

        const afterPath = await this.#effectivePath();
        const cltInstalled = this.#platform === 'darwin' ? await this.#macosCltInstalled(afterPath) : true;
        const after = await this.#probeProgram(entry, afterPath, cltInstalled);
        if (!after.installed) {
            throw new Error(
                after.failure
                    ? `${entry.name} was installed, but it does not run: ${after.failure}`
                    : `The installer finished, but ${entry.name} was not found`
            );
        }

        const baseMessage = after.version ? `Installed ${after.version}` : 'Installed';
        job.state = 'done';
        job.message = profileWarning ? `${baseMessage}. ${profileWarning}` : baseMessage;
        job.doneAt = this.#now();
        this.#announce();
    }
}
