/** Addresses a device's browser may open, and those its viewer may see. */

export function isWebPage(url: string): boolean {
    const parsed = URL.parse(url);
    return (
        !!parsed &&
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        !parsed.username &&
        !parsed.password
    );
}

export function isPresentable(url: unknown): url is string {
    // The standard blank page can be reached by a link and must retain a usable Back control.
    return typeof url === 'string' && url.length <= 2048 && (url === 'about:blank' || isWebPage(url));
}
