import { existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseVersion } from '../engine/acp/discovery';
import { conflict, errorMessage, invalid } from '../errors';
import { inheritedEnv, windowsGitDirectories } from '../process/env';
import { runProgram } from '../process/run';
import { LoginSessions, SignInError } from '../providers/login';
import { outputLog, outputTail, SECRET_NAMES } from '../providers/updater';
import { installPlan } from './installers';

import type {
    AgentMaintenance,
    GitHubSetup,
    GitHubSignIn,
    GitHubTool,
    GitHubToolId,
    TerminalInfo,
} from '@clowdy/protocol';
import type { PullRequests } from '../git/nativePullRequest';
import type { GitPublish } from '../git/publish';
import type { RunResult } from '../process/run';
import type { OperationRunner } from '../providers/maintenance';
import type { InstallPlan } from './installers';

/** The only host: GitHub Enterprise is not reached. */
const HOST = 'github.com';

/** The name `LoginSessions` keeps the one sign-in under. */
const SIGN_IN_ID = 'gh';

const NAMES: Record<GitHubToolId, string> = { git: 'Git', gh: 'GitHub CLI' };

/** The tools' own instructions: the way out where the machine has no installer, and after one that failed. */
const GUIDES: Record<GitHubToolId, string> = {
    git: 'https://git-scm.com/downloads',
    gh: 'https://github.com/cli/cli#installation',
};

/** What a finished install says under the row stays this long, then the row is quiet again. */
const KEEP_DONE_MS = 10 * 60_000;
/** An install of a package and what it needs can take a while on a slow line. */
const INSTALL_TIMEOUT_MS = 20 * 60_000;
/** A window of the system that installs the command line tools: how often `git` is asked for, and when the wait is given up. */
const DIALOG_POLL_MS = 4000;
const DIALOG_GIVE_UP_MS = 30 * 60_000;
const PROBE_TIMEOUT_MS = 10_000;
const CONFIG_TIMEOUT_MS = 15_000;
/** How often what a running install printed is announced: a chatty installer does not flood the clients. */
const PROGRESS_EVERY_MS = 1000;

type Env = Record<string, string | undefined>;

export interface GitHubSetupOptions {
    /** The one `gh` of the daemon: where it is, and what it believes of it, which an install and a sign-in make it forget. */
    pullRequests: Pick<PullRequests, 'findGh' | 'forgetGh'>;
    /** The account read the Publish dialog uses, so the person is the one it shows. */
    publish: Pick<GitPublish, 'account' | 'forgetAccount'>;
    /** Runs a program in a terminal the person watches; without it nothing is installed from here. */
    operationRunner?: OperationRunner;
    /** Tells the clients that the setup changed. */
    announce: () => void;
    /** The environment the programs run in, and the `PATH` they are looked for on: the daemon's own. Read at each call. */
    env?: () => Env;
    platform?: NodeJS.Platform;
    /** The daemon runs as root (a package manager needs no `sudo`). */
    root?: boolean;
    /** Where `git` is looked for after the `PATH`: the usual places of the platform. */
    gitFallbackPaths?: readonly string[];
    now?: () => number;
    /** How long a sign-in may take before it is given up. */
    loginTimeoutMs?: number;
    pollMs?: number;
}

/** An install as the service holds it. */
interface Job {
    state: AgentMaintenance['state'];
    message?: string;
    terminal?: TerminalInfo;
    /** The last of what the installer printed. */
    output: string;
    announcedAt: number;
    doneAt?: number;
}

function isFile(path: string): boolean {
    try {
        return existsSync(path) && statSync(path).isFile();
    } catch {
        return false;
    }
}

/** Where `git` is when it is not on the `PATH`: the usual places a package manager puts it. */
function usualGitPaths(platform: NodeJS.Platform, env: Env): string[] {
    if (platform === 'win32') {
        return windowsGitDirectories(env).map(path => join(path, 'git.exe'));
    }

    return ['/opt/homebrew/bin/git', '/usr/local/bin/git'];
}

/**
 * What Settings > Source control > GitHub shows and does, on the machine the daemon runs on: whether `git` and `gh` are there, who `gh` is signed in as (the read the Publish
 * dialog's account makes), an install of either in a terminal the person watches, and the sign-in with `gh auth login --web`. The login stays `gh`'s: no token is read, kept or
 * asked for, and only github.com and the active account are meant. The shapes are the Providers page's (`AgentMaintenance`, `AgentSignInSession`) and so is the sign-in's code, which
 * is `LoginSessions`; what the daemon believed of `gh` (`PullRequests`, the account) is forgotten when an install or a sign-in ends, so the next read finds what is there.
 */
