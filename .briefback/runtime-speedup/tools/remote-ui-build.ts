/** Run from apps/desktop; writes only to the requested scratch output folder. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build, loadConfigFromFile } from 'vite';

const desktop = process.cwd();
const root = resolve(desktop, '../..');
const tools = resolve(root, '.briefback/runtime-speedup/tools');
const revision = process.argv[2] ?? 'current';
const outDir = process.argv[3];
if (!outDir || !outDir.startsWith('/tmp/')) throw new Error('A private /tmp output folder is required');
const loaded = await loadConfigFromFile({ command: 'build', mode: 'production' }, resolve(desktop, 'vite.config.ts'));
if (!loaded) throw new Error('Desktop Vite configuration unavailable');
const hashes: Record<string, string> = {};
const snapshot = {
    name: 'scratch-remote-store-snapshot',
    enforce: 'pre' as const,
    load(path: string) {
        if (!/\/packages\/app\/src\/stores\/(RootStore|DaemonSession|ProjectState|ActivityStore)\.ts$/.test(path))
            return;
        const relative = path.slice(root.length + 1);
        const source =
            revision === 'current'
                ? readFileSync(path, 'utf8')
                : execFileSync('git', ['show', `${revision}:${relative}`], { cwd: root, encoding: 'utf8' });
        hashes[relative] = createHash('sha256').update(source).digest('hex');
        return source;
    },
};
await build({
    ...loaded.config,
    configFile: false,
    root: tools,
    publicDir: false,
    plugins: [snapshot, ...(loaded.config.plugins ?? [])],
    build: {
        ...loaded.config.build,
        outDir,
        emptyOutDir: true,
        rollupOptions: { input: resolve(tools, 'remote-ui.html') },
    },
});
writeFileSync(resolve(outDir, 'source-hashes.json'), JSON.stringify({ revision, hashes }, null, 2));
