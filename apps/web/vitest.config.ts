import observingComponentsPlugin from 'babel-plugin-observing-components';
import babel from 'vite-plugin-babel';
import { defineConfig } from 'vitest/config';

import desktop from '../desktop/vitest.config.ts';

export default defineConfig({
    plugins: [
        ...(desktop.plugins ?? []),
        babel({
            include: /\.(ts|tsx)$/,
            babelConfig: {
                babelrc: false,
                configFile: false,
                presets: [['@babel/preset-typescript', { onlyRemoveTypeImports: true, allowDeclareFields: true }]],
                plugins: [observingComponentsPlugin({ importPath: 'mobx-react-lite' })],
            },
        }),
    ],
    test: { include: ['src/**/*.test.{ts,tsx}'], environment: 'happy-dom', testTimeout: 30_000 },
});
