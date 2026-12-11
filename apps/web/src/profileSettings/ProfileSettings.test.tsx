import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { ProfileSettings } from './ProfileSettings';

let dispose = () => {};
afterEach(() => {
    dispose();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
});
it('saves an edited name through the profile API without opting into Gravatar', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    // happy-dom cancels WAAPI promises on teardown; use Motion's JavaScript fallback.
    const animate = Element.prototype.animate;
    Object.defineProperty(Element.prototype, 'animate', { value: undefined, configurable: true });
    let saved: unknown;
    vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
        if (init.body) saved = JSON.parse(String(init.body));
        return Response.json({ id: 'person', name: 'Alex', email: 'alex@example.com', avatar: { kind: 'gaze' } });
    });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => {
        act(() => root.unmount());
        Object.defineProperty(Element.prototype, 'animate', { value: animate, configurable: true });
    };
    await act(async () =>
        root.render(
            <ProfileSettings
                session={{ backendId: 'backend', userId: 'person', csrf: 'csrf', expiresAt: 0 }}
                providers={[]}
                emailVerification
                passwordRecovery
                onSignedOut={() => {}}
                onRefreshAccess={() => {}}
                close={() => {}}
            />
        )
    );
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Robin');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () =>
        host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    );
    expect(saved).toEqual({ name: 'Robin' });
});
