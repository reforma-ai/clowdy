/** Only administration pages can be restored after authentication, never arbitrary return URLs. */
export function administrationTarget(pathname: string, _search = ''): string | null {
    if (pathname === '/account' || pathname === '/organizations' || pathname === '/') {
        return pathname === '/' ? '/organizations' : pathname;
    }
    // Its tab remembers what it connects (`connectEntry.ts`).
    if (/^\/connect\/[a-z\d-]+$/.test(pathname)) return pathname;
    return /^\/o\/[a-z0-9]{6}\/(?:people|spaces(?:\/[A-Za-z0-9_-]+)?)$/.test(pathname) ? pathname : null;
}
