import { WINDOW_MATERIAL_ARGUMENT } from '../shared/bridge';
import { PREFERRED_BROWSER_TARGET } from '../shared/browser';

import type {
    App,
    BrowserWindowConstructorOptions,
    CustomScheme,
    Session,
    WebContents,
    WindowOpenHandlerResponse,
} from 'electron';

/** The page's top band, in CSS pixels. Windows centers its caption buttons in an overlay of this height. */
const TITLE_BAR_HEIGHT = 44;

/** First Windows build whose Desktop Window Manager draws Mica for `backgroundMaterial`. */
const WINDOWS_MICA_BUILD = 22621;

export const APP_SCHEME = 'app';
export const APP_HOST = 'clowdy';
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;

/** Apply before any renderer starts. DNS hints bypass session proxies and a child can miss per-view arguments. */
export function disableSpeculativeDns(commandLine: Pick<App['commandLine'], 'appendSwitch' | 'getSwitchValue'>): void {
    const key = 'dnsPrefetchingEnabled';
    const settings = commandLine
        .getSwitchValue('blink-settings')
        .split(',')
        .filter(setting => setting.trim() && setting.split('=')[0].trim() !== key);
    commandLine.appendSwitch('blink-settings', [...settings, `${key}=false`].join(','));
}

/** App actions always open outside; links in user content may use the browser panel. */
export function routeAppLink(
    url: string,
    frameName: string | undefined,
    internalLinks: boolean,
    openInternal: (url: string) => void,
    openExternal: (url: string) => void
): void {
    if (internalLinks && frameName === PREFERRED_BROWSER_TARGET) openInternal(url);
    else openExternal(url);
}

/** `app:` is a standard, secure origin with `fetch`; it gets no CSP bypass, CORS, or service workers. */
export const appScheme: CustomScheme = {
    scheme: APP_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true },
};

/** The third field of `os.release()`. On Windows that field is the build number. */
export function windowsBuild(version: string): number {
    const build = Number(version.split('.')[2]);

    return Number.isFinite(build) ? build : 0;
}

/** The Windows caption buttons' symbol color over a light or dark page. */
export function captionSymbolColor(dark: boolean): string {
    return dark ? '#ffffff' : '#000000';
}

/**
 * Platform chrome for the app window. macOS gets vibrancy; Windows 11 22H2 and newer
 * gets Mica. Older Windows keeps the custom title bar on a solid window. Linux is unchanged.
 * A clear `backgroundColor` lets the material show through transparent page pixels.
 */
export function windowChrome(platform: NodeJS.Platform, build: number, dark = false): BrowserWindowConstructorOptions {
    if (platform === 'darwin') {
        return {
            titleBarStyle: 'hidden',
            titleBarOverlay: true,
            // Centered in the page's 44px top band: the lights are 14px tall, so 15px above and below. The overlay's `titlebar-area-*` variables describe it to the page.
            trafficLightPosition: { x: 17, y: 15 },
            vibrancy: 'under-window',
            visualEffectState: 'active',
            backgroundColor: '#00000000',
        };
    }

    if (platform === 'win32') {
        return {
            titleBarStyle: 'hidden',
            titleBarOverlay: {
                color: '#00000000',
                symbolColor: captionSymbolColor(dark),
                height: TITLE_BAR_HEIGHT,
            },
            ...(build >= WINDOWS_MICA_BUILD && {
                backgroundMaterial: 'mica',
                backgroundColor: '#00000000',
            }),
        };
    }

    return {};
}

/**
 * Options for the app window; the renderer is untrusted. The preload runs in the
 * main frame only: with `nodeIntegrationInSubFrames` off, subframes get no preload.
 * `build` is the Windows build number and `dark` the appearance; other platforms ignore them.
 */
export function windowOptions(
    preload: string,
    platform: NodeJS.Platform = process.platform,
    build = 0,
    dark = false
): BrowserWindowConstructorOptions {
    const chrome = windowChrome(platform, build, dark);
    const material = chrome.vibrancy != null || chrome.backgroundMaterial != null;

    return {
        width: 1440,
        height: 900,
        // Room for a phone's width of page beside the Windows caption buttons, the wider of the two. Under 768px the page has its phone layout (`AppShell`).
        minWidth: 550,
        minHeight: 600,
        show: false,
        ...chrome,
        webPreferences: {
            preload,
            additionalArguments: material ? [WINDOW_MATERIAL_ARGUMENT] : [],
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            nodeIntegrationInSubFrames: false,
            nodeIntegrationInWorker: false,
            webviewTag: false,
            webSecurity: true,
            allowRunningInsecureContent: false,
            experimentalFeatures: false,
            navigateOnDragDrop: false,
            safeDialogs: true,
        },
    };
}

const EXTERNAL_OPEN_INTERVAL_MS = 1000;

/**
 * `scheme://host` of a URL. `URL.origin` is the string "null" for a custom scheme such as `app:`,
 * so origins are compared this way.
 */
