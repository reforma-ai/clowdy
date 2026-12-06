import { describe, expect, it } from 'vitest';

import { BROWSER_DISABLED_MESSAGE, browserSettingsUpdateSchema } from './browserSettings';

const revision = '00000000-0000-4000-8000-000000000001';

describe('browser settings update', () => {
    it.each([
        { siteAccess: 'allow', revision },
        { enabled: false, revision },
        { enabled: true, siteAccess: 'ask', revision },
    ])('accepts a change of %j', body => {
        expect(browserSettingsUpdateSchema.safeParse(body).success).toBe(true);
    });

    it.each([
        ['an empty change', { revision }],
        ['no revision', { enabled: false }],
        ['a revision that is not a UUID', { enabled: false, revision: 'r1' }],
        ['an unknown site access', { siteAccess: 'sometimes', revision }],
        ['an enabled flag that is not a boolean', { enabled: 'no', revision }],
    ])('refuses %s', (_name, body) => {
        expect(browserSettingsUpdateSchema.safeParse(body).success).toBe(false);
    });

    it('says what an agent reads when the browser is off', () => {
        expect(BROWSER_DISABLED_MESSAGE).toBe('The built-in browser is turned off in Settings');
    });
});
