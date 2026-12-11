import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { Administration } from './Administration';
import { OrganizationsPage, PeoplePage, PolicyPage, SpaceDetailPage, SpacesPage } from './Pages';

import type { ComponentProps } from 'react';

function Fixture(props: ComponentProps<typeof Administration>) {
    return (
        <BrowserRouter>
            <Routes>
                <Route element={<Administration {...props} />}>
                    <Route index element={<Navigate to="/organizations" replace />} />
                    <Route path="organizations" element={<OrganizationsPage />} />
                    <Route path="o/:organizationShortId/spaces" element={<SpacesPage />} />
                    <Route path="o/:organizationShortId/spaces/:spaceId" element={<SpaceDetailPage />} />
                    <Route path="o/:organizationShortId/people" element={<PeoplePage />} />
                    <Route path="o/:organizationShortId/policy" element={<PolicyPage />} />
                    <Route path="account" element={<></>} />
                </Route>
            </Routes>
        </BrowserRouter>
    );
}
const animate = Element.prototype.animate;
beforeEach(() => {
    // happy-dom rejects canceled native animation promises. Use Motion's fallback.
    Object.defineProperty(Element.prototype, 'animate', { value: undefined, configurable: true });
});
let dispose = () => {};
afterEach(() => {
    dispose();
    Object.defineProperty(Element.prototype, 'animate', { value: animate, configurable: true });
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
});
const settings = { providers: [], emailVerification: false, passwordRecovery: false, onSignedOut: () => {} };
const session = { backendId: 'backend', userId: 'person', csrf: 'csrf', expiresAt: 1 };
const directory = {
    account: { id: 'person', name: 'Person' },
    organizations: [
        { id: '11111111-1111-4111-8111-111111111111', shortId: 'c343d5', name: 'Organization', role: 'member' },
    ],
    spaces: [{ id: 'space', teamId: '11111111-1111-4111-8111-111111111111', name: 'Authorized Space' }],
};
async function render() {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<Fixture session={session} settings={settings} onAccountChange={() => {}} />));
    return host;
}
it('ordinary members cannot open administration controls through a direct people link', async () => {
    window.history.replaceState(null, '', '/o/c343d5/people');
    const reads: string[] = [];
    vi.stubGlobal('fetch', async (path: string) => {
        reads.push(path);
        return Response.json(directory);
    });
    const host = await render();
    expect({
        reads,
        mutations: host.querySelectorAll('form').length,
        spaces: host.textContent?.includes('Authorized Space'),
    }).toEqual({ reads: ['/auth/directory'], mutations: 0, spaces: false });
});
it('an account mismatch hides the directory and requests account revalidation', async () => {
    window.history.replaceState(null, '', '/');
    const changed = vi.fn();
    vi.stubGlobal('fetch', async () =>
        Response.json({ ...directory, account: { id: 'different', name: 'Other account' } })
    );
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () => root.render(<Fixture session={session} settings={settings} onAccountChange={changed} />));
    expect({
        changed: changed.mock.calls.length,
        leaked: host.textContent?.includes('Other account') || host.textContent?.includes('Authorized Space'),
    }).toEqual({ changed: 1, leaked: false });
});

it('does not open a Space from another Organization through a direct link', async () => {
    window.history.replaceState(null, '', '/o/c343d5/spaces/other-space');
    const reads: string[] = [];
    vi.stubGlobal('fetch', async (path: string) => {
        reads.push(path);
        return Response.json({
            ...directory,
            organizations: [
                ...directory.organizations,
                { id: 'other-org', shortId: 'a12345', name: 'Organization', role: 'admin' },
            ],
            spaces: [...directory.spaces, { id: 'other-space', teamId: 'other-org', name: 'Authorized Space' }],
        });
    });
    const host = await render();
    expect({ reads, editors: host.querySelectorAll('input').length }).toEqual({
        reads: ['/auth/directory'],
        editors: 0,
    });
});

it('keeps the Organization when Back returns to the address the person signed in on', async () => {
    window.history.replaceState(null, '', '/o/c343d5/spaces');
    vi.stubGlobal('fetch', async () => Response.json(directory));
    const host = await render();
    await act(async () => {
        window.history.pushState(null, '', '/');
        window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect({
        heading: host.querySelector('h1')?.textContent,
        spaces: host.textContent?.includes('Authorized Space'),
    }).toEqual({ heading: 'Spaces', spaces: true });
});

it('opens profile settings from the footer without changing the organization page', async () => {
    window.history.replaceState(null, '', '/o/c343d5/spaces');
    vi.stubGlobal('fetch', async (path: string) =>
        Response.json(
            path === '/auth/profile'
                ? { id: 'person', name: 'Person', email: null, avatar: { kind: 'gaze' } }
                : directory
        )
    );
    const host = await render();
    await act(async () => (host.querySelector('[aria-label="Profile settings"]') as HTMLButtonElement).click());
    expect(document.querySelector('[role="dialog"][aria-label="Profile settings"]')).not.toBeNull();
    expect(window.location.pathname).toBe('/o/c343d5/spaces');
});

it('does not substitute an accessible organization for an inaccessible deep link', async () => {
    window.history.replaceState(null, '', '/o/absent/spaces');
    vi.stubGlobal('fetch', async () => Response.json(directory));
    const host = await render();
    expect(host.textContent).toContain('You no longer have access');
    expect(host.textContent).not.toContain('Authorized Space');
    expect(window.location.pathname).toBe('/o/absent/spaces');
});

it.each([
    ['/o/c343d5/spaces/space', '/o/c343d5/spaces/space'],
    ['/o/c343d5/spaces', '/o/c343d5/spaces'],
    ['/o/c343d5/policy', '/o/c343d5/policy'],
])('restores permitted routes without adding history: %s', async (input, expected) => {
    window.history.replaceState(null, '', input);
    const length = window.history.length;
    const reads: string[] = [];
    vi.stubGlobal('fetch', async (path: string) => {
        reads.push(path);
        return Response.json(
            path === '/auth/directory' ? directory : path.includes('ai-members') ? [] : { values: {}, revision: 1 }
        );
    });
    const host = await render();
    expect({
        path: window.location.pathname,
        history: window.history.length,
        denied: !!host.querySelector('[role="alert"]'),
    }).toEqual({ path: expected, history: length, denied: false });
});

it.each(['/o/absent/spaces', '/o/C343d5/spaces'])(
    'denies unavailable scopes without substituting a permitted organization: %s',
    async input => {
        window.history.replaceState(null, '', input);
        vi.stubGlobal('fetch', async () => Response.json(directory));
        const host = await render();
        expect({ denied: !!host.querySelector('[role="alert"]'), links: host.querySelectorAll('a').length }).toEqual({
            denied: true,
            links: 0,
        });
    }
);

it('opens the account alias on the canonical organization path', async () => {
    window.history.replaceState(null, '', '/account');
    vi.stubGlobal('fetch', async (path: string) =>
        Response.json(
            path === '/auth/profile'
                ? { id: 'person', name: 'Person', email: null, avatar: { kind: 'gaze' } }
                : path === '/auth/social/identities'
                  ? { password: true, identities: [] }
                  : directory
        )
    );
    await render();
    expect({ path: window.location.pathname, modal: !!document.querySelector('[role="dialog"]') }).toEqual({
        path: '/o/c343d5/spaces',
        modal: true,
    });
});
