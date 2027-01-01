import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readlink, realpath } from 'node:fs/promises';
import { extname } from 'node:path';
import { isSafeRelativePath, MAX_FS_FILE_BYTES } from '@clowdy/protocol';

import { CommandError, invalid, unavailable } from '../errors';
import { isLoopbackHost } from '../http/guard';
import { tooLargeToRead } from './content';
import { fsFailure, isBelow, locate, missing, versionOf } from './paths';

import type { BigIntStats } from 'node:fs';
import type { Server } from 'bun';

const MAX_ROOTS = 64;
const READ_ATTEMPTS = 3;
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const NON_BLOCK = constants.O_NONBLOCK ?? 0;

const CONTENT_TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.xhtml': 'application/xhtml+xml; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.ico': 'image/x-icon',
    '.bmp': 'image/bmp',
    '.pdf': 'application/pdf',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.oga': 'audio/ogg',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.ogv': 'video/ogg',
    '.mov': 'video/quicktime',
    '.txt': 'text/plain; charset=utf-8',
    '.wasm': 'application/wasm',
};

/** Preview paths always name one file strictly inside the place, using POSIX separators. */
function previewPath(path: string): void {
    if (!isSafeRelativePath(path) || path.includes('\\') || path.includes(':') || /^~(?:\/|$)/.test(path))
        throw invalid('The preview path must be relative to the folder');
}

/**
 * Resolves and opens a regular file strictly inside `realRoot`, verifying the opened descriptor stays below `realRoot`
 * (using `/proc/self/fd` on Linux and post-open inode/realpath verification everywhere) before reading any bytes.
 */
async function readConfinedFile(
    realRoot: string,
    path: string,
    includeBytes: boolean
): Promise<{ size: number; bytes?: Buffer<ArrayBuffer> }> {
    previewPath(path);
    try {
        const located = await locate(realRoot, path, true);
        if (!located.stat) throw missing(path);
        if (!isBelow(realRoot, located.real)) throw invalid('The preview path is outside the folder');

        const handle = await open(located.real, constants.O_RDONLY | NO_FOLLOW | NON_BLOCK);
        try {
            const verifyDescriptor = async (opened: BigIntStats) => {
                if (!opened.isFile()) throw invalid('The preview path is not a regular file');
                if (opened.size > BigInt(MAX_FS_FILE_BYTES))
                    throw tooLargeToRead(path, MAX_FS_FILE_BYTES, Number(opened.size));

                if (process.platform === 'linux') {
                    const fdPath = await readlink(`/proc/self/fd/${handle.fd}`);
                    if (!isBelow(realRoot, fdPath)) throw invalid('The preview path is outside the folder');
                }
                const rechecked = await locate(realRoot, path, true);
                if (
                    !rechecked.stat ||
                    !isBelow(realRoot, rechecked.real) ||
                    rechecked.stat.dev !== opened.dev ||
                    rechecked.stat.ino !== opened.ino
                ) {
                    throw invalid('The preview path changed while opening');
                }
            };

            if (!includeBytes) {
                const info = await handle.stat({ bigint: true });
                await verifyDescriptor(info);
                return { size: Number(info.size) };
            }

            for (let attempt = 1; ; attempt++) {
                const before = await handle.stat({ bigint: true });
                await verifyDescriptor(before);

                const bytes = Buffer.allocUnsafe(Number(before.size));
                let length = 0;
                while (length < bytes.length) {
                    const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
                    if (bytesRead === 0) break;
                    length += bytesRead;
                }

                const after = await handle.stat({ bigint: true });
                if (versionOf(after) === versionOf(before) || attempt === READ_ATTEMPTS) {
                    return { size: length, bytes: bytes.subarray(0, length) };
                }
            }
        } finally {
            await handle.close();
        }
    } catch (error) {
        throw fsFailure(error, path);
    }
}

/** Read-only files live on their own origin, never the daemon's privileged API listener. */
export class FilePreviewServer {
    #server?: Server<undefined>;
    #stopped = false;
    /** In insertion order, refreshed whenever a root is used. Tokens are bearer capabilities for that root. */
    readonly #roots = new Map<string, string>();

    async create(root: string, path: string): Promise<{ url: string }> {
        previewPath(path);
        let realRoot: string;
        try {
            realRoot = await realpath(root);
        } catch (error) {
            throw fsFailure(error, path);
        }
        await readConfinedFile(realRoot, path, false);
        if (this.#stopped) throw unavailable('File preview has stopped');
        const token = this.#roots.get(realRoot) ?? randomBytes(32).toString('hex');
        this.#touch(realRoot, token);
        this.#server ??= Bun.serve<undefined>({
            hostname: '127.0.0.1',
            port: 0,
            fetch: request => this.handle(request),
        });
        return {
            url: `http://127.0.0.1:${this.#server.port}/p/${token}/${path.split('/').map(encodeURIComponent).join('/')}`,
        };
    }

    #touch(root: string, token: string): void {
        this.#roots.delete(root);
        this.#roots.set(root, token);
        if (this.#roots.size > MAX_ROOTS) this.#roots.delete(this.#roots.keys().next().value!);
    }

    /** Kept callable so boundary tests can exercise malformed URLs before browser URL normalization. */
    async handle(request: Request): Promise<Response> {
        const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
        const refuse = (status: number) => new Response(null, { status, headers });
        if (!isLoopbackHost(request.headers.get('host'))) return refuse(403);
        if (request.method !== 'GET' && request.method !== 'HEAD')
            return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, HEAD' } });
        try {
            // Read the raw path: URL.pathname would normalize encoded dot segments before we can refuse them.
            const raw = /^https?:\/\/[^/]+(\/[^?#]*)/.exec(request.url)?.[1] ?? '';
            const match = /^\/p\/([a-f0-9]{64})\/(.+)$/.exec(raw);
            if (!match) return refuse(404);
            const entry = [...this.#roots].find(([, token]) => token === match[1]);
            if (!entry) return refuse(404);
            let path: string;
            try {
                const segments = match[2].split('/').map(segment => decodeURIComponent(segment));
                if (segments.some(segment => segment.includes('/'))) return refuse(400);
                path = segments.join('/');
            } catch {
                return refuse(400);
            }
            const [root, token] = entry;
            const file = await readConfinedFile(root, path, request.method !== 'HEAD');
            this.#touch(root, token);
            return new Response(file.bytes ?? null, {
                headers: {
                    ...headers,
                    'content-type': CONTENT_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream',
                    'content-length': String(file.size),
                },
            });
        } catch (error) {
            if (error instanceof CommandError) return refuse(error.code === 'not_found' ? 404 : 400);
            return refuse(404);
        }
    }

    async stop(): Promise<void> {
        this.#stopped = true;
        this.#roots.clear();
        await this.#server?.stop(true);
        this.#server = undefined;
    }
}
