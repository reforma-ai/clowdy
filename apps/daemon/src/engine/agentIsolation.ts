import { createHash } from 'node:crypto';
import {
    closeSync,
    constants,
    existsSync,
    fstatSync,
    lstatSync,
    openSync,
    readlinkSync,
    realpathSync,
    unlinkSync,
    writeSync,
} from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { CLI_ENTRY } from '../cli/shim';
import { unavailable } from '../errors';
import { runProgram } from '../process/run';
import { IsolatedAdapters } from './agentIsolationAdapters';
import { AGENT_ISOLATION_ENTRY, openAgentRelay, RELAY_PATH } from './agentIsolationNetwork';

import type { AgentIsolationPolicy, AgentIsolationSupport } from '@clowdy/protocol';
import type { Shim } from '../cli/shim';
import type { Config } from '../config';
import type { AgentProcess, ProcessSpec, spawnInOwnGroup } from './process';

const BWRAP_PATH = '/usr/bin/bwrap';
const RUNTIME_PATH = '/run/clowdy-bun';
const LAUNCH_PATH = '/run/clowdy-launch';
const RUNTIME_ENV = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
const BASE_ARGS = [
    '--unshare-all',
    '--unshare-user',
    '--unshare-pid',
    '--new-session',
    '--die-with-parent',
    '--cap-drop',
    'ALL',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
];
const SYSTEM_PATHS = [
    '/usr',
    '/bin',
    '/sbin',
    '/lib',
    '/lib64',
    '/etc/hosts',
    '/etc/resolv.conf',
    '/etc/nsswitch.conf',
    '/etc/passwd',
    '/etc/group',
    '/etc/ssl',
    '/etc/ca-certificates',
    '/etc/pki',
    '/etc/ld.so.cache',
];

export interface AgentIsolationScope {
    projectId: string;
    actorKey: string;
    paths: string[];
}

interface IsolationLaunch {
    agentId: string;
    program: string;
    adapterPackage?: string;
    explicitEnvironment: Record<string, string>;
    scope?: () => AgentIsolationScope;
    bridgePort?: number;
    readPaths: string[];
    shim?: Shim;
    signal: AbortSignal;
}

function contains(directory: string, path: string): boolean {
    const child = relative(directory, path);
    return child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith('../'));
}

function systemMounts(): string[] {
    return SYSTEM_PATHS.flatMap(path => {
        if (!existsSync(path)) return [];
        return lstatSync(path).isSymbolicLink() && realpathSync(path).startsWith('/usr/')
            ? ['--symlink', readlinkSync(path), path]
            : ['--ro-bind', realpathSync(path), path];
    });
}

/** The daemon owns startup settings and control sockets. Paths that would expose those resources are never workspace grants. */
function bindPath(path: string, reserved: string[], protectedFiles: string[], writable: boolean): string {
    let source: string;
    try {
        source = realpathSync(path);
    } catch {
        throw unavailable(`The isolation path is unavailable: ${path}`);
    }
    if (source !== resolve(path)) throw unavailable(`Use the physical path for the isolation grant: ${path}`);
    const temporaryRoot = realpathSync(tmpdir());
    if (contains(source, temporaryRoot) || relative(temporaryRoot, source).startsWith('clowdy-relay-')) {
        throw unavailable(`The isolation grant overlaps a private temporary directory: ${path}`);
    }
    if (reserved.some(item => contains(item, source) || contains(source, item))) {
        throw unavailable(`The isolation grant overlaps the daemon or a system path: ${path}`);
    }
    if (writable && protectedFiles.some(item => contains(source, item))) {
        throw unavailable(`The isolation grant would allow changes to a launcher: ${path}`);
    }
    return source;
}

/** Launch arguments refer to open file descriptors so a path cannot be swapped between validation and mounting. */
function openMount(path: string): number {
    let fd: number;
    try {
        fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
        throw unavailable(`The isolation path could not be opened: ${path}`);
    }
    try {
        const stat = fstatSync(fd);
        if ((!stat.isDirectory() && !stat.isFile()) || readlinkSync(`/proc/self/fd/${fd}`) !== path) {
            throw unavailable(`The isolation mount is not a regular file or directory: ${path}`);
        }
        return fd;
    } catch (error) {
        closeSync(fd);
        throw error;
    }
}

function scopeArgs(paths: Map<string, boolean>, fds: number[]): string[] {
    return [...paths]
        .sort(([first], [second]) => first.split('/').length - second.split('/').length || first.localeCompare(second))
        .flatMap(([path, writable]) => {
            fds.push(openMount(path));
            return [writable ? '--bind-fd' : '--ro-bind-fd', String(fds.length + 2), path];
        });
}

