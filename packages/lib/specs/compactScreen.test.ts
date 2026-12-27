import { afterEach, describe, expect, it, vi } from 'vitest';

import { COMPACT_SCREEN_QUERY, isCompactScreen } from '../src/compactScreen';

afterEach(() => vi.unstubAllGlobals());

describe('isCompactScreen', () => {
    it('is false where there is no window', () => {
        vi.stubGlobal('window', undefined);

        expect(isCompactScreen()).toBe(false);
    });

    it('answers what the one query says', () => {
        const matchMedia = vi.fn((query: string) => ({ matches: query === COMPACT_SCREEN_QUERY }));

        vi.stubGlobal('window', { matchMedia });

        expect(isCompactScreen()).toBe(true);
    });
});