export function originOf(url: string): string | undefined {
    const parsed = URL.parse(url);

    return parsed ? `${parsed.protocol}//${parsed.host}` : undefined;
}

/** True for a URL on the trusted origin: the app's own scheme, or the dev server in a development run. */
export function isTrustedUrl(url: string | undefined, trustedOrigin: string): boolean {
    return url !== undefined && originOf(url) === trustedOrigin;
}

/** The app window stays on the trusted origin; web links are handed to the configured browser. */
function navigationDecision(url: string, trustedOrigin: string): 'allow' | 'external' | 'deny' {
    if (isTrustedUrl(url, trustedOrigin)) return 'allow';

    const external = URL.parse(url);

    return (external?.protocol === 'https:' || external?.protocol === 'http:') &&
        external.hostname &&
        !external.username &&
        !external.password
        ? 'external'
        : 'deny';
}

/**
 * Locks navigation, `window.open`, and `<webview>` for one web contents. External
 * opens are throttled, so a framed page cannot flood the system browser with tabs.
 */
export function lockNavigation(
    contents: Pick<WebContents, 'on' | 'setWindowOpenHandler'>,
    trustedOrigin: string,
    openExternal: (url: string, frameName?: string) => void,
    allowOverlay?: (url: string, frameName: string) => WindowOpenHandlerResponse | undefined
): void {
    let lastExternalOpen = Number.NEGATIVE_INFINITY;
    const openOutside = (url: string, frameName?: string) => {
        // A monotonic clock: a wall clock set back would block every link until it caught up.
        if (performance.now() - lastExternalOpen < EXTERNAL_OPEN_INTERVAL_MS) return;

        lastExternalOpen = performance.now();
        if (frameName) openExternal(url, frameName);
        else openExternal(url);
    };

    contents.on('will-navigate', event => {
        const decision = navigationDecision(event.url, trustedOrigin);

        if (decision === 'allow') return;

        event.preventDefault();

        if (decision === 'external') openOutside(event.url);
    });

    contents.setWindowOpenHandler(({ url, frameName }) => {
        const overlay = allowOverlay?.(url, frameName);
        if (overlay) return overlay;
        if (navigationDecision(url, trustedOrigin) === 'external') openOutside(url, frameName);

        return { action: 'deny' };
    });

    contents.on('will-attach-webview', event => event.preventDefault());
}

/**
 * Whether the app grants a permission: clipboard writes, which every copy control needs, and the microphone for dictation,
 * both only to the app's own top-level page. `mediaTypes` is what a `media` request or check names: every one must be
 * audio, so a request that also wants the camera or the screen is refused whole.
 */
export function permissionAllowed(
    permission: string,
    isMainFrame: boolean,
    url: string | undefined,
    trustedOrigin: string,
    mediaTypes: readonly string[] = []
): boolean {
    if (!isMainFrame || !isTrustedUrl(url, trustedOrigin)) return false;
    if (permission === 'clipboard-sanitized-write') return true;

    return permission === 'media' && mediaTypes.length > 0 && mediaTypes.every(type => type === 'audio');
}

/**
 * Refuses every permission request and check, devices included, except those `permissionAllowed` grants. The embedded
 * browser's session has its own handlers (`browser/browserPermissions.ts`) and is not touched here.
 */
export function restrictPermissions(
    session: Pick<Session, 'setPermissionRequestHandler' | 'setPermissionCheckHandler' | 'setDevicePermissionHandler'>,
    trustedOrigin: string
): void {
    session.setPermissionRequestHandler((_contents, permission, callback, details) => {
        const mediaTypes = 'mediaTypes' in details ? (details.mediaTypes ?? []) : [];

        callback(permissionAllowed(permission, details.isMainFrame, details.requestingUrl, trustedOrigin, mediaTypes));
    });
    session.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) =>
        permissionAllowed(
            permission,
            details.isMainFrame,
            details.requestingUrl ?? requestingOrigin,
            trustedOrigin,
            details.mediaType ? [details.mediaType] : []
        )
    );
    session.setDevicePermissionHandler(() => false);
}

/** The Windows installer restarts the app with it after an update; Chromium has no such switch. */
const UPDATED_SWITCH = '--updated';

/** An exact, windowless launch request from the installed CLI. No other arguments may accompany it. */
export function isCliDaemonLaunch(argv: readonly string[], platform = process.platform): boolean {
    return (platform === 'darwin' || platform === 'win32') && argv.length === 1 && argv[0] === '--start-cli-daemon';
}

/**
 * A packaged app starts without command-line switches: a debugging port, a proxy,
 * relaxed certificates, or another profile would each hand out the session.
 * Chromium on Windows also reads `/switch`. The one exception is `--updated`.
 */
export function hasLaunchSwitches(argv: readonly string[], platform: NodeJS.Platform = process.platform): boolean {
    return argv.some(
        arg => arg !== UPDATED_SWITCH && (arg.startsWith('-') || (platform === 'win32' && arg.startsWith('/')))
    );
}
