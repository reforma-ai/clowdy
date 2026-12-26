/**
 * `bun run dev`: the app, rebuilt as you edit.
 *
 * - The renderer is built by `vite build --watch` into `dist/renderer` and served by the app from `app://clowdy`, as in
 *   a packaged app: the same origin and CSP, and no open port. After each rebuild lands, the app reloads its window
 *   (a marker file in the folder tells it); there is no hot module replacement, so the window's state is lost.
 * - Main and preload are bundled with Bun. A change under `src/main`, `src/preload`, `src/shared`, or `native`
 *   rebuilds them and restarts the app; so does the next save after the app crashed.
 * - Quitting the app ends the session.
 * - The app finds or starts the daemon from this checkout (`apps/daemon`) and leaves it running. It replaces a daemon
 *   whose sources changed, once it has no runs in progress (`src/main/daemonKeeper.ts`).
 *
 * Arguments go to Electron.
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, rmSync, statSync, watch } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { daemonDataDir } from '@clowdy/protocol';
import { $, type Subprocess } from 'bun';

import { DEV_BUILD_MARKER } from '../src/shared/dev';
import { runtimeTargets } from './bun-runtime';
import { buildMain } from './main-bundle';
import { buildNativeComputer } from './native-computer';
import { buildNativeLiveActivity } from './native-live-activity';
import { buildNativeScroll } from './native-scroll';
import { fetchSpeechRuntimes } from './speech-runtime';

// Outside Electron, the `electron` package exports the path to its binary (downloaded on first use).
const electronBinary = (await import('electron')).default as unknown as string;

const desktopRoot = path.resolve(import.meta.dir, '..');
const repoRoot = path.resolve(desktopRoot, '../..');
// The folder the app serves in a development run.
const rendererDir = path.join(desktopRoot, 'dist/renderer');
// `ELECTRON_RUN_AS_NODE` (set by VS Code's extension host, for one) would start Electron as plain Node.
const { ELECTRON_RUN_AS_NODE: _runAsNode, ...inherited } = process.env;
const env = {
    ...inherited,
    CLOWDY_RENDERER_DIR: rendererDir,
    // A dev run keeps its own data folder (`Clowdy Dev`), and starts the daemon with this Bun from this checkout.
    CLOWDY_PROFILE: 'dev',
    // The daemon starts once and keeps running, so this only matters for a daemon this run starts. `fake` plays a scripted demo.
    CLOWDY_ENGINE: process.env.CLOWDY_ENGINE || 'claude',
    CLOWDY_BUN: process.execPath,
    CLOWDY_DAEMON_ENTRY: path.join(repoRoot, 'apps/daemon/src/main.ts'),
    // The app replaces the daemon when these change and it has no runs in progress. The daemon imports `@clowdy/lib/checklist` from `packages/lib` (only by subpath:
    // its lint refuses the root, which pulls in React), and the watch is by folder, so the package is watched whole.
    CLOWDY_DAEMON_WATCH: ['apps/daemon/src', 'packages/protocol/src', 'packages/lib/src']
        .map(folder => path.join(repoRoot, folder))
        .join(path.delimiter),
};
// Vite's own script, run with Node: a `bunx` wrapper would be the process a stop kills on Windows, leaving Vite behind.
const viteBin = path.join(path.dirname(Bun.resolveSync('vite/package.json', desktopRoot)), 'bin/vite.js');
// Electron quits gracefully on SIGTERM; this is how long a restart waits before forcing it.
const QUIT_TIMEOUT_MS = 3_000;
// How long the renderer's folder stays unwritten before a build counts as landed.
const QUIET_MS = 300;
const DEV_APP_BUNDLE_ID = 'app.clowdy.desktop.dev';

let app: Subprocess | null = null;
let stopDevLaunch: (() => Promise<void>) | null = null;
let activeDevRunDir: string | null = null;
let activeDevPidFile: string | null = null;
let renderer: Subprocess | null = null;
let restarts = Promise.resolve();

process.on('SIGINT', () => void stop(130));
process.on('SIGTERM', () => void stop(143));
// However this process ends, its children end with it.
process.on('exit', () => {
    renderer?.kill();
    if (activeDevPidFile) {
        try {
            const pid = Number(readFileSync(activeDevPidFile, 'utf8').trim());
            if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGTERM');
        } catch {
            // PID file may not exist or process may already be gone.
        }
    }
    if (activeDevRunDir) {
        try {
            rmSync(activeDevRunDir, { recursive: true, force: true });
        } catch {
            // Ignore temp cleanup errors during exit.
        }
    }
    app?.kill();
});

// The daemon outlives the app and keeps the engine it started with, so the engine asked for reaches only a daemon this run starts.
if (process.env.CLOWDY_ENGINE && daemonRunning()) {
    console.warn(
        `A daemon is already running and keeps its own engine, so CLOWDY_ENGINE=${process.env.CLOWDY_ENGINE} does not apply to it. To switch: CLOWDY_PROFILE=dev bun run --cwd apps/daemon stop`
    );
}

// The packages the renderer imports, built first (the icon pack is generated); turbo's cache makes a repeat run cheap.
await $`bunx turbo run dev:prepare --filter=${'@clowdy/desktop^...'}`.cwd(repoRoot);

// Start from an empty folder, then never empty it again: files the open page still loads stay in place while a rebuild runs.
await rm(rendererDir, { recursive: true, force: true });
await mkdir(rendererDir, { recursive: true });

let lastWrite = 0;

watch(rendererDir, { recursive: true }, () => {
    lastWrite = Date.now();
});

// Keep the app's development helpers and readable class names, but run production React in the daily app.
// CLOWDY_REACT_DEV=1 restores React's development warnings when investigating a component. Neither mode minifies.
const build = Bun.spawn(
    [
        'node',
        viteBin,
        'build',
        '--watch',
        '--config',
        path.join(desktopRoot, 'vite.config.ts'),
        '--outDir',
        rendererDir,
        '--emptyOutDir=false',
        '--minify=false',
    ],
    {
        cwd: desktopRoot,
        env: {
            ...env,
            CLOWDY_DEV_RENDERER: '1',
            NODE_ENV: process.env.CLOWDY_REACT_DEV === '1' ? 'development' : 'production',
        },
        stdout: 'pipe',
        stderr: 'inherit',
    }
);
let builds = 0;
let firstBuilt!: () => void;
const firstBuild = new Promise<void>(resolve => {
    firstBuilt = resolve;
});

renderer = build;
void build.exited.then(code => {
    console.error(`The renderer build stopped with code ${code}.`);
    void stop(1);
});
void echoBuilds(build.stdout, async () => {
    await landed();
    builds += 1;

    if (builds === 1) {
        firstBuilt();

        return;
    }

    // A rename is one event in the folder itself, which every OS reports to a plain watch.
    await Bun.write(path.join(rendererDir, `${DEV_BUILD_MARKER}.tmp`), String(builds));
    await rename(path.join(rendererDir, `${DEV_BUILD_MARKER}.tmp`), path.join(rendererDir, DEV_BUILD_MARKER));
    console.info('The renderer was rebuilt; reloading the window');
});
await firstBuild;
await startApp();

let pending: ReturnType<typeof setTimeout> | undefined;

// One save can fire several events; restart once they settle. The addon is built before each start.
for (const folder of ['src/main', 'src/preload', 'src/shared', 'native']) {
    watch(path.join(desktopRoot, folder), { recursive: true }, (_event, file) => {
        if (!file || file.endsWith('.test.ts')) return;

        clearTimeout(pending);
        pending = setTimeout(() => {
            restarts = restarts
                .then(async () => {
                    console.info(`${folder}/${file} changed; restarting Clowdy`);
                    await quitApp();
                    await startApp();
                })
                .catch((error: unknown) => console.error('Restart failed:', error));
        }, 200);
    });
}

async function prepareDevLiveActivityApp(target: 'darwin-arm64' | 'darwin-x64'): Promise<string | undefined> {
    const runtimeDir = path.join(desktopRoot, 'runtime', target);
    const appexSrc = path.join(runtimeDir, 'ClowdyLiveActivity.appex');
    const electronAppSuffix = '/Electron.app/Contents/MacOS/Electron';
    if (!existsSync(appexSrc) || !electronBinary.endsWith(electronAppSuffix)) return undefined;

    const electronApp = electronBinary.slice(0, -'/Contents/MacOS/Electron'.length);
    const devApp = path.join(runtimeDir, 'Clowdy Dev.app');
    const stampFile = path.join(runtimeDir, '.clowdy-dev-stamp');
    const appexBinary = path.join(appexSrc, 'Contents/MacOS/ClowdyLiveActivity');
    const stamp = `v3:${electronBinary}:${statSync(appexBinary).mtimeMs}`;

    try {
        if (existsSync(devApp) && existsSync(stampFile) && readFileSync(stampFile, 'utf8') === stamp) {
            return devApp;
        }
    } catch {
        // Rebuild the cloned bundle when the stamp cannot be read.
    }

    await rm(devApp, { recursive: true, force: true });
    await $`cp -cR ${electronApp} ${devApp}`.quiet();

    const infoPlist = path.join(devApp, 'Contents/Info.plist');
    await $`/usr/libexec/PlistBuddy -c ${`Set :CFBundleIdentifier ${DEV_APP_BUNDLE_ID}`} ${infoPlist}`.quiet();
    await $`/usr/libexec/PlistBuddy -c ${'Set :CFBundleName Clowdy Dev'} ${infoPlist}`.quiet();
    await $`/usr/libexec/PlistBuddy -c ${'Delete :NSSupportsLiveActivities'} ${infoPlist}`.nothrow().quiet();
    await $`/usr/libexec/PlistBuddy -c ${'Add :NSSupportsLiveActivities bool true'} ${infoPlist}`.quiet();
    await $`/usr/libexec/PlistBuddy -c ${'Delete :NSSupportsLiveActivitiesFrequentUpdates'} ${infoPlist}`
        .nothrow()
        .quiet();
    await $`/usr/libexec/PlistBuddy -c ${'Add :NSSupportsLiveActivitiesFrequentUpdates bool true'} ${infoPlist}`.quiet();
    await $`/usr/libexec/PlistBuddy -c ${'Delete :CFBundleURLTypes'} ${infoPlist}`.nothrow().quiet();
    await $`/usr/libexec/PlistBuddy -c ${'Add :CFBundleURLTypes array'} ${infoPlist}`.quiet();
    await $`/usr/libexec/PlistBuddy -c ${'Add :CFBundleURLTypes:0 dict'} ${infoPlist}`.quiet();
    await $`/usr/libexec/PlistBuddy -c ${`Add :CFBundleURLTypes:0:CFBundleURLName string ${DEV_APP_BUNDLE_ID}`} ${infoPlist}`.quiet();
    await $`/usr/libexec/PlistBuddy -c ${'Add :CFBundleURLTypes:0:CFBundleURLSchemes array'} ${infoPlist}`.quiet();
    await $`/usr/libexec/PlistBuddy -c ${'Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string clowdy-dev'} ${infoPlist}`.quiet();

    const plugInsDir = path.join(devApp, 'Contents/PlugIns');
    const devAppex = path.join(plugInsDir, 'ClowdyLiveActivity.appex');
    await mkdir(plugInsDir, { recursive: true });
    await $`cp -cR ${appexSrc} ${devAppex}`.quiet();
    await $`/usr/libexec/PlistBuddy -c ${`Set :CFBundleIdentifier ${DEV_APP_BUNDLE_ID}.live-activity`} ${path.join(devAppex, 'Contents/Info.plist')}`.quiet();

    const appexEntitlements = path.join(desktopRoot, 'build/entitlements.mac.appex.plist');
    const devEntitlements = path.join(desktopRoot, 'build/entitlements.mac.inherit.plist');
    await $`codesign --force --sign - --entitlements ${appexEntitlements} ${devAppex}`.quiet();
    await $`codesign --force --sign - --entitlements ${devEntitlements} ${devApp}`.quiet();
    await $`/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f ${devApp}`
        .nothrow()
        .quiet();
    await writeFile(stampFile, stamp, 'utf8');
    return devApp;
}

async function startDevAppViaLaunchServices(devApp: string): Promise<{
    process: Subprocess;
    cleanup: () => Promise<void>;
}> {
    const runDir = await mkdtemp(path.join(tmpdir(), 'clowdy-dev-'));
    const pidFile = path.join(runDir, 'pid');
    const logFile = path.join(runDir, 'output.log');
    await writeFile(logFile, '', 'utf8');
    activeDevRunDir = runDir;
    activeDevPidFile = pidFile;

    const envFlags: string[] = [];
    for (const [key, value] of Object.entries({ ...env, CLOWDY_DEV_PID_FILE: pidFile })) {
        if (value !== undefined && (key.startsWith('CLOWDY_') || key === 'NODE_ENV' || key === 'PATH')) {
            envFlags.push('--env', `${key}=${value}`);
        }
    }

    let offset = 0;
    const flushLog = () => {
        try {
            const size = statSync(logFile).size;
            if (size <= offset) return;
            const fd = openSync(logFile, 'r');
            try {
                const buf = Buffer.allocUnsafe(size - offset);
                const read = readSync(fd, buf, 0, buf.length, offset);
                offset += read;
                if (read > 0) process.stdout.write(buf.subarray(0, read));
            } finally {
                closeSync(fd);
            }
        } catch {
            // Log file may already be cleaned up during shutdown.
        }
    };
    const tailTimer = setInterval(flushLog, 120);

    const started = Bun.spawn(
        [
            'open',
            '-n',
            '-W',
            '-g',
            '-o',
            logFile,
            '--stderr',
            logFile,
            ...envFlags,
            devApp,
            '--args',
            desktopRoot,
            ...process.argv.slice(2),
        ],
        { cwd: desktopRoot, stdout: 'ignore', stderr: 'inherit' }
    );

    const devBinary = path.join(devApp, 'Contents/MacOS/Electron');
    const cleanup = async () => {
        clearInterval(tailTimer);
        flushLog();
        try {
            if (started.exitCode === null) {
                let pid = Number.NaN;
                for (let attempt = 0; attempt < 20; attempt++) {
                    if (existsSync(pidFile)) {
                        const parsed = Number(readFileSync(pidFile, 'utf8').trim());
                        if (Number.isInteger(parsed) && parsed > 0) {
                            pid = parsed;
                            break;
                        }
                    }
                    if (started.exitCode !== null) break;
                    await Bun.sleep(25);
                }

                if (Number.isInteger(pid) && pid > 0) {
                    try {
                        process.kill(pid, 'SIGTERM');
                    } catch {
                        // Process already exited.
                    }
                    const forced = setTimeout(() => {
                        try {
                            process.kill(pid, 'SIGKILL');
                        } catch {
                            // Already gone.
                        }
                    }, QUIT_TIMEOUT_MS);
                    await started.exited;
                    clearTimeout(forced);
                } else if (started.exitCode === null) {
                    await $`pkill -TERM -f ${devBinary}`.nothrow().quiet();
                    const forced = setTimeout(() => {
                        void $`pkill -KILL -f ${devBinary}`.nothrow().quiet();
                        started.kill('SIGKILL');
                    }, QUIT_TIMEOUT_MS);
                    await started.exited;
                    clearTimeout(forced);
                }
            } else {
                await started.exited;
            }
        } catch {
            started.kill('SIGTERM');
            await started.exited;
        } finally {
            if (activeDevRunDir === runDir) activeDevRunDir = null;
            if (activeDevPidFile === pidFile) activeDevPidFile = null;
            await rm(runDir, { recursive: true, force: true });
        }
    };

    return { process: started, cleanup };
}

async function startApp(): Promise<void> {
    let devApp: string | undefined;
    try {
        if (process.platform === 'darwin') {
            const macTarget = `darwin-${process.arch}` as 'darwin-arm64' | 'darwin-x64';
            await buildNativeScroll([macTarget]);
            await buildNativeComputer([macTarget]);
            await buildNativeLiveActivity([macTarget]);
            devApp = await prepareDevLiveActivityApp(macTarget);
        }
        // Dictation loads the recognizer from the checkout; a failed download leaves dictation unsupported, not the app unbuilt.
        await Promise.resolve()
            .then(() => fetchSpeechRuntimes(runtimeTargets([])))
            .catch((error: unknown) =>
                console.warn('The speech runtime did not download; dictation is unavailable in this run:', error)
            );
        const revision = await $`git rev-parse --short=8 HEAD`.cwd(repoRoot).quiet().nothrow();
        await buildMain(path.join(desktopRoot, 'dist'), {
            ...(revision.exitCode === 0 && {
                __CLOWDY_DEV_REVISION__: JSON.stringify(revision.text().trim()),
            }),
        });
    } catch (error) {
        console.error(error);
        console.error('Main, preload, or the native addon did not build; save a fix to try again.');

        return;
    }

    let started: Subprocess;
    if (devApp) {
        const launched = await startDevAppViaLaunchServices(devApp);
        started = launched.process;
        stopDevLaunch = launched.cleanup;
    } else {
        stopDevLaunch = null;
        started = Bun.spawn([electronBinary, '.', ...process.argv.slice(2)], {
            cwd: desktopRoot,
            env,
            stdio: ['inherit', 'inherit', 'inherit'],
        });
    }

    app = started;
    void started.exited.then(async code => {
        // A restart has already let go of it.
        if (app !== started) return;

        app = null;
        const cleanup = stopDevLaunch;
        stopDevLaunch = null;
        await cleanup?.();

        // Quitting the app ends the session; a crash waits for a fix.
        if (code === 0) process.exit(0);

        console.error(
            `Clowdy exited with code ${code}; save a fix under src/main, src/preload, src/shared, or native to start it again.`
        );
    });
}

async function quitApp(): Promise<void> {
    const running = app;
    const cleanup = stopDevLaunch;

    app = null;
    stopDevLaunch = null;

    if (cleanup) {
        await cleanup();
        return;
    }
    if (!running) return;

    running.kill('SIGTERM');

    const forced = setTimeout(() => running.kill('SIGKILL'), QUIT_TIMEOUT_MS);

    await running.exited;
    clearTimeout(forced);
}

/** True when `daemon.json` of this run's data folder names a live process. */
function daemonRunning(): boolean {
    try {
        const file = path.join(daemonDataDir({ platform: process.platform, home: homedir(), env }), 'daemon.json');

        process.kill((JSON.parse(readFileSync(file, 'utf8')) as { pid: number }).pid, 0);

        return true;
    } catch {
        return false;
    }
}

/** Passes the renderer build's output through and runs `built` after each build, one at a time. */
async function echoBuilds(output: ReadableStream<Uint8Array>, built: () => Promise<void>): Promise<void> {
    const decoder = new TextDecoder();
    let queue = Promise.resolve();

    for await (const chunk of output) {
        const text = decoder.decode(chunk, { stream: true });

        process.stdout.write(text);

        if (text.includes('built in')) queue = queue.then(built).catch((error: unknown) => console.error(error));
    }
}

/** Vite reports a build before every file may have landed on disk; this waits for the folder to go quiet. */
async function landed(): Promise<void> {
    while (Date.now() - lastWrite < QUIET_MS) await Bun.sleep(QUIET_MS / 2);
}

async function stop(code: number): Promise<never> {
    renderer?.kill();
    await quitApp();
    process.exit(code);
}
