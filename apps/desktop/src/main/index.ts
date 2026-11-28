import { watch } from 'node:fs';
import { release } from 'node:os';
import path from 'node:path';
import { PROTOCOL_VERSION } from '@clowdy/protocol';
import {
    app,
    BrowserWindow,
    ClipboardItem,
    clipboard,
    dialog,
    ipcMain,
    Menu,
    type MessageBoxOptions,
    nativeImage,
    nativeTheme,
    net,
    protocol,
    session,
    shell,
    autoUpdater as squirrel,
} from 'electron';
import { autoUpdater } from 'electron-updater';

import { IPC_CHANNELS, type UpdateStatus } from '../shared/bridge';
import { DEV_BUILD_MARKER } from '../shared/dev';
import { REMOTE_CHANNELS, type RemoteStatus } from '../shared/remote';
import { createAppIcon } from './appIcon';
import { type BootWindow, showBootWindow } from './bootWindow';
import { bundleRuntime, installBun, installedRipgrep, pruneBunCopies, updatesDir } from './bundle';
import { createClipboardFiles, systemClipboardFilesDeps } from './clipboardFiles';
import {
    attachDaemon,
    currentContext,
    type DaemonContext,
    type DaemonRuntime,
    daemonAddress,
    ensureDaemon,
    environmentRuntime,
    findRunning,
} from './daemon';
import { showDaemonError } from './daemonDialog';
import { daemonHoldsLock } from './daemonFiles';
import {
    type DaemonKeeper,
    daemonBundle,
    fromOlderBundle,
    type KeeperOptions,
    keepDaemonFresh,
    newestSourceTime,
    sourcesChangedSince,
} from './daemonKeeper';
import { registerIpc } from './ipc';
import { createAppMenu } from './menu';
import { attachNativeScroll } from './nativeScroll';
import { createOpenWith, systemOpenWithDeps } from './openWith';
import { createOta, type Ota, type RunningBundle } from './ota';
import { createProtocolHandler } from './protocol';
import { type ReleaseConfig, releaseConfig } from './releaseConfig';
import { createRemoteService, type RemoteService } from './remote';
import { askAtLaunch } from './remote/dialog';
import {
    APP_ORIGIN,
    APP_SCHEME,
    appScheme,
    captionSymbolColor,
    hasLaunchSwitches,
    lockNavigation,
    restrictPermissions,
    windowOptions,
    windowsBuild,
} from './security';
import { createUpdater } from './updater';

const OTA_CHECK_INTERVAL_MS = 60 * 60_000;
/** How long the app waits at launch for the remote environment it was left on, before it asks what to do. */
const REMOTE_LAUNCH_TIMEOUT_MS = 20_000;

/**
 * The renderer's files, served from `app://clowdy` in every run, so a development run has the same origin, the same
 * CSP and no open port, as the packaged app. A development run names the folder in `CLOWDY_RENDERER_DIR`;
 * an installed OTA bundle brings its own (`ota.ts`).
 */
const ownRendererRoot = app.isPackaged
    ? path.join(app.getAppPath(), 'renderer')
    : (process.env.CLOWDY_RENDERER_DIR ?? path.join(app.getAppPath(), 'dist/renderer'));
const trustedOrigin = APP_ORIGIN;

/** The editors, terminals and file managers a folder or a file can be opened in: the page asks which this computer has, and which one to use. */
const openWith = createOpenWith(
    systemOpenWithDeps(
        path => shell.openPath(path),
        createAppIcon({
            platform: process.platform,
            thumbnail: (file, size) => nativeImage.createThumbnailFromPath(file, { width: size, height: size }),
            fileIcon: file => app.getFileIcon(file, { size: 'normal' }),
        }),
        path => shell.showItemInFolder(path)
    )
);

/** The files and folders on the system clipboard: copied in the app they paste into Finder or Explorer, and copied there they paste into the file tree. */
const clipboardFiles = createClipboardFiles(systemClipboardFilesDeps(clipboard, ClipboardItem));

/** What the app knows about its updates, which Settings > About reads; every window is told when it changes. */
const updateStatus: UpdateStatus = { shell: app.getVersion(), bundle: 0, ready: null, daemonWaiting: false };

