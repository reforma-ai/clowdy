import { tmpdir } from 'node:os';
import { GITLAB_COM, gitLabHostOf } from '@clowdy/protocol';

import { parseVersion } from '../engine/acp/discovery';
import { conflict, errorMessage, invalid } from '../errors';
import { installPlan } from '../github/installers';
import { runProgram } from '../process/run';
import { LoginSessions, SignInError } from '../providers/login';
import { outputLog, outputTail, SECRET_NAMES } from '../providers/updater';

import type {
    AgentMaintenance,
    GitHubSignIn,
    GitLabHost,
    GitLabSetup,
    GitLabTool,
    TerminalInfo,
} from '@clowdy/protocol';
import type { InstallPlan } from '../github/installers';
import type { OperationRunner } from '../providers/maintenance';
import type { Glab } from './glab';
import type { GitLabHosts } from './hosts';

type Env = Record<string, string | undefined>;

const NAME = 'GitLab CLI';
const GUIDE = 'https://gitlab.com/gitlab-org/cli#installation';
/** The `LoginSessions` id of the one device sign-in, which is GitLab.com's. */
const DEVICE_ID = 'glab';
const KEEP_DONE_MS = 10 * 60_000;
const INSTALL_TIMEOUT_MS = 20 * 60_000;
/** A terminal sign-in waits on the user typing a token or approving in a browser. */
const TERMINAL_SIGN_IN_TIMEOUT_MS = 15 * 60_000;
const PROBE_TIMEOUT_MS = 10_000;
const CONFIG_TIMEOUT_MS = 15_000;
const PROGRESS_EVERY_MS = 1000;

export interface GitLabSetupOptions {
    glab: Glab;
    hosts: GitLabHosts;
    /** Runs a program in a terminal the user watches: installs, and the sign-in of a self-managed host. Without it neither runs from here. */
    operationRunner?: OperationRunner;
    /** Tells the clients that the setup changed. */
    announce: () => void;
    /** The account reads of publishing, forgotten after a sign-in. */
    forgetAccount?: () => void;
    /** Forget branch answers when host classification or credentials change. */
    forgetPullRequests?: () => void;
    /** The environment and the `PATH` the installers and `git` are looked for on: the daemon's own. */
    env?: () => Env;
    platform?: NodeJS.Platform;
    root?: boolean;
    now?: () => number;
    loginTimeoutMs?: number;
}

/** An install or a terminal sign-in as the service holds it. */
interface Job {
    state: AgentMaintenance['state'];
    message?: string;
    terminal?: TerminalInfo;
    output: string;
    announcedAt: number;
    doneAt?: number;
}

/**
 * What Settings > Source control > GitLab shows and does on the machine the daemon runs on: whether `glab` is there and how it could be installed, the GitLab hosts with who `glab`
 * is signed in as on each, the install in a terminal the user watches, the sign-in (a device code for GitLab.com, `glab auth login` in a terminal for a self-managed host), and
 * adding or removing a self-managed host. Every login stays `glab`'s: no token is read, kept or asked for here.
 */
export class GitLabSetupService {
    readonly #glab: Glab;
    readonly #hosts: GitLabHosts;
    readonly #operationRunner: OperationRunner | undefined;
    readonly #announce: () => void;
    readonly #forgetAccount: () => void;
    readonly #forgetPullRequests: () => void;
    readonly #env: () => Env;
    readonly #platform: NodeJS.Platform;
    readonly #root: boolean;
    readonly #now: () => number;
    readonly #logins: LoginSessions;
    /** The host the device sign-in signs in to. */
    #deviceHost = GITLAB_COM;
    #install?: Job;
    #terminal?: { host: string; job: Job };
    readonly #stopper = new AbortController();

