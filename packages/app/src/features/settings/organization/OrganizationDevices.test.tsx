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
import { OrganizationDevices } from './OrganizationDevices';

import type {
    AutomationDevice,
    BackendMachineView,
    BackendOrganizationMachineView,
    BackendResourceAccessInput,
} from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
let store: RootStore;
let backends: Backends;
let stop: () => void;
const actionsLabel = () => m.org_devices_actions({ device: 'Build server' });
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
const yes = { answer: 'yes', reason: 'ready', fixedBy: 'nobody' } as const;
const ready = (): AutomationDevice => ({
    machineId: 'shared',
    name: 'Build server',
    ownerName: 'Teammate',
    online: true,
    readiness: {
        ready: true,
        checks: [
            { id: 'organization', ...yes },
            { id: 'online', ...yes },
            { id: 'agents', ...yes },
            { id: 'git', ...yes },
        ],
        agents: [{ id: 'claude', name: 'Claude', answer: 'yes', reason: 'ready', account: 'subscription' }],
        pullRequestAccounts: [{ host: 'github.com', login: 'acme-bot' }],
        checkedAt: Date.now(),
    },
});
let readiness = ready();
async function draw(isAdmin: boolean, devices: BackendOrganizationMachineView[], owned: BackendMachineView[] = []) {
    const routes = {
        'GET /v1/machines': () =>
            ok([...devices, ...owned.filter(item => !devices.some(device => device.id === item.id))]),
        'GET /v1/teams': ok([]),
        'GET /v1/organizations/team/machines': () => ok(devices),
        'GET /v1/organizations/team/automation-devices?machineId=shared': () => ok({ devices: [readiness] }),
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
    readiness = ready();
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
    it('shows accessible shared devices to members without administration or account switches', async () => {
        await draw(false, [shared()]);
        expect(container.textContent).toContain('Build server');
        expect(container.querySelector('input[role="switch"]')).toBeNull();
        expect(buttonNamed(container, actionsLabel())).toBeUndefined();
        await press(container.querySelector('[role="row"]'));
        expect(Modal.opened).toHaveLength(0);
    });
    it('lets administrators manage attached devices without acquiring usage access', async () => {
        await draw(true, [shared(false)]);
        expect(container.querySelector('input[role="switch"]')).toBeNull();
        await press(container.querySelector('[role="row"]'));
        await settle();
        expect(Modal.opened).toHaveLength(1);
        expect(document.querySelector('[role="dialog"]')?.textContent).toContain(m.org_devices_edit_title());
    });
    it('opens the same editor from the device menu without activating the row', async () => {
        await draw(true, [shared(false)]);
        await press(buttonNamed(container, actionsLabel()));
        expect(Modal.opened).toHaveLength(0);
        await press(document.querySelector('[role="menuitem"][data-key="edit"]'));
        await settle();
        expect(Modal.opened).toHaveLength(1);
        expect(document.querySelector('[role="dialog"]')?.textContent).toContain(m.org_devices_edit_title());
    });
    it('attaches an owned device with automations-only access in one dialog', async () => {
        await draw(true, [], [machine({ id: 'owned', name: 'Studio Mac', controllerRequired: true })]);
        await press(buttonNamed(container, m.org_devices_add()));
        await settle();
        await press(buttonNamed(document.querySelector('[role="dialog"]')!, m.org_devices_add()));
        await settle();
        expect({ rows: container.querySelectorAll('[role="row"]').length, dialogs: Modal.opened.length }).toEqual({
            rows: 1,
            dialogs: 0,
        });
        expect(container.textContent).toContain(m.resource_access_automations());
        expect(buttonNamed(container, m.org_devices_add())).toBeUndefined();
    });
    it('does not offer to add a device with Remote access off', async () => {
        await draw(true, [], [machine({ id: 'owned', name: 'Studio Mac', controllerRequired: false })]);
        expect(backends.directories.get('cloud')?.machines).toHaveLength(1);
        expect(buttonNamed(container, m.org_devices_add())).toBeUndefined();
    });
    it('detaches an attached device only after confirming removal', async () => {
        await draw(true, [shared(false)]);
        await press(buttonNamed(container, actionsLabel()));
        await press(document.querySelector('[role="menuitem"][data-key="remove"]'));
        await settle();
        const confirmation = document.querySelector('[role="alertdialog"]')!;
        expect(confirmation.textContent).toContain(m.org_devices_remove_description({ organization: 'Studio' }));
        expect(container.querySelectorAll('[role="row"]').length).toBe(1);
        await press(buttonNamed(confirmation, m.common_cancel()));
        expect(container.querySelectorAll('[role="row"]').length).toBe(1);
        await press(buttonNamed(container, actionsLabel()));
        await press(document.querySelector('[role="menuitem"][data-key="remove"]'));
        await press(buttonNamed(document.querySelector('[role="alertdialog"]')!, m.common_remove()));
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
    it('shows an administrator that a device is ready, and who it works as', async () => {
        await draw(true, [shared(false)]);
        expect(container.textContent).toContain(m.automation_readiness_ready());
        await press(container.querySelector('[role="row"]'));
        await settle();
        const dialog = document.querySelector('[role="dialog"]')!;
        expect(dialog.textContent).toContain(m.automation_readiness_account_subscription({ agent: 'Claude' }));
        expect(dialog.textContent).toContain(m.automation_readiness_pull_requests_from({ logins: 'acme-bot' }));
    });
    it('names what is missing and who can put it right, and asks again on request', async () => {
        const signedOut = { answer: 'no', reason: 'agent_signed_out' } as const;
        const { readiness: whole } = readiness;
        readiness.readiness = {
            ...whole,
            ready: false,
            checks: whole.checks.map(check =>
                check.id === 'agents' ? { id: 'agents', ...signedOut, fixedBy: 'owner', subject: 'Claude' } : check
            ),
            agents: [{ id: 'claude', name: 'Claude', ...signedOut }],
        };
        await draw(true, [shared(false)]);
        const missing = m.automation_reason_agent_signed_out({ subject: 'Claude' });
        expect(container.textContent).toContain(missing);
        await press(container.querySelector('[role="row"]'));
        await settle();
        const dialog = document.querySelector('[role="dialog"]')!;
        expect(dialog.textContent).toContain(missing);
        expect(dialog.textContent).toContain(m.automation_readiness_fixed_by_owner({ owner: 'Teammate' }));
        readiness = ready();
        await press(buttonNamed(dialog, m.automation_readiness_check_again()));
        await settle();
        expect(dialog.textContent).not.toContain(missing);
    });
    it('asks nothing for a member', async () => {
        await draw(false, [shared()]);
        expect(container.textContent).not.toContain(m.automation_readiness_ready());
    });
});
