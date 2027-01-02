/** What the page that connects a service was opened for, and what the service sent back with the browser. */
export interface ConnectEntry {
    service: string;
    /** Absent when the page was opened by hand, in a tab that began nothing. */
    organization?: string;
    returned?: { state: string; code: string } | 'cancelled';
    /** The service sent the person back from adding the app, so the sign-in comes next. */
    isAdded: boolean;
}

const ORGANIZATION = 'clowdy-connect-organization';
const PAGE = /^\/connect\/([a-z\d-]+)(\/callback)?$/;

/** Reads the address once and leaves nothing of it there: the code of the service is not for the history of the browser. The tab remembers the Organization on the way. */
export function readConnectEntry(
    location: Pick<Location, 'href'>,
    history: Pick<History, 'replaceState'>,
    storage: Pick<Storage, 'getItem' | 'setItem'>
): ConnectEntry | null {
    const url = new URL(location.href);
    const [, service, isBack] = PAGE.exec(url.pathname) ?? [];
    if (!service) return null;
    const { searchParams: query } = url;
    const named = query.get('organization');
    if (named) storage.setItem(ORGANIZATION, named);
    const organization = named ?? storage.getItem(ORGANIZATION) ?? undefined;
    const [state, code] = [query.get('state'), query.get('code')];
    if (url.search || isBack) history.replaceState(null, '', `/connect/${service}`);
    return {
        service,
        ...(organization && { organization }),
        ...(isBack && { returned: state && code ? { state, code } : ('cancelled' as const) }),
        isAdded: !isBack && !named && query.has('installation_id'),
    };
}
