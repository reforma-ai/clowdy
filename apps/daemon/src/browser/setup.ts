import { constants } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute } from 'node:path';

import { errorMessage, unavailable } from '../errors';
import { inheritedEnv } from '../process/env';
import { runProgram } from '../process/run';
import { outputLog, SECRET_NAMES } from '../providers/updater';
import { browserInstallScript } from './install';

import type { AgentMaintenance, HostedBrowserSetup } from '@clowdy/protocol';

type Env = Record<string, string | undefined>;

export interface HostedBrowserSetupOptions {
    env?: () => Env;
    platform?: NodeJS.Platform;
    fallbackPaths?: readonly string[];
    root?: boolean;
    distroFile?: string;
    installTimeoutMs?: number;
    operationRunner?: import('../providers/maintenance').OperationRunner;
}

const NAMES = ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser', 'chromium-headless-shell'];
const FALLBACKS = [
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/opt/google/chrome/chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium-headless-shell',
    '/usr/lib/chromium/chromium',
    '/usr/lib/chromium/chromium-headless-shell',
    '/snap/bin/chromium',
];

export class HostedBrowserSetupService {
    #maintenance?: AgentMaintenance;
    #starting?: Promise<HostedBrowserSetup>;
    #job?: Promise<void>;
    readonly #stopper = new AbortController();
    constructor(private readonly options: HostedBrowserSetupOptions = {}) {}

    install(): Promise<HostedBrowserSetup> {
        return (this.#starting ??= this.#start().finally(() => {
            this.#starting = undefined;
        }));
    }

    async #start(): Promise<HostedBrowserSetup> {
        if (this.#stopper.signal.aborted) throw unavailable('Browser installation has stopped');
        const current = await this.read();
        if (current.installed || current.maintenance?.state === 'running') return current;
        const script = await this.#plan();
        if (!current.canInstall || !script) throw unavailable('Browser installation is unavailable on this device');
        this.#stopper.signal.throwIfAborted();
        const job: AgentMaintenance = { state: 'running', action: 'install' };
        this.#maintenance = job;
        this.#job = this.#run(script, job);
        return { ...current, maintenance: { ...job } };
    }

    async stop(): Promise<void> {
        this.#stopper.abort();
        await this.#starting?.catch(() => undefined);
        await this.#job;
    }

    async #run(script: string, job: AgentMaintenance): Promise<void> {
        let output = '';
        const signal = AbortSignal.any([
            this.#stopper.signal,
            AbortSignal.timeout(this.options.installTimeoutMs ?? 20 * 60_000),
        ]);
        try {
            const env = Object.fromEntries(
                Object.entries(inheritedEnv(this.options.env?.() ?? process.env)).filter(
                    ([name]) => !SECRET_NAMES.test(name)
                )
            );
            const code = await this.options.operationRunner!(
                {
                    program: '/bin/sh',
                    args: ['-c', script],
                    cwd: tmpdir(),
                    env,
                    title: 'Install browser',
                    onOutput: text => {
                        output = `${output}${text}`.slice(-4096);
                        job.log = outputLog(output);
                    },
                },
                signal,
                terminal => {
                    job.terminal = terminal;
                }
            );
            signal.throwIfAborted();
            if (code !== 0) throw new Error(`The browser installer ended with exit code ${code}`);
            if (!(await this.executable()))
                throw new Error('The installer finished, but Chrome or Chromium was not found');
            this.#maintenance = { ...job, state: 'done' };
        } catch (error) {
            this.#maintenance = {
                ...job,
                state: 'failed',
                message: signal.aborted
                    ? this.#stopper.signal.aborted
                        ? 'The installation was interrupted'
                        : 'The installation took too long'
                    : errorMessage(error),
            };
        }
    }

    async #plan(): Promise<string | undefined> {
        if ((this.options.platform ?? process.platform) !== 'linux' || !this.options.operationRunner) return undefined;
        const env = this.options.env?.() ?? process.env;
        // A configured override remains authoritative; installing elsewhere cannot repair it.
        if (env.CLOWDY_HOSTED_BROWSER !== undefined) return undefined;
        const apt = Bun.which('apt-get', { PATH: env.PATH ?? '' });
        const root = this.options.root ?? process.getuid?.() === 0;
        const sudo = root ? undefined : (Bun.which('sudo', { PATH: env.PATH ?? '' }) ?? undefined);
        if (!apt || (!root && !sudo) || !['arm64', 'x64'].includes(process.arch)) return undefined;
        const release = await readFile(this.options.distroFile ?? '/etc/os-release', 'utf8').catch(() => '');
        const distro = /^ID=(?:"([^"\n]+)"|([^\s]+))$/m.exec(release);
        const id = distro?.[1] ?? distro?.[2];
        // Invoke bare `sudo` so `operationRunner`'s prepended `<dataDir>/bin/sudo` shim intercepts it via `PATH`.
        return id === 'ubuntu' || id === 'debian'
            ? browserInstallScript(id, apt, sudo ? 'sudo' : undefined)
            : undefined;
    }

    async executable(signal?: AbortSignal): Promise<string | undefined> {
        if (this.#stopper.signal.aborted || (this.options.platform ?? process.platform) !== 'linux') return undefined;
        const env = this.options.env?.() ?? process.env;
        const override = env.CLOWDY_HOSTED_BROWSER;
        const candidates =
            override !== undefined
                ? [override]
                : [
                      ...NAMES.flatMap(name => Bun.which(name, { PATH: env.PATH ?? '' }) ?? []),
                      ...(this.options.fallbackPaths ?? FALLBACKS),
                  ];
        const discoverySignal = signal ? AbortSignal.any([signal, this.#stopper.signal]) : this.#stopper.signal;
        for (const candidate of new Set(candidates)) {
            discoverySignal.throwIfAborted();
            if (!isAbsolute(candidate)) continue;
            try {
                if (!(await stat(candidate)).isFile()) continue;
                await access(candidate, constants.X_OK);
            } catch {
                continue;
            }
            if (override !== undefined) return candidate;
            const result = await runProgram(candidate, ['--version'], {
                cwd: tmpdir(),
                env: { PATH: env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8' },
                timeoutMs: 3000,
                maxChars: 1024,
                signal: discoverySignal,
            });
            if (result.code === 0 && /(?:Chromium|Google Chrome|HeadlessChrome) \d+\./.test(result.stdout))
                return candidate;
        }
        return undefined;
    }

    async read(): Promise<HostedBrowserSetup> {
        const installed = !!(await this.executable());
        return {
            installed,
            canInstall: !this.#stopper.signal.aborted && !installed && !!(await this.#plan()),
            ...(this.#maintenance && { maintenance: { ...this.#maintenance } }),
        };
    }
}
