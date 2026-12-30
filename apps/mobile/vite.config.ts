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

const require = createRequire(import.meta.url);
const mobileRoot = resolve(import.meta.dirname);
const monorepoRoot = searchForWorkspaceRoot(mobileRoot);

export default defineConfig({
    root: resolve(mobileRoot, 'src'),
    // Bundled assets resolve under the Capacitor local origin.
    base: '/',
    cacheDir: resolve(mobileRoot, 'node_modules/.vite'),
    css: {
        // The root `postcss.config.mjs`: `@ruleset` expansion, nesting, declaration order.
        postcss: monorepoRoot,
        modules: { localsConvention: 'camelCase', generateScopedName: '[hash:base64:6]' },
    },
    build: {
        reportCompressedSize: false,
        target: 'es2022',
        outDir: resolve(mobileRoot, 'dist'),
        emptyOutDir: true,
        sourcemap: false,
        // Vite's CSS order is not import order, and the design system's layers depend on it.
        cssCodeSplit: false,
        // Keep bundled assets in separate files.
        assetsInlineLimit: 0,
    },
    plugins: [
        compileMessages(),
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
                        roots: [resolve(mobileRoot, 'src'), resolve(monorepoRoot, 'packages/app/src')],
                    }),
                    ['@babel/plugin-proposal-decorators', { version: '2023-05' }],
                ],
            },
        }),
        UnoCSS({ configFile: require.resolve('@clowdy/styles/uno'), inspector: false }),
        svgr(),
        react(),
    ],
    server: {
        host: '127.0.0.1',
        port: 5276,
        strictPort: true,
        fs: { allow: [mobileRoot, monorepoRoot] },
    },
});
