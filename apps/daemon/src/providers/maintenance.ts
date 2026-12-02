import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseVersion } from '../engine/acp/discovery';
import { killTree } from '../process/kill';

import type { AgentInfo, AgentMaintenance } from '@clowdy/protocol';
import type { AgentRegistry } from '../engine/acp/registry';
import type { Provider } from './types';

/** Compare only stable versions; unknown channels must never be silently replaced. */
function stableParts(value: string | undefined): number[] | undefined {
    if (!value || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) return undefined;
    const parts = value.split('.').map(Number);
    return parts.every(Number.isSafeInteger) ? parts : undefined;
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

export class Maintenance {
    private jobs = new Map<string, AgentMaintenance>();
    private stopper = new AbortController();
    private stopped = false;
    constructor(
        private registry: AgentRegistry,
        private providers: ReadonlyMap<string, Provider>,
        private dataDir: string | undefined,
        private announce: () => void
    ) {}

    decorate(info: AgentInfo): AgentInfo {
        const provider = this.providers.get(info.id);
        const spec = provider?.managedNpm;
        const supported =
            !!this.dataDir &&
            !!spec &&
            (process.platform === 'darwin' || process.platform === 'linux') &&
            ['x64', 'arm64'].includes(process.arch);
        const installUnavailable = supported ? spec.unavailable?.('install') : undefined;
        const updateUnavailable = supported ? spec.unavailable?.('update') : undefined;
        const owned =
            supported &&
            !!info.path &&
            !info.overrides?.path &&
            info.path === managedProgram(this.dataDir, info.id, spec.binary);
        return {
            ...info,
            ...(supported &&
                !installUnavailable &&
                !info.path &&
                !info.overrides?.path && {
                    canInstall: true,
                    ...(spec.installLabel && { installLabel: spec.installLabel }),
                }),
            ...(!info.path && installUnavailable && { maintenanceUnavailable: installUnavailable }),
            ...(owned && updateUnavailable && { maintenanceUnavailable: updateUnavailable }),
            ...(owned &&
                !updateUnavailable &&
                (!spec.initialVersion || info.version?.split('.')[0] === spec.initialVersion.split('.')[0]) && {
                    canUpdate: true,
                }),
            ...(this.jobs.get(info.id) && { maintenance: this.jobs.get(info.id) }),
        };
    }

    start(id: string, action: 'install' | 'update'): void {
        const provider = this.providers.get(id);
        if (
            !provider?.managedNpm ||
            !provider.latestRelease ||
            !this.dataDir ||
            !['darwin', 'linux'].includes(process.platform) ||
            !['x64', 'arm64'].includes(process.arch)
        )
            throw new Error('Automatic installation is not supported in this environment');
        if (this.jobs.get(id)?.state === 'running') throw new Error('An installation is already running');
        this.jobs.set(id, { state: 'running', action });
        this.announce();
        void this.run(id, action, provider).catch(error => {
            if (this.stopped) return;
            this.jobs.set(id, {
                state: 'failed',
                action,
                message: error instanceof Error ? error.message : String(error),
            });
            this.announce();
        });
    }

    stop(): void {
        this.stopped = true;
        this.stopper.abort();
    }

    private async run(id: string, action: 'install' | 'update', provider: Provider): Promise<void> {
        const spec = provider.managedNpm!;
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
        const path = await this.registry.path();
        if (this.stopped) throw new Error('Installation interrupted');
        const npm = Bun.which('npm', { PATH: path });
        if (!npm) throw new Error('Install Node.js and npm in the selected environment, then try again');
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
            const installed = await this.runProcess(
                npm,
                [
                    'install',
                    '--prefix',
                    dir,
                    '--no-audit',
                    '--no-fund',
                    '--ignore-scripts',
                    `${spec.package}@${version}`,
                ],
                dir,
                env,
                5 * 60_000
            );
            if (installed.code !== 0)
                throw new Error('Installation failed. Check network access and npm, then try again');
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
            this.jobs.set(id, { state: 'done', action });
            this.announce();
        } catch (error) {
            rmSync(dir, { recursive: true, force: true });
            throw error;
        }
    }
    /** Starts no shell, bounds execution and kills the process group if stopped or timed out. */
    private runProcess(
        command: string,
        args: string[],
        cwd: string,
        env: Record<string, string>,
        timeout: number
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
            const signal = AbortSignal.any([this.stopper.signal, AbortSignal.timeout(timeout)]);
            const cancel = () => {
                aborted = true;
                if (child.pid) killTree(child.pid, 'SIGKILL');
            };
            signal.addEventListener('abort', cancel, { once: true });
            if (signal.aborted) cancel();
            const collect = (data: Buffer) => {
                if (output.length < 4096) output += data.toString().slice(0, 4096 - output.length);
            };
            child.stdout?.on('data', collect);
            child.stderr?.on('data', collect);
            child.once('error', error => {
                signal.removeEventListener('abort', cancel);
                reject(error);
            });
            child.once('close', code => {
                signal.removeEventListener('abort', cancel);
                if (aborted) reject(new Error(this.stopped ? 'Installation interrupted' : 'Installation timed out'));
                else resolve({ code, output });
            });
        });
    }
}