    constructor(options: GitLabSetupOptions) {
        this.#glab = options.glab;
        this.#hosts = options.hosts;
        this.#operationRunner = options.operationRunner;
        this.#announce = options.announce;
        this.#forgetAccount = options.forgetAccount ?? (() => {});
        this.#forgetPullRequests = options.forgetPullRequests ?? (() => {});
        this.#env = options.env ?? (() => process.env);
        this.#platform = options.platform ?? process.platform;
        this.#root = options.root ?? (typeof process.getuid === 'function' && process.getuid() === 0);
        this.#now = options.now ?? Date.now;
        this.#logins = new LoginSessions({
            registry: {
                nameOf: () => NAME,
                probeTarget: async () => {
                    const program = await this.#glab.find();

                    return program === undefined ? undefined : { program, env: this.#glab.env() };
                },
            },
            // The device flow needs no browser on this machine: `glab` prints a one-time code and the page to enter it on, and waits for the answer.
            providers: new Map([
                [DEVICE_ID, { login: { args: ['auth', 'login', '--hostname', GITLAB_COM, '--device'] } }],
            ]),
            announce: () => this.#announce(),
            onSignedIn: () => void this.#signedIn(this.#deviceHost),
            now: this.#now,
            cwd: tmpdir(),
            timeoutMs: options.loginTimeoutMs,
        });
    }

    stop(): void {
        this.#stopper.abort();
        this.#logins.stop();
    }

    /** `GET /v1/gitlab`. */
    async read(): Promise<GitLabSetup> {
        const [, glab] = await Promise.all([this.#hosts.refresh(), this.#tool()]);
        const hosts = await Promise.all(
            this.#hosts.all().map(async (host): Promise<GitLabHost> => {
                const signIn = glab.installed ? await this.#signInOf(host) : undefined;

                return {
                    host,
                    ...(host === GITLAB_COM && { builtIn: true as const }),
                    ...(signIn && { signIn }),
                    signInMethod: host === GITLAB_COM ? 'device' : 'terminal',
                };
            })
        );
        const session = this.#logins.get(DEVICE_ID);
        const terminal = this.#terminal && this.#visible(this.#terminal.job);

        return {
            glab,
            hosts,
            ...(session && { signInSession: { ...session, host: this.#deviceHost } }),
            ...(terminal && this.#terminal && { terminalSignIn: { host: this.#terminal.host, maintenance: terminal } }),
        };
    }

    /** `POST /v1/gitlab/install`: the machine's installer for `glab` in a terminal; answers at once. */
    async install(): Promise<void> {
        const running = () => this.#install?.state === 'running';

        if (running()) throw conflict(`${NAME} is being installed already`);
        if ((await this.#glab.find()) !== undefined) throw invalid(`${NAME} is installed already`);

        const plan = this.#plan();

        if (!plan || !this.#operationRunner) throw invalid(`Clowdy has no installer for ${NAME} on this machine`);
        // The reads above took time: a second press may have started an install meanwhile.
        if (running()) throw conflict(`${NAME} is being installed already`);

        const job: Job = { state: 'running', output: '', announcedAt: 0 };

        this.#install = job;
        this.#announce();
        void this.#runInstall(plan, job).catch(error => this.#fail(job, errorMessage(error)));
    }

    /** `POST /v1/gitlab/sign-in`: a device sign-in for GitLab.com, `glab auth login` in a terminal for a self-managed host. */
    async signIn(text: string): Promise<void> {
        const host = gitLabHostOf(text);

        if (!host || !this.#hosts.has(host)) throw invalid('Add this GitLab host first');

        const glab = await this.#glab.find();

        if (glab === undefined) throw invalid(`${NAME} is not installed`);

        if (host === GITLAB_COM) {
            try {
                this.#deviceHost = host;
                this.#logins.start(DEVICE_ID);
            } catch (error) {
                if (error instanceof SignInError)
                    throw error.kind === 'conflict' ? conflict(error.message) : invalid(error.message);

                throw error;
            }

            return;
        }

        if (!this.#operationRunner) throw invalid('Clowdy cannot open a terminal on this machine');
        if (this.#terminal?.job.state === 'running') throw conflict('A sign-in to GitLab is already running');

        const job: Job = { state: 'running', output: '', announcedAt: 0 };

        this.#terminal = { host, job };
        this.#announce();
        void this.#runTerminalSignIn(glab, host, job).catch(error => this.#fail(job, errorMessage(error)));
    }

    /** `POST /v1/gitlab/sign-in/cancel`: ends the device sign-in and the terminal sign-in that run. */
    cancelSignIn(): void {
        this.#logins.cancel(DEVICE_ID);
        this.#terminalStopper?.abort();
    }

    /** `POST /v1/gitlab/hosts`. */
    async addHost(text: string): Promise<GitLabSetup> {
        this.#hosts.add(text);
        this.#forgetPullRequests();
        this.#announce();

        return this.read();
    }

    /** `DELETE /v1/gitlab/hosts`. */
    async removeHost(text: string): Promise<GitLabSetup> {
        this.#hosts.remove(text);
        this.#forgetPullRequests();
        this.#forgetAccount();
        this.#announce();

        return this.read();
    }

    #plan(): InstallPlan | undefined {
        if (!this.#operationRunner) return undefined;

        const path = this.#env().PATH ?? '';

        return installPlan('glab', {
            platform: this.#platform,
            root: this.#root,
            which: name => Bun.which(name, { PATH: path }) ?? undefined,
        });
    }

    async #tool(): Promise<GitLabTool> {
        const found = await this.#glab.find();
        const version = found === undefined ? undefined : await this.#versionOf(found);
        const plan = found === undefined ? this.#plan() : undefined;
        const tool: GitLabTool = {
            id: 'glab',
            name: NAME,
            installed: found !== undefined,
            ...(version && { version }),
            ...(plan && { canInstall: true, installCommand: plan.command }),
            installGuide: GUIDE,
        };
        const job = this.#install;

        if (!job) return tool;

        // A failed install stops showing once the tool is there.
        if (job.state === 'failed' && tool.installed) {
            this.#install = undefined;

            return tool;
        }

        const maintenance = this.#visible(job);

        if (!maintenance) this.#install = undefined;

        return maintenance ? { ...tool, maintenance } : tool;
    }

    /** The job as a card shows it, nothing once a finished one has been shown for a while. */
    #visible(job: Job): AgentMaintenance | undefined {
        if (job.state === 'done' && job.doneAt !== undefined && this.#now() - job.doneAt > KEEP_DONE_MS)
            return undefined;

        return {
            state: job.state,
            action: 'install',
            ...(job.message !== undefined && { message: job.message }),
            ...(job.terminal && { terminal: job.terminal }),
            ...(job.output && { log: outputLog(job.output) }),
        } as AgentMaintenance;
    }

    async #versionOf(program: string): Promise<string | undefined> {
        const run = await this.#glab.run(program, ['--version'], PROBE_TIMEOUT_MS);

        return run.code === 0 ? parseVersion(run.stdout) : undefined;
    }

    /** Who `glab` is signed in as on the host. A read that did not answer is `unknown`, with its reason. */
    async #signInOf(host: string): Promise<GitHubSignIn | undefined> {
        const checkedAt = this.#now();

        try {
            const login = await this.#glab.login(host);

            if (!login) return undefined;

            return login.signedIn
                ? { status: 'signed-in', login: login.login, checkedAt }
                : { status: 'signed-out', checkedAt };
        } catch (error) {
            return { status: 'unknown', checkedAt, detail: errorMessage(error) };
        }
    }

    #progress(job: Job, text: string): void {
        if (this.#stopper.signal.aborted) return;

        job.output = `${job.output}${text}`.slice(-4096);

        const message = outputTail(job.output);

        if (job.state !== 'running' || !message || this.#now() - job.announcedAt < PROGRESS_EVERY_MS) return;

        job.announcedAt = this.#now();
        job.message = message;
        this.#announce();
    }

    #fail(job: Job, message: string): void {
        if (this.#stopper.signal.aborted || job.state !== 'running') return;

        job.state = 'failed';
        job.message = message;
        this.#announce();
    }

    /** Runs a command in a terminal the user watches, to its end or the deadline; the exit code, or a failure recorded on the job. */
    async #inTerminal(
        job: Job,
        command: { program: string; args: string[]; env: Record<string, string> },
        signal: AbortSignal,
        words: { tooLong: string; interrupted: string }
    ): Promise<number | undefined> {
        try {
            return await this.#operationRunner!(
                { ...command, cwd: tmpdir(), onOutput: text => this.#progress(job, text) },
                signal,
                terminal => {
                    job.terminal = terminal;
                    this.#announce();
                }
            );
        } catch (error) {
            const interrupted = error instanceof Error && error.message === 'The operation was interrupted';
            const tooLong = interrupted && signal.aborted && !this.#stopper.signal.aborted;

            this.#fail(job, tooLong ? words.tooLong : interrupted ? words.interrupted : errorMessage(error));

            return undefined;
        }
    }

    async #runInstall(plan: InstallPlan, job: Job): Promise<void> {
        const signal = AbortSignal.any([this.#stopper.signal, AbortSignal.timeout(INSTALL_TIMEOUT_MS)]);
        const env = Object.fromEntries(Object.entries(this.#glab.env()).filter(([name]) => !SECRET_NAMES.test(name)));
        const code = await this.#inTerminal(job, { program: plan.program, args: plan.args, env }, signal, {
            tooLong: 'The installation took too long',
            interrupted: 'The installation was interrupted',
        });

        if (code === undefined) return;
        if (code !== 0) return this.#fail(job, outputTail(job.output) || `The installer ended with exit code ${code}`);

        this.#glab.forget();

        const after = await this.#glab.find();

        if (this.#stopper.signal.aborted || this.#install !== job) return;
        if (after === undefined) return this.#fail(job, `The installer finished, but ${NAME} was not found`);

        const version = await this.#versionOf(after);

        job.state = 'done';
        job.message = version ? `Installed ${version}` : 'Installed';
        job.doneAt = this.#now();
        this.#announce();
    }

    #terminalStopper?: AbortController;

    /** `glab auth login --hostname <host>` in a terminal: the user answers its questions (a token, or a browser where the instance offers it). */
    async #runTerminalSignIn(glab: string, host: string, job: Job): Promise<void> {
        const stopper = new AbortController();

        this.#terminalStopper = stopper;

        const signal = AbortSignal.any([
            this.#stopper.signal,
            stopper.signal,
            AbortSignal.timeout(TERMINAL_SIGN_IN_TIMEOUT_MS),
        ]);
        // The user answers glab's questions here, so it may ask them.
        const { GLAB_NO_PROMPT: _prompt, ...env } = this.#glab.env();
        const code = await this.#inTerminal(
            job,
            { program: glab, args: ['auth', 'login', '--hostname', host], env },
            signal,
            { tooLong: 'The sign-in took too long', interrupted: 'The sign-in was cancelled' }
        );

        if (code === undefined) return;
        if (code !== 0)
            return this.#fail(job, outputTail(job.output) || `${NAME} ended the sign-in with exit code ${code}`);

        await this.#signedIn(host);

        if (this.#stopper.signal.aborted || this.#terminal?.job !== job) return;

        const login = await this.#glab.login(host).catch(() => undefined);

        if (!login?.signedIn) return this.#fail(job, `${NAME} finished, but it is not signed in to ${host}`);

        job.state = 'done';
        job.message = `Signed in as @${login.login}`;
        job.doneAt = this.#now();
        this.#announce();
    }

    /** A sign-in ended well: what was believed is forgotten, git is told to ask `glab` for the host's password where nobody else answers, and the clients read again. */
    async #signedIn(host: string): Promise<void> {
        this.#glab.forget(host);
        this.#forgetAccount();
        this.#forgetPullRequests();

        try {
            await this.#credentialHelper(host);
        } catch {
            // The sign-in is done whatever came of this: a push over https is what would ask again.
        }

        this.#announce();
    }

    /**
     * A sign-in without `glab`'s own questions does not set up git's credentials for https, so a push over https would stop at `terminal prompts disabled`. As `glab auth login`
     * does when asked, the host's helper is set to `glab auth git-credential`, but only where the user uses https with `glab` and nobody configured a helper for the host.
     */
    async #credentialHelper(host: string): Promise<void> {
        const glab = await this.#glab.find();
        const git = Bun.which('git', { PATH: this.#env().PATH ?? '' });

        if (glab === undefined || !git) return;

        const protocol = await this.#glab.run(
            glab,
            ['config', 'get', 'git_protocol', '--host', host],
            CONFIG_TIMEOUT_MS
        );

        if (protocol.code !== 0 || protocol.stdout.trim() !== 'https') return;

        const key = `credential.https://${host}.helper`;
        const run = (args: string[]) =>
            runProgram(git, args, {
                env: this.#glab.env(),
                cwd: tmpdir(),
                timeoutMs: CONFIG_TIMEOUT_MS,
                signal: this.#stopper.signal,
            });
        const helper = await run(['config', '--get-all', key]);

        if (helper.code === 0 && helper.stdout.trim() !== '') return;

        // The empty entry first, as `glab` writes it, so a helper of the system is not asked before `glab`.
        await run(['config', '--global', '--add', key, '']);
        await run(['config', '--global', '--add', key, `!${/\s/.test(glab) ? `"${glab}"` : glab} auth git-credential`]);
    }
}
