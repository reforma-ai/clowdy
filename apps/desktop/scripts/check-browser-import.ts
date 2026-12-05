/** Verify isolated browser import against synthetic Firefox data in the real Electron session. */
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const directory = await mkdtemp(path.join(tmpdir(), 'clowdy-browser-import-check-'));
try {
    const bundle = await Bun.build({
        entrypoints: [path.join(import.meta.dir, 'check-browser-import-entry.ts')],
        outdir: directory,
        naming: 'import.cjs',
        target: 'node',
        format: 'cjs',
        external: ['electron'],
    });
    if (!bundle.success) throw new AggregateError(bundle.logs, 'Browser import check could not be built');
    const workerDirectory = path.join(directory, 'dist/main/browser/browser-import');
    await mkdir(workerDirectory, { recursive: true });
    const worker = await Bun.build({
        entrypoints: [path.resolve(import.meta.dir, '../src/main/browser/browser-import/firefoxStorageWorker.ts')],
        outdir: workerDirectory,
        naming: 'firefoxStorageWorker.cjs',
        target: 'node',
        format: 'cjs',
        external: ['electron'],
    });
    if (!worker.success) throw new AggregateError(worker.logs, 'Browser import worker could not be built');
    await mkdir(path.join(directory, 'user'), { recursive: true });
    await copyFile(path.join(import.meta.dir, 'check-browser-import-main.cjs'), path.join(directory, 'main.cjs'));
    await writeFile(
        path.join(directory, 'package.json'),
        '{"name":"browser-import-check","version":"1.0.0","main":"main.cjs"}'
    );
    const binary = (await import('electron')).default as unknown as string;
    const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env;
    for (const phase of ['import', 'verify']) {
        const child = Bun.spawn([binary, directory], {
            env: { ...env, CLOWDY_BROWSER_CHECK_DIR: directory, CLOWDY_BROWSER_CHECK_PHASE: phase },
            stdio: ['ignore', 'inherit', 'inherit'],
        });
        const timeout = setTimeout(() => child.kill('SIGKILL'), 60_000);
        const code = await child.exited;
        clearTimeout(timeout);
        if (code !== 0) {
            process.exitCode = code;
            break;
        }
    }
} finally {
    await rm(directory, { recursive: true, force: true });
}
