// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../../stores';
import { Backends } from '../../backends/backendsStore';
import { CLOUD_IN, machine, mockBackends, mockDaemon, ok } from '../../backends/testing';
import { buttonNamed, press, settle } from '../../remote/testing';
import { named } from '../accessibleName';
import { OrganizationDevices } from './OrganizationDevices';

import type { BackendMachineView, BackendOrganizationMachineView, BackendResourceAccessInput } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
let store: RootStore;
let backends: Backends;
let stop: () => void;
const shared = (canUse = true): BackendOrganizationMachineView => ({
    ...machine({
        id: 'shared',
        name: 'Build server',
        ownerUserId: 'someone_else',
        ownerName: 'Teammate',
        controllerRequired: true,
        workspace: { access: 'member' },
    }),
    share: { teamId: 'team', mode: 'selected', userIds: ['user_max'], canUse, canManage: true },
});
async function draw(isAdmin: boolean, devices: BackendOrganizationMachineView[], owned: BackendMachineView[] = []) {
    const routes = {
        'GET /v1/machines': () =>
            ok([...devices, ...owned.filter(item => !devices.some(device => device.id === item.id))]),
        'GET /v1/teams': ok([]),
        'GET /v1/organizations/team/machines': () => ok(devices),
        'PUT /v1/organizations/team/resources/machine/owned/access': (request: { body?: unknown }) => {
            const input = request.body as BackendResourceAccessInput;
            devices.push({
                ...owned[0]!,
                share: {
                    teamId: 'team',
                    mode: input.mode,
                    userIds: input.userIds ?? [],
                    canUse: true,
                    canManage: true,
                },
            });
            return ok({ teamId: 'team', resourceType: 'machine', resourceId: 'owned', ...input, updatedAt: 1 });
        },
        'DELETE /v1/organizations/team/resources/machine/shared/access': () => {
            devices.splice(0);
            return ok({ ok: true });
        },
        'GET /v1/members?teamId=team': ok({ users: [], memberships: [] }),
        'PUT /v1/machines/shared/account-preference': () => {
            devices[0] = { ...devices[0]!, accountEnabled: false };
            return ok(devices[0]);
        },
    };
    const bridge = mockBackends([CLOUD_IN], routes);
    backends = new Backends();
    const started = backends.start(bridge, mockDaemon().transport);
    stop = started.stop;
    await started.loaded;
    store = new RootStore(new FixtureTransport(), { storage: undefined, backends });
    act(() =>
        root.render(
            <RootStoreProvider value={store}>
                <OrganizationDevices teamId="team" organizationName="Studio" isAdmin={isAdmin} />
            </RootStoreProvider>
        )
    );
    await settle();
}
beforeEach(() => {
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});
afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    act(() => root.unmount());
    container.remove();
    store?.dispose();
    stop?.();
    vi.restoreAllMocks();
});
describe('Organization devices', () => {
    it('lets a member disable a shared device for their account without offering administration', async () => {
        await draw(false, [shared()]);
        const toggle = named<HTMLInputElement>(container, 'input', m.org_devices_use())!;
        expect(toggle.checked).toBe(true);
        expect(buttonNamed(container, m.org_devices_access())).toBeUndefined();
        await press(toggle);
        await settle();
        expect({
            checked: toggle.checked,
            enabled: backends.directories.get('cloud')?.machines[0]?.accountEnabled,
        }).toEqual({ checked: false, enabled: false });
    });
    it('lets administrators manage attached devices without acquiring usage access', async () => {
        await draw(true, [shared(false)]);
        expect(container.querySelector('input[role="switch"]')).toBeNull();
        await press(buttonNamed(container, m.org_devices_access()));
        await settle();
        expect(Modal.opened).toHaveLength(1);
        expect(
            [...document.querySelectorAll('button')].some(button =>
                button.textContent?.includes(m.resource_access_detach())
            )
        ).toBe(true);
    });
    it('attaches an owned device with owner-only access in one dialog', async () => {
        await draw(true, [], [machine({ id: 'owned', name: 'Studio Mac', controllerRequired: true })]);
        await press(buttonNamed(container, m.org_devices_add()));
        await settle();
        await press(buttonNamed(document.querySelector('[role="dialog"]')!, m.org_devices_add()));
        await settle();
        expect({ rows: container.querySelectorAll('[role="row"]').length, dialogs: Modal.opened.length }).toEqual({
            rows: 1,
            dialogs: 0,
        });
        expect(buttonNamed(container, m.org_devices_add())).toBeUndefined();
    });
    it('does not offer to add a device with Remote access off', async () => {
        await draw(true, [], [machine({ id: 'owned', name: 'Studio Mac', controllerRequired: false })]);
        expect(backends.directories.get('cloud')?.machines).toHaveLength(1);
        expect(buttonNamed(container, m.org_devices_add())).toBeUndefined();
    });
    it('detaches an attached device only after confirming removal', async () => {
        await draw(true, [shared(false)]);
        await press(buttonNamed(container, m.org_devices_access()));
        await settle();
        const detach = [...document.querySelectorAll('button')].find(button =>
            button.textContent?.includes(m.resource_access_detach())
        );
        await press(detach);
        expect(container.querySelectorAll('[role="row"]').length).toBe(1);
        await press(detach);
        await settle();
        expect({ rows: container.querySelectorAll('[role="row"]').length, dialogs: Modal.opened.length }).toEqual({
            rows: 0,
            dialogs: 0,
        });
    });
    it('offers client confirmation when an accessible device is not trusted yet', async () => {
        await draw(false, [{ ...shared(), workspace: { access: 'none' } }]);
        expect(buttonNamed(container, m.web_confirm_this_client())).toBeTruthy();
    });
});
