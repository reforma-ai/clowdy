import { describe, expect, it } from 'vitest';

import { readLinkDestinations } from './browserPreference';

const storageOf = (values: Record<string, unknown>) => ({
    getItem: (key: string) => (key in values ? JSON.stringify(values[key]) : null),
    setItem: () => undefined,
});

describe('reading the link destinations', () => {
    it('sends web links to the system browser and local ones to Clowdy until the person chooses', () => {
        expect(readLinkDestinations(storageOf({}))).toEqual({ web: 'system', local: 'clowdy' });
        expect(readLinkDestinations(undefined)).toEqual({ web: 'system', local: 'clowdy' });
    });

    it('reads what the person chose', () => {
        const storage = storageOf({ 'clowdy:browser:link-destinations': { web: 'clowdy', local: 'system' } });

        expect(readLinkDestinations(storage)).toEqual({ web: 'clowdy', local: 'system' });
    });

    it('uses defaults when only the obsolete switch is stored', () => {
        expect(readLinkDestinations(storageOf({ 'clowdy:browser:internal-links': true }))).toEqual({
            web: 'system',
            local: 'clowdy',
        });
        expect(readLinkDestinations(storageOf({ 'clowdy:browser:internal-links': false }))).toEqual({
            web: 'system',
            local: 'clowdy',
        });
    });

    it('keeps the current choices when the old switch is also present and ignores a stored value that is not both choices', () => {
        expect(
            readLinkDestinations(
                storageOf({
                    'clowdy:browser:link-destinations': { web: 'system', local: 'system' },
                    'clowdy:browser:internal-links': true,
                })
            )
        ).toEqual({ web: 'system', local: 'system' });
        expect(readLinkDestinations(storageOf({ 'clowdy:browser:link-destinations': { web: 'nowhere' } }))).toEqual({
            web: 'system',
            local: 'clowdy',
        });
    });
});
