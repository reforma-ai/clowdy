import { describe, expect, it } from 'vitest';

import { errorMessage, readErrorMessage } from '../src/errors';

describe('readErrorMessage', () => {
    it('trims and returns non-empty strings', () => {
        expect(readErrorMessage('  boom  ')).toBe('boom');
    });

    it('returns undefined for blank strings', () => {
        expect(readErrorMessage('   ')).toBeUndefined();
    });
});

describe('errorMessage', () => {
    it('reads Error.message', () => {
        expect(errorMessage(new Error('bad json'))).toBe('bad json');
    });

    it('uses fallback when message is missing', () => {
        expect(errorMessage({}, 'Normalize failed')).toBe('Normalize failed');
    });
});
