import { expect, it } from 'vitest';

import { administrationTarget } from './navigation';

it('restores only local administration paths', () => {
    for (const path of [
        '/o/c343d5/spaces',
        '/o/c343d5/spaces/space',
        '/o/c343d5/people',
        '/o/c343d5/policy',
        '/account',
        '/organizations',
    ]) {
        expect(administrationTarget(path)).toBe(path);
    }
    expect(administrationTarget('/', '?organization=org&page=space&space=space')).toBe('/organizations');
    expect(administrationTarget('/', '?page=account')).toBe('/organizations');
    for (const path of [
        'https://evil.test/account',
        '//evil.test/account',
        '/o/C343d5/spaces',
        '/o/12345/spaces',
        '/o/1234567/spaces',
        '/o/c343d5/machines',
        '/o/c343d5/spaces/../people',
        '/o/c343d5/spaces%2fspace',
        '/auth/logout',
        '/organizations/org/spaces',
        '/organizations/org/secrets',
        '/account?return=https://evil.test',
        '/organizations/org/spaces/../people',
    ]) {
        expect(administrationTarget(path)).toBeNull();
    }
    expect(administrationTarget('/', '?organization=https://evil.test&page=people')).toBe('/organizations');
});
