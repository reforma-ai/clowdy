import { animateAuthPresentation } from '@clowdy/components/AuthPresentation';
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { AuthPresentation } from './AuthPresentation';

vi.mock('@clowdy/components/AuthPresentation', () => ({ animateAuthPresentation: vi.fn() }));

it('resumes the consent animation at the frame captured before the loopback redirect', async () => {
    const previousUrl = window.location.href;
    const host = document.createElement('div');
    const root = createRoot(host);
    const animate = vi.mocked(animateAuthPresentation);
    const frame = { origin: { x: 135, y: 246 }, time: 3.5 };
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    try {
        window.history.replaceState(null, '', '/desktop-authorize?desktop=request&state=proof&port=54321');
        await act(async () => root.render(<AuthPresentation />));
        animate.mock.lastCall![1]!.onPageHide!(frame);

        window.history.replaceState(null, '', '/desktop-authorize');
        animate.mockClear();
        await act(async () =>
            root.render(
                <StrictMode>
                    <AuthPresentation resumeDesktop />
                </StrictMode>
            )
        );

        expect(animate.mock.calls.map(([, options]) => options?.initialFrame)).toEqual([frame, frame]);
    } finally {
        await act(async () => root.unmount());
        window.history.replaceState(null, '', previousUrl);
        vi.unstubAllGlobals();
    }
});