function changeUpdateStatus(change: Partial<UpdateStatus>): void {
    Object.assign(updateStatus, change);
    BrowserWindow.getAllWindows().forEach(window =>
        window.webContents.send(IPC_CHANNELS.updateStatus, { ...updateStatus })
    );
}

if (app.isPackaged && hasLaunchSwitches(process.argv.slice(1))) {
    console.error('Clowdy does not start with command-line switches.');
    app.exit(1);
} else if (!app.requestSingleInstanceLock()) {
    // The running instance comes forward (`second-instance`); this one has nothing to do.
    console.info('Clowdy is already running; switching to it.');
    app.quit();
} else {
    start();
}

function start(): void {
    protocol.registerSchemesAsPrivileged([appScheme]);
    // The ID the installer gives its shortcuts (`appId`), so Windows groups the window and notifications under them.
    if (process.platform === 'win32') app.setAppUserModelId('app.clowdy.desktop');

    // False while the first window waits for the daemon (up to 15 s). macOS sends `activate` at launch, and a window
    // opened then would load without a daemon and be followed by a second one.
    let firstWindowOpen = false;

    app.on('web-contents-created', (_event, contents) => {
        lockNavigation(contents, trustedOrigin, url => void shell.openExternal(url));
    });

    // On macOS the app outlives its window, so a second launch may find none.
    app.on('second-instance', () => {
        const [window] = BrowserWindow.getAllWindows();

        if (!window) {
            if (firstWindowOpen) openWindow();

            return;
        }

        if (window.isMinimized()) window.restore();
        window.focus();
    });

    // Closing the last window quits, except on macOS where the app stays in the Dock.
    app.on('window-all-closed', () => {
        if (process.platform !== 'darwin') app.quit();
    });

    app.on('activate', () => {
        if (firstWindowOpen && BrowserWindow.getAllWindows().length === 0) openWindow();
    });

    void app.whenReady().then(async () => {
        restrictPermissions(session.defaultSession, trustedOrigin);
        Menu.setApplicationMenu(createAppMenu());

        const release = releaseConfig(app.isPackaged, process.env);
        // The environments of remote hosts and the tunnel to the one in use. Made first: a relaunch ends its `ssh` too.
        const remote = await createRemoteService({
            dir: path.join(app.getPath('userData'), 'remote'),
            // A window asks `getDaemon` as it loads, so loading again is how it moves to another daemon.
            reloadWindows: () => BrowserWindow.getAllWindows().forEach(window => window.webContents.reload()),
            daemonChanged: address =>
                BrowserWindow.getAllWindows().forEach(window =>
                    window.webContents.send(IPC_CHANNELS.daemonChanged, address)
                ),
            log: message => console.info(`[remote] ${message}`),
        });

        remote.onChange(state =>
            BrowserWindow.getAllWindows().forEach(window => window.webContents.send(REMOTE_CHANNELS.changed, state))
        );
        // No `ssh` outlives the app: not a quit, not a relaunch for an update (which skips `before-quit`).
        app.on('before-quit', () => remote.dispose());

        const { dataDir } = currentContext();
        const updates = updatesDir(dataDir);
        let runtimeError: unknown;
        const ota = createOta({
            updates,
            dataDir,
            own: { version: 0, rendererRoot: ownRendererRoot, dir: null, rendererFiles: null },
            shellVersion: app.getVersion(),
            protocol: PROTOCOL_VERSION,
            publicKey: release.otaPublicKey,
            feed: release.otaFeed,
            bootstrapFeed: release.repo
                ? `https://github.com/${release.repo}/releases/download/v${app.getVersion()}`
                : '',
            fetch: (url, init) => net.fetch(url, init),
            daemonVersion: async () => {
                const context = currentContext();
                const running = await findRunning(context);

                if (running) return daemonBundle(running.health);

                // Busy past its health check's timeout, or still starting: it may run from any bundle.
                if (await daemonHoldsLock(context.dataDir)) throw new Error('A daemon runs but does not answer');

                return undefined;
            },
            relaunch: () => {
                // `app.exit` skips the shutdown that writes the page's recent storage (what the UI remembers) to disk.
                session.defaultSession.flushStorageData();
                remote.dispose();
                app.relaunch();
                app.exit(0);
            },
            onInstalled: version => changeUpdateStatus({ ready: version }),
            log: message => console.info(message),
        });
        // Fixed for the life of the process, so the renderer's lazy chunks never mix bundles.
        let bundle = await ota.choose();
        let boot: BootWindow | undefined;

        if (app.isPackaged && !bundle.dir) {
            boot = showBootWindow();
            while (!bundle.dir) {
                try {
                    await ota.bootstrap(fraction => boot?.progress(fraction));
                    bundle = await ota.choose();
                    if (!bundle.dir) throw new Error('The downloaded bundle could not be opened');
                } catch (error) {
                    console.error('Could not download a compatible bundle:', error);
                    const answer = await dialog.showMessageBox({
                        type: 'error',
                        title: 'Clowdy',
                        message: 'Could not download Clowdy',
                        detail: 'Check your connection and try again',
                        buttons: ['Retry', 'Quit'],
                        defaultId: 0,
                        cancelId: 1,
                        noLink: true,
                    });
                    if (answer.response !== 0) {
                        app.quit();
                        return;
                    }
                }
            }
        } else if (!app.isPackaged && (await ota.catchUp(fraction => (boot ??= showBootWindow()).progress(fraction)))) {
            bundle = await ota.choose();
        }

        // macOS shows it after the shell version: "Version 0.2.0 (Bundle 1234)".
        if (bundle.version) app.setAboutPanelOptions({ version: `Bundle ${bundle.version}` });

        changeUpdateStatus({ bundle: bundle.version });

        protocol.handle(APP_SCHEME, createProtocolHandler(bundle.rendererRoot, bundle.rendererFiles));

        if (!app.isPackaged && !bundle.dir) reloadAfterRendererBuilds(bundle.rendererRoot);

        const runtime = await daemonRuntime(bundle, updates).catch((error: unknown) => {
            console.error('The daemon cannot be prepared:', error);
            runtimeError ??= error;

            return undefined;
        });
        const context = currentContext(runtime);
        // Set when the keeper starts, below; a page cannot ask for a replacement before it has loaded.
        let keeper: DaemonKeeper | undefined;

        registerIpc(ipcMain, trustedOrigin, {
            setThemeSource: theme => {
                nativeTheme.themeSource = theme;
            },
            // Asked on every page load, so a daemon the person restarted is found again by reloading the window.
            getDaemon: async () => {
                // On a remote environment the window talks to the tunnel; this machine's own daemon keeps running untouched.
                const tunnel = remote.address();

                if (tunnel) return tunnel;

                const info = await attachDaemon(context);

                return info && daemonAddress(info);
            },
            ready: () => ota.ready(),
            restartToUpdate: () => ota.restart(),
            getUpdateStatus: () => ({ ...updateStatus }),
            replaceDaemon: async () => void (await keeper?.replaceNow()),
            listOpenApps: openWith.listApps,
            openPath: openWith.openPath,
            readClipboardFiles: clipboardFiles.read,
            writeClipboardFiles: clipboardFiles.write,
            pasteClipboardFiles: clipboardFiles.paste,
            remote,
        });

        /**
         * A daemon is up, maybe one this app started (`ours`): a bundle whose daemon it is has proven it, and copies
         * nothing runs from any more can go.
         */
        const daemonUp = async (ours: boolean) => {
            const running = await findRunning(context);

            await ota.daemonUp(running && daemonBundle(running.health));
            await ota.prune();

            // A development run's Bun is the checkout's.
            if (ours && app.isPackaged && runtime) await pruneBunCopies(updates, runtime.bun);
        };
        /**
         * No daemon came up: on the chosen bundle's first daemon start, that sends the app back to the previous bundle.
         * Resolves true when it relaunches.
         */
        const daemonDown = async () => {
            try {
                return Boolean(runtime) && !(await findRunning(context)) && (await ota.daemonFailed());
            } catch (error) {
                console.warn('Could not go back to the previous bundle:', error);

                return false;
            }
        };
        const firstWindow = Promise.withResolvers<BrowserWindow>();
        keeper = startKeeper(context, bundle, {
            // The local daemon is replaced as ever, but a window on a remote daemon is not pointed at it.
            windowsOnRemote: () => remote.address() !== undefined,
            onReplaced: () =>
                void daemonUp(true).catch((error: unknown) => console.warn('After the daemon was replaced:', error)),
            onFailed: () => void daemonDown(),
        });
        // The remote environment the app was left on connects while this machine's daemon is looked for.
        const remoteSettled = remote.launch(REMOTE_LAUNCH_TIMEOUT_MS);
        // Without a runtime the app still joins a daemon that is running; when it cannot, the runtime's failure is the reason shown.
        const { error: daemonError, ours } = await connectDaemon(context, keeper);

        if (!(await settleRemote(remote, await remoteSettled))) {
            app.quit();

            return;
        }

        if (daemonError) {
            // Relaunching on the previous bundle.
            if (await daemonDown()) return;
        } else {
            void daemonUp(ours).catch((error: unknown) => console.warn('After the daemon came up:', error));
        }

        const window = openWindow();

        firstWindowOpen = true;
        // From the first window's load: an OTA bundle on its first launch has 30 seconds to render.
        ota.watchReady();
        window.once('ready-to-show', () => {
            firstWindow.resolve(window);
            // Not before: on Windows closing the only window quits the app.
            boot?.close();
        });

        // A sheet on the visible window: an unparented dialog would block the main process's event loop on macOS.
        // On a remote environment this machine's own daemon is not what the window shows, so its trouble is not told.
        if (daemonError && !remote.address()) {
            window.once('ready-to-show', () => void showDaemonError(runtimeError ?? daemonError, window));
        }

        // Once the window shows, so the first question (move to Applications) is a sheet on it.
        void firstWindow.promise.then(() => startUpdates(release, ota, bundle));
    });
}

