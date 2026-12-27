import { FileSystemError } from '@clowdy/file-manager/provider';

import { record, saveLaunchConfiguration } from './launchFile';

import type { FileSystemProvider } from '@clowdy/file-manager/provider';
import type { ServerInfo } from '@clowdy/protocol';

const MANAGERS = { bun: ['bun.lock', 'bun.lockb'], pnpm: ['pnpm-lock.yaml'], yarn: ['yarn.lock'], npm: [] } as const;
type Manager = keyof typeof MANAGERS;
const managers = Object.keys(MANAGERS) as Manager[];
const preferredScripts = ['dev', 'start', 'build', 'test', 'lint'];
const shorthandScripts = new Set(['start', 'test', 'stop', 'restart']);

export interface PackageScript {
    name: string;
    cwd: string;
    manager: Manager;
}

const managerFrom = (value: unknown): Manager | undefined =>
    typeof value === 'string' ? managers.find(manager => value.startsWith(`${manager}@`)) : undefined;

async function readManifest(files: FileSystemProvider, path: string) {
    try {
        const file = await files.read(path);

        return file.kind === 'text' ? record(JSON.parse(file.text)) : undefined;
    } catch (error) {
        if (error instanceof SyntaxError || FileSystemError.is(error, 'NotFound')) return undefined;

        throw error;
    }
}

export async function discoverPackageScripts(files: FileSystemProvider): Promise<PackageScript[]> {
    const manifest = await readManifest(files, 'package.json');
    if (!manifest) return [];

    let manager = managerFrom(manifest.packageManager);
    if (!manager) {
        const names = new Set((await files.list('', 1)).map(entry => entry.path));
        manager = managers.find(candidate => MANAGERS[candidate].some(lock => names.has(lock))) ?? 'npm';
    }

    return Object.entries(record(manifest.scripts) ?? {})
        .filter(
            ([name, command]) =>
                // Script names go into argv. Keep flags, control characters and names the launch file would trim out of it.
                /^[\w@%+=:,./][\w@%+=:,./-]{0,99}$/.test(name) && typeof command === 'string' && command.trim() !== ''
        )
        .map(([name]) => ({ name, cwd: '', manager }));
}

const scriptOrder = (name: string) => {
    const index = preferredScripts.indexOf(name);

    return index === -1 ? preferredScripts.length : index;
};

function invocations(name: string): string[][] {
    const args = [
        ['run', name],
        ['run-script', name],
    ];
    if (shorthandScripts.has(name)) args.push([name]);

    return args;
}

export function suggestedScripts(scripts: readonly PackageScript[], saved: readonly ServerInfo[]): PackageScript[] {
    const commands = new Set(saved.map(server => `${server.cwd}\n${server.command}`));

    return scripts
        .filter(
            script =>
                !invocations(script.name).some(args =>
                    managers.some(manager => commands.has(`${script.cwd}\n${manager} ${args.join(' ')}`))
                )
        )
        .sort((a, b) => scriptOrder(a.name) - scriptOrder(b.name));
}

function savedScript(entry: Record<string, unknown>, script: PackageScript): boolean {
    const cwd =
        typeof entry.cwd === 'string'
            ? entry.cwd.replaceAll('\\', '/').replace(/^(?:\$\{workspaceFolder\}\/?|\.\/)|\/$/g, '')
            : '';
    const { runtimeArgs } = entry;

    return (
        (cwd === script.cwd || (cwd === '.' && script.cwd === '')) &&
        managers.some(manager => manager === entry.runtimeExecutable) &&
        Array.isArray(runtimeArgs) &&
        invocations(script.name).some(
            args => args.length === runtimeArgs.length && args.every((arg, index) => arg === runtimeArgs[index])
        )
    );
}

export async function savePackageScript(
    files: FileSystemProvider,
    checkout: FileSystemProvider | undefined,
    script: PackageScript
): Promise<void> {
    const title = script.cwd ? `${script.name} (${script.cwd})` : script.name;
    await saveLaunchConfiguration(files, checkout, {
        title,
        configuration: {
            runtimeExecutable: script.manager,
            runtimeArgs: ['run', script.name],
            ...(script.cwd && { cwd: script.cwd }),
        },
        alreadySaved: entry => savedScript(entry, script),
    });
}
