import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const directory = await mkdtemp(path.join(tmpdir(), 'clowdy-thumbnail-check-'));
try {
    const bundle = await Bun.build({
        entrypoints: [path.join(import.meta.dir, 'check-browser-thumbnail-main.ts')],
        outdir: directory,
        naming: 'thumbnail.cjs',
        target: 'node',
        format: 'cjs',
        external: ['electron'],
    });
    if (!bundle.success) throw new AggregateError(bundle.logs, 'Thumbnail fixture build failed');
    const binary = (await import('electron')).default as unknown as string;
    const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env;
    const child = Bun.spawn([binary, path.join(directory, 'thumbnail.cjs'), `--user-data-dir=${directory}/profile`], {
        env,
        stdio: ['ignore', 'inherit', 'inherit'],
    });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 20_000);
    try {
        process.exitCode = await child.exited;
    } finally {
        clearTimeout(timeout);
    }
} finally {
    await rm(directory, { recursive: true, force: true });
}