/**
 * The remote environment the app was left on, at launch: connected, or the person decides, as no window exists yet to show
 * the trouble in: try again, work on this Mac (the environment is left), or quit. Resolves false for quit.
 */
async function settleRemote(remote: RemoteService, first: RemoteStatus): Promise<boolean> {
    let status = first;

    for (;;) {
        const { activeId, environments } = remote.state();
        const environment = environments.find(candidate => candidate.id === activeId);

        if (!environment || status.state === 'connected') return true;

        const choice = await askAtLaunch(environment, status);

        if (choice === 'quit') return false;

        if (choice === 'local') {
            await remote.disconnect();

            return true;
        }

        status = await remote.retry(REMOTE_LAUNCH_TIMEOUT_MS);
    }
}

/**
 * A message box as a sheet over a visible window. Over a hidden window Electron shows it app-modal, which blocks the main
 * process's event loop on macOS, as does the unparented fallback when no window is open (macOS keeps the app without one).
 */
async function showSheet(options: MessageBoxOptions): Promise<number> {
    const window =
        BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find(candidate => candidate.isVisible());
    const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options);

    return response;
}

/**
 * Updates: shell releases from the GitHub releases a release build names (`releaseConfig.ts`), and OTA bundles from its
 * `ota` release (or a development run's test feed), both checked at launch and hourly, and from "Check for Updates…".
 * A development run and a local build have neither, unless a development run names a test feed.
 */
