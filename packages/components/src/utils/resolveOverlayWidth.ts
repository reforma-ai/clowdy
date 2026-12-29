import type { CSSProperties } from 'react';

export type OverlayWidth = string | number | 'trigger';

export function resolveOverlayWidth(width: OverlayWidth | undefined): CSSProperties | undefined {
    if (width == null) {
        return undefined;
    }

    if (width === 'trigger') {
        return {
            width: 'var(--trigger-width)',
            minWidth: 'var(--trigger-width)',
            maxWidth: 'var(--trigger-width)',
        };
    }

    if (typeof width === 'string') return { width, minWidth: width };

    // A number grows with the root size, which is larger on a phone, and must still fit the screen: `min-width` would win over the overlay's own `max-width`.
    const fitted = `min(${width / 16}rem, calc(100vw - var(--spacing-16)))`;

    return { width: fitted, minWidth: fitted };
}
