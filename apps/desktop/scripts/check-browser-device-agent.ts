/**
 * Check an agent on native tabs of another device: the real executor, manager, profiles, views and proxies over two stand-in devices, in windows that are transparent,
 * ignore input and cannot take focus. The authenticated connection of a device is a stand-in, and so is what the panel shows.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const directory = await mkdtemp(path.join(tmpdir(), 'clowdy-device-agent-check-'));
try {
    const main = path.resolve(import.meta.dir, '../src/main');
    const entry = path.join(directory, 'entry.ts');
    const modules = {
        BrowserViews: 'browser/browser.ts',
        DeviceBrowsers: 'browser/deviceBrowsers.ts',
        DeviceBrowserAgent: 'browser/deviceBrowserAgent.ts',
        openDeviceBrowserProfile: 'browser/deviceBrowserProfile.ts',
        openBrowserProxy: 'remote/browserProxy.ts',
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
        naming: 'device.cjs',
        target: 'node',
        format: 'cjs',
        external: ['electron'],
    });
    if (!bundle.success) throw new AggregateError(bundle.logs, 'Device agent check could not be built');
    const binary = (await import('electron')).default as unknown as string;
    const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env;
    const child = Bun.spawn([binary, path.join(import.meta.dir, 'check-browser-device-agent-main.cjs')], {
        env: { ...env, CLOWDY_BROWSER_CHECK_DIR: directory },
        stdio: ['ignore', 'inherit', 'inherit'],
    });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 90_000);
    const code = await child.exited;
    clearTimeout(timeout);
    if (code !== 0) process.exitCode = code || 1;
} finally {
    await rm(directory, { recursive: true, force: true });
}
