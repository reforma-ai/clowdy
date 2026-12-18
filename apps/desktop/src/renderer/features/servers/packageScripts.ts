import { FileSystemError } from '@clowdy/file-manager/provider';
import { SERVER_FILES } from '@clowdy/protocol';
import { createScanner, type ParseError, parse, parseTree } from 'jsonc-parser';
import { Minimatch } from 'minimatch';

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

const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;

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

function scriptsFrom(manifest: Record<string, unknown>, cwd: string, manager: Manager): PackageScript[] {
    return Object.entries(record(manifest.scripts) ?? {})
        .filter(
            ([name, command]) =>
                // Script names go into argv. Keep flags, control characters and names the launch file would trim out of it.
                /^[\w@%+=:,./][\w@%+=:,./-]{0,99}$/.test(name) && typeof command === 'string' && command.trim() !== ''
        )
        .map(([name]) => ({ name, cwd, manager }));
}

function workspaceMatchers(manifest: Record<string, unknown>): Minimatch[] {
    const workspaces = manifest.workspaces;
    const patterns: unknown = Array.isArray(workspaces) ? workspaces : record(workspaces)?.packages;
    if (!Array.isArray(patterns)) return [];

    return (
        patterns
            .filter((pattern): pattern is string => typeof pattern === 'string' && pattern.length <= 256)
            // As in the Changes filter, bound repetitions within a segment before compiling a repository-provided glob.
            .filter(pattern => pattern.split('/').every(part => (part.match(/\*+/g)?.length ?? 0) <= 3))
            .map(
                pattern =>
                    new Minimatch(pattern.replace(/^\.\//, '').replace(/\/$/, ''), { noext: true, nobrace: true })
            )
    );
}

export async function discoverPackageScripts(files: FileSystemProvider): Promise<PackageScript[]> {
    const manifest = await readManifest(files, 'package.json');
    if (!manifest) return [];

    let manager = managerFrom(manifest.packageManager);
    if (!manager) {
        const names = new Set((await files.list('', 1)).map(entry => entry.path));
        manager = managers.find(candidate => MANAGERS[candidate].some(lock => names.has(lock))) ?? 'npm';
    }

    const scripts = scriptsFrom(manifest, '', manager);
    const matchers = workspaceMatchers(manifest);
    if (matchers.length === 0 || !files.findFiles) return scripts;

    const manifests = await files.findFiles('**/package.json');
    const workspaces = manifests.filter(path => {
        if (!path.endsWith('/package.json') || path.split('/').includes('node_modules')) return false;

        const cwd = path.slice(0, -'/package.json'.length);

        return (
            matchers.some(glob => !glob.negate && glob.match(cwd)) &&
            matchers.every(glob => !glob.negate || glob.match(cwd))
        );
    });
    const workspaceScripts = await Promise.all(
        workspaces.map(async path => {
            const child = await readManifest(files, path);

            return child
                ? scriptsFrom(
                      child,
                      path.slice(0, -'/package.json'.length),
                      managerFrom(child.packageManager) ?? manager
                  )
                : [];
        })
    );

    return scripts.concat(...workspaceScripts);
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
        .sort((a, b) => Number(Boolean(a.cwd)) - Number(Boolean(b.cwd)) || scriptOrder(a.name) - scriptOrder(b.name));
}

async function readLaunchFile(files: FileSystemProvider, path: string) {
    try {
        const file = await files.read(path);
        if (file.kind !== 'text') throw new Error('The launch file is not text');

        return file;
    } catch (error) {
        if (FileSystemError.is(error, 'NotFound')) return undefined;

        throw error;
    }
}

function configurations(text: string): unknown[] {
    const errors: ParseError[] = [];
    const document = record(parse(text, errors, { allowTrailingComma: true }));
    if (errors.length || !document) throw new Error('Invalid launch file');

    const entries = Object.hasOwn(document, 'configurations') ? document.configurations : undefined;
    if (entries === undefined) return [];
    if (!Array.isArray(entries)) throw new Error('Configurations is not a list');

    return entries;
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

function appendConfiguration(text: string, entry: Record<string, unknown>): string {
    const root = parseTree(text, undefined, { allowTrailingComma: true });
    if (root?.type !== 'object') throw new Error('Invalid launch file');

    const array = root.children?.findLast(property => property.children?.[0]?.value === 'configurations')
        ?.children?.[1];
    const container = array ?? root;
    const last = container.children?.at(-1);
    const end = last ? last.offset + last.length : container.offset + 1;
    const close = container.offset + container.length - 1;
    const closeLine = text.lastIndexOf('\n', close - 1) + 1;
    const closeOnOwnLine = text.slice(closeLine, close).trim() === '';
    const insertAt = closeOnOwnLine ? closeLine : close;

    // Add the delimiter at the old entry and insert after its comments, so inline notes stay attached to it.
    const scanner = createScanner(text, true);
    scanner.setPosition(end);
    scanner.scan();
    const trailingComma = text[scanner.getTokenOffset()] === ',';
    const separator = last && !trailingComma ? ',' : '';

    const openLine = text.lastIndexOf('\n', container.offset - 1) + 1;
    const indent = /^[ \t]*/.exec(text.slice(openLine))?.[0] ?? '';
    const childIndent = `${indent}    `;
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const value = array ? JSON.stringify(entry, null, 4) : `"configurations": ${JSON.stringify([entry], null, 4)}`;
    const formatted = value.replaceAll('\n', `${eol}${childIndent}`);
    const addition = `${childIndent}${formatted}${trailingComma ? ',' : ''}${eol}`;

    return (
        text.slice(0, end) +
        separator +
        text.slice(end, insertAt) +
        (closeOnOwnLine ? addition : `${eol}${addition}${indent}`) +
        text.slice(insertAt)
    );
}

export async function savePackageScript(
    files: FileSystemProvider,
    checkout: FileSystemProvider | undefined,
    script: PackageScript
): Promise<void> {
    for (let attempt = 0; ; attempt++) {
        const launches = await Promise.all(
            SERVER_FILES.map(async path => {
                const local = await readLaunchFile(files, path);
                const effective = local ?? (checkout && (await readLaunchFile(checkout, path)));

                return { path, effective, version: local?.version ?? null };
            })
        );
        const target = launches.find(launch => launch.effective) ?? launches[0];
        const text = target.effective?.text ?? '{\n    "version": "0.0.1"\n}\n';
        const entries = configurations(text);
        const effectiveEntries = new Map<string, Record<string, unknown>>();
        for (const launch of launches) {
            if (!launch.effective) continue;

            // Read the target strictly. A malformed second file contributes no entries to the daemon's list.
            let source = entries;
            if (launch !== target) {
                try {
                    source = configurations(launch.effective.text);
                } catch {
                    continue;
                }
            }
            for (const raw of source) {
                const entry = record(raw);
                const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
                if (entry && name && !effectiveEntries.has(name)) effectiveEntries.set(name, entry);
            }
        }
        if ([...effectiveEntries.values()].some(entry => savedScript(entry, script))) return;

        if (entries.length >= 200) throw new Error('The launch file is full');

        const title = script.cwd ? `${script.name} (${script.cwd})` : script.name;
        let name = title.slice(0, 100).trimEnd();
        for (let index = 2; effectiveEntries.has(name); index++) {
            const suffix = ` (${index})`;
            name = title.slice(0, 100 - suffix.length).trimEnd() + suffix;
        }

        const updated = appendConfiguration(text, {
            name,
            runtimeExecutable: script.manager,
            runtimeArgs: ['run', script.name],
            ...(script.cwd && { cwd: script.cwd }),
        });
        if (new TextEncoder().encode(updated).byteLength > 256 * 1024) throw new Error('The launch file is too large');

        try {
            await files.write(target.path, updated, { expectedVersion: target.version });

            return;
        } catch (error) {
            if (attempt >= 2 || (!FileSystemError.is(error, 'Conflict') && !FileSystemError.is(error, 'Exists')))
                throw error;
        }
    }
}
