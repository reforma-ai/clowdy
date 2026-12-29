/** Streams the real desktop `BrowserViews` tabs over DevTools in an isolated Electron profile. Run: `bun <this file>`. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const desktop = path.resolve(import.meta.dir, '../../../../apps/desktop');
const directory = await mkdtemp(path.join(tmpdir(), 'clowdy-native-stream-'));
try {
    for (const [source, name] of [
        ['scripts/check-browser-views-entry.ts', 'views.cjs'],
        ['src/main/browser/browserAgent.ts', 'agent.cjs'],
    ]) {
        const bundle = await Bun.build({
            entrypoints: [path.join(desktop, source!)],
            outdir: directory,
            naming: name!,
            target: 'node',
            format: 'cjs',
            external: ['electron'],
        });
        if (!bundle.success) throw new AggregateError(bundle.logs, `${name} could not be built`);
    }
    const binary = (await import(Bun.resolveSync('electron', desktop))).default as string;
    const { ELECTRON_RUN_AS_NODE: _node, ...env } = process.env;
    const child = Bun.spawn([binary, path.join(import.meta.dir, 'main.cjs')], {
        env: { ...env, CLOWDY_BROWSER_CHECK_DIR: directory },
        stdio: ['ignore', 'inherit', 'inherit'],
    });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 90_000);
    process.exitCode = await child.exited;
    clearTimeout(timeout);
} finally {
    await rm(directory, { recursive: true, force: true });
}
