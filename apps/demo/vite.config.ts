// The interactive demo of the app for the website (`README.md`). Same pipeline as the desktop renderer (`apps/desktop/vite.config.ts`),
// built into a static folder that works under any path.

import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import localesPlugin from '@react-aria/optimize-locales-plugin';
import react from '@vitejs/plugin-react';
import UnoCSS from 'unocss/vite';
import { defineConfig, searchForWorkspaceRoot } from 'vite';
import babel from 'vite-plugin-babel';
import svgr from 'vite-plugin-svgr';

import { compileMessages } from '../../packages/i18n/scripts/vite.ts';
import { pinCssLayerOrderPlugin } from '../../packages/styles/layer-order.ts';
import { observingComponents } from '../../scripts/observing-components.ts';
import { opendilRuntimePlugin } from '../../scripts/opendil-runtime.ts';
import { lazyParts } from './plugins/lazyParts.ts';
import { lightIcons } from './plugins/lightIcons.ts';
import { lightMessages } from './plugins/lightMessages.ts';

const require = createRequire(import.meta.url);
const demoRoot = resolve(import.meta.dirname);
const monorepoRoot = searchForWorkspaceRoot(demoRoot);

export default defineConfig({
    root: resolve(demoRoot, 'src'),
    // The site decides where the folder lives.
    base: './',
    cacheDir: process.env.CLOWDY_VITE_CACHE_DIR ?? resolve(demoRoot, 'node_modules/.vite'),
    css: {
        // The root `postcss.config.mjs`: `@ruleset` expansion, nesting, declaration order.
        postcss: monorepoRoot,
        modules: { localsConvention: 'camelCase', generateScopedName: '[hash:base64:6]' },
    },
    build: {
        reportCompressedSize: false,
        target: 'es2022',
        outDir: resolve(demoRoot, 'dist'),
        emptyOutDir: true,
        sourcemap: false,
        // Vite's CSS order is not import order, and the design system's layers depend on it.
        cssCodeSplit: false,
        rollupOptions: {
            input: {
                index: resolve(demoRoot, 'src/index.html'),
                app: resolve(demoRoot, 'src/app.html'),
                'clowdy-demo': resolve(demoRoot, 'src/embed/clowdy-demo.ts'),
            },
            output: {
                // The site loads the embed by name.
                entryFileNames: chunk => (chunk.name === 'clowdy-demo' ? 'clowdy-demo.js' : 'assets/[name]-[hash].js'),
            },
        },
    },
    plugins: [
        // The catalogs take a minute to compile. `CLOWDY_DEMO_KEEP_MESSAGES=1` keeps the last result while only the demo changes.
        process.env.CLOWDY_DEMO_KEEP_MESSAGES !== '1' && compileMessages(),
        lightMessages(),
        lightIcons(),
        lazyParts(),
        opendilRuntimePlugin(),
        { ...localesPlugin.vite({ locales: ['en-US', 'es-ES', 'ru-RU'] }), enforce: 'pre' },
        pinCssLayerOrderPlugin(),
        babel({
            include: /\.(ts|tsx)$/,
            babelConfig: {
                babelrc: false,
                configFile: false,
                presets: [['@babel/preset-typescript', { onlyRemoveTypeImports: true, allowDeclareFields: true }]],
                plugins: [
                    observingComponents({
                        importPath: 'mobx-react-lite',
                        roots: [resolve(demoRoot, 'src'), resolve(monorepoRoot, 'packages/app/src')],
                    }),
                    ['@babel/plugin-proposal-decorators', { version: '2023-05' }],
                ],
            },
        }),
        UnoCSS({
            configFile: require.resolve('@clowdy/styles/uno'),
            inspector: false,
            // The mockups in the scenario have Tailwind classes for their own frame, which are not the app's.
            content: { pipeline: { exclude: [/\/apps\/demo\/src\/scenario\//] } },
        }),
        svgr(),
        react(),
        {
            // One stylesheet for the whole build goes into every page, and the sample page is a stranger to the app's styles.
            name: 'clowdy-demo:sample-page',
            transformIndexHtml: {
                order: 'post',
                handler: (html, { path }) =>
                    path.endsWith('index.html') ? html.replace(/\s*<link rel="stylesheet"[^>]*>/g, '') : html,
            },
        },
    ],
    server: {
        host: '127.0.0.1',
        port: Number(process.env.CLOWDY_RENDERER_PORT ?? 5277),
        strictPort: true,
        fs: { allow: [demoRoot, monorepoRoot] },
    },
    preview: { host: '127.0.0.1', port: 5278, strictPort: true },
});
