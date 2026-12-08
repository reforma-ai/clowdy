import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { People } from './People';

/** A button's name as it reads now: the label `ConfirmButton` keeps hidden for its other state does not count. */
function visibleName(element: Element) {
    const copy = element.cloneNode(true) as Element;
    for (const hidden of copy.querySelectorAll('[aria-hidden="true"]')) hidden.remove();
    return copy.textContent;
}
let dispose = () => {};
afterEach(() => {
    dispose();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
});
it('requires removal confirmation and sends the existing membership removal contract', async () => {
    const writes: { path: string; body: unknown; csrf: string | null }[] = [];
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
        if (init.method === 'POST')
            writes.push({
                path,
                body: JSON.parse(String(init.body)),
                csrf: new Headers(init.headers).get('x-clowdy-csrf'),
            });
        return Response.json(
            path.startsWith('/auth/members?')
                ? {
                      users: [{ id: 'member', name: 'Person' }],
                      memberships: [
                          {
                              userId: 'member',
                              teamId: 'org',
                              role: 'member',
                              spaceAccess: 'selected',
                              spaceIds: ['space'],
                          },
                      ],
                  }
                : path.startsWith('/auth/invitations?')
                  ? []
                  : { ok: true }
        );
    });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    dispose = () => act(() => root.unmount());
    await act(async () =>
        root.render(
            <People
                teamId="org"
                spaces={[{ id: 'space', teamId: 'org', name: 'Space' }]}
                session={{ backendId: 'backend', userId: 'admin', csrf: 'csrf', expiresAt: 1 }}
                unavailable={() => {}}
            />
        )
    );
    async function press(label: string) {
        const button = [...host.querySelectorAll('button')].find(item => visibleName(item) === label);
        expect(button).toBeDefined();
        await act(async () => button?.click());
    }
    await press('Manage');
    await press('Remove member');
    expect(writes).toEqual([]);
    await press('Confirm removal');
    expect(writes).toEqual([
        { path: '/auth/members', body: { teamId: 'org', userId: 'member', membership: null }, csrf: 'csrf' },
    ]);
});