function toolRuntimePaths(path: string): string[] {
    const physical = realpathSync(path);
    const modules = physical.lastIndexOf('/node_modules/');
    return [...new Set([path, physical, ...(modules === -1 ? [] : [physical.slice(0, modules + 13)])])];
}

/** The outer process always has its own clean environment. Only the program that is already mounted inside reads agent.json. */
export class AgentIsolationRunner {
    private checked?: { at: number; result: Promise<AgentIsolationSupport> };
    private readonly adapters: IsolatedAdapters;

    constructor(
        private config: Pick<Config, 'dataDir' | 'configDir' | 'systemSkillsDir'>,
        private policy: () => AgentIsolationPolicy
    ) {
        this.adapters = new IsolatedAdapters(join(config.dataDir, 'agent-isolation', 'adapters'));
    }

    support(): Promise<AgentIsolationSupport> {
        if (!this.checked || Date.now() - this.checked.at > 30_000) {
            this.checked = { at: Date.now(), result: this.probe() };
        }
        return this.checked.result;
    }

    private async probe(): Promise<AgentIsolationSupport> {
        if (process.platform !== 'linux')
            return { available: false, reason: 'Agent isolation requires Linux', reasonCode: 'linux-required' };
        if (!existsSync(BWRAP_PATH))
            return { available: false, reason: 'Install Bubblewrap on this device', reasonCode: 'bubblewrap-missing' };

        const help = await runProgram(BWRAP_PATH, ['--help'], { env: RUNTIME_ENV, cwd: '/', timeoutMs: 2_000 });
        if (help.code !== 0 || !help.stdout.includes('--ro-bind-fd')) {
            return {
                available: false,
                reason: 'Install Bubblewrap with file descriptor mount support',
                reasonCode: 'bubblewrap-version',
            };
        }

        const run = await runProgram(
            BWRAP_PATH,
            [...BASE_ARGS, ...systemMounts(), '--chdir', '/', '--', '/usr/bin/true'],
            { env: RUNTIME_ENV, cwd: '/', timeoutMs: 3_000 }
        );
        return run.code === 0
            ? { available: true }
            : {
                  available: false,
                  reason: 'This device could not start the Bubblewrap sandbox',
                  reasonCode: 'bubblewrap-unavailable',
              };
    }

