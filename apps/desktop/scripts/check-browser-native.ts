/**
 * Check native tab visibility, the empty tab under the preview servers card, unsaved-page handling, the size a page is drawn at
 * (the person's and the agent's) in an isolated Electron profile.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const directory = await mkdtemp(path.join(tmpdir(), 'clowdy-browser-check-'));
try {
    const bundle = await Bun.build({
        entrypoints: [path.resolve(import.meta.dir, '../src/main/browser/browser.ts')],
        outdir: directory,
        naming: 'browser.cjs',
        target: 'node',
        format: 'cjs',
        external: ['electron'],
    });
    if (!bundle.success) throw new AggregateError(bundle.logs, 'Browser check could not be built');
    // The agent's checks use the real `BrowserAgent` on those views; it is a bundle of its own, and meets the views only through the object they pass it.
    const agentBundle = await Bun.build({
        entrypoints: [path.resolve(import.meta.dir, '../src/main/browser/browserAgent.ts')],
        outdir: directory,
        naming: 'browserAgent.cjs',
        target: 'node',
        format: 'cjs',
        external: ['electron'],
    });
    if (!agentBundle.success) throw new AggregateError(agentBundle.logs, 'Browser agent check could not be built');
    const binary = (await import('electron')).default as unknown as string;
    const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env;
    const child = Bun.spawn([binary, path.join(import.meta.dir, 'check-browser-native-main.cjs')], {
        env: { ...env, CLOWDY_BROWSER_CHECK_DIR: directory },
        stdio: ['ignore', 'inherit', 'inherit'],
    });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 120_000);
    const code = await child.exited;
    clearTimeout(timeout);
    if (code !== 0) process.exitCode = code;
} finally {
    await rm(directory, { recursive: true, force: true });
}
