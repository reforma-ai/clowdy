import { createHash } from 'node:crypto';

import { nodeTarget } from '../src/providers/node-runtime';

/** A fake nodejs.org for the private Node.js install: a release list, the sums, and an archive built here, whatever the test wants it to hold. */

export interface FakeEntry {
    name: string;
    type?: 'file' | 'dir' | 'symlink' | 'hardlink' | 'fifo' | 'char';
    data?: string;
    link?: string;
    mode?: number;
    /** A pax header before the entry that gives its path (and link) in place of the header's own. */
    pax?: { path?: string; linkpath?: string };
}

const FLAGS = { file: '0', dir: '5', symlink: '2', hardlink: '1', fifo: '6', char: '3' } as const;
const encoder = new TextEncoder();

function field(block: Uint8Array, at: number, length: number, value: string): void {
    const bytes = encoder.encode(value);

    if (bytes.length > length) throw new Error(`${value} does not fit`);

    block.set(bytes, at);
}

function header(name: string, size: number, mode: number, flag: string, link = ''): Uint8Array {
    const block = new Uint8Array(512);

    field(block, 0, 100, name);
    field(block, 100, 8, `${mode.toString(8).padStart(7, '0')}\0`);
    field(block, 108, 8, '0000000\0');
    field(block, 116, 8, '0000000\0');
    field(block, 124, 12, `${size.toString(8).padStart(11, '0')}\0`);
    field(block, 136, 12, '00000000000\0');
    block[156] = flag.charCodeAt(0);
    field(block, 157, 100, link);
    field(block, 257, 6, 'ustar\0');
    field(block, 263, 2, '00');
    block.fill(0x20, 148, 156);

    let sum = 0;

    for (const byte of block) sum += byte;

    field(block, 148, 8, `${sum.toString(8).padStart(6, '0')}\0 `);

    return block;
}

function padded(data: Uint8Array): Uint8Array {
    const out = new Uint8Array(Math.ceil(data.length / 512) * 512);

    out.set(data);

    return out;
}

/** A ustar archive of exactly these entries, in this order, names as given (an absolute one or one with `..` too). */
export function tarOf(entries: readonly FakeEntry[]): Uint8Array<ArrayBuffer> {
    const parts: Uint8Array[] = [];

    for (const entry of entries) {
        const type = entry.type ?? 'file';
        const data = encoder.encode(entry.data ?? '');

        if (entry.pax) {
            const records = Object.entries(entry.pax).map(([key, value]) => {
                const body = ` ${key === 'path' ? 'path' : 'linkpath'}=${value}\n`;
                let length = body.length + 1;

                while (String(length).length + body.length !== length) length = String(length).length + body.length;

                return `${length}${body}`;
            });
            const pax = encoder.encode(records.join(''));

            parts.push(header('PaxHeader', pax.length, 0o644, 'x'), padded(pax));
        }

        const dir = type === 'dir';

        parts.push(
            header(
                dir && !entry.name.endsWith('/') ? `${entry.name}/` : entry.name,
                type === 'file' ? data.length : 0,
                entry.mode ?? (dir ? 0o755 : 0o644),
                FLAGS[type],
                entry.link
            )
        );

        if (type === 'file') parts.push(padded(data));
    }

    parts.push(new Uint8Array(1024));

    const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
    let at = 0;

    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }

    return out;
}

export const gzipOf = (tar: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> => Bun.gzipSync(tar);

/** What a Node.js release holds, as far as the install looks: `bin/node` that prints its version, and npm behind a link that climbs. */
export function nodeFiles(top: string, version: string): FakeEntry[] {
    return [
        { name: top, type: 'dir' },
        { name: `${top}/bin`, type: 'dir' },
        { name: `${top}/bin/node`, data: `#!/bin/sh\necho v${version}\n`, mode: 0o755 },
        { name: `${top}/bin/npm`, type: 'symlink', link: '../lib/node_modules/npm/bin/npm-cli.js' },
        { name: `${top}/lib`, type: 'dir' },
        { name: `${top}/lib/node_modules`, type: 'dir' },
        { name: `${top}/lib/node_modules/npm`, type: 'dir' },
        { name: `${top}/lib/node_modules/npm/bin`, type: 'dir' },
        { name: `${top}/lib/node_modules/npm/bin/npm-cli.js`, data: '#!/bin/sh\necho 10.0.0\n', mode: 0o755 },
    ];
}

export interface DistOptions {
    /** The version the list names as the newest LTS (`24.1.0`). */
    version?: string;
    /** The archive's entries, replacing a clean Node.js. */
    entries?: FakeEntry[];
    /** The list, replacing the usual one. */
    index?: unknown;
    /** The sum the checksum file names, replacing the real one. */
    sum?: string;
    /** The archive bytes, replacing the one built from `entries`. */
    archive?: Uint8Array<ArrayBuffer>;
    /** What the archive's response says its length is. */
    length?: number;
    /** The answer waits for this. */
    gate?: Promise<void>;
}

export interface Dist {
    fetch: typeof fetch;
    calls: string[];
    version: string;
    file: string;
}

const BASE = 'https://nodejs.org/dist';

export function fakeDist(options: DistOptions = {}): Dist {
    const version = options.version ?? '24.1.0';
    const target = nodeTarget(process.platform, process.arch);

    if (!target) throw new Error('This test needs a platform Node.js is installed on');

    const top = `node-v${version}-${target.slug}`;
    const file = `${top}.tar.gz`;
    const archive = options.archive ?? gzipOf(tarOf(options.entries ?? nodeFiles(top, version)));
    const sum = options.sum ?? createHash('sha256').update(archive).digest('hex');
    const index = options.index ?? [
        { version: 'v25.0.0', lts: false, files: [target.index] },
        { version: `v${version}`, lts: 'Krypton', files: [target.index, 'src'] },
        { version: 'v22.99.0', lts: 'Jod', files: [target.index] },
        { version: 'v22.5.0', lts: 'Jod', files: [target.index] },
    ];
    const calls: string[] = [];
    const answer = async (input: RequestInfo | URL): Promise<Response> => {
        const url = String(input);

        calls.push(url);

        await options.gate;

        if (url === `${BASE}/index.json`) return Response.json(index);

        if (url === `${BASE}/v${version}/SHASUMS256.txt`)
            return new Response(`${sum}  ${file}\n${'0'.repeat(64)}  other.tar.gz\n`);

        if (url === `${BASE}/v${version}/${file}`)
            return new Response(
                archive,
                options.length ? { headers: { 'content-length': String(options.length) } } : {}
            );

        return new Response('not found', { status: 404 });
    };

    return { fetch: answer as unknown as typeof fetch, calls, version, file };
}

/** The folder name an archive of this machine and `version` has inside it. */
export function topOf(version: string): string {
    return `node-v${version}-${nodeTarget(process.platform, process.arch)!.slug}`;
}
