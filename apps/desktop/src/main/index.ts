import { existsSync, mkdirSync, rmSync, watch, writeFileSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { homedir, release, userInfo } from 'node:os';
import path from 'node:path';
import * as m from '@clowdy/i18n/messages';
import { BROWSER_ERROR, PROTOCOL_VERSION } from '@clowdy/protocol';
import {
    app,
    type BaseWindow,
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
    powerMonitor,
    protocol,
    safeStorage,
    screen,
    session,
    shell,
    type WebContents,
} from 'electron';

import { BACKEND_CHANNELS } from '../shared/backends';
import { IPC_CHANNELS, type UpdateStatus } from '../shared/bridge';
import { browserAddress } from '../shared/browser';
import { parseDownloadPreferences } from '../shared/browserDownloads';
import { parseBrowsingDataChoice } from '../shared/browsingData';
import { COMPUTER_ACCESS_CHANNELS } from '../shared/computerAccess';
import { LOCAL_DAEMON_ID, parseEnrolledDaemonId, parseSshDaemonId, sshDaemonId } from '../shared/daemons';
import { DEV_BUILD_MARKER } from '../shared/dev';
import {
    destinationOf,
    type LinkDestinations,
    parseLinkDestinations,
    SYSTEM_LINK_DESTINATIONS,
} from '../shared/linkDestinations';
import { parseNativeActivityNotification, parseNativeActivitySnapshot } from '../shared/nativeActivity';
import { REMOTE_CHANNELS } from '../shared/remote';
import { ActivityPopoverController } from './activityPopover';
import { createAppIcon } from './appIcon';
import { startUpdates } from './appUpdates';
import { allowAskOverlay, askOverlayOwner, attachAskOverlay, registerAskOverlayIpc } from './askOverlay';
import { type BackendService, createBackendService } from './backends';
import { BrowserRouteError } from './backends/service';
import { type BootWindow, showBootWindow } from './bootWindow';
import {
    attachAnnotationSurface,
    notifyAnnotationLocale,
    registerAnnotationSurfaceIpc,
} from './browser/annotationSurface';
import { BrowserViews } from './browser/browser';
import { isChromiumImportSession, readChromiumStorage } from './browser/browser-import/chromium-storage';
import { configureSnapshotDirectory } from './browser/browser-import/cookie-database';
import { importFirefoxStorage, writeSiteStorage } from './browser/browser-import/firefox-storage-writer';
import { BrowserImportService } from './browser/browser-import/service';
import { BrowserSessionGate } from './browser/browser-import/session-gate';
import { browserUrl, browserUserAgent, browserUserUrl, openTabExternally } from './browser/browserAddressPolicy';
import { BrowserAgent } from './browser/browserAgent';
import { parseAnnotationCommand } from './browser/browserAnnotationController';
import { BrowserControl } from './browser/browserControl';
import { clearBrowsingData } from './browser/browserData';
import { BrowserDownloads } from './browser/browserDownloads';
import { installBrowserPermissions } from './browser/browserPermissions';
import { popupAction, refreshBrowserPopupLocales } from './browser/browserPopup';
import { attachBrowserRendererLifecycle } from './browser/browserRendererLifecycle';
import { BrowserSessionStore } from './browser/browserSessionStore';
import { DesktopTabs } from './browser/desktopTabs';
import { DeviceBrowserAgent } from './browser/deviceBrowserAgent';
import { parseWindowBrowserCommand, registerDeviceBrowserIpc } from './browser/deviceBrowserIpc';
import { isDeviceBrowserSession, openDeviceBrowserProfile } from './browser/deviceBrowserProfile';
import { DeviceBrowsers } from './browser/deviceBrowsers';
import { parseBrowserPanelContext, RemoteBrowserControllers } from './browser/remoteBrowserControllers';
import { pruneBunCopies, updatesDir } from './bundle';
import { createCliInstaller } from './cliInstall';
import { createClipboardFiles, systemClipboardFilesDeps } from './clipboardFiles';
import { NativeComputer } from './computer/nativeComputer';
import { attachContextMenu } from './contextMenu';
import { attachDaemon, currentContext, daemonAddress, ensureDaemon, findRunning } from './daemon';
import { showDaemonError } from './daemonDialog';
import { daemonHoldsLock } from './daemonFiles';
import { type DaemonKeeper, daemonBundle } from './daemonKeeper';
import { connectDaemon, daemonRuntime, forwardConnectionLogs, startKeeper } from './daemonLifecycle';
import { assertTrustedSender, registerIpc } from './ipc';
import { initLocale } from './locale';
import { daemonCaller } from './localProcess';
import { createMcpOAuthBroker } from './mcpOAuth';
import { type AppMenuOptions, createAppMenu, createUpdateMenuState } from './menu';
import { NativeActivity } from './nativeActivity';
import { attachNativeScroll } from './nativeScroll';
import { createOpenWith, systemOpenWithDeps } from './openWith';
import { createOta, type OtaOptions, type RunningBundle } from './ota';
import { createProtocolHandler } from './protocol';
import { readReleaseChannel, writeReleaseChannel } from './releaseChannel';
import { type ReleaseConfig, releaseConfig } from './releaseConfig';
import { createRemoteService, KnownHosts } from './remote';
import { attachRendererRecovery } from './rendererRecovery';
import {
    APP_ORIGIN,
    APP_SCHEME,
    appScheme,
    captionSymbolColor,
    disableSpeculativeDns,
    hasLaunchSwitches,
    isCliDaemonLaunch,
    isTrustedUrl,
    lockNavigation,
    restrictPermissions,
    routeAppLink,
    windowOptions,
    windowsBuild,
} from './security';
import { createSpeechService, microphoneAccess } from './speech';
import { startSshKeyLending } from './ssh';
import { createWorkPlace } from './workPlace';

disableSpeculativeDns(app.commandLine);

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
let linkDestinations: LinkDestinations = SYSTEM_LINK_DESTINATIONS;
const browserDownloads = new BrowserDownloads({
    defaultDirectory: () => app.getPath('downloads'),
    exists: existsSync,
    makeDirectory: directory => void mkdirSync(directory, { recursive: true }),
    notify: (window, notice) => {
        // A popup of the browser is a plain window with no page of the app: its parent shows the notice. A popup that closed since the download began has no parent left to ask, so
        // the window the browser is in tells.
        let owner: BaseWindow | null = window.isDestroyed() ? null : window;
        while (owner && !browsers.has(owner.id)) owner = owner.getParentWindow();
        const id = owner?.id ?? [...browsers.keys()][0];
        const target = id === undefined ? null : BrowserWindow.fromId(id);
        if (target && !target.isDestroyed()) target.webContents.send(IPC_CHANNELS.browserDownloaded, notice);
    },
});
let activityWindow: BrowserWindow | undefined;
let pendingActivityUrlTarget: { projectId: string; chatId: string } | undefined;
function showActivityWindow(options?: { settings?: 'notifications' }): void {
    const window = activityWindow;
    if (!window || window.isDestroyed()) return;
    if (process.platform === 'darwin') app.focus({ steal: true });
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    if (options?.settings === 'notifications') window.webContents.send(IPC_CHANNELS.nativeActivityOpenSettings);
}
const activityPopover = new ActivityPopoverController({
    onFallbackOpen: () => showActivityWindow(),
    onOpenApp: showActivityWindow,
});
const nativeActivity = new NativeActivity({
    open: target => {
        showActivityWindow();
        if (target && activityWindow && !activityWindow.isDestroyed()) {
            activityWindow.webContents.send(IPC_CHANNELS.nativeActivityOpen, target);
        }
    },
    openNotification: target => {
        showActivityWindow();
        if (activityWindow && !activityWindow.isDestroyed()) {
            activityWindow.webContents.send(IPC_CHANNELS.notificationClicked, target);
        }
    },
    openSettings: () => showActivityWindow({ settings: 'notifications' }),
    togglePopover: anchor => activityPopover.toggle(anchor),
    hidePopover: () => activityPopover.hide(),
    onCapabilitiesChange: capabilities => {
        if (activityWindow && !activityWindow.isDestroyed()) {
            activityWindow.webContents.send(IPC_CHANNELS.nativeActivityCapabilitiesChanged, capabilities);
        }
    },
    quit: () => app.quit(),
});
let quitRequested = false;
let restartRequested = false;
const closingBrowserWindows = new Set<number>();
const browsers = new Map<number, BrowserViews>();
/** Tabs that browse through other devices. Kept apart from `browsers`, which is what the agent, the previews and the saved session read. */
let deviceBrowsers: DeviceBrowsers | undefined;

function browserViewsOf(window: BrowserWindow): BrowserViews[] {
    const local = browsers.get(window.id);
    return [...(local ? [local] : []), ...(deviceBrowsers?.viewsOf(window) ?? [])];
}
let remoteBrowserControllers: RemoteBrowserControllers | undefined;
const browserActiveChats = new Map<number, string>();
const browserInitializations = new Map<number, Promise<BrowserViews>>();
let browserSessionStore: BrowserSessionStore | undefined;
let browserSessionSaveFailed = false;
let menuOptions: AppMenuOptions = {};

function windowOwner(window: BrowserWindow): BrowserWindow {
    return askOverlayOwner(activityPopover.ownerOf(window));
}

/** Native View roles must target the owning app window while the Ask child or activity popover has focus. */
function refreshAppMenu(focused = BrowserWindow.getFocusedWindow()): void {
    const owner = focused && windowOwner(focused);
    Menu.setApplicationMenu(
        createAppMenu({ ...menuOptions, viewOwner: focused && owner && owner !== focused ? owner : undefined })
    );
}

/**
 * The page that shows a link the app opens in its browser: the window's own. A link in the Ask overlay, a child window that has no page of the app (nothing listens there), goes to the
 * window that owns it.
 */
function appPageOf(contents: WebContents): WebContents | undefined {
    const window = BrowserWindow.fromWebContents(contents);
    const page = window && !window.isDestroyed() ? windowOwner(window).webContents : contents;

    return page.isDestroyed() ? undefined : page;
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
declare const __CLOWDY_DEV_REVISION__: string | undefined;
const updateStatus: UpdateStatus = {
    shell: app.getVersion(),
    bundle: 0,
    ready: null,
    daemonWaiting: false,
    canCheck: false,
    ...(!app.isPackaged && {
        devRevision: typeof __CLOWDY_DEV_REVISION__ === 'string' ? __CLOWDY_DEV_REVISION__ : null,
    }),
};

function changeUpdateStatus(change: Partial<UpdateStatus>): void {
    Object.assign(updateStatus, change);
    BrowserWindow.getAllWindows().forEach(window =>
        window.webContents.send(IPC_CHANNELS.updateStatus, { ...updateStatus })
    );
}

const launchArgs = process.argv.slice(1);
if (app.isPackaged && isCliDaemonLaunch(launchArgs)) {
    launchCliDaemon();
} else if (app.isPackaged && hasLaunchSwitches(launchArgs)) {
    console.error('Clowdy does not start with command-line switches.');
    app.exit(1);
} else if (!app.requestSingleInstanceLock()) {
    // The running instance comes forward (`second-instance`); this one has nothing to do.
    console.info('Clowdy is already running; switching to it.');
    app.quit();
} else {
    start();
}

function launchCliDaemon(): void {
    if (process.platform === 'darwin') app.setActivationPolicy('prohibited');
    const leader = app.requestSingleInstanceLock({ cliDaemon: true });
    let openApp = false;
    if (leader) {
        app.on('second-instance', (_event, _argv, _cwd, data) => {
            if (!isCliDaemonInstance(data)) openApp = true;
        });
        app.on('activate', () => {
            openApp = true;
        });
    }
    const exit = (status: number) => {
        if (openApp) app.relaunch({ args: [] });
        app.exit(status);
    };
    void app
        .whenReady()
        .then(leader ? startCliDaemon : waitForCliDaemon)
        .then(
            () => exit(0),
            error => {
                console.error('Could not start the Clowdy daemon:', error);
                exit(1);
            }
        );
}

function isCliDaemonInstance(data: unknown): boolean {
    return typeof data === 'object' && data !== null && 'cliDaemon' in data && data.cliDaemon === true;
}

async function waitForCliDaemon(): Promise<void> {
    const context = currentContext();
    const deadline = context.host.now() + 30_000;
    while (context.host.now() < deadline) {
        if (await attachDaemon(context)) return;
        await context.host.sleep(200);
    }
    throw new Error('The running Clowdy instance did not start the daemon');
}

function desktopOtaOptions(stable: ReleaseConfig, dev: ReleaseConfig, release: ReleaseConfig) {
    const { dataDir } = currentContext();
    return {
        updates: updatesDir(dataDir),
        dataDir,
        own: { version: 0, rendererRoot: ownRendererRoot, dir: null, rendererFiles: null },
        shellVersion: app.getVersion(),
        // Bundle 308 introduced the per-machine SSH state exposed by the preload.
        minBundleVersion: 308,
        protocol: PROTOCOL_VERSION,
        trustedPublicKeys: [stable.otaPublicKey, dev.otaPublicKey].filter(Boolean),
        publicKey: release.otaPublicKey,
        feed: release.otaFeed,
        bootstrapFeed: stable.repo ? `https://github.com/${stable.repo}/releases/download/v${app.getVersion()}` : '',
        bootstrapPublicKey: stable.otaPublicKey,
        fetch: (url, init) => net.fetch(url, init),
    } satisfies Partial<OtaOptions>;
}

async function startCliDaemon(): Promise<void> {
    const context = currentContext();
    if (await attachDaemon(context)) return;

    const stable = releaseConfig(true, process.env, 'stable');
    const dev = releaseConfig(true, process.env, 'dev');
    const otaOptions = desktopOtaOptions(stable, dev, stable);
    const ota = createOta({
        ...otaOptions,
        daemonVersion: async () => undefined,
        relaunch: () => undefined,
    });
    const bundle = await ota.choose();
    const runtime = await daemonRuntime(bundle, otaOptions.updates);
    await ensureDaemon({ ...context, runtime });
}

function start(): void {
    const devPidFile = process.env.CLOWDY_DEV_PID_FILE;
    if (devPidFile) {
        try {
            writeFileSync(devPidFile, String(process.pid), 'utf8');
        } catch {
            // Best-effort PID handoff for `scripts/dev.ts`.
        }
    }
    protocol.registerSchemesAsPrivileged([appScheme]);
    registerAskOverlayIpc(ipcMain);
    registerAnnotationSurfaceIpc(ipcMain);
    app.on('browser-window-focus', (_event, focused) => refreshAppMenu(focused));
    // A browser popup is a BaseWindow and need not emit browser-window-focus.
    // Restore ordinary roles after focus has settled, including on app blur.
    app.on('browser-window-blur', () => setImmediate(() => refreshAppMenu()));
    // The ID the installer gives its shortcuts (`appId`), so Windows groups the window and notifications under them.
    if (process.platform === 'win32') app.setAppUserModelId('app.clowdy.desktop');

    // False while the first window waits for the daemon (up to 15 s). macOS sends `activate` at launch, and a window
    // opened then would load without a daemon and be followed by a second one.
    let firstWindowOpen = false;

    if (process.platform === 'darwin' || process.platform === 'win32') {
        ipcMain.handle(IPC_CHANNELS.nativeActivity, (event, value: unknown) => {
            const window = BrowserWindow.fromWebContents(event.sender);
            if (
                !window ||
                event.senderFrame !== event.sender.mainFrame ||
                !isTrustedUrl(event.senderFrame.url, trustedOrigin)
            )
                throw new Error('Untrusted activity sender');
            if (activityWindow && activityWindow !== window && !activityWindow.isDestroyed())
                throw new Error('Activity already has an owner');
            const snapshot = parseNativeActivitySnapshot(value);
            if (!snapshot) throw new Error('Invalid activity snapshot');
            activityWindow = window;
            activityPopover.attachOwner(window);
            nativeActivity.update(snapshot);
            if (pendingActivityUrlTarget && !window.isDestroyed()) {
                const pending = pendingActivityUrlTarget;
                pendingActivityUrlTarget = undefined;
                window.webContents.send(IPC_CHANNELS.notificationClicked, pending);
            }
            // Turning the setting off must not leave an unreachable hidden window. With the automatic place on a Mac the
            // indicator only waits for the lid to open, which needs the window's renderer, and the Dock still opens it.
            const waitsForDisplay = snapshot.automatic && process.platform === 'darwin';
            if (!snapshot.enabled && !waitsForDisplay && !window.isVisible()) window.close();
        });
        ipcMain.handle(IPC_CHANNELS.nativeActivityCapabilities, event => {
            if (event.senderFrame !== event.sender.mainFrame || !isTrustedUrl(event.senderFrame?.url, trustedOrigin))
                throw new Error('Untrusted activity capabilities query');
            return nativeActivity.capabilities();
        });
        ipcMain.handle(IPC_CHANNELS.nativeActivityNotify, (event, value: unknown) => {
            const window = BrowserWindow.fromWebContents(event.sender);
            if (
                !window ||
                event.senderFrame !== event.sender.mainFrame ||
                !isTrustedUrl(event.senderFrame.url, trustedOrigin)
            )
                throw new Error('Untrusted activity notification sender');
            const notification = parseNativeActivityNotification(value);
            if (!notification) throw new Error('Invalid activity notification');
            return nativeActivity.notify(notification);
        });
        activityPopover.registerIpc(ipcMain, trustedOrigin);
        app.on('will-quit', () => {
            nativeActivity.dispose();
            activityPopover.dispose();
        });
    }
    app.on('before-quit', () => {
        quitRequested = true;
    });

    app.on('web-contents-created', (_event, contents) => {
        if (isChromiumImportSession(contents.session)) return;
        if (browserSession && contents.session === browserSession) {
            browserSessionGate?.observe(contents);
            return;
        }
        // Its views hold these pages to their own rules.
        if (isDeviceBrowserSession(contents.session)) return;
        lockNavigation(
            contents,
            trustedOrigin,
            (url, frameName) => {
                // Only a link in the person's own content (a chat, a terminal) follows the choice of Settings → Browser; the app's own actions open outside.
                const page = appPageOf(contents);
                routeAppLink(
                    url,
                    frameName,
                    destinationOf(linkDestinations, url) === 'clowdy' && !!page,
                    target => page?.send(IPC_CHANNELS.browserOpenLink, target),
                    target => void shell.openExternal(target)
                );
            },
            (url, frameName) =>
                allowAskOverlay(contents, url, frameName) ?? activityPopover.allowWindowOpen(contents, url, frameName)
        );
    });

    // On macOS the app outlives its window, so a second launch may find none.
    let recoverDaemonForCli: (() => void) | undefined;
    app.on('second-instance', (_event, _argv, _cwd, data) => {
        if (isCliDaemonInstance(data)) {
            recoverDaemonForCli?.();
            return;
        }
        const window =
            (activityWindow && !activityWindow.isDestroyed() ? activityWindow : undefined) ??
            BrowserWindow.getAllWindows().find(candidate => !activityPopover.isChild(candidate));

        if (!window) {
            if (firstWindowOpen) openWindow();

            return;
        }

        if (window.isMinimized()) window.restore();
        window.show();
        window.focus();
    });

    // Closing the last window quits, except on macOS where the app stays in the Dock.
    app.on('window-all-closed', () => {
        if (process.platform !== 'darwin') app.quit();
    });

    app.on('activate', () => {
        if (!firstWindowOpen) return;
        const window = activityWindow;
        if (window && !window.isDestroyed()) {
            if (window.isMinimized()) window.restore();
            window.show();
            window.focus();
        } else if (BrowserWindow.getAllWindows().every(candidate => activityPopover.isChild(candidate))) openWindow();
    });

    app.on('open-url', (event, rawUrl) => {
        let parsed: URL;
        try {
            parsed = new URL(rawUrl);
        } catch {
            return;
        }
        if ((parsed.protocol !== 'clowdy:' && parsed.protocol !== 'clowdy-dev:') || parsed.hostname !== 'activity') {
            return;
        }
        event.preventDefault();
        const source = parsed.searchParams.get('source');
        if (source === 'alert' || source === 'island') {
            nativeActivity.dismissLiveActivity(source);
        }
        const projectId = parsed.searchParams.get('projectId');
        const chatId = parsed.searchParams.get('chatId');
        if (activityWindow && !activityWindow.isDestroyed()) {
            showActivityWindow();
            if (projectId && chatId) {
                activityWindow.webContents.send(IPC_CHANNELS.notificationClicked, { projectId, chatId });
            }
            return;
        }
        if (projectId && chatId) pendingActivityUrlTarget = { projectId, chatId };
        if (firstWindowOpen && BrowserWindow.getAllWindows().every(candidate => activityPopover.isChild(candidate))) {
            openWindow();
        }
    });

    void app.whenReady().then(async () => {
        initLocale();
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
        installBrowserPermissions(
            browserSession,
            id => {
                for (const browser of browsers.values()) {
                    const window = browser.windowFor(id);
                    if (window) return window;
                }
                return undefined;
            },
            browserDownloads
        );
        ipcMain.handle(IPC_CHANNELS.browserDownloads, (event, preferences: unknown) => {
            const parsed = parseDownloadPreferences(preferences);
            if (
                !event.senderFrame ||
                event.senderFrame !== event.sender.mainFrame ||
                !isTrustedUrl(event.senderFrame.url, trustedOrigin) ||
                !parsed ||
                (parsed.directory !== null && !path.isAbsolute(parsed.directory))
            )
                throw new Error('Untrusted sender');
            return { directory: browserDownloads.configure(parsed) };
        });
        ipcMain.handle(IPC_CHANNELS.browserClearData, async (event, choice: unknown) => {
            const parsed = parseBrowsingDataChoice(choice);
            if (
                !event.senderFrame ||
                event.senderFrame !== event.sender.mainFrame ||
                !isTrustedUrl(event.senderFrame.url, trustedOrigin) ||
                !parsed
            )
                throw new Error('Untrusted sender');
            if (!browserSession) throw new Error('Browser unavailable');
            // A site-data import is writing into the same session: deleting under it would leave a half import.
            if (browserImportService?.busy || browserSessionGate?.busy) throw new Error('Browser is busy');
            await clearBrowsingData(browserSession, parsed);
            for (const browser of browsers.values()) browser.forgetClosedTabs();
            await deviceBrowsers?.clear(parsed);
        });
        ipcMain.handle(IPC_CHANNELS.browserShowDownload, (event, id: unknown) => {
            if (
                !event.senderFrame ||
                event.senderFrame !== event.sender.mainFrame ||
                !isTrustedUrl(event.senderFrame.url, trustedOrigin) ||
                typeof id !== 'string'
            )
                throw new Error('Untrusted sender');
            const file = browserDownloads.pathOf(id);
            if (file) shell.showItemInFolder(file);
        });
        ipcMain.handle(IPC_CHANNELS.browserLinkPreference, (event, destinations: unknown) => {
            const parsed = parseLinkDestinations(destinations);
            if (
                !event.senderFrame ||
                event.senderFrame !== event.sender.mainFrame ||
                !isTrustedUrl(event.senderFrame.url, trustedOrigin) ||
                !parsed
            )
                throw new Error('Untrusted sender');
            linkDestinations = parsed;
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
            if ((browserActiveChats.get(window.id) ?? null) !== chatId)
                for (const browser of browserViewsOf(window))
                    browser.activeAnnotationChatChanged(chatId as string | null);
            if (typeof chatId === 'string') browserActiveChats.set(window.id, chatId);
            else browserActiveChats.delete(window.id);
        });
        ipcMain.handle(IPC_CHANNELS.browserPanelContext, (event, input: unknown) => {
            if (
                !event.senderFrame ||
                event.senderFrame !== event.sender.mainFrame ||
                !isTrustedUrl(event.senderFrame.url, trustedOrigin)
            )
                throw new Error('Untrusted sender');
            const window = BrowserWindow.fromWebContents(event.sender);
            if (!window) throw new Error('Browser window unavailable');
            const parsed = parseBrowserPanelContext(input);
            if (parsed === undefined) {
                remoteBrowserControllers?.clearWindow(window.id);
                throw new Error('Untrusted sender');
            }
            remoteBrowserControllers?.setPanelContext(window.id, parsed);
        });
        ipcMain.handle(IPC_CHANNELS.browserAnnotation, async (event, input: unknown) => {
            if (
                !event.senderFrame ||
                event.senderFrame !== event.sender.mainFrame ||
                !isTrustedUrl(event.senderFrame.url, trustedOrigin)
            )
                throw new Error('Untrusted sender');
            const window = BrowserWindow.fromWebContents(event.sender);
            if (!window || storageGate.busy || closingBrowserWindows.has(window.id))
                throw new Error('Browser window unavailable');
            const browser = browsers.get(window.id);
            if (!browser) throw new Error('Browser window unavailable');
            return browser.annotation(parseAnnotationCommand(input));
        });
        ipcMain.handle(IPC_CHANNELS.browserFreeze, async event => {
            if (
                !event.senderFrame ||
                event.senderFrame !== event.sender.mainFrame ||
                !isTrustedUrl(event.senderFrame.url, trustedOrigin)
            )
                throw new Error('Untrusted sender');
            const window = BrowserWindow.fromWebContents(event.sender);

            return (window && (await browsers.get(window.id)?.freeze())) || null;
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
            const command = parseWindowBrowserCommand(window, input);
            const isBounds = command.type === 'bounds' || command.type === 'previewBounds';
            if (storageGate.busy && command.type !== 'state' && !isBounds)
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
            if (storageGate.busy && command.type !== 'state' && !isBounds)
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

        const channelFile = path.join(app.getPath('userData'), 'release-channel.json');
        const stableRelease = releaseConfig(app.isPackaged, process.env, 'stable');
        const devRelease = releaseConfig(app.isPackaged, process.env, 'dev');
        const canSelectDev = app.isPackaged && Boolean(devRelease.otaFeed && devRelease.otaPublicKey);
        const selectedChannel = canSelectDev ? await readReleaseChannel(channelFile) : 'stable';
        let release = selectedChannel === 'dev' ? devRelease : stableRelease;
        if (canSelectDev) changeUpdateStatus({ channel: release.channel });
        const knownHosts = new KnownHosts(path.join(app.getPath('userData'), 'remote', 'known_hosts'));
        let backendsRef: BackendService | undefined;
        // The environments of remote hosts and their SSH tunnels. Made first: a relaunch ends them too.
        const remote = await createRemoteService({
            dir: path.join(app.getPath('userData'), 'remote'),
            known: knownHosts,
            overrides: {
                // The Windows carrier still needs the checks the macOS one passed.
                browserEgress: process.platform === 'darwin',
                daemonChanged: (environmentId, address) => {
                    backendsRef?.updateSshDaemonAddress(environmentId, address);
                    BrowserWindow.getAllWindows()
                        .filter(
                            window => !window.isDestroyed() && isTrustedUrl(window.webContents.getURL(), trustedOrigin)
                        )
                        .forEach(window =>
                            window.webContents.send(IPC_CHANNELS.daemonChanged, {
                                ...address,
                                daemonId: sshDaemonId(environmentId),
                            })
                        );
                },
                daemonDisconnected: environmentId => {
                    backendsRef?.unregisterSshDaemon(environmentId);
                },
                pairDaemon: async (environment, address, isCurrent) => {
                    if (!backendsRef) return;
                    const sshDaemon = daemonCaller({
                        port: Number(new URL(address.url).port),
                        token: address.token,
                        protocol: PROTOCOL_VERSION,
                    });
                    if (!isCurrent()) return;
                    await backendsRef.enrollSshDaemon({
                        environmentId: environment.id,
                        name: environment.name,
                        address,
                        daemon: sshDaemon,
                        remoteMachineIds: environment.remoteMachineIds,
                    });
                },
            },
            log: message => console.info(`[remote] ${message}`),
        });

        remote.onChange(state => {
            BrowserWindow.getAllWindows().forEach(window => window.webContents.send(REMOTE_CHANNELS.changed, state));
            deviceBrowsers?.routesChanged();
        });
        // A canceled window close must keep its SSH tunnel; dispose only when the quit will complete.
        app.on('will-quit', () => remote.dispose());

        const otaOptions = desktopOtaOptions(stableRelease, devRelease, release);
        const { updates } = otaOptions;
        let runtimeError: unknown;
        const ota = createOta({
            ...otaOptions,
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
                    ![...browsers.values(), ...(deviceBrowsers?.allViews() ?? [])].some(browser => browser.hasPages())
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
                        message: m.main_could_not_download_clowdy(),
                        detail: m.main_check_your_connection_and_try_again(),
                        buttons: [m.main_retry(), m.main_quit()],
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
        } else if (await ota.catchUp(fraction => (boot ??= showBootWindow()).progress(fraction))) {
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
        let channelChange: Promise<unknown> = Promise.resolve();
        const setPackageSource = () =>
            remote.setPackageSource({
                repo: release.repo,
                channel: release.channel,
                shellVersion: app.getVersion(),
                bundleVersion: bundle.version,
                protocol: PROTOCOL_VERSION,
                publicKey: release.otaPublicKey,
                fetch: (url, init) => net.fetch(url, init),
            });
        setPackageSource();
        const context = currentContext(runtime);
        // The built-in cloud backend and saved remote connections.
        const backends = await createBackendService({
            dir: path.join(app.getPath('userData'), 'backends'),
            daemon: context,
            storage: safeStorage,
            // The sign-in page is an app action: it always opens in the system browser, never the browser panel.
            openBrowser: url => shell.openExternal(url),
            known: knownHosts,
            onSshRemoteMachineIds: (environmentId, ids) => remote.setRemoteMachineIds(environmentId, ids),
            sshBrowserRoute: device => remote.browserRoute(device),
            log: message => console.info(`[backends] ${message}`),
        });
        backendsRef = backends;

        const routedBrowsers = new DeviceBrowsers({
            routes: {
                state: daemonId => {
                    const ssh = parseSshDaemonId(daemonId);
                    return ssh
                        ? remote.browserRouteByEnvironment(ssh.environmentId).state
                        : backends.browserRouteState(daemonId);
                },
                deviceKey: daemonId => {
                    const ssh = parseSshDaemonId(daemonId);
                    return ssh ? remote.browserDeviceKey(ssh.environmentId) : backends.browserDeviceKey(daemonId);
                },
                open: async (daemonId, signal) => {
                    const ssh = parseSshDaemonId(daemonId);
                    if (!ssh) return backends.openBrowserRoute(daemonId, signal);
                    signal.throwIfAborted();
                    const route = remote.browserRouteByEnvironment(ssh.environmentId);
                    const deviceKey = remote.browserDeviceKey(ssh.environmentId);
                    if (route.state !== 'available' || !deviceKey) {
                        throw route.state === 'unsupported' || !deviceKey
                            ? new BrowserRouteError('unsupported', 'This device has no native browser route')
                            : new BrowserRouteError('unavailable', 'The browser route to this device is not ready');
                    }
                    const lifetime = AbortSignal.any([signal, route.carrier.signal]);
                    try {
                        const proxy = await route.carrier.openProxy(lifetime);
                        if (lifetime.aborted) {
                            await proxy.close();
                            lifetime.throwIfAborted();
                        }
                        return { deviceKey, proxy };
                    } catch (error) {
                        signal.throwIfAborted();
                        if (error instanceof BrowserRouteError) throw error;
                        const lost =
                            remote.browserRouteByEnvironment(ssh.environmentId).state === 'unsupported'
                                ? 'unsupported'
                                : 'unavailable';
                        throw new BrowserRouteError(lost, 'The browser route to this device is not ready');
                    }
                },
            },
            openProfile: openDeviceBrowserProfile,
            createViews: (window, partition, daemonId, notify, notifyAnnotation) =>
                new BrowserViews(window, partition, notify, { routed: { daemonId }, notifyAnnotation }),
            publish: (window, target, state) => window.webContents.send(IPC_CHANNELS.deviceBrowserState, target, state),
            publishAnnotation: (window, target, event) => {
                if (!window.isDestroyed() && !window.webContents.isDestroyed())
                    window.webContents.send(IPC_CHANNELS.deviceBrowserAnnotationResult, target, event);
            },
            routeChanged: (window, target) => {
                if (!window.isDestroyed()) window.webContents.send(IPC_CHANNELS.deviceBrowserRouteChanged, target);
            },
        });
        deviceBrowsers = routedBrowsers;
        registerDeviceBrowserIpc(ipcMain, trustedOrigin, routedBrowsers, window =>
            closingBrowserWindows.has(window.id)
        );

        // Only the app's own page hears the backends, and of a sign-in only its code: no poll secret, state or credential.
        const toAppWindows = (channel: string, value: unknown) =>
            BrowserWindow.getAllWindows()
                .filter(window => !window.isDestroyed() && isTrustedUrl(window.webContents.getURL(), trustedOrigin))
                .forEach(window => window.webContents.send(channel, value));

        const trustedAppWindows = () =>
            BrowserWindow.getAllWindows().filter(
                candidate => !candidate.isDestroyed() && isTrustedUrl(candidate.webContents.getURL(), trustedOrigin)
            );
        const routedWindowUsable = (window: BrowserWindow) =>
            !window.isDestroyed() &&
            isTrustedUrl(window.webContents.getURL(), trustedOrigin) &&
            !closingBrowserWindows.has(window.id) &&
            !browserSessionGate?.busy;
        let routedControllers!: RemoteBrowserControllers;
        const deviceBrowserAgent = new DeviceBrowserAgent({
            browsers: routedBrowsers,
            usable: routedWindowUsable,
            panel: window => routedControllers.panelOf(window),
        });
        routedControllers = new RemoteBrowserControllers({
            backends,
            agent: deviceBrowserAgent,
            windows: trustedAppWindows,
            usable: routedWindowUsable,
        });
        remoteBrowserControllers = routedControllers;
        const sshKeys =
            process.platform === 'darwin'
                ? startSshKeyLending({
                      ipcMain,
                      backends,
                      assertTrusted: event => assertTrustedSender(event, trustedOrigin),
                      windows: trustedAppWindows,
                      showApp: () => showActivityWindow(),
                  })
                : undefined;

        backends.onWorkspaceStatus(event => {
            toAppWindows(BACKEND_CHANNELS.workspaceStatus, event);
            routedBrowsers.routesChanged();
            routedControllers.sync();
            sshKeys?.sync();
        });
        app.on('will-quit', () => {
            routedControllers.dispose();
            backends.dispose();
        });
        backends.onChange(connections => {
            toAppWindows(BACKEND_CHANNELS.changed, connections);
            routedControllers.sync();
            sshKeys?.sync();
        });
        backends.onSignInChange(pending => toAppWindows(BACKEND_CHANNELS.signInChanged, pending));
        const remotePauseFile = path.join(app.getPath('userData'), 'remote-devices-paused');
        let remoteDevicesPaused = existsSync(remotePauseFile);
        backends.setRemoteWorkspacesPaused(remoteDevicesPaused);
        remote.setPaused(remoteDevicesPaused);
        const setRemoteDevicesPaused = (paused: boolean) => {
            if (paused === remoteDevicesPaused) return;
            if (paused) {
                remote.assertCanPause();
                writeFileSync(remotePauseFile, '', { mode: 0o600 });
            } else {
                rmSync(remotePauseFile, { force: true });
            }
            remoteDevicesPaused = paused;
            toAppWindows(BACKEND_CHANNELS.remoteDevicesPausedChanged, paused);
            backends.setRemoteWorkspacesPaused(paused);
            remote.setPaused(paused);
        };

        const browserAgent = new BrowserAgent((id, phase) => browserControl.state(id, phase));
        const nativeComputer = new NativeComputer(undefined, {
            file: path.join(app.getPath('userData'), 'computer-access.json'),
            changed: settings => toAppWindows(COMPUTER_ACCESS_CHANNELS.changed, settings),
            approve: async (chatId, approval, signal) => {
                const windows = trustedAppWindows().filter(window => window.isVisible() && !window.isMinimized());
                const window =
                    windows.find(window => browserActiveChats.get(window.id) === chatId) ??
                    windows.find(window => window.isFocused()) ??
                    windows[0];
                if (!window || signal.aborted) return 'deny';
                const foreground = approval.kind === 'foreground';
                const answer = await dialog.showMessageBox(window, {
                    type: 'question',
                    message: foreground
                        ? m.main_computer_foreground({ app: approval.name })
                        : m.main_computer_approval({ app: approval.name }),
                    detail: foreground ? m.main_computer_foreground_detail() : m.main_computer_approval_detail(),
                    buttons: foreground
                        ? [m.main_deny(), m.main_allow()]
                        : [m.main_deny(), m.main_computer_allow_session(), m.main_computer_always_allow()],
                    defaultId: 0,
                    cancelId: 0,
                    signal,
                });
                return answer.response === 1 ? 'session' : !foreground && answer.response === 2 ? 'always' : 'deny';
            },
        });
        const resolveBrowser = async (chatId: string) => {
            const candidates = trustedAppWindows();
            const window =
                candidates.find(candidate => browserActiveChats.get(candidate.id) === chatId) ??
                candidates.find(candidate => browsers.has(candidate.id) || browserInitializations.has(candidate.id));
            if (!window) throw new Error(BROWSER_ERROR.tabHidden);
            if (!browsers.has(window.id) && browserInitializations.has(window.id))
                await browserInitializations.get(window.id)?.catch(() => undefined);
            const browser = browsers.get(window.id);
            if (window.isDestroyed() || !browser || browserSessionGate?.busy || closingBrowserWindows.has(window.id))
                throw new Error(BROWSER_ERROR.tabHidden);
            return { window, browser };
        };
        const browserControl = new BrowserControl(
            id => browserAgent.end(id),
            async (request, valid) => {
                const leasedView = browserAgent.viewForLease(request.leaseId);
                if (!leasedView) {
                    if (request.action.type !== 'open') throw new Error(BROWSER_ERROR.tabHidden);
                    const { window, browser } = await resolveBrowser(request.chatId);
                    if (!valid()) throw new Error(BROWSER_ERROR.tabHidden);
                    const isActiveChat = browserActiveChats.get(window.id) === request.chatId;
                    if (!isActiveChat && request.action.attachSelected) throw new Error(BROWSER_ERROR.tabHidden);
                    if (isActiveChat) window.webContents.send(IPC_CHANNELS.browserControlRequested, request.chatId);
                    return browserAgent.execute(request, browser, isActiveChat);
                }
                const window = trustedAppWindows().find(candidate => browsers.get(candidate.id) === leasedView);
                if (!window) throw new Error(BROWSER_ERROR.tabHidden);
                const browser = browsers.get(window.id);
                if (!browser) throw new Error(BROWSER_ERROR.tabHidden);
                if (!valid() || window.isDestroyed()) throw new Error('Browser lease is unavailable');
                if (browserSessionGate?.busy || closingBrowserWindows.has(window.id))
                    throw new Error('Browser is unavailable');
                return browserAgent.execute(request, browser, browserActiveChats.get(window.id) === request.chatId);
            },
            () => browserAgent.endAll(),
            (id, title) => browserAgent.setCallTitle(id, title),
            nativeComputer,
            async ({ chatId, spaceId, mark }) => {
                const { browser } = await resolveBrowser(chatId);
                if (mark) {
                    browserAgent.markBlankTab(chatId, spaceId, mark.tabId, browser, mark.marker);
                    return '';
                }
                return JSON.stringify(
                    browser.agentTabs(spaceId).map(tab => ({
                        ...tab,
                        ...(browserAgent.ownsBlankTab(chatId, spaceId, tab.id, browser) && { ownedBlank: true }),
                        ...(browserAgent.tabMarker(chatId, spaceId, tab.id, browser) && {
                            marker: browserAgent.tabMarker(chatId, spaceId, tab.id, browser),
                        }),
                    }))
                );
            },
            async ({ chatId, spaceId, tabId }, signal) => {
                const { browser } = await resolveBrowser(chatId);
                if (signal.aborted) throw new Error('Browser tab close was cancelled');
                await browserAgent.closeCreatedTab(chatId, spaceId, tabId, browser, signal);
            }
        );
        const desktopTabs = new DesktopTabs({
            views: async () => {
                if (quitRequested || restartRequested || !browserSession || browserSessionGate?.busy) return [];
                const windows = trustedAppWindows().filter(window => !closingBrowserWindows.has(window.id));
                const local: BrowserViews[] = [];
                for (const window of windows) {
                    if (!browsers.has(window.id) && browserInitializations.has(window.id))
                        await browserInitializations.get(window.id)?.catch(() => undefined);
                    if (window.isDestroyed() || closingBrowserWindows.has(window.id)) continue;
                    const browser = browsers.get(window.id);
                    if (browser && !browser.closingAll) local.push(browser);
                }
                return local;
            },
            enabled: () => !quitRequested && !restartRequested && !!browserSession && !browserSessionGate?.busy,
        });
        let controlRefresh = false;
        const refreshControl = async () => {
            if (controlRefresh) return;
            controlRefresh = true;
            try {
                const address = await attachDaemon(context).then(info => info && daemonAddress(info));
                browserControl.setDaemon(address, false);
                desktopTabs.setDaemon(address);
            } catch {
                browserControl.setDaemon(undefined, false);
                desktopTabs.setDaemon(undefined);
            } finally {
                controlRefresh = false;
            }
        };
        const controlTimer = setInterval(() => void refreshControl(), 2000);
        void refreshControl();
        app.on('will-quit', () => {
            clearInterval(controlTimer);
            browserControl.close();
            desktopTabs.close();
        });
        // Set when the keeper starts, below; a page cannot ask for a replacement before it has loaded.
        let keeper: DaemonKeeper | undefined;

        const speech = createSpeechService();
        const mcpOAuth = createMcpOAuthBroker(url => shell.openExternal(url));
        app.on('will-quit', () => {
            speech.dispose();
            mcpOAuth.dispose();
        });
        registerIpc(ipcMain, trustedOrigin, {
            computerAccess: nativeComputer,
            cliInstaller:
                app.isPackaged && (process.platform === 'darwin' || process.platform === 'win32')
                    ? createCliInstaller({
                          platform: process.platform,
                          home: homedir(),
                          shell: userInfo().shell ?? '',
                          env: process.env,
                          dataDir: context.dataDir,
                          executable: process.execPath,
                      })
                    : undefined,
            localeChanged: snapshot => {
                refreshAppMenu();
                nativeActivity.refreshLocale();
                refreshBrowserPopupLocales();
                notifyAnnotationLocale(snapshot);
            },
            setThemeSource: theme => {
                nativeTheme.themeSource = theme;
            },
            // Resolve requested daemon cleanly by daemonId; remote ids never fall back to local.
            getDaemon: async (daemonId?: string) => {
                if (daemonId === undefined || daemonId === LOCAL_DAEMON_ID) {
                    const info = await attachDaemon(context);
                    return info && { ...daemonAddress(info), daemonId: LOCAL_DAEMON_ID };
                }
                if (parseEnrolledDaemonId(daemonId)) {
                    const addr = backends.workspaceAddress(daemonId);
                    return addr && { ...addr, daemonId };
                }
                const ssh = parseSshDaemonId(daemonId);
                if (ssh) {
                    const addr = remote.address(ssh.environmentId);
                    return addr && { ...addr, daemonId };
                }
                return undefined;
            },
            ready: () => ota.ready(),
            restartToUpdate: () => ota.restart(),
            checkForUpdates: () => menuOptions.updateCheck?.start(),
            getUpdateStatus: () => ({ ...updateStatus }),
            setReleaseChannel: channel => {
                if (!canSelectDev) throw new Error('The Canary release channel is unavailable in this build');
                const change = channelChange
                    .catch(() => undefined)
                    .then(async () => {
                        const next = channel === 'dev' ? devRelease : stableRelease;
                        await writeReleaseChannel(channelFile, channel);
                        await ota.setChannel({
                            publicKey: next.otaPublicKey,
                            feed: next.otaFeed,
                        });
                        release = next;
                        setPackageSource();
                        changeUpdateStatus({ channel, ready: null, canCheck: Boolean(release.repo || ota.enabled) });
                        await ota.check();
                    });
                channelChange = change;
                return change;
            },
            replaceDaemon: async () => void (await keeper?.replaceNow()),
            listOpenApps: openWith.listApps,
            openPath: openWith.openPath,
            readClipboardFiles: clipboardFiles.read,
            writeClipboardFiles: clipboardFiles.write,
            pasteClipboardFiles: clipboardFiles.paste,
            remote,
            backends,
            remoteDeviceConnections: {
                paused: () => remoteDevicesPaused,
                setPaused: setRemoteDevicesPaused,
            },
            workPlace: createWorkPlace({
                file: path.join(app.getPath('userData'), 'local-work-off'),
                isPaused: () => remoteDevicesPaused,
                setPaused: setRemoteDevicesPaused,
                reloadWindows: () => {
                    for (const window of trustedAppWindows()) window.webContents.reload();
                },
            }),
            speech: { service: speech, requestMicrophone: () => microphoneAccess() },
            mcpOAuth,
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
        forwardConnectionLogs(trustedOrigin);
        keeper = startKeeper(context, bundle, {
            onWaitingChange: waiting => changeUpdateStatus({ daemonWaiting: waiting }),
            onReplaced: () =>
                void daemonUp(true).catch((error: unknown) => console.warn('After the daemon was replaced:', error)),
            onFailed: () => void daemonDown(),
        });
        // Without a runtime the app still joins a daemon that is running; when it cannot, the runtime's failure is the reason shown.
        const { error: daemonError, ours } = await connectDaemon(context, keeper);
        let cliRecovery: Promise<unknown> | undefined;
        recoverDaemonForCli = () => {
            cliRecovery ??= (async () => {
                if (await attachDaemon(context)) return;
                if ((await keeper?.checkNow())?.kind === 'restarted') return;
                const info = await ensureDaemon(context);
                toAppWindows(IPC_CHANNELS.daemonChanged, { ...daemonAddress(info), daemonId: LOCAL_DAEMON_ID });
            })()
                .catch(error => console.warn('Could not start the daemon for the CLI:', error))
                .finally(() => {
                    cliRecovery = undefined;
                });
        };

        if (daemonError) {
            // Relaunching on the previous bundle.
            if (await daemonDown()) return;
        } else {
            void daemonUp(ours).catch((error: unknown) => console.warn('After the daemon came up:', error));
        }

        const onResume = () => {
            backends.wake();
            remote.reconnectNow();
            void refreshControl();
            void keeper?.checkNow();
            toAppWindows(IPC_CHANNELS.resume, undefined);
        };
        powerMonitor.on('resume', onResume);
        // One change of displays comes as several events, and AppKit reports the new cutouts a moment after them.
        let displaysTimer: NodeJS.Timeout | undefined;
        const onDisplaysChanged = () => {
            clearTimeout(displaysTimer);
            displaysTimer = setTimeout(() => nativeActivity.displaysChanged(), 500);
        };
        screen.on('display-added', onDisplaysChanged);
        screen.on('display-removed', onDisplaysChanged);
        screen.on('display-metrics-changed', onDisplaysChanged);
        app.on('will-quit', () => powerMonitor.off('resume', onResume));

        void backends.start();
        void remote.connectAuto();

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
        if (daemonError) {
            window.once('ready-to-show', () => void showDaemonError(runtimeError ?? daemonError, window));
        }

        // Once the window shows, so the first question (move to Applications) is a sheet on it.
        void firstWindow.promise.then(() =>
            startUpdates(
                release,
                ota,
                bundle,
                version => changeUpdateStatus({ ready: version }),
                check => {
                    menuOptions = { updateCheck: createUpdateMenuState(check, refreshAppMenu) };
                    changeUpdateStatus({ canCheck: true });
                    refreshAppMenu();
                }
            )
        );
    });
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
            message: m.main_browser_tabs_couldn_t_be_saved(),
            detail: m.main_if_you_close_clowdy_these_tabs_may_be_lost_or_older_tabs_may_reopen_next_time(),
            buttons: [m.main_keep_open(), m.main_close_anyway()],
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
    for (const browser of browsers.values()) saveBrowserState(browser);
    if (
        !(await flushBrowserState(
            BrowserWindow.getAllWindows().find(candidate => !activityPopover.isChild(candidate)),
            [...browsers.values()].some(browser => browser.hasPages())
        ))
    )
        return false;
    if (await closeViews([...browsers.values(), ...(deviceBrowsers?.allViews() ?? [])])) return true;
    for (const current of browsers.values()) saveBrowserState(current);
    return false;
}

/** Closes the pages of every set of views, or resumes those already closed when one page stays. */
async function closeViews(views: Pick<BrowserViews, 'closeAll' | 'resumeAfterClose'>[]): Promise<boolean> {
    const completed: typeof views = [];
    const resume = () => completed.forEach(previous => previous.resumeAfterClose());
    try {
        for (const browser of views) {
            if (!(await browser.closeAll())) {
                resume();
                return false;
            }
            completed.push(browser);
        }
        return true;
    } catch (error) {
        resume();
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

    // Hidden windows continue the daemon feed and local draft/seen-state reactions.
    if (process.platform === 'darwin' || process.platform === 'win32') {
        if (!activityWindow || activityWindow.isDestroyed()) activityPopover.attachOwner(window);
        window.webContents.setBackgroundThrottling(false);
        window.webContents.on('did-start-loading', () => {
            if (activityWindow === window) nativeActivity.unavailable();
        });
        window.webContents.on('render-process-gone', () => {
            if (activityWindow === window) nativeActivity.unavailable();
        });
        window.once('closed', () => {
            if (activityWindow === window) {
                nativeActivity.dispose();
                activityPopover.dispose();
                activityWindow = undefined;
            }
        });
    }
    attachContextMenu(window);
    attachRendererRecovery(window);
    const releaseSpace = () => {
        for (const browser of browserViewsOf(window)) browser.annotationSpaceReleased();
    };
    attachAskOverlay(window);
    attachAnnotationSurface(window, releaseSpace);
    window.on('blur', releaseSpace);
    window.webContents.on('before-input-event', (event, input) => {
        if (input.code === 'Space' || input.key === ' ') {
            if (input.type === 'keyUp') releaseSpace();
            else if (
                !input.meta &&
                !input.control &&
                !input.alt &&
                browserViewsOf(window).some(browser => browser.annotationSpaceFromWindow())
            )
                event.preventDefault();
        }
    });
    let approved = false;
    let closing = false;
    const resumeBrowsers = () => {
        browsers.get(window.id)?.resumeAfterClose();
        for (const routed of deviceBrowsers?.viewsOf(window) ?? []) routed.resumeAfterClose();
    };
    const cancelApprovedClose = () => {
        if (!approved || window.isDestroyed()) return;
        approved = false;
        closingBrowserWindows.delete(window.id);
        quitRequested = false;
        resumeBrowsers();
        const browser = browsers.get(window.id);
        if (browser) saveBrowserState(browser);
    };
    window.once('closed', () => {
        closingBrowserWindows.delete(window.id);
        deviceBrowsers?.windowClosed(window);
        remoteBrowserControllers?.clearWindow(window.id);
    });
    attachBrowserRendererLifecycle(window.webContents, {
        hide: () => {
            deviceBrowsers?.hide(window);
            remoteBrowserControllers?.clearWindow(window.id);
        },
    });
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
        if (!quitRequested && nativeActivity.enabled && activityWindow === window) {
            event.preventDefault();
            window.hide();
            return;
        }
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
        const routed = deviceBrowsers?.viewsOf(window) ?? [];
        if (!browser && routed.length === 0) return;
        event.preventDefault();
        closing = true;
        if (browser) saveBrowserState(browser);
        void (async () => {
            if (browser && !(await flushBrowserState(window, browser.hasPages()))) return false;
            return closeViews([...(browser ? [browser] : []), ...routed]);
        })()
            .then(allowed => {
                closing = false;
                if (!allowed || window.isDestroyed()) {
                    closingBrowserWindows.delete(window.id);
                    quitRequested = false;
                    if (browser && !window.isDestroyed()) saveBrowserState(browser);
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
                resumeBrowsers();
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
