// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { builtinRoles } from '@clowdy/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../../stores';
import { Backends } from '../../backends/backendsStore';
import { CLOUD_IN, mockBackends, mockDaemon, ok } from '../../backends/testing';
import { buttonNamed, press, settle } from '../../remote/testing';
import { DelegationPage } from '../DelegationPage';
import { openRoleSettings } from '../openRoleSettings';

import type { ProjectId } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let store: RootStore;
let stop: () => void;

async function start(rolesAnswer: unknown) {
    const bridge = mockBackends([CLOUD_IN], {
        'GET /v1/machines': ok([]),
        'GET /v1/teams': ok([]),
        'GET /v1/invitations/mine': ok([]),
        'GET /v1/spaces': ok([{ id: 'space', teamId: 'team', name: 'Website' }]),
        'GET /v1/organizations': ok([{ id: 'team', shortId: 'studio', name: 'Studio', role: 'member' }]),
        'GET /v1/organizations/team/roles': rolesAnswer as never,
    });
    const backends = new Backends();
    const started = backends.start(bridge, mockDaemon().transport);
    stop = started.stop;
    await started.loaded;
    store = new RootStore(new FixtureTransport(), { storage: undefined, backends });
    await act(async () => {
        await store.load();
        await store.refreshSharedSpaces(true);
    });
}

async function draw() {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() =>
        root.render(
            <RootStoreProvider value={store}>
                <DelegationPage />
            </RootStoreProvider>
        )
    );
    await settle();
}

afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    store.dispose();
    stop();
    vi.restoreAllMocks();
});

describe('the roles of a device', () => {
    it('says where the roles of an Organization are and leads there', async () => {
        await start(ok({ teamId: 'team', roles: builtinRoles(), revision: 0 }));
        await draw();
        expect(container.textContent).toContain(m.org_roles_device_note());
        await press(buttonNamed(container, m.org_roles_open_organizations()));
        expect(store.ui.settingsPage).toBe('organization');
    });

    it('stays as it was with a server that is older than the roles of an Organization', async () => {
        await start({ ok: false, status: 404, error: 'not_found' });
        await draw();
        expect(container.textContent).not.toContain(m.org_roles_device_note());
        expect(buttonNamed(container, m.org_roles_open_organizations())).toBeUndefined();
    });

    it('says which restrictions of the device hold in every Space', async () => {
        await start(ok({ teamId: 'team', roles: builtinRoles(), revision: 0 }));
        await draw();
        const note = m.org_roles_device_denies({ roles: 'Review' });
        expect(container.textContent).not.toContain(note);
        act(() =>
            store.sessionForTransport(store.transport)!.setDelegation({
                profiles: [{ id: 'review', label: 'Review', description: '', deny: { categories: ['git'] } }],
            })
        );
        await settle();
        expect(container.textContent).toContain(note);
    });

    it.each([
        ['a server with roles', ok({ teamId: 'team', roles: builtinRoles(), revision: 0 }), 'organization'],
        ['an older server', { ok: false, status: 404, error: 'not_found' }, 'delegation'],
    ])('opens the roles a Space uses on %s', async (_name, answer, page) => {
        await start(answer);
        vi.spyOn(store, 'spaceLinkFor').mockImplementation((_transport, projectId) =>
            projectId === 'prj_linked'
                ? ({ projectId, backendId: CLOUD_IN.backendId!, spaceId: 'space' } as never)
                : undefined
        );
        const device = vi.spyOn(store, 'daemonIdForTransport').mockReturnValue('local');
        await openRoleSettings(store, store.transport, 'prj_linked' as ProjectId);
        expect(store.ui.settingsPage).toBe(page);
        if (page === 'organization') {
            expect(store.ui.settingsOrganizationId).toBe('team');
            expect(device).not.toHaveBeenCalled();
        }

        await openRoleSettings(store, store.transport, 'prj_here' as ProjectId);
        expect(store.ui.settingsPage).toBe('delegation');
    });
});