function startUpdates(release: ReleaseConfig, ota: Ota, bundle: RunningBundle): void {
    const updates = release.repo
        ? createUpdater({
              updater: autoUpdater,
              squirrel,
              platform: process.platform,
              // Squirrel.Mac installs only an update signed by the same Developer ID, so an ad-hoc build points to the download.
              selfUpdates: process.platform !== 'darwin' || release.signed,
              app,
              ask: async ({ message, detail, accept, decline }) =>
                  (await showSheet({
                      type: 'info',
                      message,
                      detail,
                      buttons: [accept, decline],
                      defaultId: 0,
                      cancelId: 1,
                  })) === 0,
              openReleasePage: () => void shell.openExternal(`https://github.com/${release.repo}/releases/latest`),
          })
        : undefined;

    if (!updates && !ota.enabled) return;

    const tell = (message: string, detail: string) => showSheet({ type: 'info', message, detail });
    const checkBundles = () =>
        ota
            .check()
            .catch((error: unknown) =>
                console.warn('OTA update check failed:', error instanceof Error ? error.message : error)
            );

    /** A newer shell wins; otherwise a newly installed or waiting bundle gets a restart offer, as this was asked for. */
    // electron-updater's messages go on with a stack and the response headers; it logs them whole.
    const reason = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0]!.trim();

    async function checkForUpdates(): Promise<void> {
        // A shell that cannot update (outside Applications, say) still takes bundles.
        let shellProblem: string | undefined;

        try {
            if (
                await updates?.checkNow(
                    version =>
                        void tell(
                            `Downloading Clowdy ${version}…`,
                            'Clowdy asks you to restart once the download is done'
                        )
                )
            )
                return;
        } catch (error) {
            shellProblem = reason(error);
        }

        try {
            await ota.check();
        } catch (error) {
            await tell("Couldn't update Clowdy", shellProblem ?? reason(error));

            return;
        }

        const pending = ota.pending();

        if (pending !== null) {
            changeUpdateStatus({ ready: pending });

            const restart = await showSheet({
                type: 'question',
                message: 'Clowdy is ready to update',
                detail: 'Restart to use the new version',
                buttons: ['Restart', 'Later'],
                defaultId: 0,
                cancelId: 1,
            });

            if (restart === 0) ota.restart();
        } else if (shellProblem) await tell("Couldn't update Clowdy", shellProblem);
        else
            await tell(
                'Clowdy is up to date',
                `Version ${app.getVersion()}${bundle.version ? ` (bundle ${bundle.version})` : ''}`
            );
    }

    Menu.setApplicationMenu(
        createAppMenu({
            checkForUpdates: item => {
                item.enabled = false;
                void checkForUpdates().finally(() => {
                    item.enabled = true;
                });
            },
        })
    );
    void updates?.start();
    void checkBundles();
    setInterval(() => void checkBundles(), OTA_CHECK_INTERVAL_MS);
}

