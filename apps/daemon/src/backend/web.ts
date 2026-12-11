import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';

/**
 * The backend's web pages (`apps/web`): static files the server package ships in `web/`, read into memory once at start.
 *
 * They hold no data and need no credential, so the browser loads them without the API's protocol header and with an `Origin`
 * on module scripts. Only these exact paths are answered that way, to GET and HEAD; every other request meets the API's own
 * guards unchanged (`server.ts`). A backend without the folder (the desktop app's local one) serves no page.
 */

const TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.woff2': 'font/woff2',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
};

/** Names a page may load: hashed build output, no dot files, no traversal. */
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_FILES = 200;
const MAX_BYTES = 16 * 1024 * 1024;

interface WebFile {
    body: Uint8Array<ArrayBuffer>;
    type: string;
    immutable: boolean;
}

export interface BackendWeb {
    /** The response for a page path, or `undefined` when the path is not one of the pages (the API's guards then apply). */
    respond(method: string, pathname: string): Response | undefined;
}

/** `sha256-...` sources for each inline `<style>` of the page (the build pins the CSS layer order with one). */
function inlineStyleHashes(html: string): string[] {
    return [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map(
        ([, css]) => `'sha256-${createHash('sha256').update(css).digest('base64')}'`
    );
}

// React Aria usePress injects this fixed touch-action rule; permit its exact bytes, never arbitrary inline styles.
const PRESS_STYLE_HASH = "'sha256-38RhXrc7EdReTKsOm23ZPOCUgniTUUcjky8QOOrQx6o='";

function contentPolicy(styleHashes: string[]): string {
    return [
        "default-src 'none'",
        "script-src 'self'",
        `style-src 'self' ${[...styleHashes, PRESS_STYLE_HASH].join(' ')}`.trim(),
        "font-src 'self'",
        "img-src 'self' data: https://gravatar.com",
        "connect-src 'self'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
    ].join('; ');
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
    for (const path of [
        '/',
        '/login',
        '/signup',
        '/forgot-password',
        '/reset-password',
        '/desktop-authorize',
        '/organizations',
        '/account',
    ])
        files.set(path, index);
    const policy = contentPolicy(inlineStyleHashes(new TextDecoder().decode(index.body)));

    return {
        respond(method, pathname) {
            if (method !== 'GET' && method !== 'HEAD') return undefined;
            const page = /^\/organizations\/[A-Za-z0-9_-]+\/(?:people|policy|spaces(?:\/[A-Za-z0-9_-]+)?)$/.test(
                pathname
            );
            const file = files.get(pathname) ?? (page ? index : undefined);
            if (!file) return undefined;
            return new Response(method === 'HEAD' ? null : file.body, {
                headers: {
                    'content-type': file.type,
                    'content-length': String(file.body.byteLength),
                    'cache-control': file.immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
                    'content-security-policy': policy,
                    'x-content-type-options': 'nosniff',
                    'referrer-policy': 'no-referrer',
                    'cross-origin-opener-policy': 'same-origin',
                    'cross-origin-resource-policy': 'same-origin',
                },
            });
        },
    };
}
