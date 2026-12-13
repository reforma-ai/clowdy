import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ProfileSettings } from './profileSettings/ProfileSettings';
import { SocialButtons } from './SocialAuth';

const animate = Element.prototype.animate;
beforeEach(() => {
    Object.defineProperty(Element.prototype, 'animate', { value: undefined, configurable: true });
});
let dispose = () => {};
afterEach(() => {
    dispose();
    Object.defineProperty(Element.prototype, 'animate', { value: animate, configurable: true });
    vi.unstubAllGlobals();
    window.sessionStorage.clear();
    document.body.innerHTML = '';
});
async function mount(content: React.ReactNode) {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(content));
    return host;
}
it('offers only configured providers and passes registration and desktop context', async () => {
    const requests: unknown[] = [];
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        requests.push({ path, body: JSON.parse(String(init.body)) });
        return Response.json({ url: 'https://provider.example.test/' });
    });
    // Stop before external navigation: the request boundary is the fixture under test.
    const host = await mount(
        <SocialButtons
            providers={['google']}
            intent="register"
            desktop={{ id: 'desktop', state: 'state' }}
            pending={false}
            start={action => {
                void action().catch(() => {});
            }}
        />
    );
    await act(async () => host.querySelector('button')!.click());
    expect({ buttons: host.querySelectorAll('button').length, requests }).toEqual({
        buttons: 1,
        requests: [
            {
                path: '/auth/social/start',
                body: { provider: 'google', intent: 'register', desktop: { id: 'desktop', state: 'state' } },
            },
        ],
    });
});
it('prevents disconnecting the last usable provider when no password exists', async () => {
    vi.stubGlobal('fetch', async () =>
        Response.json({
            password: false,
            identities: [
                { provider: 'google', email: 'person@example.test', linkedAt: 1, lastUsedAt: null },
                { provider: 'github', email: null, linkedAt: 1, lastUsedAt: null },
            ],
        })
    );
    const host = await mount(
        <ProfileSettings
            session={{ backendId: 'b', userId: 'u', csrf: 'c', expiresAt: 1 }}
            providers={['google']}
            initialSection="security"
            emailVerification={false}
            passwordRecovery={false}
            onSignedOut={() => {}}
            onRefreshAccess={() => {}}
            close={() => {}}
        />
    );
    expect(
        Array.from(host.querySelectorAll<HTMLButtonElement>('[aria-label="Connected accounts"] button')).map(
            button => button.disabled
        )
    ).toEqual([true, false]);
});

it('saves desktop loopback port locally and strips it from social start payload', async () => {
    const requests: unknown[] = [];
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        requests.push({ path, body: JSON.parse(String(init.body)) });
        return Response.json({ url: 'https://provider.example.test/' });
    });
    const host = await mount(
        <SocialButtons
            providers={['google']}
            intent="sign-in"
            desktop={{ id: 'desktop', state: 'state', port: 54321 }}
            pending={false}
            start={action => {
                void action().catch(() => {});
            }}
        />
    );
    await act(async () => host.querySelector('button')!.click());
    expect({
        requests,
        savedPort: window.sessionStorage.getItem('clowdy-desktop-callback'),
    }).toEqual({
        requests: [
            {
                path: '/auth/social/start',
                body: { provider: 'google', intent: 'sign-in', desktop: { id: 'desktop', state: 'state' } },
            },
        ],
        savedPort: JSON.stringify({ id: 'desktop', state: 'state', port: 54321 }),
    });
});
