/**
 * Check native tabs that browse through another device: the real manager, profile, views and proxy over two stand-in devices, in a hidden window of an isolated
 * Electron profile. A local HTTP server on the same address and a local UDP port must hear nothing from
 * them. It does not observe DNS, or WebRTC over TCP.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const directory = await mkdtemp(path.join(tmpdir(), 'clowdy-device-browser-check-'));
try {
    const main = path.resolve(import.meta.dir, '../src/main');
    const entry = path.join(directory, 'entry.ts');
    await writeFile(
        entry,
        [
            `export { BrowserViews } from ${JSON.stringify(path.join(main, 'browser/browser.ts'))};`,
            `export { DeviceBrowsers } from ${JSON.stringify(path.join(main, 'browser/deviceBrowsers.ts'))};`,
            `export { openDeviceBrowserProfile } from ${JSON.stringify(path.join(main, 'browser/deviceBrowserProfile.ts'))};`,
            `export { openBrowserProxy } from ${JSON.stringify(path.join(main, 'remote/browserProxy.ts'))};`,
        ].join('\n')
    );
    const bundle = await Bun.build({
        entrypoints: [entry],
        outdir: directory,
        naming: 'device.cjs',
        target: 'node',
        format: 'cjs',
        external: ['electron'],
    });
    if (!bundle.success) throw new AggregateError(bundle.logs, 'Device browser check could not be built');
    const binary = (await import('electron')).default as unknown as string;
    const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = process.env;
    const child = Bun.spawn([binary, path.join(import.meta.dir, 'check-browser-device-main.cjs')], {
        env: { ...env, CLOWDY_BROWSER_CHECK_DIR: directory },
        stdio: ['ignore', 'inherit', 'inherit'],
    });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 120_000);
    const code = await child.exited;
    clearTimeout(timeout);
    if (code !== 0) process.exitCode = code || 1;
} finally {
    await rm(directory, { recursive: true, force: true });
}