export class GitHubSetupService {
    readonly #pullRequests: GitHubSetupOptions['pullRequests'];
    readonly #publish: GitHubSetupOptions['publish'];
    readonly #operationRunner: OperationRunner | undefined;
    readonly #announce: () => void;
    readonly #env: () => Env;
    readonly #platform: NodeJS.Platform;
    readonly #root: boolean;
    readonly #gitFallbacks: readonly string[];
    readonly #now: () => number;
    readonly #pollMs: number;
    readonly #logins: LoginSessions;
    readonly #jobs = new Map<GitHubToolId, Job>();
    readonly #stopper = new AbortController();

    constructor(options: GitHubSetupOptions) {
        this.#pullRequests = options.pullRequests;
        this.#publish = options.publish;
        this.#operationRunner = options.operationRunner;
        this.#announce = options.announce;
        this.#env = options.env ?? (() => process.env);
        this.#platform = options.platform ?? process.platform;
        this.#root = options.root ?? (typeof process.getuid === 'function' && process.getuid() === 0);
        this.#gitFallbacks = options.gitFallbackPaths ?? usualGitPaths(this.#platform, this.#env());
        this.#now = options.now ?? Date.now;
        this.#pollMs = options.pollMs ?? DIALOG_POLL_MS;
        this.#logins = new LoginSessions({
            // `gh` answers for the two things a sign-in asks of the registry of agents: its name, and the program with its environment.
            registry: {
                nameOf: () => NAMES.gh,
                probeTarget: async () => {
                    const program = await this.#pullRequests.findGh();

                    return program === undefined ? undefined : { program, env: inheritedEnv(this.#env()) };
                },
            },
            // The browser flow: no terminal is there, so `gh` prints its one-time code and the page to enter it on, and waits for the answer.
            providers: new Map([[SIGN_IN_ID, { login: { args: ['auth', 'login', '--web', '--hostname', HOST] } }]]),
            announce: () => this.#announce(),
            onSignedIn: () => void this.#signedIn(),
            now: this.#now,
            cwd: tmpdir(),
            timeoutMs: options.loginTimeoutMs,
        });
    }

    /** Ends the installs and the sign-in that run, and refuses new ones. */
    stop(): void {
        this.#stopper.abort();
        this.#logins.stop();
    }

