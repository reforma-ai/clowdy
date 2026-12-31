import { join } from 'node:path';

import { wingetInstall } from '../process/winget';
import {
    ADMIN_RIGHTS_NOTE,
    DOCKER_DESKTOP_NOTE,
    MANAGED_TOOL_BY_ID,
    type ManagedToolId,
    OFFICIAL_URLS,
} from './catalog';
import { meetsGlibc, type ToolMachine } from './machine';
import { bunBinDir, cargoBinDir, localBinDir, npmGlobalBinDir, pnpmBinDirs } from './paths';

export type ArchiveToolId = 'node' | 'ripgrep' | 'jq' | 'java' | 'go';

export type ToolInstallPlan =
    | {
          kind: 'archive';
          tool: ArchiveToolId;
          note?: string;
          /** User bin dirs that should be reachable in new shells after install. */
          profileDirs: string[];
      }
    | {
          kind: 'script';
          program: string;
          args: string[];
          command: string;
          extraEnv?: Record<string, string>;
          note?: string;
          profileDirs: string[];
      }
    | {
          kind: 'uv-python';
          command: string;
          note?: string;
          profileDirs: string[];
      }
    | {
          kind: 'command';
          program: string;
          args: string[];
          command: string;
          note?: string;
          profileDirs?: string[];
      };

const LINUX_INSTALL: Record<'apt-get' | 'dnf' | 'pacman' | 'zypper' | 'apk', (packages: readonly string[]) => string> =
    {
        'apt-get': packages => `apt-get install -y ${packages.join(' ')}`,
        dnf: packages => `dnf install -y ${packages.join(' ')}`,
        pacman: packages => `pacman -S --needed --noconfirm ${packages.join(' ')}`,
        zypper: packages => `zypper --non-interactive install ${packages.join(' ')}`,
        apk: packages => `apk add ${packages.join(' ')}`,
    };

function linuxPackagePlan(tool: ManagedToolId, machine: ToolMachine, note?: string): ToolInstallPlan | undefined {
    const entry = MANAGED_TOOL_BY_ID.get(tool);
    const packagesByManager = entry?.linuxPackages;
    if (!packagesByManager) return undefined;

    const manager = (Object.keys(LINUX_INSTALL) as Array<keyof typeof LINUX_INSTALL>).find(
        name => packagesByManager[name] && machine.which(name)
    );
    if (!manager) return undefined;

    const packages = packagesByManager[manager]!;
    const sudo = machine.root ? '' : machine.which('sudo') ? 'sudo ' : undefined;
    if (sudo === undefined) return undefined;

    const install = `${sudo}${LINUX_INSTALL[manager](packages)}`;
    const command = manager === 'apt-get' ? `${sudo}apt-get update && ${install}` : install;
    const shell = machine.which('sh') ?? '/bin/sh';

    return {
        kind: 'command',
        program: shell,
        args: ['-c', command],
        command,
        ...(note && { note }),
        ...(!note && sudo && { note: ADMIN_RIGHTS_NOTE }),
    };
}

function brewPlan(tool: ManagedToolId, machine: ToolMachine, note?: string): ToolInstallPlan | undefined {
    const entry = MANAGED_TOOL_BY_ID.get(tool);
    const brewSpec = entry?.brew;
    if (!brewSpec) return undefined;

    const brew = machine.which('brew');
    if (!brew) return undefined;

    const args = brewSpec.cask ? ['install', '--cask', brewSpec.name] : ['install', brewSpec.name];
    return {
        kind: 'command',
        program: brew,
        args,
        command: `brew ${args.join(' ')}`,
        ...(note && { note }),
    };
}

function fallbackPackagePlan(tool: ManagedToolId, machine: ToolMachine, note?: string): ToolInstallPlan | undefined {
    if (machine.platform === 'darwin') return brewPlan(tool, machine, note);
    if (machine.platform === 'linux') return linuxPackagePlan(tool, machine, note);
    return undefined;
}

