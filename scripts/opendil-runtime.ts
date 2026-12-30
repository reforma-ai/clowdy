import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';

import {
    OPENDIL_FRAME_PATH,
    OPENDIL_FRAME_POLICY,
    OPENDIL_SCRIPT_PATH,
} from '../packages/protocol/src/previewFrame.ts';

import type { Connect, Plugin } from 'vite';

const FRAME_STYLES = new URL('../packages/app/src/stream/markdown/widgetFrame.css', import.meta.url);
const FONT_STYLES = new URL('../packages/styles/src/fonts.css', import.meta.url);

/** The app's font faces with the files inside: the frame has no origin and may not request them. */
function inlineFonts(): string {
    return readFileSync(FONT_STYLES, 'utf8').replace(
        /url\('([^']+\.woff2)'\)/g,
        (_, file: string) => `url(data:font/woff2;base64,${readFileSync(new URL(file, FONT_STYLES), 'base64')})`
    );
}

/** Serve the runtime from the same OpenDIL installation that the shared app imports. */
export function opendilRuntimePlugin(): Plugin {
    const requireFromApp = createRequire(new URL('../packages/app/package.json', import.meta.url));
    const runtime = join(dirname(requireFromApp.resolve('@snackbit/opendil/package.json')), 'dist/runtime');
    // The frame's CSP allows inline styles and data: fonts, and the bootstrap with its CSP hash stays intact.
    const page = readFileSync(join(runtime, basename(OPENDIL_FRAME_PATH)), 'utf8');
    // Read again on each request, so an edit of the stylesheet shows after a reload.
    const frame = () => {
        const styles = `${inlineFonts()}\n${readFileSync(FRAME_STYLES, 'utf8')}`;

        return Buffer.from(page.replace('</head>', () => `<style>/* Clowdy */\n${styles}</style></head>`));
    };
    const script = readFileSync(join(runtime, basename(OPENDIL_SCRIPT_PATH)));
    const assets = new Map([
        [OPENDIL_FRAME_PATH, frame],
        [OPENDIL_SCRIPT_PATH, () => script],
    ]);

    const serve: Connect.NextHandleFunction = (request, response, next) => {
        const pathname = request.url?.split('?', 1)[0];
        const read = pathname && assets.get(pathname);
        if (!read || (request.method !== 'GET' && request.method !== 'HEAD')) return next();

        const asset = read();
        if (pathname === OPENDIL_FRAME_PATH) {
            response.setHeader('content-type', 'text/html; charset=utf-8');
            response.setHeader('content-security-policy', OPENDIL_FRAME_POLICY);
        } else {
            response.setHeader('content-type', 'text/javascript; charset=utf-8');
            response.setHeader('cross-origin-resource-policy', 'cross-origin');
        }
        response.setHeader('content-length', asset.byteLength);
        response.setHeader('cache-control', 'no-cache');
        response.end(request.method === 'HEAD' ? undefined : asset);
    };

    return {
        name: 'clowdy-opendil-runtime',
        configureServer(server) {
            server.middlewares.use(serve);
        },
        configurePreviewServer(server) {
            server.middlewares.use(serve);
        },
        generateBundle() {
            for (const [pathname, read] of assets) {
                this.emitFile({ type: 'asset', fileName: pathname.slice(1), source: read() });
            }
        },
    };
}
