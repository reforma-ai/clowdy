// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

import { ColorSwatch } from './Swatch';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('ColorSwatch', () => {
    it('sets the size on a swatch that is a button as on one that is not', () => {
        const host = document.createElement('div');
        document.body.append(host);
        const root = createRoot(host);

        try {
            act(() => {
                root.render(
                    <>
                        <ColorSwatch color="#112233" size="md" aria-label="shown" />
                        <ColorSwatch color="#112233" size="md" aria-label="pressed" onPress={() => {}} />
                    </>
                );
            });

            const sizes = [...host.querySelectorAll('[aria-label*="shown"], [aria-label*="pressed"]')].map(swatch => ({
                tag: swatch.tagName,
                size: swatch.getAttribute('data-swatch-size'),
            }));

            expect(sizes).toEqual([
                { tag: 'DIV', size: 'md' },
                { tag: 'BUTTON', size: 'md' },
            ]);
        } finally {
            act(() => root.unmount());
            host.remove();
        }
    });
});
