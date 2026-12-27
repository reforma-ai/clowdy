import { useSyncExternalStore } from 'react';

import type { BrowserState } from '../../bridge/browser';

export interface RecentPage {
    url: string;
    title: string;
    favicon?: string;
}

const VISIT_LIMIT = 40;
const SCOPE_LIMIT = 30;
const empty: readonly RecentPage[] = [];
const histories = new WeakMap<object, Map<string, BrowserHistory>>();

/** Only web addresses that can be offered back to the user. */
export function recentPageUrl(value: string): URL | undefined {
    if (value.length > 8192) return;
    const url = URL.parse(value);
    if (url && /^https?:$/.test(url.protocol) && !url.username && !url.password) return url;
}

class BrowserHistory {
    #pages: readonly RecentPage[] = empty;
    #listeners = new Set<() => void>();
    #tabUrls = new Map<string, string>();

    snapshot = () => this.#pages;
    subscribe = (listener: () => void) => {
        this.#listeners.add(listener);
        return () => void this.#listeners.delete(listener);
    };

    recordSelectedTab({ tabs, selectedId }: BrowserState): void {
        if (this.#tabUrls.size) {
            const openIds = new Set(tabs.map(tab => tab.id));
            for (const id of this.#tabUrls.keys()) {
                if (!openIds.has(id)) this.#tabUrls.delete(id);
            }
        }
        const tab = tabs.find(tab => tab.id === selectedId);
        if (!tab || tab.loading || tab.error || tab.control) return;
        const visited = this.#tabUrls.get(tab.id) !== tab.url;
        this.#tabUrls.set(tab.id, tab.url);
        this.record(tab, visited);
    }

    record(page: RecentPage, visited: boolean): void {
        const url = recentPageUrl(page.url);
        if (!url) return;
        const index = this.#pages.findIndex(page => page.url === url.href);
        if (!visited && index < 0) return;
        const previous = this.#pages[index];
        const title = page.title.trim().slice(0, 512) || previous?.title || url.host;
        const favicon =
            page.favicon?.startsWith('data:image/') && page.favicon.length <= 24_000 ? page.favicon : previous?.favicon;
        if ((!visited || index === 0) && previous?.title === title && previous.favicon === favicon) return;

        const entry = { url: url.href, title, favicon };
        this.#pages = visited
            ? [entry, ...this.#pages.filter(page => page.url !== url.href)].slice(0, VISIT_LIMIT)
            : this.#pages.map((page, at) => (at === index ? entry : page));
        this.#listeners.forEach(listener => listener());
    }
}

/** History belongs to this renderer session and the given browser connection and Space. */
export function browserHistory(owner: object, scope: string): BrowserHistory {
    let scopes = histories.get(owner);
    if (!scopes) {
        scopes = new Map();
        histories.set(owner, scopes);
    }
    const history = scopes.get(scope) ?? new BrowserHistory();
    scopes.delete(scope);
    scopes.set(scope, history);
    const oldest = scopes.keys().next().value;
    if (scopes.size > SCOPE_LIMIT && oldest !== undefined) scopes.delete(oldest);
    return history;
}

const noopSubscribe = () => () => undefined;
const emptySnapshot = () => empty;

export function useRecentPages(history: BrowserHistory | undefined): readonly RecentPage[] {
    return useSyncExternalStore(history?.subscribe ?? noopSubscribe, history?.snapshot ?? emptySnapshot);
}