const isSupportedUnixArch = (arch: string): arch is 'x64' | 'arm64' => arch === 'x64' || arch === 'arm64';

/**
 * Downloads an official installer script into the private 0700 working directory (`./install.XXXXXX`, never `/tmp`)
 * before executing it, so a `curl` failure keeps curl's own exit code and stderr message instead of being masked
 * by `| sh` exiting 0. Returned verbatim as both `args[1]` and `command` so shown and executed commands always agree.
 */
function checkedScriptShell(curlCommand: string, runWithTmp: string): string {
    return `tmp=$(mktemp ./install.XXXXXX) && trap 'status=$?; rm -f "$tmp"; exit "$status"' EXIT && ${curlCommand} -o "$tmp" && ${runWithTmp}`;
}

/**
 * Chooses how to install `tool` on `machine` based on platform, architecture, libc and available helpers.
 * - Windows: winget for every tool (using `wingetInstall`).
 * - Docker: package manager plans (Homebrew cask, winget, Linux distro package) with license/admin notes, else guide only.
 * - macOS & Linux: official home-folder builds without sudo where supported by platform/arch/libc, falling back to the
 *   platform package manager when no official build fits, else `undefined` (guide only).
 */
export function toolInstallPlan(tool: ManagedToolId, machine: ToolMachine): ToolInstallPlan | undefined {
    const entry = MANAGED_TOOL_BY_ID.get(tool);
    if (!entry) return undefined;

    if (machine.platform === 'win32') {
        const winget = machine.which('winget');
        if (!winget || !entry.winget) return undefined;
        const plan = wingetInstall(winget, entry.winget.id);
        return {
            kind: 'command',
            program: plan.program,
            args: plan.args,
            command: plan.command,
            ...(entry.winget.note && { note: entry.winget.note }),
        };
    }

    if (machine.platform !== 'darwin' && machine.platform !== 'linux') return undefined;

    if (tool === 'docker') {
        const note = machine.platform === 'darwin' ? DOCKER_DESKTOP_NOTE : ADMIN_RIGHTS_NOTE;
        return fallbackPackagePlan('docker', machine, note);
    }

    const supportedArch = isSupportedUnixArch(machine.arch);
    const hasTar = Boolean(machine.which('tar'));
    const curl = machine.which('curl');
    const sh = machine.which('sh') ?? '/bin/sh';
    const bash = machine.which('bash');
    const hasUnzip = Boolean(machine.which('unzip'));
    const env = machine.env ?? {};

    switch (tool) {
        case 'node': {
            if (machine.platform === 'linux' && machine.libc === 'musl') {
                // On Alpine, prefer apk when root/sudo is available because the official musl build needs libatomic and libstdc++.
                if (machine.isAlpine) {
                    const apkPlan = linuxPackagePlan('node', machine);
                    if (apkPlan) return apkPlan;
                }
                if (machine.arch === 'x64' && hasTar && machine.hasNodeMuslLibs === true) {
                    return {
                        kind: 'archive',
                        tool: 'node',
                        profileDirs: [localBinDir(machine.home), npmGlobalBinDir(machine.home)],
                    };
                }
                return undefined;
            }

            const officialFits =
                supportedArch &&
                hasTar &&
                (machine.platform === 'darwin' ||
                    (machine.libc === 'glibc' && meetsGlibc(machine.glibcVersion, 2, 34)));
            if (officialFits) {
                return {
                    kind: 'archive',
                    tool: 'node',
                    profileDirs: [localBinDir(machine.home), npmGlobalBinDir(machine.home)],
                };
            }
            return fallbackPackagePlan('node', machine);
        }

        case 'ripgrep': {
            if (supportedArch && hasTar) {
                return {
                    kind: 'archive',
                    tool: 'ripgrep',
                    profileDirs: [localBinDir(machine.home)],
                };
            }
            return fallbackPackagePlan('ripgrep', machine);
        }

        case 'jq': {
            if (supportedArch) {
                return {
                    kind: 'archive',
                    tool: 'jq',
                    profileDirs: [localBinDir(machine.home)],
                };
            }
            return fallbackPackagePlan('jq', machine);
        }

        case 'java': {
            if (supportedArch && hasTar) {
                return {
                    kind: 'archive',
                    tool: 'java',
                    profileDirs: [localBinDir(machine.home)],
                };
            }
            return fallbackPackagePlan('java', machine);
        }

        case 'go': {
            if (supportedArch && hasTar) {
                return {
                    kind: 'archive',
                    tool: 'go',
                    profileDirs: [localBinDir(machine.home), join(machine.home, 'go', 'bin')],
                };
            }
            return fallbackPackagePlan('go', machine);
        }

        case 'bun': {
            // Bun's install.sh picks the musl build only when /etc/alpine-release exists, and requires bash + unzip.
            const scriptFits =
                supportedArch &&
                Boolean(curl && bash && hasUnzip) &&
                (machine.platform === 'darwin' || machine.libc === 'glibc' || machine.isAlpine);
            if (scriptFits) {
                const command = checkedScriptShell(
                    `curl --proto '=https' --tlsv1.2 -fsSL ${OFFICIAL_URLS.bunInstallScript}`,
                    'env SHELL=/bin/sh bash "$tmp"'
                );
                return {
                    kind: 'script',
                    program: sh,
                    args: ['-c', command],
                    command,
                    profileDirs: [bunBinDir(machine.home, machine.platform, env)],
                };
            }
            return fallbackPackagePlan('bun', machine);
        }

        case 'pnpm': {
            if (supportedArch && curl) {
                const command = checkedScriptShell(
                    `curl --proto '=https' --tlsv1.2 -fsSL ${OFFICIAL_URLS.pnpmInstallScript}`,
                    'env PNPM_NO_MODIFY_PATH=1 sh "$tmp"'
                );
                return {
                    kind: 'script',
                    program: sh,
                    args: ['-c', command],
                    command,
                    profileDirs: [pnpmBinDirs(machine.home, machine.platform, env)[0]!],
                };
            }
            return fallbackPackagePlan('pnpm', machine);
        }

        case 'uv': {
            if (supportedArch && curl) {
                const command = checkedScriptShell(
                    `curl --proto '=https' --tlsv1.2 -LsSf ${OFFICIAL_URLS.uvInstallScript}`,
                    'env UV_NO_MODIFY_PATH=1 sh "$tmp"'
                );
                return {
                    kind: 'script',
                    program: sh,
                    args: ['-c', command],
                    command,
                    profileDirs: [localBinDir(machine.home)],
                };
            }
            return fallbackPackagePlan('uv', machine);
        }

        case 'python': {
            if (supportedArch) {
                if (machine.which('uv')) {
                    return {
                        kind: 'uv-python',
                        command: 'uv python install --default',
                        profileDirs: [localBinDir(machine.home)],
                    };
                }
                const uvPlan = toolInstallPlan('uv', machine);
                if (uvPlan && uvPlan.kind !== 'archive') {
                    return {
                        kind: 'uv-python',
                        command: `${uvPlan.command} && uv python install --default`,
                        profileDirs: [...new Set([...(uvPlan.profileDirs ?? []), localBinDir(machine.home)])],
                    };
                }
            }
            return fallbackPackagePlan('python', machine);
        }

        case 'rust': {
            // Official rustup script installs the minimal toolchain directly; Unix package fallbacks leave no toolchain configured.
            if (supportedArch && curl) {
                const command = checkedScriptShell(
                    `curl --proto '=https' --tlsv1.2 -sSf ${OFFICIAL_URLS.rustupInstallScript}`,
                    'sh "$tmp" -y --no-modify-path --profile minimal'
                );
                return {
                    kind: 'script',
                    program: sh,
                    args: ['-c', command],
                    command,
                    profileDirs: [cargoBinDir(machine.home, machine.platform, env)],
                };
            }
            return undefined;
        }
    }
}
