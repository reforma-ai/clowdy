import { describe, expect, it } from 'vitest';

import { destinationOf, isLocalAddress, parseLinkDestinations } from './linkDestinations';

describe('local addresses', () => {
    it.each([
        'http://localhost:3000/app',
        'http://app.localhost/',
        'http://127.0.0.1:5173',
        'http://127.1/',
        'http://[::1]:8080/',
        'http://0.0.0.0:3000',
        'http://[::ffff:127.0.0.1]/',
    ])('names this computer: %s', url => {
        expect(isLocalAddress(url)).toBe(true);
    });

    it.each([
        'https://example.com/',
        'http://192.168.1.20:3000',
        'https://localhost.example.com/',
        'http://127.example.com/',
        'http://0.example.com/',
        'http://127.0.0.1.nip.io/',
        'not a url',
        '',
    ])('does not name this computer: %s', url => {
        expect(isLocalAddress(url)).toBe(false);
    });

    it('sends a link by where its address points', () => {
        const destinations = { web: 'system', local: 'clowdy' } as const;

        expect(destinationOf(destinations, 'http://localhost:3000')).toBe('clowdy');
        expect(destinationOf(destinations, 'https://example.com')).toBe('system');
        expect(destinationOf({ web: 'clowdy', local: 'system' }, 'https://example.com')).toBe('clowdy');
    });
});

describe('parsing destinations from outside', () => {
    it('takes two valid destinations and nothing else', () => {
        expect(parseLinkDestinations({ web: 'clowdy', local: 'system', extra: 1 })).toEqual({
            web: 'clowdy',
            local: 'system',
        });
        expect(parseLinkDestinations({ web: 'clowdy' })).toBeUndefined();
        expect(parseLinkDestinations({ web: 'browser', local: 'system' })).toBeUndefined();
        expect(parseLinkDestinations(true)).toBeUndefined();
        expect(parseLinkDestinations(null)).toBeUndefined();
    });
});
