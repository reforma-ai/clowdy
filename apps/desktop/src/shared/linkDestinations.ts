/** Where a link opens: the browser panel of the app, or the browser of the system. */
export type LinkDestination = 'clowdy' | 'system';

/** The two choices for links the app opens: addresses on this computer (a dev server) and the rest of the web. */
export interface LinkDestinations {
    web: LinkDestination;
    local: LinkDestination;
}

/** What links do when the window has not chosen: web links leave the app, a local development link stays in it. */
export const DEFAULT_LINK_DESTINATIONS: LinkDestinations = { web: 'system', local: 'clowdy' };

/** Every link leaves the app: the state while no space is open, and the one the main process starts with. */
export const SYSTEM_LINK_DESTINATIONS: LinkDestinations = { web: 'system', local: 'system' };

/** The host names that reach this computer: `localhost` and its subdomains, `0.0.0.0` and the rest of `0/8`, `127/8`, `::1`, `::`, and those addresses written as IPv4-mapped IPv6. */
export function isLocalHostname(hostname: string): boolean {
    const host = hostname
        .toLowerCase()
        .replace(/^\[|\]$/g, '')
        .replace(/\.$/, '');

    if (host === 'localhost' || host.endsWith('.localhost') || host === 'localhost.localdomain') return true;

    if (host === '::1' || host === '::' || host.startsWith('127.') || host.startsWith('0.')) return true;

    // WHATWG URL normalizes IPv4-mapped IPv6 addresses to hexadecimal pairs.
    const mapped = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/.exec(host);

    return !!mapped && (Number.parseInt(mapped[1]!, 16) >> 8 === 127 || Number.parseInt(mapped[1]!, 16) === 0);
}

const DOTTED_QUAD = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * True for an address that names this computer; a value that is not an address is not. The agent's loopback block is wider on purpose (it keeps `127.example.com` out of a remote agent's
 * reach); a link goes to the local choice only when the host really is an address of this computer, which a URL writes as a dotted quad whatever the person typed.
 */
export function isLocalAddress(value: string): boolean {
    const url = URL.parse(value);

    if (!url || !isLocalHostname(url.hostname)) return false;

    return !/^(127|0)\./.test(url.hostname) || DOTTED_QUAD.test(url.hostname);
}

/** The destination the choices give a link. */
export function destinationOf(destinations: LinkDestinations, url: string): LinkDestination {
    return isLocalAddress(url) ? destinations.local : destinations.web;
}

const isDestination = (value: unknown): value is LinkDestination => value === 'clowdy' || value === 'system';

/** The choices in a value from outside (a stored one, an IPC argument), or `undefined` when it is not two destinations. */
export function parseLinkDestinations(value: unknown): LinkDestinations | undefined {
    if (typeof value !== 'object' || value === null) return undefined;

    const { web, local } = value as Record<string, unknown>;

    return isDestination(web) && isDestination(local) ? { web, local } : undefined;
}
