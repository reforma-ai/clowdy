import { fileURLToPath } from 'node:url';

import { externalBrowserUrl, externalFileUrl, isWebPage, localFileUrl } from '../../shared/browser';

/** Websites should see Chromium rather than an app-specific product identifier. */
export function browserUserAgent(value: string, applicationName: string): string {
    const product = `${applicationName.replace(/\s+/g, '')}/`;
    return value
        .split(' ')
        .filter(token => !token.startsWith('Electron/') && !token.startsWith(product))
        .join(' ');
}

/** Only web URLs and the empty starting page may be loaded into browser views. */
export function browserUrl(input: string): string | null {
    const value = input.trim();
    if (value === 'about:blank') return value;
    try {
        const url = new URL(value);
        if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname && !url.username && !url.password)
            return url.href;
        // Blob URLs inherit their creator's web origin and are used for client-side previews and downloads.
        if (url.protocol === 'blob:') {
            const origin = URL.parse(url.origin);
            if (origin && (origin.protocol === 'http:' || origin.protocol === 'https:')) return url.href;
        }
        return null;
    } catch {
        return null;
    }
}

/**
 * What the person chose to open: a web address, or a file of this computer. Only a command of the app's own window, its address bar and its Files tab, goes through
 * here; a page, a link and a redirect are held to `browserUrl`, so no web page opens a file.
 */
export function browserUserUrl(input: string): string | null {
    return browserUrl(input) ?? localFileUrl(input);
}

/** What the system is asked to do to open a tab outside the app, so the choice can be tried without it. */
export interface ExternalOpener {
    openExternal: (url: string) => Promise<void>;
    openPath: (path: string) => Promise<string>;
    /** The real path of a regular file (a link followed to what it points at), or null when it is not one, or is gone. */
    realFile: (path: string) => Promise<string | null>;
}

/**
 * Opens the address of a tab outside the app: a web address in the system's browser, or a web page that is a file of this computer in the program the system has for
 * `.html`, which is its browser. Anything else is refused, and so is a file whose real path (a link may point anywhere) is not a web page: the system opens what it
 * finds, and would run a program.
 */
export async function openTabExternally(address: string, system: ExternalOpener): Promise<void> {
    const web = externalBrowserUrl(address);

    if (web) {
        await system.openExternal(web);

        return;
    }

    const file = externalFileUrl(address);

    if (!file) throw new Error('Invalid external browser address');

    const real = await system.realFile(fileURLToPath(file));

    if (!real || !isWebPage(real)) throw new Error('This file is gone, or is not a web page');

    const failure = await system.openPath(real);

    if (failure) throw new Error(failure);
}
