import type { BrowserAnnotationCommand, BrowserAnnotationEvent, BrowserAnnotationResult } from './browserAnnotation';
import type { BrowserViewport } from './browserDevices';

/** The search of a page, while its bar is open. */
export interface BrowserFindState {
    /** What is searched, so a bar that is drawn again starts from it. */
    text: string;
    /** The match the page is on, counted from 1, or 0 while there is none. */
    ordinal: number;
    /** How many matches the page has. */
    matches: number;
    /** Counts the times the bar was asked for (the menu, Cmd/Ctrl+F over the page): a new count tells the window to put the focus in the field. */
    request: number;
}

/** State sent from the isolated browser process to the app window. */
export interface BrowserPopupLocale {
    language: string;
    back: string;
    forward: string;
    reload: string;
    address: string;
    placeholder: string;
    invalidAddress: string;
}

export interface BrowserTabState {
    id: string;
    title: string;
    favicon?: string;
    url: string;
    loading: boolean;
    canGoBack: boolean;
    canGoForward: boolean;
    error: string | null;
    /** The zoom of the page in percent, 100 when absent. Chromium keeps it per site. */
    zoom?: number;
    /** The size the page is drawn at, which belongs to the tab. Absent means Auto: the page fills the panel. It is kept only while the app runs. */
    viewport?: BrowserViewport;
    /** Present while the find bar of this tab is open. */
    find?: BrowserFindState;
    control?: {
        phase: 'active' | 'paused' | 'handed_off' | 'isolated';
        callTitle?: string;
        isolation?: 'dialog' | 'cleanup' | 'waiting';
        retryAvailable?: boolean;
    };
}

export interface BrowserState {
    tabs: BrowserTabState[];
    selectedId: string | null;
    /** Identifies the Space whose tabs were read, including during a Space switch. */
    space?: string | null;
    sessionRestoreAvailable?: boolean;
    /** The space on show has a tab the person closed a moment ago that Reopen can bring back. */
    reopenable?: boolean;
}

/** A device's tabs of one space. Every call names both, so a late one never reaches another device. */
export interface DeviceBrowserTarget {
    daemonId: string;
    space: string;
}

/** Whether the panel shows this computer's views on the device's own network. `unsupported` is final for the device as it is connected now. */
export type DeviceBrowserStatus = 'native' | 'unavailable' | 'unsupported';

export interface DeviceBrowserBridge {
    /** Opens the device's route, once, for a panel that is on show. */
    open: (target: DeviceBrowserTarget) => Promise<DeviceBrowserStatus>;
    command: (target: DeviceBrowserTarget, command: BrowserCommand) => Promise<BrowserState>;
    annotation: (target: DeviceBrowserTarget, command: BrowserAnnotationCommand) => Promise<BrowserAnnotationResult>;
    onAnnotationResult: (listener: (target: DeviceBrowserTarget, result: BrowserAnnotationEvent) => void) => () => void;
    freeze: (target: DeviceBrowserTarget) => Promise<string | null>;
    onState: (listener: (target: DeviceBrowserTarget, state: BrowserState) => void) => () => void;
    /** A device that `open` found unavailable is worth another try. */
    onRouteChanged: (listener: (target: DeviceBrowserTarget) => void) => () => void;
}

export interface BrowserBounds {
    x: number;
    y: number;
    width: number;
    height: number;
}

export type BrowserCommand =
    | { type: 'state' }
    | { type: 'reopen'; space: string }
    | { type: 'new'; url?: string }
    | { type: 'revealOrOpen'; space: string; url: string; id?: string }
    | { type: 'select' | 'close'; id: string }
    | { type: 'navigate'; url: string }
    | { type: 'openExternal'; id: string }
    | { type: 'back' | 'forward' | 'reload' | 'stop' | 'agentPause' | 'agentResume' | 'agentDone' }
    | { type: 'agentRetry' | 'agentClose'; id: string }
    /**
     * Where the selected page is on screen, or nothing while it must be hidden. `preview` marks the compact preview: the page keeps the size it had in the panel and is drawn
     * scaled down into these bounds, so neither the person's nor the agent's layout changes under it. `previewFillWidth` stretches an un-emulated preview across the full width
     * of its dock and crops excess vertical height at the bottom instead of shrinking it into a narrow column.
     * `previewTabId` keeps the preview on a controlled tab independently of the full panel's selection.
     */
    | { type: 'bounds'; bounds: BrowserBounds | null; preview?: true; previewFillWidth?: true; previewTabId?: string }
    /** Bounds for the agent's preview, independent of the page selected in the panel. */
    | { type: 'previewBounds'; bounds: BrowserBounds; tabId: string; fillWidth?: true; whenUnselected?: true }
    | { type: 'previewBounds'; bounds: null }
    /** The selected page's zoom: a step in or out along Chrome's zoom levels, or back to 100%. */
    | { type: 'zoom'; step: 'in' | 'out' | 'reset' }
    /** Opens the selected tab's find bar, or puts the focus back in it. */
    | { type: 'openFind' }
    /** Searches the selected page. `findNext` goes on with the search of the same text, to its next or (`forward: false`) previous match, and is false for a new text. */
    | { type: 'find'; text: string; forward: boolean; findNext: boolean }
    /** Closes the find bar of the selected tab, clears its matches and gives the focus back to the page. */
    | { type: 'stopFind' }
    /** The size the selected tab's page is drawn at, or null for Auto. */
    | { type: 'viewport'; viewport: BrowserViewport | null }
    /** The system print dialog for the selected page. */
    | { type: 'print' }
    /** The space (project) the window shows, or none: the browser shows the tabs of that space, and a tab opened now belongs to it. */
    | { type: 'space'; space: string | null };