    /** `GET /v1/github`: the two programs as found now, who `gh` is signed in as, and what the daemon is running. */
    async read(): Promise<GitHubSetup> {
        const [git, gh] = await Promise.all([this.#tool('git'), this.#tool('gh')]);
        const signIn = gh.installed ? await this.#signInOf() : undefined;
        const session = this.#logins.get(SIGN_IN_ID);

        return {
            git: this.#decorate(git),
            gh: this.#decorate(gh),
            ...(!git.installed && git.canInstall && gh.canInstall && { installGitWithGh: true }),
            ...(signIn && { signIn }),
            ...(session && { signInSession: session }),
        };
    }

    /**
     * `POST /v1/github/install`: starts the installer of this machine for `tool` in a terminal and answers at once; the progress is `GitHubTool.maintenance`. The press is the consent.
     * Refused (`invalid`) for a tool that is there or one with no installer here, and (`conflict`) while an install of it runs.
     */
    async install(tool: GitHubToolId): Promise<void> {
        const name = NAMES[tool];
        const previous = this.#jobs.get(tool);

        if (previous?.state === 'running') throw conflict(`${name} is being installed already`);

        if ((await this.#tool(tool)).installed) throw invalid(`${name} is installed already`);

        const plan = this.#plan(tool);
        const gitPlan = tool === 'gh' && !(await this.#findGit()) ? this.#plan('git') : undefined;

        if (!plan || !this.#operationRunner) throw invalid(`Clowdy has no installer for ${name} on this machine`);

        // The reads above took time: another press may have started or even finished an install in the meantime.
        const current = this.#jobs.get(tool);
        if (current && current !== previous) throw conflict(`${name} installation status has changed`);
        if (
            (gitPlan && this.#jobs.get('git')?.state === 'running') ||
            (tool === 'git' && this.#jobs.get('gh')?.state === 'running')
        ) {
            throw conflict('A source control installation is already running');
        }

        const job: Job = { state: 'running', output: '', announcedAt: 0 };

        this.#jobs.set(tool, job);
        this.#announce();
        void this.#run(tool, plan, job, gitPlan).catch(error => this.#fail(tool, job, errorMessage(error)));
    }

    /** `POST /v1/github/sign-in`: starts `gh auth login --web --hostname github.com`; the link and one-time code are `signInSession`. */
    async signIn(): Promise<void> {
        if ((await this.#pullRequests.findGh()) === undefined) throw invalid(`${NAMES.gh} is not installed`);

        try {
            this.#logins.start(SIGN_IN_ID);
        } catch (error) {
            if (error instanceof SignInError) {
                throw error.kind === 'conflict' ? conflict(error.message) : invalid(error.message);
            }

            throw error;
        }
    }

    /** `POST /v1/github/sign-in/cancel`. */
    cancelSignIn(): void {
        this.#logins.cancel(SIGN_IN_ID);
    }

    /** The installer this machine has for `tool`, nothing when it has none (or no terminal to run it in). */
    #plan(tool: GitHubToolId): InstallPlan | undefined {
        if (!this.#operationRunner) return undefined;

        const path = this.#env().PATH ?? '';

        return installPlan(tool, {
            platform: this.#platform,
            root: this.#root,
            which: name => Bun.which(name, { PATH: path }) ?? undefined,
        });
    }

    /** Runs `program` with the environment of the person's programs, to its end or the deadline. */
    #exec(program: string, args: string[], timeoutMs = PROBE_TIMEOUT_MS): Promise<RunResult> {
        return runProgram(program, args, {
            env: inheritedEnv(this.#env()),
            cwd: tmpdir(),
            timeoutMs,
            signal: this.#stopper.signal,
        });
    }

    /** The tool as it is on the machine now: its version and, where it is not, how it could be installed. */
    async #tool(id: GitHubToolId): Promise<GitHubTool> {
        const found = id === 'gh' ? await this.#pullRequests.findGh() : await this.#findGit();
        const version = found === undefined ? undefined : await this.#versionOf(found);
        const plan = found === undefined ? this.#plan(id) : undefined;

        return {
            id,
            name: NAMES[id],
            installed: found !== undefined,
            ...(version && { version }),
            ...(plan && { canInstall: true, installCommand: plan.command }),
            installGuide: GUIDES[id],
        };
    }

    async #versionOf(program: string): Promise<string | undefined> {
        const run = await this.#exec(program, ['--version']);

        return run.code === 0 ? parseVersion(run.stdout) : undefined;
    }

    /** Where `git` that runs is. On macOS `/usr/bin/git` is a stub until the command line tools are there, and running it opens the system's install window: it is not run then. */
    async #findGit(): Promise<string | undefined> {
        const path = this.#env().PATH ?? '';
        const found = Bun.which('git', { PATH: path });

        for (const candidate of [...(found ? [found] : []), ...this.#gitFallbacks]) {
            if (!isFile(candidate)) continue;

            if (this.#platform === 'darwin' && candidate === '/usr/bin/git' && !(await this.#toolsInstalled()))
                continue;

            if ((await this.#exec(candidate, ['--version'])).code === 0) return candidate;
        }

        return undefined;
    }

    /** Whether macOS has its command line tools, by `xcode-select -p`, which opens no window. */
    async #toolsInstalled(): Promise<boolean> {
        const xcode = Bun.which('xcode-select', { PATH: this.#env().PATH ?? '' }) ?? '/usr/bin/xcode-select';

        return (await this.#exec(xcode, ['-p'])).code === 0;
    }

    /** Who `gh` is signed in as, by the read the Publish dialog's account makes. A read that did not answer is `unknown`, with its reason. */
    async #signInOf(): Promise<GitHubSignIn | undefined> {
        const checkedAt = this.#now();

        try {
            const account = await this.#publish.account();

            if (account.state === 'ready') return { status: 'signed-in', login: account.login, checkedAt };

            // The `gh` that was there is gone: the next read says so.
            return account.state === 'not_signed_in' ? { status: 'signed-out', checkedAt } : undefined;
        } catch (error) {
            return { status: 'unknown', checkedAt, detail: errorMessage(error) };
        }
    }

    /** The tool with the install the daemon runs or ran: what it printed last and the terminal it runs in, as a provider's card has them. */
    #decorate(tool: GitHubTool): GitHubTool {
        const job = this.#jobs.get(tool.id);

        if (!job) return tool;

        // A finished install stays under the row for a while, and an install that failed does not once the tool is there.
        if (job.state === 'done' && job.doneAt !== undefined && this.#now() - job.doneAt > KEEP_DONE_MS) {
            this.#jobs.delete(tool.id);

            return tool;
        }

        if (job.state === 'failed' && tool.installed) {
            this.#jobs.delete(tool.id);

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

    /** What the installer printed: kept as its last words, and announced at most once a second. */
    #progress(job: Job, text: string): void {
        if (this.#stopper.signal.aborted) return;

        job.output = `${job.output}${text}`.slice(-4096);

        const message = outputTail(job.output);

        if (job.state !== 'running' || !message || this.#now() - job.announcedAt < PROGRESS_EVERY_MS) return;

        job.announcedAt = this.#now();
        job.message = message;
        this.#announce();
    }

    #fail(tool: GitHubToolId, job: Job, message: string): void {
        if (this.#stopper.signal.aborted || this.#jobs.get(tool) !== job) return;

        job.state = 'failed';
        job.message = message;
        this.#announce();
    }

    async #run(tool: GitHubToolId, plan: InstallPlan, job: Job, gitPlan?: InstallPlan): Promise<void> {
        if (gitPlan && !(await this.#findGit())) {
            job.message = 'Installing Git';
            this.#announce();
            await this.#install('git', gitPlan, job);
            job.output = '';
            job.message = 'Installing GitHub CLI';
            this.#announce();
        }

        const installed = await this.#install(tool, plan, job);
        if (this.#stopper.signal.aborted) return;

        job.state = 'done';
        job.message = installed.version ? `Installed ${installed.version}` : 'Installed';
        job.doneAt = this.#now();
        this.#announce();
    }

    async #install(tool: GitHubToolId, plan: InstallPlan, job: Job): Promise<GitHubTool> {
        this.#stopper.signal.throwIfAborted();
        const signal = AbortSignal.any([this.#stopper.signal, AbortSignal.timeout(INSTALL_TIMEOUT_MS)]);
        const env = Object.fromEntries(
            Object.entries(inheritedEnv(this.#env())).filter(([name]) => !SECRET_NAMES.test(name))
        );
        let code: number;

        try {
            code = await this.#operationRunner!(
                {
                    program: plan.program,
                    args: plan.args,
                    cwd: tmpdir(),
                    env,
                    onOutput: text => this.#progress(job, text),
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

        if (code !== 0) throw new Error(outputTail(job.output) || `The installer ended with exit code ${code}`);

        if (plan.dialog) {
            job.message = 'Finish the installation in the window macOS opened';
            this.#announce();

            await this.#finishWhenThere(tool);
        }

        this.#stopper.signal.throwIfAborted();
        this.#forget();
        const after = await this.#tool(tool);
        if (!after.installed) throw new Error(`The installer finished, but ${NAMES[tool]} was not found`);
        return after;
    }

    /** After a command that only opened the system's installer: waits until the program answers, the person has the window to finish. */
    async #finishWhenThere(tool: GitHubToolId): Promise<void> {
        const giveUpAt = this.#now() + DIALOG_GIVE_UP_MS;

        while (!this.#stopper.signal.aborted && this.#now() < giveUpAt) {
            await new Promise(resolve => setTimeout(resolve, this.#pollMs));

            if ((await this.#findGit()) !== undefined) return;
        }

        throw new Error(`${NAMES[tool]} was not installed: the window of macOS was not finished`);
    }

    /** `gh` signed in: what was believed of it is forgotten, git is told to ask `gh` for the password of github.com where nobody else is, and the clients read again. */
    async #signedIn(): Promise<void> {
        this.#forget();

        try {
            await this.#credentialHelper();
        } catch {
            // The sign-in is done whatever came of this: the person's pushes over https are what would ask again.
        }

        this.#forget();
        this.#announce();
    }

    /**
     * `gh auth login` with no terminal does not set up git's credentials for https, which `gh` does as the default answer of its own prompt. Without them a push over https stops at
     * `terminal prompts disabled` (the daemon's git never asks). So `gh auth setup-git --hostname github.com` runs, as the prompt would have, but only where the person uses https and
     * nobody has configured a helper for github.com (it would replace theirs), so a person who set git up already is left as they have it.
     */
    async #credentialHelper(): Promise<void> {
        const gh = await this.#pullRequests.findGh();
        const git = await this.#findGit();

        if (gh === undefined || git === undefined) return;

        const protocol = await this.#exec(gh, ['config', 'get', 'git_protocol', '--host', HOST], CONFIG_TIMEOUT_MS);

        if (protocol.code === 0 && protocol.stdout.trim() === 'ssh') return;

        const helper = await this.#exec(
            git,
            ['config', '--get-all', `credential.https://${HOST}.helper`],
            CONFIG_TIMEOUT_MS
        );

        if (helper.code === 0 && helper.stdout.trim() !== '') return;

        await this.#exec(gh, ['auth', 'setup-git', '--hostname', HOST], CONFIG_TIMEOUT_MS);
    }

    /** `gh` was installed or signed in: the answers kept for a minute (that it is there, that it is signed in, the account) are no longer true. */
    #forget(): void {
        this.#pullRequests.forgetGh(HOST);
        this.#publish.forgetAccount();
    }
}
