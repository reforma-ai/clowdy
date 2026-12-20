import { createHash } from 'node:crypto';
import path from 'node:path';
import { $ } from 'bun';

/**
 * Bundles the main process and the preload into `outdir/main/index.cjs` and `outdir/preload/index.cjs`.
 * Electron's sandboxed preload and its main process load CommonJS; everything else is inlined.
 * `Bun.build` inlines `__dirname` as the source directory, so build paths from `app.getAppPath()`.
 * `define` bakes in a release build's constants (`src/main/releaseConfig.ts`); a development bundle has none.
 */
export async function buildMain(outdir: string, define: Record<string, string> = {}): Promise<void> {
    // Standalone release builds need the catalogs too. Share the cache used by dev:prepare.
    const repoRoot = path.resolve(import.meta.dir, '../../..');
    await $`bunx turbo run build --filter=@clowdy/i18n`.cwd(repoRoot);

    const src = path.resolve(import.meta.dir, '../src');
    const presentation = await Bun.build({
        entrypoints: [path.join(src, 'main/authPresentationEntry.ts')],
        target: 'browser',
        format: 'iife',
        minify: true,
    });
    if (!presentation.success) throw new AggregateError(presentation.logs, 'Auth presentation failed to bundle');
    const script = (await presentation.outputs[0]!.text()).trim();
    if (/<\/script/i.test(script)) throw new Error('Auth presentation script cannot be embedded in HTML');

    const stylesRoot = path.join(repoRoot, 'packages/styles/src');
    const [spacing, layout, appearance, lightLogo, darkLogo] = await Promise.all([
        Bun.file(path.join(stylesRoot, 'tokens/variables/primitives-number.css')).text(),
        Bun.file(path.join(stylesRoot, 'auth-layout.css')).text(),
        Bun.file(path.join(src, 'main/authResultPage.css')).text(),
        Bun.file(path.join(repoRoot, 'assets/icon-light.svg')).arrayBuffer(),
        Bun.file(path.join(repoRoot, 'assets/icon-dark.svg')).arrayBuffer(),
    ]);
    const logos = `:root {
        --auth-logo-light: url(data:image/svg+xml;base64,${Buffer.from(lightLogo).toString('base64')});
        --auth-logo-dark: url(data:image/svg+xml;base64,${Buffer.from(darkLogo).toString('base64')});
    }`;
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
            path.join(src, 'preload/spaceFolderRemoval.ts'),
        ],
        root: src,
        outdir,
        naming: '[dir]/[name].cjs',
        target: 'node',
        format: 'cjs',
        external: ['electron'],
        minify: false,
        define: {
            ...define,
            __CLOWDY_AUTH_STYLES__: JSON.stringify([spacing, logos, layout, appearance].join('\n')),
            __CLOWDY_AUTH_SCRIPT__: JSON.stringify(script),
        },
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
        Bun.file(path.join(repoRoot, 'THIRD-PARTY-LICENSES.md'))
    );
}
