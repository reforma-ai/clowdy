import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';

import {
    OPENDIL_FRAME_PATH,
    OPENDIL_FRAME_POLICY,
    OPENDIL_SCRIPT_PATH,
} from '../packages/protocol/src/previewFrame.ts';

import type { Connect, Plugin } from 'vite';

/** Serve the runtime from the same OpenDIL installation that the shared app imports. */
export function opendilRuntimePlugin(): Plugin {
    const requireFromApp = createRequire(new URL('../packages/app/package.json', import.meta.url));
    const runtime = join(dirname(requireFromApp.resolve('@snackbit/opendil/package.json')), 'dist/runtime');
    // Keep widget figures proportional, including in chart tooltips. The bootstrap and its CSP hash stay intact.
    const frame = readFileSync(join(runtime, basename(OPENDIL_FRAME_PATH)), 'utf8').replace(
        '</head>',
        '<style>/* Clowdy */ :where(.dil-scope) * { font-variant-numeric: normal !important; }</style></head>'
    );
    const assets = new Map([
        [OPENDIL_FRAME_PATH, Buffer.from(frame)],
        [OPENDIL_SCRIPT_PATH, readFileSync(join(runtime, basename(OPENDIL_SCRIPT_PATH)))],
    ]);

    const serve: Connect.NextHandleFunction = (request, response, next) => {
        const pathname = request.url?.split('?', 1)[0];
        const asset = pathname && assets.get(pathname);
        if (!asset || (request.method !== 'GET' && request.method !== 'HEAD')) return next();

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
            for (const [pathname, source] of assets) {
                this.emitFile({ type: 'asset', fileName: pathname.slice(1), source });
            }
        },
    };
}
