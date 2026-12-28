import { describe, expect, it } from 'vitest';

import { resolveOverlayWidth } from './resolveOverlayWidth';

describe('resolveOverlayWidth', () => {
    it('keeps a width in numbers inside the screen, so its min-width cannot push the overlay past the edge', () => {
        const fitted = 'min(20rem, calc(100vw - var(--spacing-16)))';

        expect(resolveOverlayWidth(320)).toEqual({ width: fitted, minWidth: fitted });
    });

    it('takes a width in words as it is', () => {
        expect(resolveOverlayWidth('max-content')).toEqual({ width: 'max-content', minWidth: 'max-content' });
        expect(resolveOverlayWidth(undefined)).toBeUndefined();
    });
});
