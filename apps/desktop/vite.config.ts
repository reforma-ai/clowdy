// The renderer. `scripts/dev.ts` builds it in watch mode into `dist/renderer` (the app serves that from `app://clowdy`) and
// `scripts/build.ts` builds it into the packaged app. The `server` block below is for `scripts/screenshot.ts`, which loads a page from a dev server.

import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path, { resolve } from 'node:path';
import localesPlugin from '@react-aria/optimize-locales-plugin';
import react from '@vitejs/plugin-react';
import UnoCSS from 'unocss/vite';
import { defineConfig, searchForWorkspaceRoot } from 'vite';
import babel from 'vite-plugin-babel';
import svgr from 'vite-plugin-svgr';

import { compileMessages } from '../../packages/i18n/scripts/vite.ts';
import {
    PREVIEW_FRAME_PAGE,
    PREVIEW_FRAME_PATH,
    PREVIEW_FRAME_POLICY,
} from '../../packages/protocol/src/previewFrame.ts';
import { pinCssLayerOrderPlugin } from '../../packages/styles/layer-order.ts';
import { observingComponents } from '../../scripts/observing-components.ts';
import { opendilRuntimePlugin } from '../../scripts/opendil-runtime.ts';

const require = createRequire(import.meta.url);
const isProd = process.env.NODE_ENV === 'production';
// The daily app uses production React without losing the fixture/debug helpers or readable class names.
const devRenderer = process.env.CLOWDY_DEV_RENDERER === '1';
const desktopRoot = resolve(import.meta.dirname);
const monorepoRoot = searchForWorkspaceRoot(desktopRoot);

export default defineConfig({
    root: resolve(desktopRoot, 'src/renderer'),
    define: devRenderer ? { 'import.meta.env.DEV': true } : undefined,
    // The dependency cache lives beside the app, not under the renderer folder.
    // `CLOWDY_VITE_CACHE_DIR` gives each of several concurrent dev servers its own.
    cacheDir: process.env.CLOWDY_VITE_CACHE_DIR ?? resolve(desktopRoot, 'node_modules/.vite'),
    css: {
        // The root `postcss.config.mjs`: `@ruleset` expansion, nesting, declaration order.
        postcss: monorepoRoot,
        modules: {
            localsConvention: 'camelCase',
            generateScopedName:
                isProd && !devRenderer
                    ? '[hash:base64:6]'
                    : (name, filename) => {
                          const file = path.basename(filename).replace(/\.module\.\w+$/, '');
                          const hash = createHash('md5')
                              .update(filename + name)
                              .digest('base64')
                              .replace(/[/+=]/g, '')
                              .slice(0, 6);

                          return `${file}__${name}__${hash}`;
                      },
        },
    },
    build: {
        reportCompressedSize: false,
        target: 'esnext',
        outDir: resolve(desktopRoot, 'dist/renderer'),
        sourcemap: false,
        // Vite's CSS order is not import order, and the design system's layers depend on it.
        cssCodeSplit: false,
        rollupOptions: {
            input: {
                app: resolve(desktopRoot, 'src/renderer/index.html'),
                annotation: resolve(desktopRoot, 'src/renderer/annotation-overlay.html'),
                spaceFolderRemoval: resolve(desktopRoot, 'src/renderer/space-folder-removal.html'),
            },
        },
    },
    plugins: [
        compileMessages(),
        opendilRuntimePlugin(),
        pinCssLayerOrderPlugin(),
        { ...localesPlugin.vite({ locales: ['en-US', 'es-ES', 'ru-RU'] }), enforce: 'pre' },
        babel({
            include: /\.(ts|tsx)$/,
            babelConfig: {
                babelrc: false,
                configFile: false,
                presets: [['@babel/preset-typescript', { onlyRemoveTypeImports: true, allowDeclareFields: true }]],
                plugins: [
                    observingComponents({
                        importPath: 'mobx-react-lite',
                        roots: [resolve(desktopRoot, 'src/renderer'), resolve(monorepoRoot, 'packages/app/src')],
                    }),
                    ['@babel/plugin-proposal-decorators', { version: '2023-05' }],
                ],
            },
        }),
        UnoCSS({
            configFile: require.resolve('@clowdy/styles/uno'),
            inspector: false,
        }),
        svgr(),
        react(),
        {
            // The app serves this page itself (`src/main/protocol.ts`); the dev server has to for a screenshot.
            name: 'clowdy-preview-frame',
            configureServer(server) {
                server.middlewares.use(PREVIEW_FRAME_PATH, (_request, response) => {
                    response.setHeader('content-type', 'text/html; charset=utf-8');
                    response.setHeader('content-security-policy', PREVIEW_FRAME_POLICY);
                    response.end(PREVIEW_FRAME_PAGE);
                });
            },
        },
    ],
    server: {
        host: '127.0.0.1',
        port: Number(process.env.CLOWDY_RENDERER_PORT ?? 5273),
        strictPort: true,
        open: false,
        // Workspace packages resolve through node_modules/@clowdy/* symlinks to their real paths under packages/,
        // which Vite serves and watches like the app's own files.
        fs: {
            allow: [desktopRoot, monorepoRoot],
        },
    },
});
