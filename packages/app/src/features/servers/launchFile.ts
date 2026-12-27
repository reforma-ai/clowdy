import { FileSystemError } from '@clowdy/file-manager/provider';
import { SERVER_FILES } from '@clowdy/protocol';
import { createScanner, type ParseError, parse, parseTree } from 'jsonc-parser';

import type { FileSystemProvider } from '@clowdy/file-manager/provider';

export const EMPTY_LAUNCH_FILE = '{\n    "version": "0.0.1",\n    "configurations": []\n}\n';

export const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;

export async function readLaunchFile(files: FileSystemProvider, path: string) {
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

export async function saveLaunchConfiguration(
    files: FileSystemProvider,
    checkout: FileSystemProvider | undefined,
    {
        title,
        configuration,
        alreadySaved,
        targetPath,
    }: {
        title: string;
        configuration: Record<string, unknown>;
        alreadySaved: (entry: Record<string, unknown>) => boolean;
        targetPath?: (typeof SERVER_FILES)[number];
    }
): Promise<void> {
    for (let attempt = 0; ; attempt++) {
        const launches = await Promise.all(
            SERVER_FILES.map(async path => {
                const local = await readLaunchFile(files, path);
                const effective = local ?? (checkout && (await readLaunchFile(checkout, path)));

                return { path, effective, version: local?.version ?? null };
            })
        );
        const target =
            launches.find(launch => (targetPath ? launch.path === targetPath : launch.effective)) ?? launches[0];
        const text = target.effective?.text ?? EMPTY_LAUNCH_FILE;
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
        if ([...effectiveEntries.values()].some(alreadySaved)) return;

        if (entries.length >= 200) throw new Error('The launch file is full');

        let name = title.slice(0, 100).trimEnd();
        for (let index = 2; effectiveEntries.has(name); index++) {
            const suffix = ` (${index})`;
            name = title.slice(0, 100 - suffix.length).trimEnd() + suffix;
        }

        const updated = appendConfiguration(text, { name, ...configuration });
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
