import { describe, expect, it } from 'vitest';

import { isRemoteLoopback } from './browserControlPolicy';

describe('remote browser loopback', () => {
    it.each([
        'http://localhost:3000/',
        'http://sub.localhost/',
        'http://127.1/',
        'http://2130706433/',
        'http://[::1]/',
        'http://[::ffff:127.0.0.1]/',
        'http://0.0.0.0/',
    ])('rejects %s', url => {
        expect(isRemoteLoopback(url)).toBe(true);
    });

    it('allows an ordinary public hostname', () => {
        expect(isRemoteLoopback('https://example.test/')).toBe(false);
    });
});
