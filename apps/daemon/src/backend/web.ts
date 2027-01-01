import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import {
    OPENDIL_FRAME_PATH,
    OPENDIL_FRAME_POLICY,
    OPENDIL_RUNTIME_DIRECTORY,
    OPENDIL_SCRIPT_PATH,
    PREVIEW_FRAME_PAGE,
    PREVIEW_FRAME_PATH,
    PREVIEW_FRAME_POLICY,
} from '@clowdy/protocol/previewFrame';

/**
 * The backend's web pages (`apps/web`): static files the server package ships in `web/`, read into memory once at start.
 *
 * They hold no data and need no credential, so the browser loads them without the API's protocol header and with an `Origin`
 * on module scripts. Exact build files and clean SPA routes are answered to GET and HEAD; reserved API/asset prefixes and
 * missing files with extensions meet the API's own guards unchanged (`server.ts`). A backend without the folder (the desktop
 * app's local one) serves no page.
 */

const TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.wasm': 'application/wasm',
    '.webmanifest': 'application/manifest+json',
};

/** Names a page may load: hashed build output, no dot files, no traversal. */
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** SPA navigation segments never include dots, keeping dotfiles, traversal, and missing asset extensions out of fallback. */
const SPA_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const RESERVED_PREFIXES = new Set(['auth', 'v1', 'assets', OPENDIL_RUNTIME_DIRECTORY]);
const MAX_FILES = 4000;
const MAX_BYTES = 128 * 1024 * 1024;
const MAX_SPA_SEGMENTS = 16;
const MAX_SPA_PATH_LENGTH = 2048;

interface WebFile {
    body: Uint8Array<ArrayBuffer>;
    type: string;
    immutable: boolean;
}

export interface BackendWeb {
    /** The response for a page path, or `undefined` when the path is not one of the pages (the API's guards then apply). */
    respond(method: string, pathname: string): Response | undefined;
}

const CONTENT_POLICY = [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self' data: blob: https://gravatar.com",
    "connect-src 'self' blob: ws: wss:",
    "frame-src 'self' blob:",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "media-src 'self' blob:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
].join('; ');

function isSpaRoute(pathname: string): boolean {
    if (pathname === '/') return true;
    if (!pathname.startsWith('/') || pathname.endsWith('/') || pathname.length > MAX_SPA_PATH_LENGTH) return false;
    const segments = pathname.slice(1).split('/');
    if (segments.length === 0 || segments.length > MAX_SPA_SEGMENTS || RESERVED_PREFIXES.has(segments[0]!))
        return false;
    return segments.every(segment => SPA_SEGMENT.test(segment));
}

function collect(root: string, folder: string, files: Map<string, WebFile>, total: { bytes: number }): void {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (!SAFE_SEGMENT.test(entry.name)) continue;
        const full = join(folder, entry.name);
        if (entry.isDirectory()) {
            collect(root, full, files, total);
            continue;
        }
        const type = TYPES[extname(entry.name).toLowerCase()];
        if (!entry.isFile() || !type) continue;
        total.bytes += statSync(full).size;
        if (files.size >= MAX_FILES || total.bytes > MAX_BYTES)
            throw new Error('The web folder is larger than a build of the pages');
        const path = `/${relative(root, full).split(sep).join('/')}`;
        files.set(path, { body: new Uint8Array(readFileSync(full)), type, immutable: path.startsWith('/assets/') });
    }
}

/** Reads the pages from `folder`; `undefined` when it holds no `index.html`. */
export function loadBackendWeb(folder: string): BackendWeb | undefined {
    if (!existsSync(join(folder, 'index.html'))) return undefined;
    const files = new Map<string, WebFile>();
    collect(folder, folder, files, { bytes: 0 });
    const index = files.get('/index.html');
    if (!index) return undefined;
    files.set('/', index);
    const previewFrame = {
        body: new TextEncoder().encode(PREVIEW_FRAME_PAGE),
        type: TYPES['.html']!,
        immutable: false,
    };

    return {
        respond(method, pathname) {
            if (method !== 'GET' && method !== 'HEAD') return undefined;
            const framed = pathname === PREVIEW_FRAME_PATH;
            const file = framed ? previewFrame : (files.get(pathname) ?? (isSpaRoute(pathname) ? index : undefined));
            if (!file) return undefined;
            const openDilScript = pathname === OPENDIL_SCRIPT_PATH;
            const headers = new Headers({
                'content-type': file.type,
                'content-length': String(file.body.byteLength),
                'cache-control': file.immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
                'x-content-type-options': 'nosniff',
                'referrer-policy': 'no-referrer',
                'cross-origin-opener-policy': 'same-origin',
                // The sandbox gives OpenDIL a unique origin. Its bootstrap loads this classic script.
                'cross-origin-resource-policy': openDilScript ? 'cross-origin' : 'same-origin',
            });
            if (!openDilScript) {
                const policy = framed ? PREVIEW_FRAME_POLICY : CONTENT_POLICY;
                headers.set('content-security-policy', pathname === OPENDIL_FRAME_PATH ? OPENDIL_FRAME_POLICY : policy);
            }
            return new Response(method === 'HEAD' ? null : file.body, { headers });
        },
    };
}
