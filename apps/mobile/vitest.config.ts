import { resolve } from 'node:path';
import babel from 'vite-plugin-babel';
import { defineConfig } from 'vitest/config';

import { observingComponents } from '../../scripts/observing-components.ts';
import desktop from '../desktop/vitest.config.ts';

const mobileRoot = resolve(import.meta.dirname);
const monorepoRoot = resolve(mobileRoot, '../..');

export default defineConfig({
    plugins: [
        ...(desktop.plugins ?? []),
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
                ],
            },
        }),
    ],
    test: { include: ['src/**/*.test.{ts,tsx}', 'scripts/*.test.ts'], environment: 'happy-dom', testTimeout: 30_000 },
});
