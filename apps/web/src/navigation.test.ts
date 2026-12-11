import { expect, it } from 'vitest';

import { administrationTarget } from './navigation';

it('restores only local administration paths and migrates legacy scope', () => {
    for (const path of [
        '/account',
        '/organizations',
        '/organizations/org/spaces',
        '/organizations/org/spaces/space',
        '/organizations/org/people',
        '/organizations/org/policy',
    ]) {
        expect(administrationTarget(path)).toBe(path);
    }
    expect(administrationTarget('/', '?organization=org&page=space&space=space')).toBe(
        '/organizations/org/spaces/space'
    );
    expect(administrationTarget('/', '?page=account')).toBe('/account');
    for (const path of [
        'https://evil.test/account',
        '//evil.test/account',
        '/auth/logout',
        '/organizations/org/secrets',
        '/account?return=https://evil.test',
        '/organizations/org/spaces/../people',
    ]) {
        expect(administrationTarget(path)).toBeNull();
    }
    expect(administrationTarget('/', '?organization=https://evil.test&page=people')).toBe('/organizations');
});
