import { watch } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { release } from 'node:os';
import path from 'node:path';
import { BROWSER_ERROR, PROTOCOL_VERSION } from '@clowdy/protocol';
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
    safeStorage,
    session,
    shell,
    autoUpdater as squirrel,
} from 'electron';
import { autoUpdater } from 'electron-updater';

import { IPC_CHANNELS, type UpdateStatus } from '../shared/bridge';
import { browserAddress } from '../shared/browser';
import { DEV_BUILD_MARKER } from '../shared/dev';
import { REMOTE_CHANNELS } from '../shared/remote';
import { createAppIcon } from './appIcon';
import { allowAskOverlay, askOverlayOwner, attachAskOverlay, registerAskOverlayIpc } from './askOverlay';
import { type BootWindow, showBootWindow } from './bootWindow';
import {
    BrowserViews,
    browserUrl,
    browserUserAgent,
    browserUserUrl,
    installBrowserPermissions,
    openTabExternally,
    parseBrowserCommand,
} from './browser';
import { isChromiumImportSession, readChromiumStorage } from './browser-import/chromium-storage';
import { configureSnapshotDirectory } from './browser-import/cookie-database';
import { importFirefoxStorage, writeSiteStorage } from './browser-import/firefox-storage-writer';
import { BrowserImportService } from './browser-import/service';
import { BrowserSessionGate } from './browser-import/session-gate';
import { BrowserAgent } from './browserAgent';
import { BrowserControl } from './browserControl';
import { popupAction } from './browserPopup';
import { attachBrowserRendererLifecycle } from './browserRendererLifecycle';
import { BrowserSessionStore } from './browserSessionStore';
import { bundleRuntime, installBun, installedRipgrep, installedRtk, pruneBunCopies, updatesDir } from './bundle';
import { createClipboardFiles, systemClipboardFilesDeps } from './clipboardFiles';
import { attachContextMenu } from './contextMenu';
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
import { type AppMenuOptions, createAppMenu, createUpdateMenuState } from './menu';
import { attachNativeScroll } from './nativeScroll';
import { createOpenWith, systemOpenWithDeps } from './openWith';
import { createOta, type Ota, type RunningBundle } from './ota';
import { createProtocolHandler } from './protocol';
import { type ReleaseConfig, releaseConfig } from './releaseConfig';
import { createRemoteService } from './remote';
import { askAtLaunch } from './remote/dialog';
import { settleAtLaunch } from './remote/launch';
import {
    APP_ORIGIN,
    APP_SCHEME,
    appScheme,
    captionSymbolColor,
    hasLaunchSwitches,
    isTrustedUrl,
    lockNavigation,
    restrictPermissions,
    windowOptions,
    windowsBuild,
} from './security';
import { createUpdater } from './updater';
import { zoomBounds } from './zoomBounds';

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
let browserSession: Electron.Session | undefined;
let browserSessionGate: BrowserSessionGate | undefined;
let browserImportService: BrowserImportService | undefined;
let internalLinks = false;
let quitRequested = false;
let restartRequested = false;
const closingBrowserWindows = new Set<number>();
const browsers = new Map<number, BrowserViews>();
const browserActiveChats = new Map<number, string>();
const browserInitializations = new Map<number, Promise<BrowserViews>>();
let browserSessionStore: BrowserSessionStore | undefined;
let browserSessionSaveFailed = false;
let menuOptions: AppMenuOptions = {};

/** Native View roles must target the owning app window while the Ask child has focus. */
function refreshAppMenu(focused = BrowserWindow.getFocusedWindow()): void {
    const owner = focused && askOverlayOwner(focused);
    Menu.setApplicationMenu(
        createAppMenu({ ...menuOptions, viewOwner: focused && owner && owner !== focused ? owner : undefined })
    );
}

