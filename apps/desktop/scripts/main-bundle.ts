import { createHash } from 'node:crypto';
import path from 'node:path';

/**
 * Bundles the main process and the preload into `outdir/main/index.cjs` and `outdir/preload/index.cjs`.
 * Electron's sandboxed preload and its main process load CommonJS; everything else is inlined.
 * `Bun.build` inlines `__dirname` as the source directory, so build paths from `app.getAppPath()`.
 * `define` bakes in a release build's constants (`src/main/releaseConfig.ts`); a development bundle has none.
 */
export async function buildMain(outdir: string, define: Record<string, string> = {}): Promise<void> {
    // Release jobs call build.ts directly after install; ignored generated catalogs are absent there.
    // Keep preparation here so dev and isolated checks use the same shell entry point.
    const preparation = Bun.spawn(
        [process.execPath, 'run', '--cwd', path.resolve(import.meta.dir, '../../../packages/i18n'), 'build'],
        { stdout: 'inherit', stderr: 'inherit' }
    );
    const preparationCode = await preparation.exited;
    if (preparationCode !== 0) throw new Error(`Shell locale preparation failed with exit ${preparationCode}`);

    const src = path.resolve(import.meta.dir, '../src');
    const result = await Bun.build({
        entrypoints: [
            path.join(src, 'main/index.ts'),
            path.join(src, 'main/browser/browser-import/firefoxStorageWorker.ts'),
            path.join(src, 'main/speech/speechWorker.ts'),
            path.join(src, 'main/speech/voiceWorker.ts'),
            path.join(src, 'preload/index.ts'),
            path.join(src, 'preload/browserPopup.ts'),
            path.join(src, 'preload/browserCapture.ts'),
            path.join(src, 'preload/annotationSurface.ts'),
        ],
        root: src,
        outdir,
        naming: '[dir]/[name].cjs',
        target: 'node',
        format: 'cjs',
        external: ['electron'],
        minify: false,
        define,
    });

    if (!result.success) throw new AggregateError(result.logs, 'Main or preload failed to bundle');
    for (const file of ['silero_vad.onnx', 'LICENSE', 'SOURCE.md']) {
        const source = await Bun.file(path.join(src, 'main/speech/vad', file)).arrayBuffer();
        if (
            file === 'silero_vad.onnx' &&
            createHash('sha256').update(new Uint8Array(source)).digest('hex') !==
                '2623a2953f6ff3d2c1e61740c6cdb7168133479b267dfef114a4a3cc5bdd788f'
        )
            throw new Error('Bundled Silero VAD model failed its integrity check');
        await Bun.write(path.join(outdir, 'main/speech/vad', file), source);
    }
    await Bun.write(
        path.join(outdir, 'main/BB-LICENSE.txt'),
        Bun.file(path.join(src, 'main/browser/browser-import/BB-LICENSE.txt'))
    );
    await Bun.write(
        path.join(outdir, 'main/THIRD-PARTY-LICENSES.md'),
        Bun.file(path.resolve(import.meta.dir, '../../../THIRD-PARTY-LICENSES.md'))
    );
}
