import { describe, expect, it } from 'vitest';

import { baseDisplayName } from './baseName';

describe('baseDisplayName', () => {
    it('says a branch of origin as the branch is named, and leaves any other name as it is', () => {
        expect(baseDisplayName('origin/main')).toBe('main');
        expect(baseDisplayName('origin/kachurun/local')).toBe('kachurun/local');
        expect(baseDisplayName('kachurun/local')).toBe('kachurun/local');
        expect(baseDisplayName('main')).toBe('main');
        expect(baseDisplayName('0a1b2c3')).toBe('0a1b2c3');
    });
});
