/** Exercise native annotation capture in a hidden, isolated Electron candidate. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const directory = await mkdtemp(path.join(tmpdir(), 'clowdy-browser-annotation-check-'));
try {
    const bundle = await Bun.build({
        entrypoints: [path.resolve(import.meta.dir, '../src/main/browser/browserAnnotationController.ts')],
        outdir: directory,
        naming: 'annotations.cjs',
        target: 'node',
        format: 'cjs',
        external: ['electron'],
    });
    if (!bundle.success) throw new AggregateError(bundle.logs, 'Annotation fixture could not be built');
    const overlayBundle = await Bun.build({
        entrypoints: [path.resolve(import.meta.dir, '../src/main/askOverlay.ts')],
        outdir: directory,
        naming: 'overlay.cjs',
        target: 'node',
        format: 'cjs',
        external: ['electron'],
    });
    if (process.env.CLOWDY_ANNOTATION_REAL_SHOTS) {
        const { build } = await import('vite');
        await build({
            configFile: path.resolve(import.meta.dir, '../vite.config.ts'),
            build: {
                outDir: directory,
                emptyOutDir: false,
                rollupOptions: {
                    input: path.resolve(import.meta.dir, 'check-browser-annotation-real.tsx'),
                    output: { entryFileNames: 'real.js', assetFileNames: '[name][extname]' },
                },
            },
        });
    }
    const surfaceBundle = await Bun.build({
        entrypoints: [path.resolve(import.meta.dir, 'check-browser-annotation-surface.tsx')],
        outdir: directory,
        naming: 'surface.js',
        target: 'browser',
    });
    if (!overlayBundle.success || !surfaceBundle.success) throw new Error('Overlay fixture could not be built');
    await writeFile(
        path.join(directory, 'surface-preload.cjs'),
        `
        const { contextBridge, ipcRenderer } = require('electron');
        contextBridge.exposeInMainWorld('fixture', { command: command => ipcRenderer.invoke('fixture:annotation', command) });
        contextBridge.exposeInMainWorld('desktop', { surfaceOverlay: {
            setBounds: (id, bounds, options) => ipcRenderer.invoke('desktop:surface-overlay-bounds', id, bounds, options)
        } });
    `
    );
    await writeFile(
        path.join(directory, 'page.html'),
        `<!doctype html><style>body{margin:0}button{position:absolute;left:20px;top:20px;width:120px;height:40px;cursor:pointer}button:hover{color:red}p{position:absolute;left:20px;top:100px;width:180px;font:20px monospace;margin:0}.region{position:absolute;left:240px;top:20px;width:180px;height:200px;background:#ddd}</style>
        <button onclick="window.clicks=(window.clicks||0)+1">Click me</button><p>Annotate this multiline paragraph with text</p><div class="region"></div>`
    );
    const binary = (await import('electron')).default as unknown as string;
    const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env;
    const child = Bun.spawn([binary, path.join(import.meta.dir, 'check-browser-annotations-main.cjs')], {
        env: { ...env, CLOWDY_ANNOTATION_CHECK_DIR: directory },
        stdio: ['ignore', 'inherit', 'inherit'],
    });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000);
    const code = await child.exited;
    clearTimeout(timeout);
    if (code !== 0) process.exitCode = code;
} finally {
    await rm(directory, { recursive: true, force: true });
}
