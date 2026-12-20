// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createUnavailableTransport } from '../../daemon/config';
import { RootStore, RootStoreProvider } from '../../stores';
import { Backends } from '../backends/backendsStore';
import { createWebBackendsBridge } from '../backends/webBackends';
import { InvitationCard } from './InvitationCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function flush(): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, 0));
}

describe('InvitationCard', () => {
    let container: HTMLDivElement;
    let reactRoot: Root;
    let root: RootStore;
    let backends: Backends;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        backends = new Backends();
    });

    afterEach(() => {
        act(() => reactRoot.unmount());
        container.remove();
        root?.dispose();
        backends?.start(undefined, undefined);
    });

    it('accepts a pending invitation and switches active organization, and declines cleanly', async () => {
        let joined = false;
        let invitations: Array<Record<string, unknown>> = [
            {
                id: 'inv_reforma',
                teamId: 'org_reforma',
                role: 'member',
                spaceAccess: 'all',
                state: 'pending',
                expiresAt: Date.now() + 86_400_000,
                createdAt: 1,
                inviteeEmail: 'ada@example.test',
                organization: { id: 'org_reforma', shortId: 'ref001', name: 'Reforma' },
            },
        ];

        const postCalls: string[] = [];
        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = new URL(String(input));
            const method = init?.method ?? 'GET';
            if (method === 'POST') postCalls.push(url.pathname);
            if (url.pathname === '/v1/identity') {
                return Response.json({
                    backendId: 'backend_cloud',
                    protocol: 1,
                    principal: { backendId: 'backend_cloud', kind: 'client', userId: 'usr_1' },
                    user: { id: 'usr_1', name: 'Ada', disabled: false },
                });
            }
            if (url.pathname === '/v1/machines') return Response.json([]);
            if (url.pathname === '/v1/teams' || url.pathname === '/v1/organizations') {
                return Response.json(
                    joined
                        ? [
                              {
                                  id: 'org_personal',
                                  shortId: 'per001',
                                  name: 'Personal',
                                  role: 'admin',
                                  personal: true,
                              },
                              { id: 'org_reforma', shortId: 'ref001', name: 'Reforma', role: 'member' },
                          ]
                        : [{ id: 'org_personal', shortId: 'per001', name: 'Personal', role: 'admin', personal: true }]
                );
            }
            if (url.pathname === '/v1/spaces') {
                return Response.json(
                    joined
                        ? [
                              { id: 'spc_per', teamId: 'org_personal', name: 'Personal', personal: true, createdAt: 1 },
                              { id: 'spc_ref', teamId: 'org_reforma', name: 'Reforma', createdAt: 2 },
                          ]
                        : [{ id: 'spc_per', teamId: 'org_personal', name: 'Personal', personal: true, createdAt: 1 }]
                );
            }
            if (url.pathname === '/v1/invitations/mine') return Response.json(invitations);
            if (url.pathname === '/v1/invitations/inv_reforma/accept') {
                joined = true;
                invitations = [];
                return Response.json({ membership: { userId: 'usr_1', role: 'member', spaceAccess: 'all' } });
            }
            if (url.pathname === '/v1/invitations/inv_other/decline') {
                invitations = [];
                return Response.json({ ok: true });
            }
            if (url.pathname.includes('/tasks')) {
                return Response.json({ revision: 1, statuses: [], tasks: [], labels: [], links: [] });
            }
            if (url.pathname.endsWith('/folders') || url.pathname.endsWith('/assignees')) return Response.json([]);
            return Response.json({ error: 'not_found' }, { status: 404 });
        }) as unknown as typeof fetch;

        const { bridge } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app',
            getToken: () => 'live-token',
            fetch: fetchMock,
        });

        root = new RootStore(createUnavailableTransport('Offline', false), {
            backends,
            ensureWorkspace: bridge.ensureWorkspace,
            cloudOnly: true,
        });
        root.watchLinks();
        await backends.start(bridge, undefined).loaded;
        await backends.refresh();
        await root.load();
        await root.refreshSharedSpaces(true);

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <InvitationCard />
                </RootStoreProvider>
            );
            await flush();
        });

        expect(container.textContent).toContain("You're invited to Reforma");
        expect(container.textContent).toContain('Member, all Spaces');

        const joinButton = Array.from(container.querySelectorAll('button')).find(btn =>
            btn.textContent?.includes('Join Organization')
        );
        expect(joinButton).toBeDefined();

        await act(async () => {
            joinButton!.click();
            await flush();
        });

        expect(postCalls).toContain('/v1/invitations/inv_reforma/accept');
        expect(root.activeOrganizationId).toBe('org_reforma');
        expect(root.pendingInvitations).toHaveLength(0);
        expect(container.textContent).toBe('');

        // Declining a second targeted invitation removes it cleanly.
        invitations = [
            {
                id: 'inv_other',
                teamId: 'org_other',
                role: 'admin',
                spaceAccess: 'all',
                state: 'pending',
                expiresAt: Date.now() + 86_400_000,
                createdAt: 2,
                organization: { id: 'org_other', shortId: 'oth001', name: 'Beta Co' },
            },
        ];
        await act(async () => {
            await root.refreshSharedSpaces(true);
            await flush();
        });
        expect(container.textContent).toContain("You're invited to Beta Co");

        const declineButton = container.querySelector(
            'button[aria-label="Decline invitation to Beta Co"]'
        ) as HTMLButtonElement | null;
        await act(async () => {
            declineButton!.click();
            await flush();
        });

        expect(postCalls).toContain('/v1/invitations/inv_other/decline');
        expect(root.pendingInvitations).toHaveLength(0);
        expect(container.textContent).toBe('');
    });
});
