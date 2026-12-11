/** Only administration pages can be restored after authentication, never arbitrary return URLs. */
export function administrationTarget(pathname: string, search = ''): string | null {
    if (
        /^\/(?:account|organizations(?:\/[A-Za-z0-9_-]+\/(?:people|policy|spaces(?:\/[A-Za-z0-9_-]+)?))?)$/.test(
            pathname
        )
    )
        return pathname;
    if (pathname !== '/') return null;
    const query = new URLSearchParams(search);
    if (query.get('page') === 'account') return '/account';
    const organization = query.get('organization');
    if (!organization || !/^[A-Za-z0-9_-]+$/.test(organization)) return '/organizations';
    const base = `/organizations/${organization}`;
    const page = query.get('page');
    const space = query.get('space');
    if (page === 'space' && space && /^[A-Za-z0-9_-]+$/.test(space)) return `${base}/spaces/${space}`;
    return `${base}/${page === 'people' || page === 'policy' ? page : 'spaces'}`;
}