    async launch(
        spec: ProcessSpec,
        details: IsolationLaunch,
        spawn: typeof spawnInOwnGroup
    ): Promise<{ process: AgentProcess; includes?: (path: string) => boolean } | undefined> {
        const policy = this.policy();
        if (!policy.enabled) return { process: await spawn(spec) };

        const support = await this.support();
        if (!support.available) throw unavailable(support.reason);
        const scope = details.scope?.();
        if (!scope) throw unavailable('Could not determine the Space for this isolated agent');
        if (details.signal.aborted) return;

        const home = homedir();
        const root = join(this.config.dataDir, 'agent-isolation');
        const homeId = createHash('sha256')
            .update(JSON.stringify([scope.projectId, scope.actorKey, details.agentId]))
            .digest('hex');
        const isolatedHome = join(root, 'homes', homeId);
        await mkdir(isolatedHome, { recursive: true, mode: 0o700 });
        const launchDir = await mkdtemp(join(root, 'launch-'));
        let relay: Awaited<ReturnType<typeof openAgentRelay>> | undefined;
        const files: number[] = [];
        const close = async () => {
            try {
                await relay?.close();
            } finally {
                await rm(launchDir, { recursive: true, force: true });
            }
        };

        try {
            const reserved = [
                '/proc',
                '/dev',
                '/sys',
                '/run',
                ...SYSTEM_PATHS,
                this.config.dataDir,
                this.config.configDir,
            ];
            const protectedRoots = [
                ...new Set(reserved.filter((path): path is string => !!path).map(path => resolve(path))),
            ];
            for (const path of [...protectedRoots]) {
                if (existsSync(path)) protectedRoots.push(realpathSync(path));
            }
            const protectedFiles = [
                process.execPath,
                spec.command,
                details.program,
                CLI_ENTRY,
                details.shim?.command,
            ].flatMap(path => (path && isAbsolute(path) ? [resolve(path), realpathSync(path)] : []));
            const paths = new Map<string, boolean>();
            for (const path of scope.paths) {
                paths.set(bindPath(path, protectedRoots, protectedFiles, true), true);
            }
            const cwd = bindPath(spec.cwd, protectedRoots, protectedFiles, true);
            if (![...paths.keys()].some(root => contains(root, cwd))) {
                throw unavailable('The agent working directory is outside its Space');
            }
            for (const grant of policy.paths) {
                const write = grant.access === 'write';
                paths.set(bindPath(grant.path, protectedRoots, protectedFiles, write), write);
            }

            const runtime = new Set([
                process.execPath,
                ...toolRuntimePaths(spec.command),
                ...toolRuntimePaths(details.program),
            ]);
            if (details.shim) {
                runtime.add(details.shim.dir);
                runtime.add(CLI_ENTRY);
            }
            for (const file of details.readPaths) runtime.add(file);
            if (this.config.systemSkillsDir) runtime.add(this.config.systemSkillsDir);

            const adapter = details.adapterPackage
                ? await this.adapters.prepare(details.adapterPackage, spec.command)
                : undefined;
            if (adapter) runtime.add(adapter.directory);
            const args = adapter
                ? ['--no-env-file', `--config=${LAUNCH_PATH}/empty.toml`, adapter.entry, ...spec.args.slice(3)]
                : spec.args;

            const env = {
                ...RUNTIME_ENV,
                ...details.explicitEnvironment,
                ...Object.fromEntries(
                    ['CLOWDY_CLI', 'CLOWDY_CLI_AUTH', 'CLOWDY_CLI_URL', 'CLOWDY_GIT_CARRY_GITHUB']
                        .filter(key => spec.env[key] !== undefined)
                        .map(key => [key, spec.env[key]])
                ),
                HOME: home,
                PATH: [
                    details.shim?.dir,
                    dirname(details.program),
                    dirname(spec.command),
                    details.explicitEnvironment.PATH ?? RUNTIME_ENV.PATH,
                ]
                    .filter(Boolean)
                    .join(delimiter),
                TMPDIR: '/tmp',
            };
            const relayPorts =
                policy.network === 'device'
                    ? []
                    : [
                          ...new Set([
                              ...(details.bridgePort ? [details.bridgePort] : []),
                              ...(policy.network === 'local-models' ? policy.modelPorts : []),
                          ]),
                      ];
            if (relayPorts.length) relay = await openAgentRelay(relayPorts);

            await writeFile(join(launchDir, 'empty.toml'), '', { mode: 0o600 });
            await writeFile(join(launchDir, 'start.js'), AGENT_ISOLATION_ENTRY, { mode: 0o600 });
            const launchData = join(launchDir, 'agent.json');
            const dataFd = openSync(launchData, 'wx+', 0o600);
            files.push(dataFd);
            unlinkSync(launchData);
            // A positional write leaves the inherited offset at zero. No named host file holds credentials.
            writeSync(dataFd, JSON.stringify({ command: spec.command, cwd, env, args, relayPorts }), 0, 'utf8');
            await writeFile(launchData, '', { mode: 0o600 });
            if (details.signal.aborted) {
                await close();
                return;
            }

            const runtimeMounts = [...runtime]
                .filter(path => isAbsolute(path) && existsSync(path))
                .sort((first, second) => first.split('/').length - second.split('/').length)
                .flatMap(path => ['--ro-bind', realpathSync(path), path]);
            const child = await spawn({
                command: BWRAP_PATH,
                args: [
                    ...BASE_ARGS,
                    ...(policy.network === 'device' ? ['--share-net'] : []),
                    ...systemMounts(),
                    '--bind',
                    isolatedHome,
                    home,
                    ...scopeArgs(paths, files),
                    ...runtimeMounts,
                    '--ro-bind',
                    process.execPath,
                    RUNTIME_PATH,
                    '--ro-bind',
                    launchDir,
                    LAUNCH_PATH,
                    '--ro-bind-data',
                    '3',
                    `${LAUNCH_PATH}/agent.json`,
                    ...(relay ? ['--ro-bind', relay.directory, RELAY_PATH] : []),
                    '--chdir',
                    cwd,
                    '--',
                    RUNTIME_PATH,
                    '--no-env-file',
                    `--config=${LAUNCH_PATH}/empty.toml`,
                    `${LAUNCH_PATH}/start.js`,
                ],
                cwd: '/',
                env: RUNTIME_ENV,
                mountFds: files,
            });
            void child.exited.then(close).catch(() => undefined);
            return {
                process: child,
                includes: path => [...paths.keys(), ...runtime].some(grant => contains(grant, path)),
            };
        } catch (error) {
            await close();
            throw error;
        } finally {
            for (const fd of files) closeSync(fd);
        }
    }
}
