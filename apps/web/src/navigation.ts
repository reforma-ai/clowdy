/** Only administration pages can be restored after authentication, never arbitrary return URLs. */
export function administrationTarget(pathname: string, _search = ''): string | null {
    if (pathname === '/account' || pathname === '/organizations' || pathname === '/') {
        return pathname === '/' ? '/organizations' : pathname;
    }
    return /^\/o\/[a-z0-9]{6}\/(?:people|policy|spaces(?:\/[A-Za-z0-9_-]+)?)$/.test(pathname) ? pathname : null;
}