/** Addresses that can be handed to the system browser. */
export function externalBrowserUrl(value: string): string | null {
    const url = URL.parse(value);
    return url &&
        (url.protocol === 'http:' || url.protocol === 'https:') &&
        url.hostname &&
        !url.username &&
        !url.password
        ? url.href
        : null;
}

/**
 * The address of a file on this computer: `file:` with no host, or the host `localhost` (which the URL parser drops). A host names another machine, and opening
 * one reaches out to it (Windows signs in with the user's credentials), so it is refused, as are credentials in the address.
 */
export function localFileUrl(value: string): string | null {
    const url = URL.parse(value.trim());
    return url && url.protocol === 'file:' && url.hostname === '' && !url.username && !url.password ? url.href : null;
}

/** An absolute path on this computer, as the system writes it: `/home/me/a.html`, `C:\Users\me\a.html`. A network path (`//host/share`, `\\host\share`) is not one. */
const ABSOLUTE_PATH = /^(?:\/(?!\/)|[a-z]:[\\/])/i;

/** The `file:` address of an absolute path on this computer, or null for anything that is not one. */
export function fileUrl(path: string): string | null {
    if (!ABSOLUTE_PATH.test(path) || path.length > 8192) return null;
    const drive = /^[a-z]:/i.test(path);
    const segments = (drive ? path.replace(/\\/g, '/') : path).split('/');
    // A drive letter keeps its colon; every other part is written the way an address needs it, so `#`, `?` and `%` in a name stay in the name.
    const encoded = segments.map((segment, index) =>
        drive && index === 0 ? segment.toUpperCase() : encodeURIComponent(segment)
    );

    return localFileUrl(`file://${drive ? '/' : ''}${encoded.join('/')}`);
}

/** What a page of the browser can show without a program of its own: web pages, pictures and the PDF viewer. The row menu of a file offers Open in Browser for these. */
const BROWSABLE_FILE = /\.(?:html?|xhtml|svg|pdf|png|jpe?g|gif|webp|avif|ico|bmp)$/i;

/** A page that has only its source to show in the Files tab, and its page to show in the browser: the files a press on a chip offers both of. */
const WEB_PAGE = /\.(?:html?|xhtml)$/i;

/** Whether this file is a web page, which the Files tab shows as source and the browser as a page. */
export function isWebPage(path: string): boolean {
    return WEB_PAGE.test(path);
}

/** Whether the browser shows this file as it is, rather than saving it. */
export function isBrowsableFile(path: string): boolean {
    return BROWSABLE_FILE.test(path);
}

/**
 * The address of a web page that is a file of this computer (`.html`, `.htm`, `.xhtml`), which the system can open in its browser. Not another file: the system opens
 * what it finds, and a `file:` address of a program would run it.
 */
export function externalFileUrl(value: string): string | null {
    const url = localFileUrl(value);

    return url && isWebPage(decodeURIComponent(new URL(url).pathname)) ? url : null;
}

/** Whether the system browser can be given this tab: a web address, or a web page that is a file of this computer. */
export function canOpenExternally(value: string): boolean {
    return externalBrowserUrl(value) !== null || externalFileUrl(value) !== null;
}

/** Turn a typed address or search into a URL: a web address, or a file of this computer typed as `file://` or as its path. */
export function browserAddress(value: string): string | null {
    const input = value.trim();
    if (!input || input.length > 8192) return null;
    if (input === 'about:blank') return input;
    if (/^file:/i.test(input)) return localFileUrl(input);
    if (ABSOLUTE_PATH.test(input)) return fileUrl(input);
    // A network path names another machine, which opening would reach out to: neither a file nor a search.
    if (/^(?:\\\\|\/\/)/.test(input)) return null;
    let candidate: string;
    if (/^https?:\/\//i.test(input) || /^blob:/i.test(input)) candidate = input;
    else if (
        /^(localhost|(?:\d{1,3}\.){3}\d{1,3}|\[[\da-f:.]+\])(?::\d+)?(?:[/?#]|$)/i.test(input) ||
        /^[a-z0-9_-]+:\d+(?:[/?#]|$)/i.test(input)
    )
        candidate = `http://${input}`;
    else if (/^[^\s/]+\.[^\s/]+(?:[/?#]|$)/.test(input)) candidate = `https://${input}`;
    else candidate = `https://www.google.com/search?q=${encodeURIComponent(input)}`;
    const url = URL.parse(candidate);
    if (!url || url.username || url.password) return null;
    if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname) return url.href;
    if (url.protocol === 'blob:') {
        const origin = URL.parse(url.origin);
        if (origin && (origin.protocol === 'http:' || origin.protocol === 'https:')) return url.href;
    }
    return null;
}

export interface BrowserImportProfile {
    id: string;
    browser: string;
    profile: string;
}

export interface BrowserSiteStorageResult {
    status: 'complete' | 'failed' | 'closeTabs';
    imported: number;
    skipped: number;
    skippedOrigins: number;
}

export type BrowserImportResult =
    | { ok: true; imported: number; skipped: number; siteStorage?: BrowserSiteStorageResult }
    | { ok: false; reason: 'saveFailed'; imported: number; skipped: number }
    | {
          ok: false;
          reason:
              | 'unavailable'
              | 'needsFullDiskAccess'
              | 'needsKeychainApproval'
              | 'unsupportedPlatform'
              | 'readFailed'
              | 'busy';
      };
/** Links in user content may follow the browser preference; app actions open externally. */
export const PREFERRED_BROWSER_TARGET = 'clowdy-preferred-browser';
