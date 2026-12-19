/** What the person wants to delete from the browser: the sites' cookies and storage, and the files it cached. */
export interface BrowsingDataChoice {
    cookies: boolean;
    cache: boolean;
}

/** The choice in a value from outside (an IPC argument), or `undefined` when it is not both flags with at least one on. */
export function parseBrowsingDataChoice(value: unknown): BrowsingDataChoice | undefined {
    if (typeof value !== 'object' || value === null) return undefined;

    const { cookies, cache } = value as Record<string, unknown>;

    return typeof cookies === 'boolean' && typeof cache === 'boolean' && (cookies || cache)
        ? { cookies, cache }
        : undefined;
}
