import { makeAutoObservable } from 'mobx';

import { browserStorage, type KeyValueStorage, readStored, removeStored, writeStored } from '../../stores/storage';

import type { BrowserTabState } from '../../../shared/browser';

const KEY = 'clowdy:browser:site-icons';

/** How many sites keep an icon: the ones opened last. */
export const SITE_ICON_MAX_SITES = 60;

/** The longest icon kept, as the text of its `data:` address: a page's icon is a few kilobytes, a large one is not worth the room in the window's storage. */
export const SITE_ICON_MAX_CHARS = 24_000;

/** The site an address belongs to (`https://reforma.ai`, `http://localhost:3000`), or nothing for an address that is not a page of the web. */
export function siteOriginOf(url: string | null | undefined): string | undefined {
    const parsed = url ? URL.parse(url) : null;

    return parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? parsed.origin : undefined;
}

/** What is kept of a site's icon: an image as a `data:` address, small enough to keep. */
function keepable(icon: unknown): icon is string {
    return typeof icon === 'string' && icon.startsWith('data:image/') && icon.length <= SITE_ICON_MAX_CHARS;
}

/** The stored icons, oldest first: pairs of a site and its icon, anything else dropped. */
export function readSiteIcons(storage: KeyValueStorage | undefined): [string, string][] {
    const stored = readStored(storage, KEY);

    if (!Array.isArray(stored)) return [];

    return stored
        .filter(
            (entry): entry is [string, string] =>
                Array.isArray(entry) &&
                entry.length === 2 &&
                typeof entry[0] === 'string' &&
                siteOriginOf(entry[0]) === entry[0] &&
                keepable(entry[1])
        )
        .slice(-SITE_ICON_MAX_SITES);
}

/**
 * The icons of the sites the person has opened in the browser, kept per site on this device, so a list of addresses (the links of a launch file) can draw the icon of each, as the
 * tab it opened in did. The browser already fetches a page's icon for its tab; this only remembers what that tab was told. Nothing is fetched here, so a site that was never opened
 * has none, and the surface draws its own mark. Cleared with the browser's cache.
 */
class SiteIcons {
    /** Site to icon, the one opened longest ago first. */
    icons = new Map(readSiteIcons(browserStorage()));

    constructor() {
        makeAutoObservable(this);
    }

    /** The icon of the site an address belongs to, when one was seen. */
    iconOf(url: string | null | undefined): string | undefined {
        const origin = siteOriginOf(url);

        return origin === undefined ? undefined : this.icons.get(origin);
    }

    /** Keeps the icon a page showed for its site. An address that is not a web page, or an icon that is not a small image, is left alone. */
    remember(url: string, icon: string): void {
        const origin = siteOriginOf(url);

        if (origin === undefined || !keepable(icon) || this.icons.get(origin) === icon) return;

        // Set again at the end, so the sites that were opened longest ago are the ones that give way.
        this.icons.delete(origin);
        this.icons.set(origin, icon);

        for (const oldest of [...this.icons.keys()].slice(0, Math.max(0, this.icons.size - SITE_ICON_MAX_SITES)))
            this.icons.delete(oldest);

        this.#save();
    }

    /** Keeps the icons of the tabs a browser state names. */
    rememberTabs(tabs: readonly Pick<BrowserTabState, 'url' | 'favicon'>[]): void {
        for (const { url, favicon } of tabs) {
            if (favicon) this.remember(url, favicon);
        }
    }

    clear(): void {
        this.icons.clear();
        removeStored(browserStorage(), KEY);
    }

    #save(): void {
        writeStored(browserStorage(), KEY, [...this.icons]);
    }
}

export const siteIcons = new SiteIcons();