function saveBrowserState(browser: BrowserViews): void {
    if (browser.closingAll || !browserSessionStore) return;
    const { tabs, selected } = browser.snapshot();
    browserSessionStore.schedule({
        tabs: tabs.map(tab => ({
            url: browserUserUrl(tab.url) && !tab.url.startsWith('blob:') ? tab.url : 'about:blank',
            title: tab.title,
            ...(tab.space !== null && { space: tab.space }),
        })),
        selected: Object.fromEntries(selected.map(({ space, index }) => [space ?? '', index])),
    });
}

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
    registerAskOverlayIpc(ipcMain);
    app.on('browser-window-focus', (_event, focused) => refreshAppMenu(focused));
    // A browser popup is a BaseWindow and need not emit browser-window-focus.
    // Restore ordinary roles after focus has settled, including on app blur.
    app.on('browser-window-blur', () => setImmediate(() => refreshAppMenu()));
    // The ID the installer gives its shortcuts (`appId`), so Windows groups the window and notifications under them.
    if (process.platform === 'win32') app.setAppUserModelId('app.clowdy.desktop');

    // False while the first window waits for the daemon (up to 15 s). macOS sends `activate` at launch, and a window
    // opened then would load without a daemon and be followed by a second one.
    let firstWindowOpen = false;

    app.on('before-quit', () => {
        quitRequested = true;
    });

    app.on('web-contents-created', (_event, contents) => {
        if (isChromiumImportSession(contents.session)) return;
        if (browserSession && contents.session === browserSession) {
            browserSessionGate?.observe(contents);
            return;
        }
        lockNavigation(
            contents,
            trustedOrigin,
            url => {
                if (internalLinks && !contents.isDestroyed()) contents.send(IPC_CHANNELS.browserOpenLink, url);
                else void shell.openExternal(url);
            },
            (url, frameName) => allowAskOverlay(contents, url, frameName)
        );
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
        browserSession = session.fromPartition('persist:clowdy-browser');
        browserSession.webRequest.onBeforeRequest((details, callback) => {
            callback({
                cancel:
                    details.webContentsId !== undefined &&
                    [...browsers.values()].some(browser =>
                        browser.blocksRemoteRequest(details.webContentsId!, details.url)
                    ),
            });
        });
        browserSessionStore = new BrowserSessionStore(
            path.join(app.getPath('userData'), 'browser-session.enc'),
            safeStorage,
            () => {
                browserSessionSaveFailed = true;
                for (const [id, browser] of browsers) {
                    const window = BrowserWindow.fromId(id);
                    if (window && !window.isDestroyed())
                        window.webContents.send(IPC_CHANNELS.browserState, {
                            ...browser.state(),
                            sessionRestoreAvailable: false,
                        });
                }
            }
        );
        browserSession.setUserAgent(browserUserAgent(browserSession.getUserAgent(), app.getName()));
        const importCache = path.join(app.getPath('userData'), 'browser-import');
        await configureSnapshotDirectory(importCache).catch(() => undefined);
        const storageGate = new BrowserSessionGate(browserSession);
        browserSessionGate = storageGate;
        const importSession = browserSession;
        const browserImport = new BrowserImportService(browserSession, {
            siteStorage: async (profile, engine) => {
                const lease = storageGate.acquire();
                if (!lease) return { status: 'closeTabs', imported: 0, skipped: 0, skippedOrigins: 0 };
                try {
                    const result =
                        engine === 'firefox'
                            ? await importFirefoxStorage(
                                  profile,
                                  importCache,
                                  importSession,
                                  lease.createView,
                                  lease.signal
                              )
                            : await writeSiteStorage(
                                  await readChromiumStorage(profile, importCache, lease.signal),
                                  importSession,
                                  lease.createView,
                                  lease.signal
                              );
                    if (!(await lease.release())) result.status = 'failed';
                    return result;
                } catch (error) {
                    await lease.release();
                    throw error;
                }
            },
        });
        browserImportService = browserImport;
        ipcMain.handle(IPC_CHANNELS.browserImportSources, event => {
            if (
                !event.senderFrame ||
                event.senderFrame !== event.sender.mainFrame ||
                !isTrustedUrl(event.senderFrame.url, trustedOrigin)
            )
                throw new Error('Untrusted sender');
            return browserImport.list();
        });
        ipcMain.handle(IPC_CHANNELS.browserImport, (event, id: unknown) => {
            if (
                !event.senderFrame ||
                event.senderFrame !== event.sender.mainFrame ||
                !isTrustedUrl(event.senderFrame.url, trustedOrigin)
            )
                throw new Error('Untrusted sender');
            if (quitRequested || restartRequested || closingBrowserWindows.size > 0)
                return { ok: false, reason: 'busy' };
            return browserImport.import(id);
        });
        ipcMain.on('browser-popup-action', (event, action: unknown, value: unknown) =>
            popupAction(event.sender.id, action, value, input => {
                const url = browserAddress(input);
                return url && browserUrl(url);
            })
        );
        installBrowserPermissions(browserSession, id => {
            for (const browser of browsers.values()) {
                const window = browser.windowFor(id);
                if (window) return window;
            }
            return undefined;
        });
        ipcMain.handle(IPC_CHANNELS.browserLinkPreference, (event, enabled: unknown) => {
            if (
                !event.senderFrame ||
                event.senderFrame !== event.sender.mainFrame ||
                !isTrustedUrl(event.senderFrame.url, trustedOrigin) ||
                typeof enabled !== 'boolean'
            )
                throw new Error('Untrusted sender');
            internalLinks = enabled;
        });
        ipcMain.handle(IPC_CHANNELS.browserActiveChat, (event, chatId: unknown) => {
            if (
                !event.senderFrame ||
                event.senderFrame !== event.sender.mainFrame ||
                !isTrustedUrl(event.senderFrame.url, trustedOrigin) ||
                (chatId !== null && (typeof chatId !== 'string' || chatId.length > 200))
            )
                throw new Error('Untrusted sender');
            const window = BrowserWindow.fromWebContents(event.sender);
            if (!window) throw new Error('Browser window unavailable');
            if (typeof chatId === 'string') browserActiveChats.set(window.id, chatId);
            else browserActiveChats.delete(window.id);
        });
        ipcMain.handle(IPC_CHANNELS.browserCommand, async (event, input: unknown) => {
            if (
                !event.senderFrame ||
                event.senderFrame !== event.sender.mainFrame ||
                !isTrustedUrl(event.senderFrame.url, trustedOrigin)
            )
                throw new Error('Untrusted sender');
            const window = BrowserWindow.fromWebContents(event.sender);
            if (!window || !browserSession) throw new Error('Browser window unavailable');
            const [width, height] = window.getContentSize();
            const zoom = window.webContents.getZoomFactor();
            const command = parseBrowserCommand(input, Math.ceil(width / zoom), Math.ceil(height / zoom));
            if (command.type === 'bounds' && command.bounds)
                command.bounds = zoomBounds(command.bounds, zoom, width, height);
            if (storageGate.busy && command.type !== 'state' && command.type !== 'bounds')
                throw new Error('Browser site data import is in progress');
            let initialization = browserInitializations.get(window.id);
            if (!initialization) {
                const currentSession = browserSession;
                initialization = (async () => {
                    await browserSessionStore?.refreshAvailability();
                    const saved = await browserSessionStore?.load();
                    while (storageGate.busy) await storageGate.whenIdle();
                    if (window.isDestroyed() || closingBrowserWindows.has(window.id))
                        throw new Error('Browser window unavailable');
                    let restoring = true;
                    const browser = new BrowserViews(window, currentSession, state => {
                        if (!restoring) saveBrowserState(browser);
                        if (!window.isDestroyed())
                            window.webContents.send(IPC_CHANNELS.browserState, {
                                ...state,
                                sessionRestoreAvailable: browserSessionStore?.available && !browserSessionSaveFailed,
                            });
                    });
                    browsers.set(window.id, browser);
                    if (saved) browser.restore(saved);
                    restoring = false;
                    window.once('closed', () => {
                        browsers.delete(window.id);
                        browserInitializations.delete(window.id);
                        browserActiveChats.delete(window.id);
                    });
                    attachBrowserRendererLifecycle(window.webContents, browser);
                    return browser;
                })();
                browserInitializations.set(window.id, initialization);
                void initialization.catch(() => browserInitializations.delete(window.id));
            }
            const browser = await initialization;
            if (window.isDestroyed() || closingBrowserWindows.has(window.id))
                throw new Error('Browser window unavailable');
            if (storageGate.busy && command.type !== 'state' && command.type !== 'bounds')
                throw new Error('Browser site data import is in progress');
            if (command.type === 'openExternal') {
                const state = browser.state();
                await openTabExternally(state.tabs.find(tab => tab.id === command.id)?.url ?? '', {
                    openExternal: url => shell.openExternal(url),
                    openPath: file => shell.openPath(file),
                    realFile: async file => {
                        try {
                            const real = await realpath(file);

                            return (await stat(real)).isFile() ? real : null;
                        } catch {
                            return null;
                        }
                    },
                });
                return {
                    ...state,
                    sessionRestoreAvailable: browserSessionStore?.available && !browserSessionSaveFailed,
                };
            }
            return {
                ...browser.execute(command),
                sessionRestoreAvailable: browserSessionStore?.available && !browserSessionSaveFailed,
            };
        });
        refreshAppMenu();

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
        // A canceled window close must keep its SSH tunnel; dispose only when the quit will complete.
        app.on('will-quit', () => remote.dispose());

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
                if (restartRequested) return;
                restartRequested = true;
                const restart = () => {
                    session.defaultSession.flushStorageData();
                    browserSession?.flushStorageData();
                    remote.dispose();
                    app.relaunch();
                    app.quit();
                };
                if (
                    !browserImport.busy &&
                    !storageGate.busy &&
                    ![...browsers.values()].some(browser => browser.hasPages())
                ) {
                    restart();
                    return;
                }
                void browserImport
                    .whenIdle()
                    .then(() => storageGate.whenIdle())
                    .then(closeAllBrowsers)
                    .then(allowed => {
                        if (allowed) restart();
                        else restartRequested = false;
                    })
                    .catch(error => {
                        restartRequested = false;
                        console.warn('Could not close browser pages for restart:', error);
                    });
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

        remote.setPackageSource({
            repo: release.repo,
            shellVersion: app.getVersion(),
            bundleVersion: bundle.version,
            protocol: PROTOCOL_VERSION,
            publicKey: release.otaPublicKey,
            fetch: (url, init) => net.fetch(url, init),
        });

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
        const browserAgent = new BrowserAgent((id, phase) => browserControl.state(id, phase));
        const browserControl = new BrowserControl(
            id => browserAgent.end(id),
            async (request, valid) => {
                const leasedView = browserAgent.viewForLease(request.leaseId);
                const candidates = BrowserWindow.getAllWindows().filter(
                    candidate => !candidate.isDestroyed() && isTrustedUrl(candidate.webContents.getURL(), trustedOrigin)
                );
                const window = leasedView
                    ? candidates.find(candidate => browsers.get(candidate.id) === leasedView)
                    : (candidates.find(candidate => browserActiveChats.get(candidate.id) === request.chatId) ??
                      candidates.find(candidate => browsers.has(candidate.id)));
                if (!window) throw new Error(BROWSER_ERROR.tabHidden);
                if (!leasedView && browserActiveChats.get(window.id) !== request.chatId) {
                    if (request.action.type !== 'open' || request.action.attachSelected)
                        throw new Error(BROWSER_ERROR.tabHidden);
                    const browser = browsers.get(window.id);
                    if (!valid() || !browser || browserSessionGate?.busy || closingBrowserWindows.has(window.id))
                        throw new Error(BROWSER_ERROR.tabHidden);
                    return browserAgent.execute(request, browser, false);
                }
                if (!leasedView) window.webContents.send(IPC_CHANNELS.browserControlRequested, request.chatId);
                const deadline = Date.now() + 10_000;
                let browser = browsers.get(window.id);
                while (
                    (!browser || !browser.controlVisible) &&
                    Date.now() < deadline &&
                    valid() &&
                    !window.isDestroyed()
                ) {
                    await new Promise(resolve => setTimeout(resolve, 50));
                    browser = browsers.get(window.id);
                }
                if (
                    !valid() ||
                    window.isDestroyed() ||
                    (!leasedView && browserActiveChats.get(window.id) !== request.chatId)
                )
                    throw new Error('Browser lease is unavailable');
                if (!browser?.controlVisible || browserSessionGate?.busy || closingBrowserWindows.has(window.id))
                    throw new Error('Browser is unavailable');
                return browserAgent.execute(request, browser, browserActiveChats.get(window.id) === request.chatId);
            },
            () => browserAgent.endAll(),
            (id, title) => browserAgent.setCallTitle(id, title)
        );
        let controlRefresh = false;
        const refreshControl = async () => {
            if (controlRefresh) return;
            controlRefresh = true;
            try {
                const source = remote.source();
                const address =
                    source === 'local'
                        ? await attachDaemon(context).then(info => info && daemonAddress(info))
                        : source === 'tunnel'
                          ? remote.address()
                          : undefined;
                if (source !== remote.source()) return;
                browserControl.setDaemon(address, source !== 'local');
            } catch {
                browserControl.setDaemon(undefined, false);
            } finally {
                controlRefresh = false;
            }
        };
        const controlTimer = setInterval(() => void refreshControl(), 2000);
        remote.onChange(() => {
            browserControl.close();
            void refreshControl();
        });
        void refreshControl();
        app.on('will-quit', () => {
            clearInterval(controlTimer);
            browserControl.close();
        });
        // Set when the keeper starts, below; a page cannot ask for a replacement before it has loaded.
        let keeper: DaemonKeeper | undefined;

        registerIpc(ipcMain, trustedOrigin, {
            setThemeSource: theme => {
                nativeTheme.themeSource = theme;
            },
            // Asked on every page load, so a daemon the person restarted is found again by reloading the window.
            getDaemon: async () => {
                // On a remote environment the window talks to the tunnel, or to nothing while there is none (its first connection, a failure,
                // a host key to trust): never to this machine's daemon, which keeps running untouched.
                const source = remote.source();

                if (source !== 'local') return source === 'tunnel' ? remote.address() : undefined;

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
            windowsOnRemote: () => remote.source() !== 'local',
            onReplaced: () =>
                void daemonUp(true).catch((error: unknown) => console.warn('After the daemon was replaced:', error)),
            onFailed: () => void daemonDown(),
        });
        // The remote environment the app was left on connects while this machine's daemon is looked for.
        const remoteSettled = remote.launch(REMOTE_LAUNCH_TIMEOUT_MS);
        // Without a runtime the app still joins a daemon that is running; when it cannot, the runtime's failure is the reason shown.
        const { error: daemonError, ours } = await connectDaemon(context, keeper);

        if (
            !(await settleAtLaunch(remote, await remoteSettled, {
                timeoutMs: REMOTE_LAUNCH_TIMEOUT_MS,
                ask: askAtLaunch,
            }))
        ) {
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
        if (daemonError && remote.source() === 'local') {
            window.once('ready-to-show', () => void showDaemonError(runtimeError ?? daemonError, window));
        }

        // Once the window shows, so the first question (move to Applications) is a sheet on it.
        void firstWindow.promise.then(() => startUpdates(release, ota, bundle));
    });
}

/**
 * A message box as a sheet over a visible window. Over a hidden window Electron shows it app-modal, which blocks the main
 * process's event loop on macOS, as does the unparented fallback when no window is open (macOS keeps the app without one).
 */
async function showSheet(options: MessageBoxOptions): Promise<number> {
    const window =
        BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find(candidate => candidate.isVisible());
    const { response } = window
        ? await dialog.showMessageBox(askOverlayOwner(window), options)
        : await dialog.showMessageBox(options);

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

    menuOptions = { updateCheck: createUpdateMenuState(checkForUpdates, refreshAppMenu) };
    refreshAppMenu();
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
    const rtk = await installedRtk(bun);

    if (bundle.dir) return bundleRuntime(bun, bundle.dir, rg, rtk);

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

/** Give the user a chance to keep their open pages when the encrypted snapshot cannot be saved. */
async function flushBrowserState(window: BrowserWindow | undefined, hasPages: boolean): Promise<boolean> {
    try {
        await browserSessionStore?.flush();
        return true;
    } catch {
        if (!hasPages && !browserSessionStore?.preservingExisting) return true;
        const options: MessageBoxOptions = {
            type: 'warning',
            message: 'Browser tabs couldn’t be saved',
            detail: 'If you close Clowdy, these tabs may be lost or older tabs may reopen next time',
            buttons: ['Keep open', 'Close anyway'],
            defaultId: 0,
            cancelId: 0,
        };
        const { response } =
            window && !window.isDestroyed()
                ? await dialog.showMessageBox(window, options)
                : await dialog.showMessageBox(options);
        return response === 1;
    }
}

/** Ask each browser page before a restart; a canceled page keeps the app open. */
async function closeAllBrowsers(): Promise<boolean> {
    const completed: BrowserViews[] = [];
    try {
        for (const browser of browsers.values()) saveBrowserState(browser);
        if (
            !(await flushBrowserState(
                BrowserWindow.getAllWindows()[0],
                [...browsers.values()].some(browser => browser.hasPages())
            ))
        )
            return false;
        for (const browser of browsers.values()) {
            if (!(await browser.closeAll())) {
                for (const previous of completed) previous.resumeAfterClose();
                for (const current of browsers.values()) saveBrowserState(current);
                return false;
            }
            completed.push(browser);
        }
        return true;
    } catch (error) {
        for (const previous of completed) previous.resumeAfterClose();
        throw error;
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

    attachContextMenu(window);
    attachAskOverlay(window);
    let approved = false;
    let closing = false;
    const cancelApprovedClose = () => {
        if (!approved || window.isDestroyed()) return;
        approved = false;
        closingBrowserWindows.delete(window.id);
        quitRequested = false;
        const browser = browsers.get(window.id);
        browser?.resumeAfterClose();
        if (browser) saveBrowserState(browser);
    };
    window.once('closed', () => closingBrowserWindows.delete(window.id));
    window.webContents.on('will-prevent-unload', event => {
        setImmediate(() => {
            if (!event.defaultPrevented && !closing && !window.isDestroyed()) {
                cancelApprovedClose();
                closingBrowserWindows.delete(window.id);
                quitRequested = false;
            }
        });
    });
    window.on('close', event => {
        if (approved) {
            setImmediate(() => {
                if (event.defaultPrevented) cancelApprovedClose();
            });
            return;
        }
        if (closing) {
            event.preventDefault();
            return;
        }
        // A renderer can still send IPC while its own unload is in flight.
        closingBrowserWindows.add(window.id);
        setImmediate(() => {
            if (event.defaultPrevented && !closing && !approved && !window.isDestroyed())
                closingBrowserWindows.delete(window.id);
        });
        if (browserImportService?.busy || browserSessionGate?.busy) {
            event.preventDefault();
            closing = true;
            void (async () => {
                await browserImportService?.whenIdle();
                await browserSessionGate?.whenIdle();
            })()
                .then(() => {
                    closing = false;
                    closingBrowserWindows.delete(window.id);
                    if (window.isDestroyed()) return;
                    if (quitRequested) app.quit();
                    else window.close();
                })
                .catch(error => {
                    closing = false;
                    closingBrowserWindows.delete(window.id);
                    quitRequested = false;
                    console.warn('Could not finish browser import before closing:', error);
                });
            return;
        }
        const browser = browsers.get(window.id);
        if (!browser) return;
        event.preventDefault();
        closing = true;
        saveBrowserState(browser);
        void (async () => {
            if (!(await flushBrowserState(window, browser.hasPages()))) return false;
            return browser.closeAll();
        })()
            .then(allowed => {
                closing = false;
                if (!allowed || window.isDestroyed()) {
                    closingBrowserWindows.delete(window.id);
                    quitRequested = false;
                    if (!window.isDestroyed()) saveBrowserState(browser);
                    return;
                }
                approved = true;
                if (quitRequested) app.quit();
                else window.close();
            })
            .catch(() => {
                closing = false;
                closingBrowserWindows.delete(window.id);
                quitRequested = false;
                browser.resumeAfterClose();
            });
    });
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
