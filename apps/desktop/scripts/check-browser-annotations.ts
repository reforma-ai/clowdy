/** Exercise native annotation capture in a hidden, isolated Electron candidate. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const directory = await mkdtemp(path.join(tmpdir(), 'clowdy-browser-annotation-check-'));
let front: string[] | undefined;
const focusHelper = path.join(directory, 'focus-check');
try {
    if (process.env.CLOWDY_ANNOTATION_VISIBLE === '1') {
        if (process.platform !== 'darwin') throw new Error('Physical focus fixture currently supports macOS');
        const build = Bun.spawnSync([
            'swiftc',
            path.resolve(import.meta.dir, 'check-browser-annotation-focus.swift'),
            '-o',
            focusHelper,
        ]);
        if (build.exitCode !== 0) throw new Error(new TextDecoder().decode(build.stderr));
        front = new TextDecoder()
            .decode(Bun.spawnSync([focusHelper, 'front']).stdout)
            .trim()
            .split(/\s+/);
    }
    const bundle = await Bun.build({
        entrypoints: [path.resolve(import.meta.dir, '../src/main/browser/browserAnnotationController.ts')],
        outdir: directory,
        naming: 'annotations.cjs',
        target: 'node',
        format: 'cjs',
        external: ['electron'],
    });
    if (!bundle.success) throw new AggregateError(bundle.logs, 'Annotation fixture could not be built');
    const evidenceBundle = await Bun.build({
        entrypoints: [path.resolve(import.meta.dir, '../../../packages/protocol/src/browserAnnotationEvidence.ts')],
        outdir: directory,
        naming: 'evidence.cjs',
        target: 'node',
        format: 'cjs',
    });
    if (!evidenceBundle.success) throw new AggregateError(evidenceBundle.logs, 'Evidence fixture could not be built');
    const overlayBundle = await Bun.build({
        entrypoints: [path.resolve(import.meta.dir, '../src/main/askOverlay.ts')],
        outdir: directory,
        naming: 'overlay.cjs',
        target: 'node',
        format: 'cjs',
        external: ['electron'],
    });
    if (process.env.CLOWDY_ANNOTATION_REAL_SHOTS) {
        const nativeSurface = await Bun.build({
            entrypoints: [path.resolve(import.meta.dir, '../src/main/browser/annotationSurface.ts')],
            outdir: directory,
            naming: 'annotation-native.cjs',
            target: 'node',
            format: 'cjs',
            external: ['electron'],
        });
        const nativePreload = await Bun.build({
            entrypoints: [path.resolve(import.meta.dir, '../src/preload/annotationSurface.ts')],
            outdir: directory,
            naming: 'annotation-preload.cjs',
            target: 'node',
            format: 'cjs',
            external: ['electron'],
        });
        if (!nativeSurface.success || !nativePreload.success)
            throw new Error('Native annotation surface fixture build failed');
        const { build } = await import('vite');
        const config = (await import('../vite.config')).default;
        await build({
            ...config,
            configFile: false,
            build: {
                ...config.build,
                outDir: directory,
                emptyOutDir: false,
                rollupOptions: {
                    input: {
                        real: path.resolve(import.meta.dir, 'check-browser-annotation-real.tsx'),
                        'annotation-overlay': path.resolve(import.meta.dir, '../src/renderer/annotation-overlay.tsx'),
                    },
                    output: { entryFileNames: '[name].js', assetFileNames: '[name][extname]' },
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
        contextBridge.exposeInMainWorld('desktop', { annotationSurface: {
            set:(id,model,bounds)=>ipcRenderer.invoke('desktop:annotation-surface-set',id,model,bounds),
            onAction:listener=>{const handler=(_event,id,action)=>listener(id,action);ipcRenderer.on('desktop:annotation-surface-action',handler);return ()=>ipcRenderer.removeListener('desktop:annotation-surface-action',handler);}
        }, surfaceOverlay: {
            setBounds: (id, bounds, options) => ipcRenderer.invoke('desktop:surface-overlay-bounds', id, bounds, options)
        } });
    `
    );
    await writeFile(
        path.join(directory, 'page.html'),
        `<!doctype html><style>body{margin:0}button{position:absolute;left:20px;top:20px;width:120px;height:40px;cursor:pointer}button:hover{color:red}p{position:absolute;left:20px;top:100px;width:180px;font:20px monospace;margin:0}.region{position:absolute;left:240px;top:20px;width:180px;height:200px;background:#ddd}</style>
        <button onclick="window.clicks=(window.clicks||0)+1">Click me</button><p>Annotate this <span>multiline paragraph</span> with <strong>text</strong></p><div class="region"></div><div class="edge" style="position:absolute;left:560px;top:240px;width:40px;height:40px;background:#ccc"></div>`
    );
    const binary = (await import('electron')).default as unknown as string;
    const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env;
    const child = Bun.spawn([binary, path.join(import.meta.dir, 'check-browser-annotations-main.cjs')], {
        env: { ...env, CLOWDY_ANNOTATION_CHECK_DIR: directory, CLOWDY_FOCUS_HELPER: focusHelper },
        stdio: ['ignore', 'inherit', 'inherit'],
    });
    const timeout = setTimeout(
        () => child.kill('SIGKILL'),
        process.env.CLOWDY_ANNOTATION_VISIBLE === '1' ? 90_000 : 30_000
    );
    const code = await child.exited;
    clearTimeout(timeout);
    if (code !== 0) process.exitCode = code;
} finally {
    const activeAtLaunch = Bun.file(path.join(directory, 'front-focus.txt'));
    if (await activeAtLaunch.exists()) front = (await activeAtLaunch.text()).trim().split(/\s+/);
    if (front?.length === 3 && front[0] !== '0') {
        Bun.spawnSync([focusHelper, 'restore', ...front]);
        await new Promise(resolve => setTimeout(resolve, 200));
        const restored = new TextDecoder()
            .decode(Bun.spawnSync([focusHelper, 'front']).stdout)
            .trim()
            .split(/\s+/)[0];
        console.log(
            restored === front[0]
                ? 'Restored pre-candidate foreground application'
                : 'Requested foreground restoration; foreground application changed independently'
        );
    }
    await rm(directory, { recursive: true, force: true });
}
