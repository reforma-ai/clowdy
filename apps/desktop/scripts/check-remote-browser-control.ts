/**
 * Hidden stock Electron check for CLO-1040 Desktop composition: exercises the real `RemoteBrowserControllers`,
 * `DeviceBrowserAgent`, `DeviceBrowsers`, `BrowserViews`, and `CloudBrowserControlClient` over two disposable
 * transparent non-focusable BrowserWindows, a loopback WebSocket relay, and a loopback proxy/target page.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const directory = await mkdtemp(path.join(tmpdir(), 'clowdy-remote-control-check-'));
try {
    const main = path.resolve(import.meta.dir, '../src/main');
    const entry = path.join(directory, 'entry.ts');
    const modules = {
        BrowserViews: 'browser/browser.ts',
        DeviceBrowsers: 'browser/deviceBrowsers.ts',
        DeviceBrowserAgent: 'browser/deviceBrowserAgent.ts',
        RemoteBrowserControllers: 'browser/remoteBrowserControllers.ts',
        openDeviceBrowserProfile: 'browser/deviceBrowserProfile.ts',
        openBrowserProxy: 'remote/browserProxy.ts',
        CloudBrowserControlClient: 'remote/browserControlCloud.ts',
    };
    await writeFile(
        entry,
        Object.entries(modules)
            .map(([name, file]) => `export { ${name} } from ${JSON.stringify(path.join(main, file))};`)
            .join('\n')
    );
    const bundle = await Bun.build({
        entrypoints: [entry],
        outdir: directory,
        naming: 'bundle.cjs',
        target: 'node',
        format: 'cjs',
        external: ['electron'],
    });
    if (!bundle.success) throw new AggregateError(bundle.logs, 'Remote browser control check could not be built');
    const binary = (await import('electron')).default as unknown as string;
    const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env;
    const child = Bun.spawn([binary, path.join(import.meta.dir, 'check-remote-browser-control-main.cjs')], {
        env: { ...env, CLOWDY_REMOTE_CONTROL_CHECK_DIR: directory },
        stdio: ['ignore', 'inherit', 'inherit'],
    });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 90_000);
    const code = await child.exited;
    clearTimeout(timeout);
    if (code !== 0) process.exitCode = code || 1;
} finally {
    await rm(directory, { recursive: true, force: true });
}
