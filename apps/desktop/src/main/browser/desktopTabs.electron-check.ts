/**
 * Runs the real `BrowserViews`, `BrowserAgent`, `TabDebugger`, `TabEmulation` and `DesktopTabs` client
 * against a local fake daemon WebSocket in an isolated Electron profile.
 * Run via: `clowdy with-lock tests -- bun apps/desktop/src/main/browser/desktopTabs.electron-check.ts`
 */
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(here, '../../..');
const require = createRequire(path.join(desktop, 'package.json'));

async function main(): Promise<void> {
    const directory = await mkdtemp(path.join(tmpdir(), 'clowdy-desktop-tabs-check-'));
    try {
        for (const [source, name] of [
            ['src/main/browser/browser.ts', 'views.cjs'],
            ['src/main/browser/browserAgent.ts', 'agent.cjs'],
            ['src/main/browser/desktopTabs.ts', 'desktop-tabs.cjs'],
        ]) {
            const built = spawnSync(
                'bun',
                [
                    'build',
                    path.join(desktop, source),
                    '--outfile',
                    path.join(directory, name),
                    '--target',
                    'node',
                    '--format',
                    'cjs',
                    '--external',
                    'electron',
                ],
                { cwd: desktop, stdio: 'inherit' }
            );
            if (built.status !== 0) throw new Error(`Failed to bundle ${name}`);
        }
        const electronBinary = require('electron') as string;
        const { ELECTRON_RUN_AS_NODE: _node, ...env } = process.env;
        const run = spawnSync(electronBinary, [path.join(here, 'desktopTabs.electron-main.cjs')], {
            env: { ...env, CLOWDY_DESKTOP_TABS_CHECK_DIR: directory },
            stdio: 'inherit',
            timeout: 90_000,
        });
        if (run.error) throw run.error;
        if (run.status !== 0) process.exitCode = run.status ?? 1;
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

void main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
