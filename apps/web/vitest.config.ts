import { defineConfig } from 'vitest/config';

import desktop from '../desktop/vitest.config.ts';

export default defineConfig({
    plugins: desktop.plugins,
    test: { include: ['src/**/*.test.{ts,tsx}'], environment: 'happy-dom' },
});
