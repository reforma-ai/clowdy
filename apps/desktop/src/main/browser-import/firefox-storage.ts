import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { TextDecoder } from 'node:util';
import { uncompress } from 'snappyjs';

import { withCookieDatabaseSnapshot } from './cookie-database';

import type { DatabaseSync } from 'node:sqlite';

const MAX_VALUE_BYTES = 8 * 1024 * 1024;
const MAX_ORIGIN_BYTES = 32 * 1024 * 1024;
const MAX_ORIGINS = 2000;

export interface FirefoxOriginStorage {
    origin: string;
    entries: Array<[string, string]>;
    skipped: number;
}

/** Snappy's declared output and every copy/literal must fit the stream and the bound. */
export function validSnappy(input: Uint8Array): boolean {
    let pos = 0;
    let length = 0;
    let multiplier = 1;
    let terminated = false;
    for (let i = 0; i < 5 && pos < input.length; i++) {
        const byte = input[pos++]!;
        length += (byte & 127) * multiplier;
        if (length > MAX_VALUE_BYTES) return false;
        if (!(byte & 128)) {
            terminated = true;
            break;
        }
        multiplier *= 128;
    }
    if (!terminated) return false;
    let output = 0;
    while (pos < input.length) {
        const tag = input[pos++]!;
        const kind = tag & 3;
        let count: number;
        let offset = 0;
        if (kind === 0) {
            const code = tag >>> 2;
            if (code < 60) count = code + 1;
            else {
                const bytes = code - 59;
                if (pos + bytes > input.length) return false;
                let extra = 0;
                for (let i = 0; i < bytes; i++) extra += input[pos++]! * 256 ** i;
                count = extra + 1;
            }
            if (pos + count > input.length) return false;
            pos += count;
        } else {
            count = kind === 1 ? 4 + ((tag >>> 2) & 7) : (tag >>> 2) + 1;
            const bytes = kind === 1 ? 1 : kind === 2 ? 2 : 4;
            if (pos + bytes > input.length) return false;
            if (kind === 1) offset = ((tag & 0xe0) << 3) + input[pos++]!;
            else for (let i = 0; i < bytes; i++) offset += input[pos++]! * 256 ** i;
            if (offset === 0 || offset > output) return false;
        }
        output += count;
        if (output > length) return false;
    }
    return output === length;
}

/** Only first-party HTTP(S) origins whose directory matches the stored principal are eligible. */
export function firefoxOrigin(origin: string, directory: string): string | null {
    if (origin.includes('^')) return null;
    const url = URL.parse(origin);
    if (
        !url ||
        (url.protocol !== 'http:' && url.protocol !== 'https:') ||
        url.origin !== origin ||
        url.username ||
        url.password ||
        /[+*?"<>|\\]/.test(url.hostname) ||
        url.port
    )
        return null;
    const sanitized = [...origin]
        .map(character => (character.charCodeAt(0) < 32 || '/:*?"<>|\\'.includes(character) ? '+' : character))
        .join('');
    return sanitized === directory ? origin : null;
}

interface StorageRow {
    key: unknown;
    utf16_length: unknown;
    conversion_type: unknown;
    compression_type: unknown;
    value: unknown;
}

export function readFirefoxOriginStorage(database: DatabaseSync, directory: string): FirefoxOriginStorage | null {
    const version = database.prepare('pragma user_version').get() as { user_version?: unknown } | undefined;
    if (version?.user_version !== 80) return null;
    const metadata = database.prepare('select origin from database limit 1').get() as { origin?: unknown } | undefined;
    if (typeof metadata?.origin !== 'string') return null;
    const origin = firefoxOrigin(metadata.origin, directory);
    if (!origin) return null;
    const entries: Array<[string, string]> = [];
    let total = 0;
    let skipped = 0;
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    for (const raw of database
        .prepare('select key, utf16_length, conversion_type, compression_type, value from data')
        .iterate()) {
        const row = raw as unknown as StorageRow;
        if (
            entries.length >= 10000 ||
            typeof row.key !== 'string' ||
            row.key.length > 8192 ||
            typeof row.utf16_length !== 'number' ||
            !Number.isSafeInteger(row.utf16_length) ||
            row.utf16_length < 0 ||
            (!(row.value instanceof Uint8Array) &&
                !(
                    row.value === '' &&
                    row.utf16_length === 0 &&
                    row.conversion_type === 1 &&
                    row.compression_type === 0
                ))
        ) {
            skipped++;
            continue;
        }
        try {
            let bytes = row.value === '' ? new Uint8Array() : (row.value as Uint8Array);
            if (bytes.byteLength > MAX_VALUE_BYTES) {
                skipped++;
                continue;
            }
            if (row.compression_type === 1) {
                if (!validSnappy(bytes)) {
                    skipped++;
                    continue;
                }
                bytes = uncompress(bytes, MAX_VALUE_BYTES);
            } else if (row.compression_type !== 0) {
                skipped++;
                continue;
            }
            let value: string;
            if (row.conversion_type === 1) value = decoder.decode(bytes);
            else if (row.conversion_type === 0 && bytes.byteLength % 2 === 0)
                value = Buffer.from(bytes).toString('utf16le');
            else {
                skipped++;
                continue;
            }
            if (value.length !== row.utf16_length || total + (row.key.length + value.length) * 2 > MAX_ORIGIN_BYTES) {
                skipped++;
                continue;
            }
            total += (row.key.length + value.length) * 2;
            entries.push([row.key, value]);
        } catch {
            skipped++;
        }
    }
    return { origin, entries, skipped };
}

/** Read one consistent, temporary snapshot at a time so imported values stay bounded. */
export async function* readFirefoxStorage(profile: string): AsyncGenerator<FirefoxOriginStorage | null> {
    const root = join(profile, 'storage', 'default');
    let folders;
    try {
        folders = await readdir(root, { withFileTypes: true });
    } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) yield null;
        return;
    }
    let visited = 0;
    for (const folder of folders) {
        if (!folder.isDirectory() || (!folder.name.startsWith('http+++') && !folder.name.startsWith('https+++')))
            continue;
        const databasePath = join(root, folder.name, 'ls', 'data.sqlite');
        try {
            if (!(await lstat(join(root, folder.name, 'ls'))).isDirectory() || !(await lstat(databasePath)).isFile()) {
                yield null;
                continue;
            }
        } catch (error) {
            if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) yield null;
            continue;
        }
        if (++visited > MAX_ORIGINS) {
            yield null;
            continue;
        }
        try {
            yield await withCookieDatabaseSnapshot(databasePath, db => readFirefoxOriginStorage(db, folder.name));
        } catch {
            yield null;
        }
    }
}
