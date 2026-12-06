import { describe, expect, it } from 'vitest';

import { parseBrowsingDataChoice } from './browsingData';

describe('parsing a browsing data choice from outside', () => {
    it('takes two flags with at least one on', () => {
        expect(parseBrowsingDataChoice({ cookies: true, cache: false, extra: 1 })).toEqual({
            cookies: true,
            cache: false,
        });
        expect(parseBrowsingDataChoice({ cookies: false, cache: true })).toEqual({ cookies: false, cache: true });
    });

    it.each([null, 'all', {}, { cookies: true }, { cookies: 'yes', cache: true }, { cookies: false, cache: false }])(
        'refuses %j',
        value => {
            expect(parseBrowsingDataChoice(value)).toBeUndefined();
        }
    );
});
