/** State sent from the isolated browser process to the app window. */
export interface BrowserTabState {
    id: string;
    title: string;
    favicon?: string;
    url: string;
    loading: boolean;
    canGoBack: boolean;
    canGoForward: boolean;
    error: string | null;
}

export interface BrowserState {
    tabs: BrowserTabState[];
    selectedId: string | null;
    sessionRestoreAvailable?: boolean;
}

export interface BrowserBounds {
    x: number;
    y: number;
    width: number;
    height: number;
}

export type BrowserCommand =
    | { type: 'state' }
    | { type: 'new'; url?: string }
    | { type: 'select' | 'close'; id: string }
    | { type: 'navigate'; url: string }
    | { type: 'openExternal'; id: string }
    | { type: 'back' | 'forward' | 'reload' | 'stop' }
    | { type: 'bounds'; bounds: BrowserBounds | null };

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

/** Turn a typed address or search into a web URL. */
export function browserAddress(value: string): string | null {
    const input = value.trim();
    if (!input || input.length > 8192) return null;
    if (input === 'about:blank') return input;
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