/**
 * What runs the daemon of the chosen bundle. A packaged app copies the Bun it ships, and the ripgrep beside it, out of its
 * install folder, and runs an installed OTA bundle's daemon from its folder.
 * A development run takes the Bun and the checkout `./clowdy dev` names, or that Bun and a bundle from the test feed; it
 * has no ripgrep of its own, so the daemon uses the one on the PATH.
 */
async function daemonRuntime(bundle: RunningBundle, updates: string): Promise<DaemonRuntime | undefined> {
    if (!app.isPackaged) {
        const checkout = environmentRuntime(process.env);

        return checkout && bundle.dir ? bundleRuntime(checkout.bun, bundle.dir) : checkout;
    }

    const resources = process.resourcesPath;
    const bun = await installBun({ resources, updates });
    const rg = await installedRipgrep(bun);

    if (bundle.dir) return bundleRuntime(bun, bundle.dir, rg);

    throw new Error('No bundle is installed');
}

/**
 * Finds the daemon or starts one before the window opens, so the page loads with its address. Resolves with the
 * reason when there is none (the window opens anyway), and whether the daemon is one this app started. Quitting never
 * stops the daemon: it outlives the app, and only the keeper replaces a stale one (see `startKeeper`).
 */
async function connectDaemon(
    context: DaemonContext,
    keeper: DaemonKeeper | undefined
): Promise<{ error?: unknown; ours: boolean }> {
    try {
        // A stale daemon (another bundle's, or one older than its sources) is replaced now, while no window depends on it.
        const outcome = await keeper?.checkNow();

        // The new daemon did not start: starting it again would fail again, after another wait.
        if (outcome?.kind === 'failed' && !(await findRunning(context))) return { error: outcome.error, ours: false };

        // A busy one this app cannot talk to stays until the keeper swaps it; the window shows that it cannot reach a daemon
        // and reloads on the swap.
        if ((outcome?.kind === 'busy' || outcome?.kind === 'git-busy') && outcome.protocol !== PROTOCOL_VERSION)
            return { ours: false };

        const { pid, port } = await ensureDaemon(context);

        console.info(`Using the daemon with pid ${pid} on port ${port}.`);

        // With none running, `ensureDaemon` started this one.
        return { ours: outcome?.kind === 'restarted' || outcome?.kind === 'none' };
    } catch (error) {
        console.error('No daemon:', error);

        return { error, ours: false };
    }
}

/**
 * Keeps the daemon the one this app wants, replacing a stale one once it has no runs in progress. The windows are told
 * where the new one is, and their event feed resumes from its cursor.
 *
 * - An app that runs a bundle (a packaged app, or a development run on the test feed) wants that bundle's daemon: one
 *   from an older bundle (left by the previous version) is replaced, and when it is busy it waits for its runs quietly,
 *   with Settings > About saying so and offering to interrupt them (`replaceDaemon`).
 * - A development run on its checkout (`CLOWDY_DAEMON_WATCH` names the daemon's source folders, `scripts/dev.ts` sets
 *   it) replaces the daemon when its sources change, or when it runs a bundle.
 */
function startKeeper(
    context: DaemonContext,
    bundle: RunningBundle,
    {
        onReplaced,
        onFailed,
        windowsOnRemote,
    }: { onReplaced: () => void; onFailed: () => void; windowsOnRemote: () => boolean }
): DaemonKeeper | undefined {
    const common: Pick<KeeperOptions, 'context' | 'log' | 'onRestarted' | 'onFailed'> = {
        context,
        onFailed,
        log: message => console.info(message),
        onRestarted: info => {
            const address = daemonAddress(info);

            changeUpdateStatus({ daemonWaiting: false });

            if (!windowsOnRemote()) {
                BrowserWindow.getAllWindows().forEach(window =>
                    window.webContents.send(IPC_CHANNELS.daemonChanged, address)
                );
            }

            onReplaced();
        },
    };

    // A bundle: a packaged app's, or one a development run took from the test feed.
    if (bundle.version > 0) {
        return keepDaemonFresh({
            ...common,
            isStale: fromOlderBundle(bundle.version),
            onBusy: () => changeUpdateStatus({ daemonWaiting: true }),
        });
    }

    // A packaged app whose own bundle is unreadable cannot tell which daemon it wants.
    if (app.isPackaged) return undefined;

    const dirs = (process.env.CLOWDY_DAEMON_WATCH ?? '').split(path.delimiter).filter(Boolean);

    if (dirs.length === 0) return undefined;

    return keepDaemonFresh({ ...common, dirs, isStale: sourcesChangedSince(() => newestSourceTime(dirs)) });
}

/** A development run: every rebuild of the renderer ends with the marker, and the windows load the new files. */
function reloadAfterRendererBuilds(root: string): void {
    let pending: ReturnType<typeof setTimeout> | undefined;

    try {
        watch(root, (_event, file) => {
            if (file !== DEV_BUILD_MARKER) return;

            // A rename can arrive as more than one event.
            clearTimeout(pending);
            pending = setTimeout(
                () => BrowserWindow.getAllWindows().forEach(window => window.webContents.reloadIgnoringCache()),
                50
            );
        });
    } catch (error) {
        console.warn('Not watching the renderer build; reload the window by hand after a rebuild:', error);
    }
}

function openWindow(): BrowserWindow {
    const window = new BrowserWindow(
        windowOptions(
            path.join(app.getAppPath(), 'dist/preload/index.cjs'),
            process.platform,
            windowsBuild(release()),
            nativeTheme.shouldUseDarkColors
        )
    );

    attachNativeScroll(window);
    window.once('ready-to-show', () => window.show());
    window.loadURL(`${APP_ORIGIN}/`).catch((error: unknown) => console.error('The window did not load:', error));

    if (process.platform === 'win32') {
        // Windows draws the caption buttons over the page; their symbols follow the appearance.
        const followTheme = () =>
            window.setTitleBarOverlay({ symbolColor: captionSymbolColor(nativeTheme.shouldUseDarkColors) });

        nativeTheme.on('updated', followTheme);
        window.once('closed', () => nativeTheme.off('updated', followTheme));
    }

    return window;
}
