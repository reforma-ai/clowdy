// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { PROTOCOL_VERSION, ROUTES } from '@clowdy/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseRemoteState } from '../../bridge/remoteState';
import { createFixtureData } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { remoteEnvironments } from '../remote/remoteStore';
import { BUILD, buttonNamed, mockBridge, press, settle, type } from '../remote/testing';
import { named } from '../settings/accessibleName';
import { createPairing, pairThisComputer } from './backendActions';
import { Backends } from './backendsStore';
import { deviceOrder } from './deviceOrder';
import { MachinesPage } from './MachinesPage';
import { openConnectMachineDialog } from './RemoteControlDialogs';
import {
    type Answer,
    CLOUD_IN,
    CLOUD_OUT,
    machine as enrolledMachine,
    type MockBackends,
    type MockDaemon,
    mockBackends,
    mockDaemon,
    ok,
    refused,
    TEAM_BACKEND,
} from './testing';

import type { OpenConfirmModalOptions } from '@clowdy/components/modals';
import type { SortableList as SortableListComponent } from '@clowdy/components/SortableList';
import type {
    BackendClientTrustRequest,
    BackendMachineView,
    SleepMode,
    WorkerBackendMembership,
} from '@clowdy/protocol';
import type { RemoteStatus } from '../../bridge/remote';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const confirm = vi.hoisted(() => vi.fn());
const progressClose = vi.hoisted(() => vi.fn());
const toasts = vi.hoisted(() => ({
    info: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    progress: vi.fn(() => ({ update: vi.fn(), close: progressClose })),
}));
const shared = vi.hoisted(() => ({ store: undefined as unknown }));
const sortables = vi.hoisted(
    () =>
        new Map<
            string,
            {
                items: unknown[];
                onChange: (items: unknown[]) => void;
            }
        >()
);

vi.mock('@clowdy/components/modals', async importOriginal => ({
    ...(await importOriginal<typeof import('@clowdy/components/modals')>()),
    openConfirmModal: confirm,
}));
vi.mock('@clowdy/components/SortableList', async importOriginal => {
    const actual = await importOriginal<{ SortableList: typeof SortableListComponent }>();
    const { createElement } = await import('react');

    return {
        ...actual,
        SortableList: (props: Parameters<typeof actual.SortableList>[0]) => {
            sortables.set(props['aria-label'], {
                items: [...props.items],
                onChange: items => props.onChange(items, { item: items[0], index: 0 }),
            });

            return createElement(actual.SortableList, props);
        },
    };
});
vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));
vi.mock('./backendsStore', async importOriginal => {
    const actual = await importOriginal<typeof import('./backendsStore')>();
    const store = new actual.Backends();

    shared.store = store;

    return { ...actual, backends: store };
});

const store = () => shared.store as Backends;

/** A device with Remote access on, which this client may use. */
const machine: typeof enrolledMachine = patch =>
    enrolledMachine({ controllerRequired: true, workspace: { access: 'owner' }, ...patch });

const MINE = enrolledMachine({ id: 'machine_me', name: 'Studio Mac', arch: 'arm64' });
const OTHER = machine({ id: 'machine_other', name: 'Build box', platform: 'linux' });

let container: HTMLDivElement;
let root: Root;
let stop: () => void;
let stopRemote: (() => void) | undefined;
let bridge: MockBackends;
let daemon: MockDaemon;

async function draw(
    connections = [CLOUD_OUT],
    machines: BackendMachineView[] = [MINE, OTHER],
    memberships: WorkerBackendMembership[] = [
        { backendId: 'backend_other', url: 'u', machineId: 'machine_me', pinnedCa: false },
    ],
    extraRoutes: Record<string, Answer> = {}
) {
    let currentMachines = machines.map(item => ({ ...item }));
    let currentMemberships = [...memberships];

    bridge = mockBackends(connections, {
        'GET /v1/machines': () => ok(currentMachines),
        'GET /v1/teams': ok([]),
        'POST /v1/controller-pairings/redeem': req => {
            const body = req.body as { code?: string };
            if (body?.code === 'BAD1-CODE' || body?.code === 'BAD1CODE')
                return { ok: false, status: 400, error: 'invalid', message: 'The pairing code is invalid or expired' };
            const redeemed: BackendMachineView = {
                ...OTHER,
                online: true,
                controllerRequired: true,
                workspace: { access: 'owner' },
            };
            currentMachines = currentMachines.some(item => item.id === redeemed.id)
                ? currentMachines.map(item => (item.id === redeemed.id ? redeemed : item))
                : [...currentMachines, redeemed];
            return ok({ machine: redeemed });
        },
        'POST /v1/pairings': ok({ code: 'K7QX-92MD', expiresAt: Date.now() + 10 * 60_000 }),
        'PATCH /v1/machines/machine_me': req => {
            if (req.body && typeof req.body === 'object' && 'controllerRequired' in req.body) {
                const required = Boolean((req.body as { controllerRequired?: unknown }).controllerRequired);
                currentMachines = currentMachines.map(item =>
                    item.id === 'machine_me'
                        ? { ...item, controllerRequired: required, ...(!required && { controllers: [] }) }
                        : item
                );
            }
            return ok(currentMachines.find(item => item.id === 'machine_me') ?? MINE);
        },
        'DELETE /v1/machines/machine_other': () => {
            currentMachines = currentMachines.filter(item => item.id !== 'machine_other');
            return ok({ ok: true });
        },
        ...extraRoutes,
    });
    bridge.leave.mockImplementation(async id => {
        if (id === 'cloud') {
            currentMemberships = currentMemberships.filter(m => m.backendId !== 'backend_cloud');
            daemon.transport.getBackendWorker = vi.fn(async () => ({
                memberships: currentMemberships,
                links: [],
            }));
        }
        return CLOUD_IN;
    });
    daemon = mockDaemon({ memberships: currentMemberships, links: [] });
    daemon.transport.pairBackendWorker = vi.fn(async () => {
        currentMemberships = [
            ...currentMemberships,
            { backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false },
        ];
        daemon.transport.getBackendWorker = vi.fn(async () => ({
            memberships: currentMemberships,
            links: [],
        }));
        return { backendId: 'backend_cloud', machine: MINE };
    });

    const started = store().start(bridge, daemon.transport);

    stop = started.stop;
    await started.loaded;
    act(() => root.render(<MachinesPage />));
    await settle();
}

const text = (node: Element | null | undefined) => node?.textContent ?? '';

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    confirm.mockReset();
    sortables.clear();
    deviceOrder.reset();
    toasts.info.mockReset();
    toasts.error.mockReset();
    toasts.success.mockReset();
    toasts.progress.mockClear();
    progressClose.mockReset();
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
});

afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    delete (window as unknown as { desktop?: unknown }).desktop;
    vi.restoreAllMocks();
    act(() => root.unmount());
    stop?.();
    stopRemote?.();
    stopRemote = undefined;
    sortables.clear();
    deviceOrder.reset();
    container.remove();
    document.body.innerHTML = '';
});

function remoteSwitch(): HTMLInputElement {
    const el = container.querySelector('input[role="switch"]');
    if (!(el instanceof HTMLInputElement)) throw new Error('remote connections switch not found');
    return el;
}

describe('Machines page', () => {
    it('shows only this computer card when no backend bridge is available', async () => {
        const started = store().start(undefined);

        stop = started.stop;
        act(() => root.render(<MachinesPage />));
        await settle();

        expect(text(container)).toContain('This Mac');
        expect(text(container)).toContain('This device');
        expect(text(container)).toContain('Your current device');
        expect(text(container)).toContain('macOS');
        expect(container.querySelectorAll('section[aria-label]')).toHaveLength(1);
        expect(container.querySelectorAll('button')).toHaveLength(0);
    });

    it('shows hardware and OS specs inline on the second line from the desktop bridge', async () => {
        Object.assign(window, {
            desktop: {
                platform: 'darwin',
                computerInfo: vi.fn(async () => ({
                    model: 'MacBook Pro (16-inch, 2023)',
                    chip: 'Apple M2 Max',
                    memory: '32 GB',
                    osVersion: 'macOS 27.3',
                })),
            },
        });
        await draw(
            [CLOUD_IN],
            [MINE, OTHER],
            [{ backendId: CLOUD_IN.backendId!, url: CLOUD_IN.url, machineId: MINE.id, pinnedCa: false }]
        );

        expect(text(container)).toContain('Studio Mac');
        expect(text(container)).toContain('This device');
        expect(text(container)).toContain('16-inch, 32 GB, M2 Max, macOS 27.3');
        expect(text(container)).toContain('Remote access');
        expect(text(container)).not.toContain('Let another computer or phone connect');
        expect(text(container)).not.toContain('Keep this Mac awake');
        expect(text(container)).not.toContain('Devices that can control this Mac appear here');
        expect(text(container)).not.toContain('Paired devices');
        expect(buttonNamed(container, 'Get pairing code')).toBeUndefined();
        const thisMacCard = container.querySelector('section[aria-label="Studio Mac"]');
        expect(text(thisMacCard)).toContain('Studio Mac');
        expect(text(thisMacCard)).not.toContain('MacBook Pro');
        expect(text(thisMacCard)).not.toContain('Local only');
        expect(text(thisMacCard)).not.toContain('This device');
        expect(buttonNamed(thisMacCard as HTMLElement, m.common_rename())).toBeDefined();
        expect(container.querySelector('section[aria-label="Clowdy Cloud"]')).toBeNull();
    });

    it('falls back to friendly hardware model title when unpaired and ignores raw Apple identifiers', async () => {
        Object.assign(window, {
            desktop: {
                platform: 'darwin',
                computerInfo: vi.fn(async () => ({
                    model: 'MacBook Pro (16-inch, 2023)',
                    chip: 'Apple M2 Max',
                    memory: '32 GB',
                    osVersion: 'macOS 27.3',
                })),
            },
        });
        await draw([CLOUD_OUT], [], []);

        const card = container.querySelector('section[aria-label="MacBook Pro"]');
        expect(card).not.toBeNull();
        expect(text(card)).toContain('MacBook Pro');
        expect(buttonNamed(card as HTMLElement, m.common_rename())).toBeUndefined();

        stop?.();
        Object.assign(window, {
            desktop: {
                platform: 'darwin',
                computerInfo: vi.fn(async () => ({
                    model: 'Mac14,6',
                    osVersion: 'macOS 27.3',
                })),
            },
        });
        act(() => {
            root.unmount();
            root = createRoot(container);
        });
        await draw([CLOUD_OUT], [], []);

        const fallbackCard = container.querySelector('section[aria-label="This Mac"]');
        expect(fallbackCard).not.toBeNull();
        expect(text(fallbackCard)).not.toContain('Mac14,6');
    });

    it('renames This device inline via the edit button and syncs other connected backends best-effort', async () => {
        const teamMine = machine({ id: 'machine_team', name: 'Studio Mac', arch: 'arm64' });
        const cloudMine = machine({ id: 'machine_cloud', name: 'Studio Mac', arch: 'arm64' });
        let cloudSyncFails = false;

        await draw(
            [TEAM_BACKEND, CLOUD_IN],
            [],
            [
                { backendId: CLOUD_IN.backendId!, url: CLOUD_IN.url, machineId: cloudMine.id, pinnedCa: false },
                { backendId: TEAM_BACKEND.backendId!, url: TEAM_BACKEND.url, machineId: teamMine.id, pinnedCa: false },
            ],
            {
                'GET /v1/machines': req =>
                    req.connectionId === CLOUD_IN.id ? ok([{ ...cloudMine }]) : ok([{ ...teamMine }]),
                [`PATCH /v1/machines/${teamMine.id}`]: req => {
                    const nextName = String((req.body as { name?: unknown }).name ?? '');
                    teamMine.name = nextName;
                    return ok({ ...teamMine });
                },
                [`PATCH /v1/machines/${cloudMine.id}`]: req => {
                    if (cloudSyncFails) {
                        return { ok: false, status: 503, error: 'unavailable', message: 'Cloud unavailable' };
                    }
                    const nextName = String((req.body as { name?: unknown }).name ?? '');
                    cloudMine.name = nextName;
                    return ok({ ...cloudMine });
                },
            }
        );

        const card = container.querySelector<HTMLElement>('section[aria-label="Studio Mac"]')!;
        await press(buttonNamed(card, m.common_rename()));
        await settle();

        let dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
        let input = dialog.querySelector<HTMLInputElement>('input[type="text"]')!;
        expect(input.value).toBe('Studio Mac');
        type(input, 'Work Mac');
        await press(dialog.querySelector<HTMLButtonElement>('button[type="submit"]'));
        await settle();

        expect(document.body.querySelector('[role="dialog"]')).toBeNull();
        expect(teamMine.name).toBe('Work Mac');
        expect(cloudMine.name).toBe('Work Mac');
        expect(container.querySelector('section[aria-label="Work Mac"]')).not.toBeNull();

        // A failing secondary backend sync still completes the primary rename cleanly.
        cloudSyncFails = true;
        const renamedCard = container.querySelector<HTMLElement>('section[aria-label="Work Mac"]')!;
        await press(buttonNamed(renamedCard, m.common_rename()));
        await settle();

        dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
        input = dialog.querySelector<HTMLInputElement>('input[type="text"]')!;
        type(input, 'Travel Mac');
        await press(dialog.querySelector<HTMLButtonElement>('button[type="submit"]'));
        await settle();

        expect(document.body.querySelector('[role="dialog"]')).toBeNull();
        expect(teamMine.name).toBe('Travel Mac');
        expect(cloudMine.name).toBe('Work Mac');
        expect(container.querySelector('section[aria-label="Travel Mac"]')).not.toBeNull();
    });

    it('renames this computer on another backend while Cloud is signed out', async () => {
        const teamMine = machine({ id: 'machine_team', name: 'Studio Mac', arch: 'arm64' });
        await draw(
            [CLOUD_OUT, TEAM_BACKEND],
            [teamMine],
            [{ backendId: TEAM_BACKEND.backendId!, url: TEAM_BACKEND.url, machineId: teamMine.id, pinnedCa: false }],
            {
                'GET /v1/machines': () => ok([{ ...teamMine }]),
                [`PATCH /v1/machines/${teamMine.id}`]: req => {
                    const nextName = String((req.body as { name?: unknown }).name ?? '');
                    teamMine.name = nextName;
                    return ok({ ...teamMine });
                },
            }
        );

        const card = container.querySelector<HTMLElement>('section[aria-label="Studio Mac"]')!;
        await press(buttonNamed(card, m.common_rename()));
        await settle();

        const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
        const input = dialog.querySelector<HTMLInputElement>('input[type="text"]')!;
        type(input, 'Desk Mac');
        await press(dialog.querySelector<HTMLButtonElement>('button[type="submit"]'));
        await settle();

        expect(document.body.querySelector('[role="dialog"]')).toBeNull();
        expect(teamMine.name).toBe('Desk Mac');
        expect(container.querySelector('section[aria-label="Desk Mac"]')).not.toBeNull();
    });

    it('enables remote access after cloud sign-in without opening a pairing dialog', async () => {
        await draw([CLOUD_OUT]);
        bridge.signIn.mockImplementation(async () => {
            bridge.send([CLOUD_IN]);
            return CLOUD_IN;
        });

        await press(remoteSwitch());
        await settle();
        await press(buttonNamed(document.body, 'Sign in with browser'));
        await settle();

        expect(daemon.transport.pairBackendWorker).toHaveBeenCalledTimes(1);
        expect(remoteSwitch().checked).toBe(true);
        expect(document.body.querySelector('[role="dialog"]')).toBeNull();
        expect(text(container)).not.toContain('Devices that can control this Mac appear here');
    });

    it('turns remote access off and on without changing the saved machine enrollment', async () => {
        const enrolledMine = machine({
            id: 'machine_me',
            name: 'Studio Mac',
            controllerRequired: true,
        });
        await draw(
            [CLOUD_IN],
            [enrolledMine, OTHER],
            [{ backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false }]
        );
        expect(remoteSwitch().checked).toBe(true);

        await press(remoteSwitch());
        await settle();
        expect(remoteSwitch().checked).toBe(false);
        expect(bridge.leave).not.toHaveBeenCalled();

        await press(remoteSwitch());
        await settle();
        expect(remoteSwitch().checked).toBe(true);
        expect(daemon.transport.pairBackendWorker).not.toHaveBeenCalled();
    });

    it('offers enrollment instead of selecting enrolled devices on a trust-capable backend', async () => {
        const mac = machine({
            id: 'macbook',
            name: 'MacBook Pro',
            controllerRequired: true,
        });
        await draw([CLOUD_IN], [MINE, mac], [], {
            'GET /v1/client-trust': ok({ id: 'desktop:current', trusted: true, requests: [], clients: [] }),
        });

        await press(buttonNamed(container, 'Connect device'));
        await settle();
        const dialog = document.body.querySelector('[role="dialog"]');
        expect(dialog).not.toBeNull();
        expect(dialog?.querySelector(`input[aria-label="${m.desktop_connections_pairing_code()}"]`)).toBeNull();
        expect(text(container)).toContain(mac.name);
        expect(text(dialog)).not.toContain(mac.name);

        await press(buttonNamed(document.body, 'Linux server'));
        await settle();
        expect(text(document.body)).toContain('clowdy-server pair --code=K7QX-92MD --remote-access');
    });

    it('dismisses the onboarding guide when an owned device starts accepting remote access', async () => {
        const existing = machine({ id: 'already-enrolled', name: 'Already enrolled', controllerRequired: true });
        const newDevice = machine({ id: 'new-device', name: 'New device', controllerRequired: false });
        const machines = [existing];
        await draw([CLOUD_IN], [], [], {
            'GET /v1/machines': () => ok([...machines]),
            'GET /v1/client-trust': ok({ id: 'browser:current', trusted: false, requests: [], clients: [] }),
        });
        const onConnected = vi.fn();
        act(() => openConnectMachineDialog({ store: store(), closeWhenDeviceEnrolled: true, onConnected }));
        await settle();

        expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

        machines.push(newDevice);
        await act(async () => store().refreshDirectory(CLOUD_IN));
        expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

        machines[1] = { ...newDevice, controllerRequired: true };
        await act(async () => store().refreshDirectory(CLOUD_IN));
        expect(document.body.querySelector('[role="dialog"]')).toBeNull();
        expect(onConnected).not.toHaveBeenCalled();
        expect(toasts.success).not.toHaveBeenCalled();
    });

    it('connects to another machine using the 8-character pairing code boxes after cloud sign-in', async () => {
        const ssh = mockBridge({ environments: [], statuses: {} });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;
        await draw([CLOUD_OUT], [MINE]);

        bridge.signIn.mockImplementation(async () => {
            bridge.send([CLOUD_IN]);
            return CLOUD_IN;
        });

        expect(text(container)).toContain('Connect to a device');
        expect(text(container)).toContain('Run agents on another Mac, Windows, or Linux device via Cloud or SSH');
        const connectButton = buttonNamed(container, 'Connect device')!;
        expect(connectButton).toBeDefined();

        await press(connectButton);
        await settle();
        expect(text(document.body)).toContain('Sign in to Clowdy Cloud');

        await press(buttonNamed(document.body, 'Sign in with browser'));
        await settle();
        expect(text(document.body)).toContain('Control another device');
        expect(document.body.querySelectorAll('[data-box]')).toHaveLength(8);
        expect(document.body.querySelectorAll('[data-separator]')).toHaveLength(1);

        const input = document.body.querySelector<HTMLInputElement>('input[aria-label="Pairing code"]')!;
        const { type } = await import('../remote/testing');
        await type(input, 'BAD1CODE');
        await press(buttonNamed(document.body, 'Connect'));
        await settle();
        expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
            'The pairing code is invalid or expired'
        );

        await type(input, 'ABCD2345');
        await press(buttonNamed(document.body, 'Connect'));
        await settle();
        expect(toasts.success).toHaveBeenCalledWith({ message: 'Connected to Build box' });
        const remoteRow = container.querySelector('[role="listitem"] [aria-label="Build box"]');
        expect(text(remoteRow)).toContain('Build box');
        expect(text(remoteRow)).toContain('Online');
        expect(text(remoteRow)).toContain(m.desktop_connections_connected_with_cloud());
    });

    it('opens the SSH form signed out while Desktop and Linux server still require Cloud sign-in', async () => {
        const ssh = mockBridge({ environments: [], statuses: {} });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;
        await draw([CLOUD_OUT], [MINE]);

        await press(buttonNamed(container, 'Connect device'));
        await settle();
        expect(text(document.body)).toContain('Sign in to Clowdy Cloud');
        expect(document.body.querySelector('input[aria-label="Host"]')).toBeNull();
        expect(buttonNamed(document.body, 'Connect')).toBeUndefined();

        await press(buttonNamed(document.body, 'Linux server'));
        await settle();
        expect(text(document.body)).toContain('Sign in to Clowdy Cloud');
        expect(document.body.querySelector('input[aria-label="Host"]')).toBeNull();
        expect(buttonNamed(document.body, 'Connect')).toBeUndefined();

        await press(buttonNamed(document.body, 'SSH'));
        await settle();
        expect(text(document.body)).not.toContain('Sign in to Clowdy Cloud');
        expect(document.body.querySelector('input[aria-label="Host"]')).not.toBeNull();
        expect(document.body.querySelector('input[aria-label="Identity file"]')).not.toBeNull();
        expect(buttonNamed(document.body, 'Connect')).not.toBeUndefined();
        expect(bridge.signIn).not.toHaveBeenCalled();
    });

    it.each(['stable', 'dev'] as const)('shows Linux installation and pairing commands for %s', async channel => {
        const ssh = mockBridge({ environments: [], statuses: {} });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;
        await draw(
            [CLOUD_IN],
            [MINE],
            [
                { backendId: 'backend_other', url: 'u', machineId: 'machine_me', pinnedCa: false },
                { backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false },
            ]
        );

        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: { getUpdateStatus: async () => ({ channel }) },
        });
        await press(buttonNamed(container, 'Connect device'));
        await settle();
        expect(text(document.body)).toContain('Settings > Devices');
        expect(text(document.body)).toContain('Remote access');
        expect(text(document.body)).toContain('Enter an existing pairing code');

        await press(buttonNamed(document.body, 'Linux server'));
        await settle();
        const install = [...document.body.querySelectorAll('*')].filter(
            node => !node.children.length && text(node).includes('/clowdy/install')
        );
        expect(install.map(text)).toEqual([
            `curl -fsSL https://reforma-ai.github.io/clowdy/install.sh | bash${channel === 'dev' ? ' -s -- --channel dev' : ''}`,
        ]);
        expect(text(document.body)).not.toContain('Skip if already installed');
        expect(text(document.body)).toContain('~/.local/bin/clowdy-server pair --code=K7QX-92MD');
        expect(text(document.body)).not.toContain('Waiting for connection…');
        expect(buttonNamed(document.body, 'Cancel')).toBeUndefined();
        expect(buttonNamed(document.body, 'Check connection')?.getAttribute('data-full-width')).toBe('true');

        await press(buttonNamed(document.body, 'Check connection'));
        await settle();
        expect(text(document.body)).toContain('Not connected yet — finish step 2 on your server');

        await press(buttonNamed(document.body, 'Regenerate'));
        await settle();
        expect(text(document.body)).not.toContain('Not connected yet — finish step 2 on your server');

        await press(buttonNamed(document.body, 'Use a pairing code instead'));
        await settle();
        expect(text(document.body)).toContain('1. Install Clowdy server');
        expect(text(document.body)).toContain('~/.local/bin/clowdy-server pair');
        expect(text(document.body)).not.toContain('~/.local/bin/clowdy-server remote');
        expect(text(document.body)).toContain('3. Enter the 8-character code below');
        expect(document.body.querySelectorAll('[data-box]')).toHaveLength(8);
    });

    it('surfaces Check connection errors, closes when the Linux host pairs, and includes --url for non-default backends', async () => {
        const ssh = mockBridge({ environments: [], statuses: {} });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;

        let failMachines = false;
        const machines = [MINE];
        const customCloud = { ...CLOUD_IN, url: 'https://self.example' };
        await draw(
            [customCloud],
            [MINE],
            [
                { backendId: 'backend_other', url: 'u', machineId: 'machine_me', pinnedCa: false },
                { backendId: 'backend_cloud', url: customCloud.url, machineId: 'machine_me', pinnedCa: false },
            ],
            {
                'GET /v1/machines': () => {
                    if (failMachines)
                        return { ok: false, status: 503, error: 'unavailable', message: 'Backend offline' };
                    return ok([...machines]);
                },
            }
        );

        await press(buttonNamed(container, 'Connect device'));
        await settle();
        await press(buttonNamed(document.body, 'Linux server'));
        await settle();
        expect(text(document.body)).toContain(
            '~/.local/bin/clowdy-server pair --url=https://self.example --code=K7QX-92MD'
        );

        failMachines = true;
        await press(buttonNamed(document.body, 'Check connection'));
        await settle();
        expect(text(document.body)).toContain("Couldn't read the devices: Backend offline");
        expect(document.body.querySelector('[role="alert"]')?.textContent).toContain('Backend offline');

        failMachines = false;
        machines.push({ ...OTHER, id: 'unrelated', ownerUserId: 'someone-else' });
        await press(buttonNamed(document.body, 'Check connection'));
        await settle();
        expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
        expect(toasts.success).not.toHaveBeenCalled();

        // The dialog closes for any new device of the owner, with Remote access on or off.
        machines.push({ ...OTHER, controllerRequired: false });
        await press(buttonNamed(document.body, 'Check connection'));
        await settle();
        expect(document.body.querySelector('[role="dialog"]')).toBeNull();
        expect(toasts.success).not.toHaveBeenCalled();
        expect(container.querySelector('[role="listitem"] [aria-label="Build box"]')).toBeNull();
        machines[machines.length - 1] = OTHER;
        await act(async () => store().refresh());
        expect(text(container.querySelector('[role="listitem"] [aria-label="Build box"]'))).toContain('Build box');
    });

    it('says why the Linux command could not be prepared and prepares it on Regenerate', async () => {
        const message = 'Too many requests. Try again in a minute.';
        let trust = refused('rate_limited', message, 429);
        let pairing = trust;
        await draw([CLOUD_IN], [MINE], [], {
            'GET /v1/client-trust': () => trust,
            'POST /v1/pairings': () => pairing,
        });
        act(() => openConnectMachineDialog({ store: store(), initialTab: 'linux' }));
        await settle();
        const dialog = () => document.body.querySelector('[role="dialog"]')!;
        expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(message);

        // The pairing code arrives, and only the check of what the backend supports is still refused.
        trust = refused('busy', undefined, 0);
        pairing = ok({ code: 'K7QX-92MD', expiresAt: Date.now() + 10 * 60_000 });
        await press(buttonNamed(document.body, 'Regenerate'));
        await settle();
        expect(dialog().querySelector('[role="alert"]')?.textContent).toBe('The backend connection is busy, try again');

        trust = ok({ id: 'desktop:current', trusted: true, requests: [], clients: [] });
        await press(buttonNamed(document.body, 'Regenerate'));
        await settle();
        expect(dialog().querySelector('[role="alert"]')).toBeNull();
        expect(text(dialog())).toContain('clowdy-server pair --code=K7QX-92MD');

        pairing = refused('rate_limited', message, 429);
        await press(buttonNamed(document.body, 'Regenerate'));
        await settle();
        expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(message);
        expect(text(dialog())).toContain('clowdy-server pair --code=K7QX-92MD');
    });

    it('closes the Linux guide when an owned machine enrolls before the client can connect', async () => {
        const machines = [MINE, { ...OTHER, controllerRequired: false }];
        await draw([CLOUD_IN], [], [], {
            'GET /v1/machines': () => ok([...machines]),
            'GET /v1/client-trust': ok({ id: 'browser:current', trusted: false, requests: [], clients: [] }),
        });
        const onConnected = vi.fn();
        act(() => openConnectMachineDialog({ store: store(), initialTab: 'linux', onConnected }));
        await settle();
        expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

        machines[1] = { ...OTHER, controllerRequired: true, workspace: { access: 'none' } };
        await act(async () => store().refreshDirectory(CLOUD_IN));

        expect(document.body.querySelector('[role="dialog"]')).toBeNull();
        expect(toasts.success).not.toHaveBeenCalled();
        expect(onConnected).not.toHaveBeenCalled();
    });

    it('shows matching empty-state copy when only Cloud or only SSH is available', async () => {
        await draw([CLOUD_OUT], [MINE]);
        expect(text(container)).toContain('Run agents on another Mac, Windows, or Linux device via Cloud');
        expect(buttonNamed(container, 'Connect device')).toBeDefined();

        stop?.();
        const started = store().start(undefined);
        stop = started.stop;
        const ssh = mockBridge({ environments: [], statuses: {} });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;
        act(() => root.render(<MachinesPage />));
        await settle();

        expect(text(container)).toContain('Run agents on another Linux device via SSH');
        expect(buttonNamed(container, 'Connect device')).toBeDefined();
    });

    it('lists SSH and paired devices together and lets you connect either from the menu', async () => {
        const ssh = mockBridge({
            environments: [BUILD],
            statuses: { [BUILD.id]: { state: 'connected', serverVersion: '1', protocol: 1 } },
        });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;

        const locked = machine({
            id: 'machine_locked',
            name: 'Office Mac',
            controllerRequired: true,
            workspace: { access: 'none' },
        });
        await draw(
            [CLOUD_IN],
            [MINE, locked],
            [
                { backendId: 'backend_other', url: 'u', machineId: 'machine_me', pinnedCa: false },
                { backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false },
            ]
        );

        const section = [...container.querySelectorAll('section')].find(
            el => el.querySelector('h2')?.textContent === 'Remote devices'
        )!;
        const sshRow = section.querySelector('[role="listitem"] [aria-label="Build server"]')!;
        expect(text(sshRow)).toContain(
            m.desktop_connections_connected_with_ssh_v0({ v0: 'deploy@build.example.com:22' })
        );
        expect(text(sshRow)).toContain('Online');

        const remoteRow = section.querySelector('[role="listitem"] [aria-label="Office Mac"]')!;
        expect(text(remoteRow)).toContain(m.web_confirm_this_client());
        await press(buttonNamed(remoteRow, 'Enter code'));
        await settle();
        expect(text(document.body)).toContain('Control another device');
        expect(document.body.querySelectorAll('[data-box]')).toHaveLength(8);
        expect(buttonNamed(document.body, 'Cancel')).toBeUndefined();
        expect(buttonNamed(document.body, 'Connect')?.getAttribute('data-full-width')).toBe('true');
        await press(buttonNamed(document.body, 'Close'));
        await settle();

        await press(buttonNamed(section, 'Connect device'));
        await settle();
        expect(document.body.querySelectorAll('[role="menuitem"]')).toHaveLength(0);
        expect(buttonNamed(document.body, 'Desktop')).not.toBeNull();
        expect(buttonNamed(document.body, 'Linux server')).not.toBeNull();
        expect(buttonNamed(document.body, 'SSH')).not.toBeNull();

        await press(buttonNamed(document.body, 'SSH'));
        await settle();
        expect(buttonNamed(document.body, 'Cancel')).toBeUndefined();
        expect(buttonNamed(document.body, 'Connect')?.getAttribute('data-full-width')).toBe('true');
        expect(text(document.body)).toContain('Connect directly over SSH');
        expect(document.body.querySelector('input[aria-label="Host"]')).not.toBeNull();
        expect(document.body.querySelector('input[aria-label="Identity file"]')).not.toBeNull();
    });

    it.each([
        ['browser', true],
        ['desktop', false],
    ] as const)(
        'locks cloud devices behind one %s confirmation and reveals them after entering the code',
        async (kind, cloudOnly) => {
            const clientId = `${kind}:current`;
            const request = {
                id: 'confirmation-request',
                clientId,
                name: 'New client',
                expiresAt: Date.now() + 60_000,
            };
            if (!cloudOnly) {
                const ssh = mockBridge({ environments: [BUILD], statuses: {} });
                const started = remoteEnvironments.start(ssh);
                stopRemote = started.stop;
                await started.loaded;
            }
            let pending = true;
            let trusted = false;
            let checkingFailed = true;
            // An address of its own: the window remembers the answer for the same account and address.
            await draw([{ ...CLOUD_IN, url: `https://${kind}.example` }], [machine(MINE), OTHER], [], {
                'GET /v1/client-trust': () =>
                    checkingFailed
                        ? { ok: false, status: 503, error: 'unavailable' }
                        : ok({ id: clientId, trusted, requests: pending && !trusted ? [request] : [], clients: [] }),
                [`DELETE /v1/client-trust/${encodeURIComponent(clientId)}`]: () => {
                    pending = false;
                    return ok({ ok: true });
                },
                'POST /v1/client-trust/request': () => {
                    pending = true;
                    return ok(request);
                },
                'POST /v1/client-trust/confirm': req => {
                    expect(req.body).toEqual({ requestId: request.id, code: 'ABCDEFGH' });
                    trusted = true;
                    return ok({ ok: true });
                },
            });
            daemon.transport.getPowerSettings = vi.fn(async () => ({ sleepMode: 'while-working' as const }));
            const rootStore = new RootStore(daemon.transport, { cloudOnly, backends: store() });
            try {
                await act(async () =>
                    root.render(
                        <RootStoreProvider value={rootStore}>
                            <MachinesPage />
                        </RootStoreProvider>
                    )
                );

                const gate = m.web_confirm_this_device_to_access_your_machines();
                const enterCode = m.web_enter_confirmation_code();
                expect(text(container)).toContain(m.web_couldn_t_check_access_to_your_machines());
                expect(container.querySelector('[role="listitem"] [aria-label="Build box"]')).toBeNull();
                checkingFailed = false;
                await press(buttonNamed(container, m.common_retry()));
                expect(text(container)).toContain(gate);
                expect(text(container)).toContain(m.web_find_the_code_on_one_of_your_devices());
                expect(
                    container.querySelectorAll(
                        '[role="listitem"] [aria-label="Build box"], [role="listitem"] [aria-label="Studio Mac"]'
                    )
                ).toHaveLength(0);
                if (cloudOnly) {
                    expect(buttonNamed(container, m.desktop_connections_connect_machine())).toBeUndefined();
                } else {
                    expect(text(container)).toContain(m.desktop_connections_this_device());
                    expect(container.querySelector('[role="listitem"] [aria-label="Build server"]')).not.toBeNull();
                    await press(buttonNamed(container, m.desktop_connections_connect_machine()));
                    const dialog = document.body.querySelector('[role="dialog"]')!;
                    expect(dialog.querySelector('input[aria-label="Host"]')).not.toBeNull();
                    expect(buttonNamed(dialog, 'Desktop')).toBeUndefined();
                    expect(buttonNamed(dialog, m.common_cancel())).toBeUndefined();
                    expect(buttonNamed(dialog, m.desktop_connections_connect())?.getAttribute('data-full-width')).toBe(
                        'true'
                    );
                    await press(buttonNamed(dialog, m.common_close()));
                }

                await press(buttonNamed(container, enterCode));
                await press(buttonNamed(document.body, m.common_cancel()));
                expect(Modal.opened).toHaveLength(0);
                expect(text(container)).toContain(gate);
                await press(buttonNamed(container, enterCode));
                expect(Modal.opened).toHaveLength(1);
                await press(buttonNamed(document.body, m.web_request_confirmation_code()));
                const input = document.body.querySelector<HTMLInputElement>(`input[aria-label="${enterCode}"]`)!;
                type(input, 'ABCDEFGH');
                await press(buttonNamed(document.body, m.common_confirm()));
                await settle();

                expect(text(container)).not.toContain(gate);
                expect(
                    container.querySelectorAll(
                        '[role="listitem"] [aria-label="Build box"], [role="listitem"] [aria-label="Studio Mac"]'
                    )
                ).toHaveLength(2);
            } finally {
                rootStore.dispose();
            }
        }
    );

    it('lets you remove an offline paired machine from its actions menu', async () => {
        const offlinePaired = machine({
            id: 'machine_other',
            name: 'clowdy-linux-2',
            platform: 'linux',
            online: false,
            workspace: { access: 'owner' },
        });
        await draw(
            [CLOUD_IN],
            [MINE, offlinePaired],
            [{ backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false }]
        );

        const row = container.querySelector<HTMLElement>('[role="listitem"] [aria-label="clowdy-linux-2"]')!;
        expect(text(row)).toContain('Offline');
        await press(buttonNamed(row, 'clowdy-linux-2 actions'));
        await settle();
        expect(text(document.body)).toContain('Remove');
        expect(text(document.body)).not.toContain('Add space');
        await press(document.body.querySelector<HTMLElement>('[role="menuitem"][data-key="remove"]'));
        const modal = confirm.mock.calls.at(-1)?.[0] as OpenConfirmModalOptions;
        expect(modal.title).toBe('Remove clowdy-linux-2?');
        await act(async () => modal.onConfirm?.());
        await settle();

        expect(container.querySelector('[role="listitem"] [aria-label="clowdy-linux-2"]')).toBeNull();
    });

    describe('what else ends with Remote access', () => {
        const share = (teamId: string) => ({
            teamId,
            mode: 'all' as const,
            userIds: [],
            canUse: true,
            canManage: true,
        });
        const directory = ok({
            account: { id: CLOUD_IN.user!.id, name: 'Max' },
            organizations: [
                { id: 'org_acme', name: 'Acme', role: 'admin' },
                { id: 'org_studio', name: 'Studio', role: 'member' },
            ],
            spaces: [],
        });
        const membership = [{ backendId: CLOUD_IN.backendId!, url: CLOUD_IN.url, machineId: MINE.id, pinnedCa: false }];
        const lastConfirm = () => confirm.mock.calls.at(-1)?.[0] as OpenConfirmModalOptions;
        const removeFromMenu = async (name: string) => {
            await press(buttonNamed(container, `${name} actions`));
            await settle();
            await press(document.body.querySelector<HTMLElement>('[role="menuitem"][data-key="remove"]'));
        };

        it('leaves a device with Remote access off out of Remote devices', async () => {
            await draw([CLOUD_IN], [MINE, OTHER, machine({ id: 'off', name: 'Old PC', controllerRequired: false })]);

            expect(container.querySelector('[role="listitem"] [aria-label="Build box"]')).not.toBeNull();
            expect(text(container)).not.toContain('Old PC');
        });

        it('still unpairs an SSH device whose Remote access is off when it is removed', async () => {
            const environment = { ...BUILD, remoteMachineIds: { [CLOUD_IN.backendId!]: OTHER.id } };
            const ssh = mockBridge({ environments: [environment], statuses: { [BUILD.id]: { state: 'idle' } } });
            const started = remoteEnvironments.start(ssh);
            stopRemote = started.stop;
            await started.loaded;
            await draw(
                [CLOUD_IN],
                [
                    MINE,
                    {
                        ...OTHER,
                        controllerRequired: false,
                        hasDesktopSession: true,
                        organizationShares: [share('org_acme')],
                    },
                ],
                membership,
                { 'GET /v1/directory': directory }
            );

            expect(container.querySelectorAll('[role="listitem"]')).toHaveLength(1);
            await removeFromMenu('Build server');
            await settle();
            const dialog = document.body.querySelector('[role="alertdialog"]')!;
            expect(text(dialog)).toContain(m.desktop_connections_remove_signs_out_app());
            expect(text(dialog)).toContain(m.device_sharing_leaves_organizations({ organizations: 'Acme' }));
            await press(buttonNamed(dialog, m.desktop_connections_remove_machine()));
            await settle();
            expect(bridge.request).toHaveBeenCalledWith(
                expect.objectContaining({ method: 'DELETE', path: `/v1/machines/${OTHER.id}` })
            );

            // The shared store keeps what it read last, so leave no saved connection to the next test.
            started.stop();
            const cleared = remoteEnvironments.start(mockBridge({ environments: [], statuses: {} }));
            stopRemote = cleared.stop;
            await cleared.loaded;
        });

        it('names the organizations before Remote access of a shared computer turns off', async () => {
            await draw(
                [CLOUD_IN],
                [machine({ ...MINE, organizationShares: [share('org_acme'), share('org_studio')] })],
                membership,
                { 'GET /v1/directory': directory }
            );
            await press(remoteSwitch());
            await settle();

            expect(lastConfirm()).toMatchObject({
                title: m.desktop_connections_remote_access_off_title(),
                destructive: true,
            });
            expect(lastConfirm().message).toContain('Acme and Studio');
            expect(remoteSwitch().checked).toBe(true);

            await act(async () => lastConfirm().onConfirm?.());
            await settle();
            expect(remoteSwitch().checked).toBe(false);
        });

        it('counts the organizations whose names it does not know', async () => {
            await draw(
                [CLOUD_IN],
                [machine({ ...MINE, organizationShares: [share('org_acme'), share('org_gone')] })],
                membership,
                { 'GET /v1/directory': directory }
            );
            await press(remoteSwitch());
            await settle();

            expect(lastConfirm().message).toContain('2 organizations');
        });

        it.each([
            [true, [share('org_acme')]],
            [false, undefined],
        ])('says what removing a device ends (app signed in there: %s)', async (hasDesktopSession, shares) => {
            await draw(
                [CLOUD_IN],
                [MINE, machine({ ...OTHER, hasDesktopSession, organizationShares: shares })],
                membership,
                { 'GET /v1/directory': directory }
            );
            await removeFromMenu('Build box');

            const message = String(lastConfirm().message);
            expect(message.includes(m.desktop_connections_remove_signs_out_app())).toBe(hasDesktopSession);
            expect(message.includes(m.device_sharing_leaves_organizations({ organizations: 'Acme' }))).toBe(
                Boolean(shares)
            );
        });

        it('names the organizations before the app switches to remote devices only', async () => {
            await draw([CLOUD_IN], [machine({ ...MINE, organizationShares: [share('org_acme')] }), OTHER], membership, {
                'GET /v1/directory': directory,
            });
            Object.assign(bridge, { setWorkPlace: vi.fn(), setRemoteDevicesPaused: vi.fn() });
            const base = new FixtureTransport();
            const rootStore = new RootStore(base, { backends: store() });
            vi.spyOn(rootStore.computer, 'getHealth').mockResolvedValue({ ...(await base.getHealth()), activeRuns: 0 });
            vi.spyOn(rootStore.computer, 'listTerminals').mockResolvedValue([]);
            try {
                act(() =>
                    root.render(
                        <RootStoreProvider value={rootStore}>
                            <MachinesPage />
                        </RootStoreProvider>
                    )
                );
                await settle();
                await press(buttonNamed(container, m.desktop_work_place_remote()));
                await settle();

                expect(lastConfirm().message).toContain(
                    m.desktop_work_place_leaves_organizations({ organizations: 'Acme' })
                );
            } finally {
                rootStore.dispose();
            }
        });
    });

    it('enrolls this computer with a code tied to this sign-in, also on a backend that does not know the link', async () => {
        let knowsLink = true;
        await draw([CLOUD_IN], [], [], {
            'POST /v1/pairings': req =>
                !knowsLink && Object.keys(req.body as object).length > 0
                    ? refused('invalid', undefined, 400)
                    : ok({ code: 'K7QX-92MD', expiresAt: Date.now() + 60_000 }),
        });
        const bodies = () =>
            bridge.request.mock.calls.filter(([req]) => req.path === '/v1/pairings').map(([req]) => req.body);

        await pairThisComputer(store(), CLOUD_IN);
        expect(bodies()).toEqual([{ linkClient: true }]);

        knowsLink = false;
        bridge.request.mockClear();
        await createPairing(store(), CLOUD_IN, { linkClient: true });
        expect(bodies()).toEqual([{ linkClient: true }, {}]);

        bridge.request.mockClear();
        await createPairing(store(), CLOUD_IN);
        expect(bodies()).toEqual([{}]);
    });

    it('hides devices owned by another user, including approved controllers', async () => {
        const sharedController = machine({
            id: 'machine_shared',
            name: 'Teammate box',
            ownerUserId: 'user_other',
            platform: 'linux',
            online: true,
            controllerRequired: true,
            workspace: { access: 'owner' },
        });
        await draw(
            [CLOUD_IN],
            [
                MINE,
                sharedController,
                {
                    ...sharedController,
                    id: 'member_device',
                    name: 'Member device',
                    workspace: { access: 'member' },
                    usableTeamIds: ['team_a'],
                },
            ],
            [{ backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false }]
        );

        const row = container.querySelector<HTMLElement>('[role="listitem"] [aria-label="Teammate box"]')!;
        expect(row).toBeNull();
        expect(container.querySelector('[aria-label="Member device"]')).toBeNull();
    });

    it('lets the owner rename a paired remote machine and handles validation, pending state, and errors', async () => {
        const remote = machine({
            id: 'machine_other',
            name: 'clowdy-linux-2',
            platform: 'linux',
            online: true,
            workspace: { access: 'owner' },
        });
        let mode: 'reject' | 'defer' = 'reject';
        let resolvePatch: (() => void) | undefined;
        await draw(
            [CLOUD_IN],
            [MINE, remote],
            [{ backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false }],
            {
                'PATCH /v1/machines/machine_other': req => {
                    if (mode === 'reject') {
                        return {
                            ok: false,
                            status: 403,
                            error: 'forbidden',
                            message: 'Only the owner manages the machine',
                        };
                    }
                    const name = String((req.body as { name?: unknown }).name ?? '');
                    remote.name = name;
                    return ok({ ...remote, name });
                },
                'GET /v1/machines': () => ok([MINE, { ...remote }]),
            }
        );

        const openRename = async () => {
            const row = container.querySelector<HTMLElement>('[role="listitem"] [aria-label="clowdy-linux-2"]')!;
            await press(buttonNamed(row, m.common_rename()));
            await settle();
            return document.body.querySelector<HTMLElement>('[role="dialog"]')!;
        };

        // Unchanged trimmed name closes without sending PATCH.
        let dialog = await openRename();
        let input = dialog.querySelector<HTMLInputElement>('input[type="text"]')!;
        expect(input.value).toBe('clowdy-linux-2');
        expect(input.maxLength).toBe(200);
        type(input, '  clowdy-linux-2  ');
        await press(dialog.querySelector<HTMLButtonElement>('button[type="submit"]'));
        await settle();
        expect(document.body.querySelector('[role="dialog"]')).toBeNull();
        expect(bridge.request.mock.calls.some(([req]) => req.method === 'PATCH')).toBe(false);

        // Blank name shows invalid state without sending PATCH.
        dialog = await openRename();
        input = dialog.querySelector<HTMLInputElement>('input[type="text"]')!;
        type(input, '   ');
        await press(dialog.querySelector<HTMLButtonElement>('button[type="submit"]'));
        await settle();
        expect(input.getAttribute('aria-invalid')).toBe('true');
        expect(bridge.request.mock.calls.some(([req]) => req.method === 'PATCH')).toBe(false);

        // Backend refusal shows alert and restores dismissability.
        type(input, 'Docker 2');
        await press(dialog.querySelector<HTMLButtonElement>('button[type="submit"]'));
        await settle();
        expect(dialog.querySelector('[role="alert"]')).not.toBeNull();
        expect(container.querySelector('[role="listitem"] [aria-label="clowdy-linux-2"]')).not.toBeNull();
        await act(async () => {
            dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        });
        await settle();
        expect(document.body.querySelector('[role="dialog"]')).toBeNull();

        // While saving, input is disabled, Escape does not dismiss, and double-submit sends only one PATCH.
        dialog = await openRename();
        input = dialog.querySelector<HTMLInputElement>('input[type="text"]')!;
        type(input, 'Docker 2');
        mode = 'defer';
        const baseRequest = bridge.request.getMockImplementation()!;
        bridge.request.mockImplementation(async req => {
            if (req.method === 'PATCH' && req.path === '/v1/machines/machine_other') {
                await new Promise<void>(resolve => {
                    resolvePatch = resolve;
                });
            }
            return baseRequest(req);
        });

        await press(buttonNamed(dialog, m.common_save()));
        expect(input.disabled).toBe(true);
        expect(buttonNamed(dialog, m.common_save())?.hasAttribute('data-pending')).toBe(true);
        await act(async () => {
            dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        });
        expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
        await press(buttonNamed(dialog, m.common_save()));
        const patchCalls = bridge.request.mock.calls.filter(
            ([req]) => req.method === 'PATCH' && req.path === '/v1/machines/machine_other'
        );
        expect(patchCalls).toHaveLength(2);

        resolvePatch?.();
        bridge.request.mockImplementation(baseRequest);
        await settle();

        expect(document.body.querySelector('[role="dialog"]')).toBeNull();
        expect(container.querySelector('[role="listitem"] [aria-label="clowdy-linux-2"]')).toBeNull();
        expect(container.querySelector('[role="listitem"] [aria-label="Docker 2"]')).not.toBeNull();

        // Device settings can also rename the selected device.
        const renamedRow = container.querySelector<HTMLElement>('[role="listitem"] [aria-label="Docker 2"]')!;
        await press(buttonNamed(renamedRow, 'Docker 2 actions'));
        await settle();
        await press(document.body.querySelector<HTMLElement>('[role="menuitem"][data-key="settings"]'));
        await settle();
        dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
        input = dialog.querySelector<HTMLInputElement>('input[type="text"]')!;
        expect(input.value).toBe('Docker 2');
        type(input, 'Docker 2 Cloud');
        await press(buttonNamed(dialog, m.common_save()));
        await settle();
        expect(container.querySelector('[role="listitem"] [aria-label="Docker 2 Cloud"]')).not.toBeNull();
    });

    it('hides the other devices while only this computer is used', async () => {
        await draw([CLOUD_IN], [machine({ id: 'machine_remote', name: 'Build Mac' })]);
        daemon.transport.getPowerSettings = vi.fn(async () => ({ sleepMode: 'while-working' as SleepMode }));
        const rootStore = new RootStore(daemon.transport);
        Object.assign(bridge, { setRemoteDevicesPaused: vi.fn() });
        try {
            act(() =>
                root.render(
                    <RootStoreProvider value={rootStore}>
                        <MachinesPage />
                    </RootStoreProvider>
                )
            );
            await settle();
            expect(text(container)).toContain(m.desktop_work_place_title());
            expect(container.querySelector('[aria-label="Build Mac"]')).not.toBeNull();

            act(() => rootStore.applyRemoteDevicesPaused(true));
            await settle();
            expect(text(container)).toContain(m.desktop_work_place_local());
            expect(container.querySelector('[aria-label="Build Mac"]')).toBeNull();
        } finally {
            rootStore.dispose();
        }
    });

    it('opens the one sleep control from this device even with remote access enabled', async () => {
        const enrolledMine = machine({
            id: 'machine_me',
            name: 'Studio Mac',
            arch: 'arm64',
            controllerRequired: true,
            controllers: [],
        });
        await draw(
            [CLOUD_IN],
            [enrolledMine],
            [{ backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false }]
        );

        daemon.transport.getPowerSettings = vi.fn(async () => ({ sleepMode: 'while-working' as SleepMode }));
        daemon.transport.setSleepMode = vi.fn(async sleepMode => ({ sleepMode }));
        daemon.transport.getHealth = vi.fn(async () => ({
            ok: true as const,
            protocol: PROTOCOL_VERSION,
            version: 'test',
            pid: 1,
            startedAt: 0,
        }));

        const rootStore = new RootStore(daemon.transport);
        try {
            act(() =>
                root.render(
                    <RootStoreProvider value={rootStore}>
                        <MachinesPage />
                    </RootStoreProvider>
                )
            );
            await settle();

            expect(container.querySelectorAll('input[role="switch"]')).toHaveLength(1);
            expect(text(container)).not.toContain('Keep this Mac awake');
            expect(named(container, 'button', 'Sleep mode')).toBeNull();
            await press(buttonNamed(container, 'Studio Mac actions'));
            await press(document.body.querySelector<HTMLElement>('[role="menuitem"][data-key="settings"]'));
            await settle();
            const mode = named<HTMLElement>(document.body, 'button', 'Sleep mode')!;
            expect(mode.textContent).toBe('Keep awake while agents work');

            await press(mode);
            await press(
                [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
                    item => item.textContent === 'Always keep awake'
                )!
            );
            await settle();
            expect(daemon.transport.setSleepMode).toHaveBeenCalledWith('always');
            expect(mode.textContent).toBe('Always keep awake');
        } finally {
            rootStore.dispose();
        }
    });

    it('shows and copies a code when a request reaches the enrolled machine', async () => {
        await draw(
            [CLOUD_IN],
            [MINE],
            [{ backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false }]
        );
        const expiresAt = Date.now() + 60_000;
        const requests: BackendClientTrustRequest[] = [];
        daemon.transport.getPowerSettings = vi.fn(async () => ({ sleepMode: 'while-working' as SleepMode }));
        daemon.transport.listPhysicalClientTrustRequests = vi.fn(async () => ({ requests, available: true }));
        const issue = vi.fn(async () => {
            requests[0] = { ...requests[0]!, codeRevision: 'issued-here' };
            return { code: 'ABCD-EFGH', expiresAt, codeRevision: 'issued-here' };
        });
        daemon.transport.showPhysicalClientTrustCode = issue;
        const writeText = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });

        vi.useFakeTimers();
        const rootStore = new RootStore(daemon.transport);
        const showSettings = () =>
            act(async () =>
                root.render(
                    <RootStoreProvider value={rootStore}>
                        <MachinesPage />
                    </RootStoreProvider>
                )
            );
        try {
            await showSettings();
            expect(buttonNamed(container, m.web_show_confirmation_code())).toBeUndefined();
            expect(buttonNamed(container, m.common_copy())).toBeUndefined();
            expect(issue).not.toHaveBeenCalled();

            requests.push({ id: 'request', clientId: 'client', name: 'Requesting device', expiresAt });
            await act(async () => vi.advanceTimersByTimeAsync(10_000));
            expect(text(container)).toContain('ABCD-EFGH');

            await act(async () => vi.advanceTimersByTimeAsync(10_000));
            await act(async () => root.render(null));
            await showSettings();
            await press(buttonNamed(container, m.common_copy()));
            expect(issue).toHaveBeenCalledExactlyOnceWith('backend_cloud', 'request', true);
            expect(writeText).toHaveBeenCalledExactlyOnceWith('ABCD-EFGH');

            requests[0] = { ...requests[0]!, codeRevision: 'replaced-elsewhere' };
            await act(async () => vi.advanceTimersByTimeAsync(10_000));
            expect(text(container)).not.toContain('ABCD-EFGH');
            expect(buttonNamed(container, m.common_copy())).toBeUndefined();
            expect(issue).toHaveBeenCalledTimes(1);
        } finally {
            vi.unstubAllGlobals();
            vi.useRealTimers();
            rootStore.dispose();
        }
    });

    it('automatically issues a code from a trusted account for another client', async () => {
        const expiresAt = Date.now() + 60_000;
        const requests: BackendClientTrustRequest[] = [
            { id: 'self-request', clientId: 'desktop:current', name: 'This device', expiresAt },
            {
                id: 'previous-request',
                clientId: 'browser:previous',
                name: 'Previous device',
                expiresAt,
                codeRevision: 'issued-elsewhere',
            },
            { id: 'other-request', clientId: 'browser:other', name: 'Other device', expiresAt },
        ];
        await draw(
            [CLOUD_IN],
            [MINE],
            [{ backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false }],
            {
                'GET /v1/client-trust': () => ok({ id: 'desktop:current', trusted: true, requests, clients: [] }),
                'POST /v1/client-trust/code': ok({ code: 'ABCD-EFGH', expiresAt }),
            }
        );
        daemon.transport.getPowerSettings = vi.fn(async () => ({ sleepMode: 'while-working' as SleepMode }));
        const listPhysical = vi.fn(async () => ({ requests: [] }));
        daemon.transport.listPhysicalClientTrustRequests = listPhysical;
        const rootStore = new RootStore(daemon.transport);
        try {
            await act(async () =>
                root.render(
                    <RootStoreProvider value={rootStore}>
                        <MachinesPage />
                    </RootStoreProvider>
                )
            );
            expect(bridge.request).toHaveBeenCalledWith({
                connectionId: 'cloud',
                method: 'POST',
                path: '/v1/client-trust/code',
                body: { requestId: 'other-request', ifUnissued: true },
            });
            expect(text(container)).toContain('ABCD-EFGH');
            expect(listPhysical).not.toHaveBeenCalled();
        } finally {
            rootStore.dispose();
        }
    });

    it('lets an older backend issue a code explicitly once a request arrives', async () => {
        const expiresAt = Date.now() + 60_000;
        const requests: BackendClientTrustRequest[] = [
            { id: 'other-request', clientId: 'browser:other', name: 'Other device', expiresAt },
        ];
        await draw(
            [CLOUD_IN],
            [MINE],
            [{ backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false }],
            {
                'GET /v1/client-trust': () => ok({ id: 'desktop:current', trusted: true, requests, clients: [] }),
                'POST /v1/client-trust/code': req =>
                    'ifUnissued' in (req.body as object)
                        ? { ok: false, status: 400, error: 'invalid', message: 'Unrecognized field' }
                        : ok({ code: 'ABCD-EFGH', expiresAt }),
            }
        );
        daemon.transport.getPowerSettings = vi.fn(async () => ({ sleepMode: 'while-working' as SleepMode }));
        vi.useFakeTimers();
        const rootStore = new RootStore(daemon.transport);
        try {
            await act(async () =>
                root.render(
                    <RootStoreProvider value={rootStore}>
                        <MachinesPage />
                    </RootStoreProvider>
                )
            );
            await act(async () => vi.advanceTimersByTimeAsync(0));
            expect(text(container)).not.toContain('ABCD-EFGH');
            await press(buttonNamed(container, m.desktop_connections_new_code()));
            expect(text(container)).toContain('ABCD-EFGH');
        } finally {
            vi.useRealTimers();
            rootStore.dispose();
        }
    });

    it('opens Active sessions when a number-matching request arrives', async () => {
        const expiresAt = Date.now() + 60_000;
        const numberMatch: BackendClientTrustRequest = {
            id: 'number-request',
            clientId: 'browser:requesting',
            name: 'Requesting device',
            expiresAt,
            numberMatch: {},
        };
        const requests: BackendClientTrustRequest[] = [];
        const issueCode = vi.fn(() => ok({ code: 'ABCD-EFGH', expiresAt }));
        await draw(
            [CLOUD_IN],
            [MINE],
            [{ backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false }],
            {
                'GET /v1/client-trust': () => ok({ id: 'desktop:current', trusted: true, requests, clients: [] }),
                'POST /v1/client-trust/code': issueCode,
            }
        );
        daemon.transport.getPowerSettings = vi.fn(async () => ({ sleepMode: 'while-working' as SleepMode }));
        vi.useFakeTimers();
        const rootStore = new RootStore(daemon.transport);
        try {
            await act(async () =>
                root.render(
                    <RootStoreProvider value={rootStore}>
                        <MachinesPage />
                    </RootStoreProvider>
                )
            );

            requests.push(numberMatch);
            await act(async () => vi.advanceTimersByTimeAsync(10_000));
            await press(buttonNamed(container, m.web_review_sign_in()));

            expect([rootStore.ui.settingsPage, rootStore.ui.settingsAccountSection]).toEqual(['account', 'sessions']);
            expect(issueCode).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
            rootStore.dispose();
        }
    });

    it('shows the SSH connection and closes the confirmation while server installation runs', async () => {
        const { openConfirmModal } =
            await vi.importActual<typeof import('@clowdy/components/modals')>('@clowdy/components/modals');
        confirm.mockImplementationOnce(openConfirmModal);
        const installing = Promise.withResolvers<void>();
        const ssh = mockBridge({
            environments: [BUILD],
            statuses: { [BUILD.id]: { state: 'failed', failure: 'no-daemon', message: 'Missing daemon' } },
        });
        ssh.install.mockReturnValueOnce(installing.promise);
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;
        await draw([CLOUD_IN], [MINE]);

        const sshRow = container.querySelector('[role="listitem"] [aria-label="Build server"]')!;
        expect(text(sshRow)).toContain(
            m.desktop_connections_connected_with_ssh_v0({ v0: 'deploy@build.example.com:22' })
        );
        const connected = [...sshRow.querySelectorAll('[data-shape]')].find(node => text(node) === 'Connected');
        expect(connected?.getAttribute('data-tone')).toBe('success');
        expect(text(sshRow)).toContain('Install Clowdy server to run Spaces and agents on this device');
        expect(text(sshRow)).not.toContain('Server unavailable');
        expect(text(sshRow)).not.toContain('Clowdy could not reach the server');

        await press(buttonNamed(sshRow, 'Install server'));
        expect(ssh.install).not.toHaveBeenCalled();
        const dialog = document.querySelector('[role="alertdialog"]')!;
        expect(text(dialog)).toContain('Install Clowdy server on Build server?');
        await press(buttonNamed(dialog, 'Install server'));
        await settle();
        expect(document.querySelector('[role="alertdialog"]')).toBeNull();
        expect(ssh.install).toHaveBeenCalledExactlyOnceWith(BUILD.id);
        expect(toasts.progress).toHaveBeenCalledWith(expect.objectContaining({ initialValue: null }));
        expect(text(sshRow)).toContain(m.desktop_installing());
        expect(progressClose).not.toHaveBeenCalled();

        installing.resolve();
        await settle();
        expect(progressClose).toHaveBeenCalledOnce();
        expect(toasts.success).toHaveBeenCalledWith({ message: 'Server installed' });

        await press(buttonNamed(sshRow, 'Build server actions'));
        await settle();
        expect(text(document.body)).toContain('Reconnect');
        expect(text(document.body)).not.toContain('Try again');
    });

    it('shows one error row with Reconnect for SSH connection failures', async () => {
        const ssh = mockBridge({
            environments: [BUILD],
            statuses: { [BUILD.id]: { state: 'failed', failure: 'auth', message: 'Permission denied (publickey)' } },
        });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;
        await draw([CLOUD_IN], [MINE]);

        const sshRow = container.querySelector('[role="listitem"] [aria-label="Build server"]')!;
        expect(text(sshRow)).toContain(m.desktop_connections_ssh_address_v0({ v0: 'deploy@build.example.com:22' }));
        expect(text(sshRow)).toContain('Key refused');
        expect(sshRow.querySelectorAll('[role="alert"]')).toHaveLength(1);
        expect(sshRow.querySelector('[role="alert"]')?.textContent).toBe('Permission denied (publickey)');
        await press(buttonNamed(sshRow, 'Reconnect'));
        expect(ssh.connect).toHaveBeenCalledWith(BUILD.id);
    });

    describe('what an SSH connection asks and tells', () => {
        const FINGERPRINT = 'SHA256:nThbg6kXUpJWGl7E1IGOCspRomTxdCARLviKw6E5SY8';

        async function drawSsh(status: RemoteStatus) {
            const ssh = mockBridge({ environments: [BUILD], statuses: { [BUILD.id]: status } });
            const startedRemote = remoteEnvironments.start(ssh);
            stopRemote = startedRemote.stop;
            await startedRemote.loaded;
            await draw([CLOUD_IN], [MINE]);

            return { ssh, row: container.querySelector('[role="listitem"] [aria-label="Build server"]')! };
        }

        it('asks to compare the host key before the first connection, and trusts exactly what it showed', async () => {
            const { ssh, row } = await drawSsh({
                state: 'needs-trust',
                keyType: 'ssh-ed25519',
                fingerprint: FINGERPRINT,
            });

            expect(text(row)).toContain('Needs trust');
            expect(text(row)).toContain('build.example.com');
            expect(text(row)).toContain('ssh-ed25519');
            expect(row.querySelector('[aria-label="Fingerprint"]')?.textContent).toContain(FINGERPRINT);

            await press(buttonNamed(row, 'Trust and connect'));
            expect(ssh.trust).toHaveBeenCalledExactlyOnceWith(BUILD.id, FINGERPRINT);
        });

        it('cancels a host-key prompt by disconnecting, without trusting the key', async () => {
            const { ssh, row } = await drawSsh({
                state: 'needs-trust',
                keyType: 'ssh-ed25519',
                fingerprint: FINGERPRINT,
            });

            await press(buttonNamed(row, 'Cancel'));
            expect(ssh.disconnect).toHaveBeenCalledExactlyOnceWith(BUILD.id);
            expect(ssh.trust).not.toHaveBeenCalled();
        });

        it('shows how long a lost connection has been down and the reason the main process gave', async () => {
            const { row } = await drawSsh({
                state: 'reconnecting',
                since: Date.now() - 134_000,
                reason: 'The tunnel dropped, and the run in progress was interrupted',
            });

            expect(text(row)).toMatch(/Reconnecting for 2m 1\ds/);
            expect(text(row)).toContain('the run in progress was interrupted');
        });
    });

    it('keeps the version mismatch warning when SSH reaches an incompatible server', async () => {
        const ssh = mockBridge({
            environments: [BUILD],
            statuses: { [BUILD.id]: { state: 'failed', failure: 'protocol-mismatch', message: 'Incompatible server' } },
        });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;
        await draw([CLOUD_IN], [MINE]);

        const sshRow = container.querySelector('[role="listitem"] [aria-label="Build server"]')!;
        expect(text(sshRow)).toContain('Version mismatch');
        expect(text(sshRow)).not.toContain('Connected');
    });

    it('does not re-run checkInstall or duplicate errors when SSH server install fails', async () => {
        const ssh = mockBridge({
            environments: [BUILD],
            statuses: { [BUILD.id]: { state: 'failed', failure: 'no-daemon', message: 'Missing daemon' } },
        });
        ssh.install.mockRejectedValueOnce(
            new Error('Automatic server installation is unavailable in this development build')
        );
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;
        await draw([CLOUD_IN], [MINE]);

        const sshRow = container.querySelector('[role="listitem"] [aria-label="Build server"]')!;
        expect(ssh.checkInstall).toHaveBeenCalledTimes(1);

        await press(buttonNamed(sshRow, 'Install server'));
        const modal = confirm.mock.calls[0]?.[0] as OpenConfirmModalOptions;

        ssh.send({
            environments: [BUILD],
            statuses: { [BUILD.id]: { state: 'failed', failure: 'no-daemon', message: 'Missing daemon' } },
            installingId: BUILD.id,
        });
        await settle();
        ssh.send({
            environments: [BUILD],
            statuses: { [BUILD.id]: { state: 'failed', failure: 'no-daemon', message: 'Missing daemon' } },
        });
        await settle();

        await act(async () => modal.onConfirm?.());
        expect(toasts.error).toHaveBeenCalledExactlyOnceWith({
            message: 'Automatic server installation is unavailable in this development build',
        });
        expect(ssh.checkInstall).toHaveBeenCalledTimes(1);
        expect(sshRow.querySelectorAll('[role="alert"]')).toHaveLength(0);
    });

    it('reuses cached checkInstall across remounts until Check again or Reconnect is clicked', async () => {
        const ssh = mockBridge({
            environments: [BUILD],
            statuses: { [BUILD.id]: { state: 'failed', failure: 'no-daemon', message: 'Missing daemon' } },
        });
        ssh.checkInstall.mockRejectedValueOnce(new Error('Check failed'));
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;
        await draw([CLOUD_IN], [MINE]);
        expect(ssh.checkInstall).toHaveBeenCalledTimes(1);
        expect(text(container.querySelector('[role="listitem"] [aria-label="Build server"]'))).toContain(
            'Check failed'
        );

        act(() => {
            root.unmount();
            root = createRoot(container);
            root.render(<MachinesPage />);
        });
        await settle();
        expect(ssh.checkInstall).toHaveBeenCalledTimes(1);

        let sshRow = container.querySelector('[role="listitem"] [aria-label="Build server"]')!;
        await press(buttonNamed(sshRow, 'Check again'));
        await settle();
        expect(ssh.checkInstall).toHaveBeenCalledTimes(2);
        expect(buttonNamed(sshRow, 'Install server')).toBeDefined();

        act(() => {
            root.unmount();
            root = createRoot(container);
            root.render(<MachinesPage />);
        });
        await settle();
        expect(ssh.checkInstall).toHaveBeenCalledTimes(2);
        sshRow = container.querySelector('[role="listitem"] [aria-label="Build server"]')!;
        expect(buttonNamed(sshRow, 'Install server')).toBeDefined();

        await press(buttonNamed(sshRow, 'Build server actions'));
        await settle();
        const reconnectItem = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find(node =>
            node.textContent?.includes('Reconnect')
        );
        await press(reconnectItem);
        await settle();
        expect(ssh.connect).toHaveBeenCalledWith(BUILD.id);
        expect(ssh.checkInstall).toHaveBeenCalledTimes(3);
    });

    it('auto-checks for server updates when connected, surfaces Update server, and offers Uninstall checkbox inside Remove', async () => {
        const ssh = mockBridge({
            environments: [BUILD],
            statuses: { [BUILD.id]: { state: 'connected', serverVersion: '1.0.0', protocol: 1 } },
        });
        ssh.checkUpdate.mockResolvedValue({ version: 42, available: true });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;
        await draw([CLOUD_IN], [MINE]);

        const sshRow = container.querySelector('[role="listitem"] [aria-label="Build server"]')!;
        expect(ssh.checkUpdate).toHaveBeenCalledTimes(1);
        expect(text(sshRow)).toContain('A new server version is available');

        let finishUpdate!: () => void;
        ssh.update.mockImplementationOnce(
            () =>
                new Promise<void>(resolve => {
                    finishUpdate = resolve;
                })
        );
        await press(buttonNamed(sshRow, 'Update server'));
        expect(text(sshRow)).toContain(m.desktop_updating());
        expect(buttonNamed(sshRow, m.desktop_updating())).toBeUndefined();
        ssh.send({
            environments: [BUILD],
            statuses: { [BUILD.id]: { state: 'reconnecting', since: 1000, reason: 'Daemon restarted' } },
            updatingId: BUILD.id,
        });
        await settle();
        expect(text(sshRow)).toContain(m.desktop_updating());
        expect(text(sshRow)).not.toContain('Online');
        expect(text(sshRow)).not.toContain('A new server version is available');
        expect(buttonNamed(sshRow, m.desktop_updating())).toBeUndefined();

        // An update blocks Edit and the Uninstall option until it finishes.
        await press(buttonNamed(sshRow, 'Build server actions'));
        await settle();
        const updatingMenu = Array.from(document.body.querySelectorAll('[role="menuitem"]'));
        const editItem = updatingMenu.find(node =>
            node.textContent?.includes(m.desktop_connections_edit_ssh_connection())
        );
        const removeDuringUpdate = updatingMenu.find(node => node.textContent?.includes(m.common_remove()));
        expect(editItem?.getAttribute('aria-disabled')).toBe('true');
        expect(editItem?.getAttribute('title')).toBe(m.desktop_updating());
        expect(editItem?.textContent).toBe(m.desktop_connections_edit_ssh_connection());
        expect(removeDuringUpdate?.getAttribute('aria-disabled')).not.toBe('true');
        await press(removeDuringUpdate);
        await settle();
        const updatingRemoveDialog = document.body.querySelector('[role="alertdialog"]')!;
        expect(updatingRemoveDialog.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
        await press(buttonNamed(updatingRemoveDialog, 'Cancel'));
        await settle();

        finishUpdate();
        ssh.send({
            environments: [BUILD],
            statuses: { [BUILD.id]: { state: 'connected', serverVersion: '1.0.0', protocol: 1 } },
            updateResult: { id: BUILD.id, message: 'Server updated', failed: false },
        });
        await settle();
        expect(ssh.update).toHaveBeenCalledExactlyOnceWith(BUILD.id);
        expect(toasts.progress).toHaveBeenCalledWith(
            expect.objectContaining({ title: 'Updating server…', initialValue: null })
        );
        expect(progressClose).toHaveBeenCalled();
        // Dispatch completion does not prove the host installation succeeded
        expect(toasts.success).not.toHaveBeenCalled();
        expect(text(sshRow)).not.toContain('Server updated');

        await press(buttonNamed(sshRow, 'Build server actions'));
        await settle();
        const menuItems = Array.from(document.body.querySelectorAll('[role="menuitem"]'));
        expect(
            menuItems.find(node => node.getAttribute('data-key') === 'edit')?.getAttribute('aria-disabled')
        ).toBeNull();
        expect(menuItems.some(node => node.textContent?.includes('Uninstall'))).toBe(false);
        const checkItem = menuItems.find(node => node.textContent?.includes('Check for server updates'));
        ssh.checkUpdate.mockResolvedValueOnce({ version: 42, available: false });
        await press(checkItem);
        await settle();
        expect(toasts.progress).toHaveBeenCalledWith(
            expect.objectContaining({ title: 'Check for server updates', initialValue: null })
        );
        expect(toasts.success).toHaveBeenCalledWith({ message: 'Server 42 is up to date' });
        expect(text(sshRow)).not.toContain('Server 42 is up to date');

        await press(buttonNamed(sshRow, 'Build server actions'));
        await settle();
        const removeItem = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find(node =>
            node.textContent?.includes('Remove')
        );
        await press(removeItem);
        await settle();

        const dialog = document.body.querySelector('[role="alertdialog"]')!;
        expect(text(dialog)).toContain('Remove Build server?');
        const uninstallCheckbox = dialog.querySelector('input[type="checkbox"]') as HTMLInputElement;
        expect(uninstallCheckbox.checked).toBe(false);
        expect(dialog.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);

        await act(async () => {
            uninstallCheckbox.click();
        });
        expect(uninstallCheckbox.checked).toBe(true);
        const checkboxes = dialog.querySelectorAll('input[type="checkbox"]');
        expect(checkboxes).toHaveLength(2);
        const purgeCheckbox = checkboxes[1] as HTMLInputElement;
        expect(purgeCheckbox.checked).toBe(false);
        await act(async () => {
            purgeCheckbox.click();
        });
        expect(purgeCheckbox.checked).toBe(true);

        await press(buttonNamed(dialog, 'Remove device'));
        await settle();
        expect(ssh.uninstall).toHaveBeenCalledExactlyOnceWith(BUILD.id, true);
        expect(ssh.remove).toHaveBeenCalledExactlyOnceWith(BUILD.id);
    });

    it.each(['cloud-only', 'connected-ssh', 'reconnecting-ssh'] as const)(
        'uses the available authorized host updater route: %s',
        async route => {
            const path = `/v1/machines/${OTHER.id}/daemon${ROUTES.serverUpdate}`;
            const status = { supported: true as const, installedVersion: 41, availableVersion: 42, operation: null };
            const operation = { id: 'operation-42', version: 42, status: 'running' as const, startedAt: 1 };
            const check = vi.fn(async () => status);
            const apply = vi.fn(async () => operation);
            if (route !== 'cloud-only') {
                const environment = { ...BUILD, remoteMachineIds: { [CLOUD_IN.backendId!]: OTHER.id } };
                const ssh = mockBridge({
                    environments: [environment],
                    statuses: {
                        [BUILD.id]:
                            route === 'connected-ssh'
                                ? { state: 'connected', serverVersion: '41', protocol: 2 }
                                : { state: 'reconnecting', since: 1, reason: 'Restarting' },
                    },
                });
                ssh.checkServerUpdate = check;
                ssh.applyServerUpdate = apply;
                const startedRemote = remoteEnvironments.start(ssh);
                stopRemote = startedRemote.stop;
                await startedRemote.loaded;
            }
            await draw([CLOUD_IN], [{ ...OTHER, workspace: { access: 'owner' } }], [], {
                [`GET ${path}`]: ok(status),
                [`POST ${path}`]: ok(operation),
            });
            expect(check).not.toHaveBeenCalled();
            expect(bridge.request).not.toHaveBeenCalledWith(expect.objectContaining({ path }));
            await press(buttonNamed(container, `${OTHER.name} actions`));
            await settle();
            const items = document.body.querySelectorAll<HTMLElement>('[role="menuitem"][data-key="server-update"]');
            expect(items).toHaveLength(1);
            await press(items[0]);
            await settle();
            if (route === 'connected-ssh') {
                expect(check).toHaveBeenCalledWith(BUILD.id, undefined);
                expect(apply).toHaveBeenCalledExactlyOnceWith(BUILD.id, 42);
                expect(bridge.request).not.toHaveBeenCalledWith(expect.objectContaining({ path }));
            } else {
                expect(check).not.toHaveBeenCalled();
                expect(apply).not.toHaveBeenCalled();
                expect(bridge.request).toHaveBeenCalledWith({ connectionId: CLOUD_IN.id, method: 'GET', path });
                expect(bridge.request).toHaveBeenCalledWith({
                    connectionId: CLOUD_IN.id,
                    method: 'POST',
                    path,
                    body: { version: 42 },
                });
            }
        }
    );

    it('loads and saves automatic updates in the menu for the selected Cloud device', async () => {
        const path = `/v1/machines/${OTHER.id}/daemon${ROUTES.serverAutoUpdate}`;
        await draw([CLOUD_IN], [{ ...OTHER, workspace: { access: 'owner' } }], [], {
            [`GET ${path}`]: ok({ enabled: true }),
            [`POST ${path}`]: request => ok(request.body),
        });

        expect(bridge.request).not.toHaveBeenCalledWith(expect.objectContaining({ path }));

        await press(buttonNamed(container, `${OTHER.name} actions`));
        await settle();

        const item = () =>
            document.body.querySelector<HTMLElement>('[role="menuitemcheckbox"][data-key="auto-update"]')!;
        expect(item()).not.toBeNull();
        expect(item().getAttribute('aria-checked')).toBe('true');

        await press(item());
        await settle();
        expect(item().getAttribute('aria-checked')).toBe('false');
        expect(bridge.request).toHaveBeenCalledWith({
            connectionId: CLOUD_IN.id,
            method: 'POST',
            path,
            body: { enabled: false },
        });
    });

    it('maps Cloud 404 automatic update responses to unavailable in the menu', async () => {
        const path = `/v1/machines/${OTHER.id}/daemon${ROUTES.serverAutoUpdate}`;
        await draw([CLOUD_IN], [{ ...OTHER, workspace: { access: 'owner' } }], [], {
            [`GET ${path}`]: { ok: false, status: 404, error: 'not_found' },
        });

        await press(buttonNamed(container, `${OTHER.name} actions`));
        await settle();

        const unavailable = document.body.querySelector<HTMLElement>('[role="menuitem"][data-key="auto-update"]')!;
        expect(unavailable.getAttribute('aria-disabled')).toBe('true');
        expect(unavailable.getAttribute('title')).toBe(m.desktop_connections_automatic_updates_unavailable());
        expect(unavailable.querySelector('[data-switch-indicator]')).not.toBeNull();
    });

    it('shows a disabled switch while loading and a pending switch while saving automatic updates', async () => {
        let resolveRead!: (value: { enabled: boolean }) => void;
        let resolveSave!: (value: { enabled: boolean }) => void;
        const ssh = mockBridge({
            environments: [BUILD],
            statuses: { [BUILD.id]: { state: 'connected', serverVersion: '42', protocol: 2 } },
        });
        ssh.serverAutoUpdate
            .mockImplementationOnce(
                () =>
                    new Promise(resolve => {
                        resolveRead = resolve;
                    })
            )
            .mockImplementationOnce(
                () =>
                    new Promise(resolve => {
                        resolveSave = resolve;
                    })
            );
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;
        await draw([CLOUD_OUT], [MINE]);

        await press(buttonNamed(container, `${BUILD.name} actions`));
        const loading = document.body.querySelector<HTMLElement>('[role="menuitem"][data-key="auto-update"]')!;
        expect(loading.getAttribute('aria-disabled')).toBe('true');
        expect(loading.querySelector('[data-switch-indicator]')).not.toBeNull();
        expect(loading.querySelector('[role="status"]')).toBeNull();

        resolveRead({ enabled: false });
        await settle();

        const item = () =>
            document.body.querySelector<HTMLElement>('[role="menuitemcheckbox"][data-key="auto-update"]')!;
        await press(item());
        expect(item().querySelector('[data-switch-indicator][data-pending="true"]')).not.toBeNull();

        await press(item());
        expect(ssh.serverAutoUpdate).toHaveBeenCalledTimes(2);

        resolveSave({ enabled: true });
        await settle();
        expect(item().getAttribute('aria-checked')).toBe('true');
        expect(item().querySelector('[data-switch-indicator][data-pending="true"]')).toBeNull();
    });

    it('loads and saves automatic updates in the menu over SSH without a Cloud enrollment', async () => {
        const ssh = mockBridge({
            environments: [BUILD],
            statuses: { [BUILD.id]: { state: 'connected', serverVersion: '42', protocol: 2 } },
        });
        ssh.serverAutoUpdate
            .mockResolvedValueOnce({ enabled: false })
            .mockRejectedValueOnce(new Error('Connection closed after saving'))
            .mockResolvedValueOnce({ enabled: true });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;
        await draw([CLOUD_OUT], [MINE]);

        expect(ssh.serverAutoUpdate).not.toHaveBeenCalled();

        await press(buttonNamed(container, `${BUILD.name} actions`));
        await settle();

        const item = () =>
            document.body.querySelector<HTMLElement>('[role="menuitemcheckbox"][data-key="auto-update"]')!;
        expect(item()).not.toBeNull();
        expect(item().getAttribute('aria-checked')).toBe('false');

        await press(item());
        await settle();
        expect(item().getAttribute('aria-checked')).toBe('true');
        expect(ssh.serverAutoUpdate.mock.calls).toEqual([
            [BUILD.id, undefined],
            [BUILD.id, true],
            [BUILD.id, undefined],
        ]);
    });

    it('shows unavailable or retries on error when automatic updates cannot load in the menu', async () => {
        const ssh = mockBridge({
            environments: [BUILD],
            statuses: { [BUILD.id]: { state: 'connected', serverVersion: '42', protocol: 2 } },
        });
        const unsupported = 'This server does not support managed updates';
        ssh.checkServerUpdate = vi.fn(async () => ({ supported: false as const, reason: unsupported }));
        ssh.applyServerUpdate = vi.fn();
        ssh.serverAutoUpdate.mockRejectedValueOnce(new Error('Daemon offline')).mockResolvedValueOnce(null);
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;
        await draw([CLOUD_OUT], [MINE]);

        await press(buttonNamed(container, `${BUILD.name} actions`));
        await settle();

        const check = document.body.querySelector('[role="menuitem"][data-key="server-update"]')!;
        expect(check.textContent).toBe(m.desktop_connections_check_for_server_updates());
        expect(check.getAttribute('title')).toBe(unsupported);
        expect(check.hasAttribute('data-disabled')).toBe(true);

        const errored = document.body.querySelector<HTMLElement>('[role="menuitem"][data-key="auto-update"]')!;
        expect(errored.textContent).toBe(m.desktop_connections_automatic_updates());
        expect(errored.getAttribute('title')).toBe('Daemon offline');

        await press(errored);
        await settle();

        const unavailable = document.body.querySelector<HTMLElement>('[role="menuitem"][data-key="auto-update"]')!;
        expect(unavailable.getAttribute('aria-disabled')).toBe('true');
        expect(unavailable.hasAttribute('data-disabled')).toBe(true);
        expect(unavailable.textContent).toBe(m.desktop_connections_automatic_updates());
        expect(unavailable.getAttribute('title')).toBe(m.desktop_connections_automatic_updates_unavailable());
    });

    it('uses an authorized Cloud registration for auto-updates when a merged device has no SSH tunnel', async () => {
        const paired = { ...OTHER, id: 'machine_alternate', workspace: { access: 'owner' as const } };
        const primary = { ...OTHER, online: false, workspace: { access: 'none' as const } };
        const environment = {
            ...BUILD,
            remoteMachineIds: { [CLOUD_IN.backendId!]: primary.id, [TEAM_BACKEND.backendId!]: paired.id },
        };
        const ssh = mockBridge({ environments: [environment], statuses: {} });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;
        const path = `/v1/machines/${paired.id}/daemon${ROUTES.serverAutoUpdate}`;
        await draw([CLOUD_IN, TEAM_BACKEND], [primary, paired], [], {
            'GET /v1/machines': request => ok([request.connectionId === CLOUD_IN.id ? primary : paired]),
            [`GET ${path}`]: ok({ enabled: true }),
        });

        await press(buttonNamed(container, `${primary.name} actions`));
        await settle();
        expect(bridge.request).toHaveBeenCalledWith({ connectionId: TEAM_BACKEND.id, method: 'GET', path });
        expect(ssh.serverAutoUpdate).not.toHaveBeenCalled();
    });

    it('renames an SSH-only device without editing its connection', async () => {
        const ssh = mockBridge({ environments: [BUILD], statuses: {} });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;
        await draw([CLOUD_IN], [MINE]);

        const row = container.querySelector<HTMLElement>('[role="listitem"] [aria-label="Build server"]')!;
        expect(text(row)).toContain(m.desktop_connections_ssh_address_v0({ v0: 'deploy@build.example.com:22' }));
        await press(buttonNamed(row, m.common_rename()));
        await settle();
        const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
        type(dialog.querySelector<HTMLInputElement>('input[type="text"]')!, 'Compiler');
        await press(buttonNamed(dialog, m.common_save()));
        await settle();
        expect(ssh.save).toHaveBeenCalledExactlyOnceWith({ ...BUILD, name: 'Compiler' });
        expect(ssh.connect).not.toHaveBeenCalled();

        // The SSH actions menu opens the device settings form.
        await press(buttonNamed(row, 'Build server actions'));
        await settle();
        await press(document.body.querySelector<HTMLElement>('[role="menuitem"][data-key="settings"]'));
        await settle();
        const menuDialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
        type(menuDialog.querySelector<HTMLInputElement>('input[type="text"]')!, 'Compiler Menu');
        await press(buttonNamed(menuDialog, m.common_save()));
        await settle();
        expect(ssh.save).toHaveBeenLastCalledWith({ ...BUILD, name: 'Compiler Menu' });
    });

    it('merges SSH and Paired rows via remoteMachineIds, hides Scoped sharing, renames both, and removes all paired registrations', async () => {
        const sshEnv = {
            ...BUILD,
            id: 'env_merged',
            name: 'Docker 2',
            remoteMachineIds: { [CLOUD_IN.backendId!]: OTHER.id },
        };
        const pairedRemote = {
            ...OTHER,
            name: 'Docker in Cloud',
            platform: 'linux' as const,
            online: true,
            workspace: { access: 'owner' as const },
        };
        const ssh = mockBridge({
            environments: [sshEnv],
            statuses: { [sshEnv.id]: { state: 'idle' } },
        });
        const readState = ssh.state;
        ssh.state = vi.fn(async () => parseRemoteState(await readState())!);
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;

        await draw(
            [CLOUD_IN],
            [MINE, pairedRemote],
            [
                { backendId: 'backend_other', url: 'u', machineId: 'machine_me', pinnedCa: false },
                { backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false },
            ],
            {
                'PATCH /v1/machines/machine_other': req => {
                    const name = String((req.body as { name?: unknown }).name ?? '');
                    pairedRemote.name = name;
                    return ok({ ...pairedRemote, name });
                },
                'GET /v1/machines': () => ok([MINE, { ...pairedRemote }]),
            }
        );

        const section = [...container.querySelectorAll('section')].find(
            el => el.querySelector('h2')?.textContent === 'Remote devices'
        )!;
        const rows = section.querySelectorAll('[role="listitem"]');
        expect(rows).toHaveLength(1);
        expect(text(rows[0])).toContain(m.desktop_connections_cloud_and_ssh_v0({ v0: 'deploy@build.example.com:22' }));
        expect(text(rows[0])).toContain('Online');
        expect(text(container)).not.toContain('Scoped sharing');

        await press(buttonNamed(rows[0]!, m.common_rename()));
        await settle();
        const renameDialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
        const input = renameDialog.querySelector<HTMLInputElement>('input[type="text"]')!;
        expect(input.maxLength).toBe(60);
        type(input, 'Docker 2 Renamed');
        await press(renameDialog.querySelector<HTMLButtonElement>('button[type="submit"]'));
        await settle();

        expect(bridge.request).toHaveBeenCalledWith(
            expect.objectContaining({
                method: 'PATCH',
                path: `/v1/machines/${OTHER.id}`,
                body: { name: 'Docker 2 Renamed' },
            })
        );
        expect(ssh.save).toHaveBeenCalledWith(expect.objectContaining({ id: sshEnv.id, name: 'Docker 2 Renamed' }));

        await press(buttonNamed(section.querySelector('[role="listitem"]')!, 'Docker 2 Renamed actions'));
        await settle();
        expect(document.body.querySelector('[role="menuitem"][data-key="settings"]')).not.toBeNull();
        await press(document.body.querySelector<HTMLElement>('[role="menuitem"][data-key="remove"]'));
        await settle();
        const dialog = document.body.querySelector('[role="alertdialog"]')!;
        await press(buttonNamed(dialog, 'Remove device'));
        await settle();

        expect(bridge.request).toHaveBeenCalledWith(
            expect.objectContaining({ method: 'DELETE', path: `/v1/machines/${OTHER.id}` })
        );
        expect(ssh.remove).toHaveBeenCalledExactlyOnceWith(sshEnv.id);
    });

    it('shows confirmation CTA on merged SSH row when needsCode is true and surfaces unpair failure on uninstall', async () => {
        const sshEnv = {
            ...BUILD,
            id: 'env_needs_code',
            name: 'Docker 2',
            remoteMachineIds: { [CLOUD_IN.backendId!]: OTHER.id },
        };
        const needsCodeRemote = {
            ...OTHER,
            name: 'Docker 2',
            platform: 'linux' as const,
            online: true,
            controllerRequired: true,
            workspace: { access: 'none' as const },
        };
        const ssh = mockBridge({
            environments: [sshEnv],
            statuses: { [sshEnv.id]: { state: 'connected', serverVersion: '1', protocol: 1 } },
        });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;

        await draw(
            [CLOUD_IN],
            [MINE, needsCodeRemote],
            [
                { backendId: 'backend_other', url: 'u', machineId: 'machine_me', pinnedCa: false },
                { backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false },
            ],
            {
                'GET /v1/client-trust': ok({ id: 'desktop:current', trusted: true, requests: [], clients: [] }),
                'DELETE /v1/machines/machine_other': {
                    ok: false,
                    status: 503,
                    error: 'unavailable',
                    message: 'Cloud unavailable',
                },
            }
        );

        const row = container.querySelector<HTMLElement>('[role="listitem"] [aria-label="Docker 2"]')!;
        expect(row).not.toBeNull();
        expect(text(row)).toContain('SSH');
        expect(text(row)).not.toContain('Cloud');
        expect(buttonNamed(row, m.common_rename())).toBeUndefined();
        expect(buttonNamed(row, m.web_enter_confirmation_code())).toBeDefined();

        await press(buttonNamed(row, 'Docker 2 actions'));
        await settle();
        const menuTexts = Array.from(document.body.querySelectorAll('[role="menuitem"]')).map(el => el.textContent);
        expect(menuTexts.some(t => t?.includes(m.common_rename()))).toBe(false);

        await press(document.body.querySelector<HTMLElement>('[role="menuitem"][data-key="remove"]'));
        await settle();
        const dialog = document.body.querySelector('[role="alertdialog"]')!;
        const uninstallCheckbox = dialog.querySelector('input[type="checkbox"]') as HTMLInputElement;
        await act(async () => {
            uninstallCheckbox.click();
        });
        await press(buttonNamed(dialog, 'Remove device'));
        await settle();

        expect(ssh.uninstall).toHaveBeenCalledExactlyOnceWith(sshEnv.id, false);
        expect(ssh.remove).not.toHaveBeenCalled();
        expect(toasts.success).not.toHaveBeenCalled();
        expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('Cloud unavailable');
    });

    it('unpairs merged Cloud machines when deleting an SSH row while Cloud client-trust is locked', async () => {
        const sshEnv = {
            ...BUILD,
            id: 'env_locked',
            name: 'Docker Locked',
            remoteMachineIds: { [CLOUD_IN.backendId!]: OTHER.id },
        };
        const pairedRemote = {
            ...OTHER,
            name: 'Docker Locked',
            platform: 'linux' as const,
            online: true,
            controllerRequired: true,
            workspace: { access: 'none' as const },
        };
        const ssh = mockBridge({
            environments: [sshEnv],
            statuses: { [sshEnv.id]: { state: 'idle' } },
        });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;

        await draw(
            [CLOUD_IN],
            [MINE, pairedRemote],
            [
                { backendId: 'backend_other', url: 'u', machineId: 'machine_me', pinnedCa: false },
                { backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false },
            ],
            {
                'GET /v1/client-trust': ok({ id: 'desktop:current', trusted: false, requests: [], clients: [] }),
            }
        );

        const row = container.querySelector<HTMLElement>('[role="listitem"] [aria-label="Docker Locked"]')!;
        expect(text(row)).not.toContain('Cloud');
        await press(buttonNamed(row, 'Docker Locked actions'));
        await settle();
        await press(document.body.querySelector<HTMLElement>('[role="menuitem"][data-key="remove"]'));
        await settle();
        const dialog = document.body.querySelector('[role="alertdialog"]')!;
        await press(buttonNamed(dialog, 'Remove device'));
        await settle();

        expect(bridge.request).toHaveBeenCalledWith(
            expect.objectContaining({ method: 'DELETE', path: `/v1/machines/${OTHER.id}` })
        );
        expect(ssh.remove).toHaveBeenCalledExactlyOnceWith(sshEnv.id);
    });

    it('renders Linux distro icons for local, paired, and SSH machines with OsLinux and Server fallbacks', async () => {
        Object.assign(window, {
            desktop: {
                platform: 'linux',
                computerInfo: vi.fn(async () => ({
                    chip: 'AMD Ryzen 9',
                    memory: '64 GB',
                    osVersion: 'Fedora Linux 41',
                    distro: 'fedora',
                })),
            },
        });
        const localLinux = machine({
            id: 'machine_me',
            name: 'Workstation',
            platform: 'linux',
            arch: 'x64',
            capabilities: { version: '1.0.0', ops: ['machine.ping'], distro: 'fedora' },
        });
        const ubuntuBox = machine({
            id: 'machine_ubuntu',
            name: 'Ubuntu box',
            platform: 'linux',
            capabilities: { version: '1.0.0', ops: ['machine.ping'], distro: 'ubuntu' },
        });
        const unknownLinuxBox = machine({
            id: 'machine_generic',
            name: 'Generic Linux box',
            platform: 'linux',
            capabilities: { version: '1.0.0', ops: ['machine.ping'], distro: 'gentoo' },
        });
        const sshDebianOffline = { ...BUILD, id: 'env_debian', name: 'Debian offline', distro: 'debian' };
        const sshArchLive = { ...BUILD, id: 'env_arch', name: 'Arch live' };
        const sshGeneric = { ...BUILD, id: 'env_generic', name: 'Generic SSH', distro: 'linux' };
        const sshUnknown = { ...BUILD, id: 'env_unknown', name: 'New SSH' };
        const ssh = mockBridge({
            environments: [sshDebianOffline, sshArchLive, sshGeneric, sshUnknown],
            statuses: {
                [sshArchLive.id]: { state: 'connected', serverVersion: '1', protocol: 2, distro: 'arch' },
            },
        });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;

        await draw(
            [CLOUD_IN],
            [localLinux, ubuntuBox, unknownLinuxBox],
            [
                { backendId: 'backend_other', url: 'u', machineId: 'machine_me', pinnedCa: false },
                { backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false },
            ]
        );

        const iconSvg = (selector: string) => container.querySelector(`${selector} svg`);

        // Local Fedora machine renders OsFedora (#51a2da).
        expect(iconSvg('section[aria-label="Workstation"]')?.innerHTML).toContain('#51a2da');
        // Paired Ubuntu machine renders OsUbuntu (#e65e17).
        expect(iconSvg('[role="listitem"] [aria-label="Ubuntu box"]')?.innerHTML).toContain('#e65e17');
        // Paired unknown Linux distro falls back to OsLinux (viewBox 80 32 352 416).
        expect(iconSvg('[role="listitem"] [aria-label="Generic Linux box"]')?.getAttribute('viewBox')).toBe(
            '80 32 352 416'
        );
        // Offline SSH with persisted Debian distro renders OsDebian (#d70751).
        expect(iconSvg('[role="listitem"] [aria-label="Debian offline"]')?.innerHTML).toContain('#d70751');
        // Connected SSH with Arch distro in status renders OsArch (#1793D1).
        expect(iconSvg('[role="listitem"] [aria-label="Arch live"]')?.innerHTML).toContain('#1793D1');
        // SSH with generic linux distro falls back to OsLinux.
        expect(iconSvg('[role="listitem"] [aria-label="Generic SSH"]')?.getAttribute('viewBox')).toBe('80 32 352 416');
        // SSH before first connect (no distro) renders Server icon (14x14 viewBox 0 0 14 14).
        expect(iconSvg('[role="listitem"] [aria-label="New SSH"]')?.getAttribute('viewBox')).toBe('0 0 14 14');
    });

    it('lets you reorder Remote devices locally and keeps the order across rerenders', async () => {
        const docker1 = machine({ id: 'machine_docker_1', name: 'Docker 1', platform: 'linux' });
        const macbook = machine({ id: 'machine_macbook', name: 'Macbook Pro', platform: 'darwin' });
        const ssh = mockBridge({
            environments: [{ ...BUILD, id: 'env_docker_2', name: 'Docker 2' }],
            statuses: {},
        });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;

        await draw([CLOUD_IN], [docker1, macbook], [], {
            'GET /v1/client-trust': ok({ id: 'browser:current', trusted: true, requests: [], clients: [] }),
        });

        const rowNames = () =>
            [
                ...container.querySelectorAll<HTMLElement>(
                    '[role="list"] [role="listitem"] [aria-label]:not(button):not(input)'
                ),
            ].map(el => el.getAttribute('aria-label'));
        expect(rowNames()).toEqual(['Docker 1', 'Macbook Pro', 'Docker 2']);
        expect(container.querySelectorAll('[role="listitem"] [data-alignment="top"]').length).toBe(3);

        const sortable = sortables.get(m.desktop_connections_remote_machines());
        expect(sortable).toBeDefined();
        await act(async () => sortable!.onChange([sortable!.items[1], sortable!.items[2], sortable!.items[0]]));
        await settle();

        expect(rowNames()).toEqual(['Macbook Pro', 'Docker 2', 'Docker 1']);
        expect(deviceOrder.order).toEqual(['machine_macbook', 'ssh:env_docker_2', 'machine_docker_1']);
    });

    it('keeps trusted Cloud devices visible without a lock flicker when reopening MachinesPage', async () => {
        const docker1 = machine({ id: 'machine_docker_1', name: 'Docker 1', platform: 'linux' });
        let resolveTrust: ((value: ReturnType<typeof ok>) => void) | undefined;

        await draw(
            [CLOUD_IN],
            [MINE, docker1],
            [{ backendId: 'backend_other', url: 'u', machineId: 'machine_me', pinnedCa: false }],
            {
                'GET /v1/client-trust': ok({ id: 'desktop:current', trusted: true, requests: [], clients: [] }),
            }
        );
        daemon.transport.getPowerSettings = vi.fn(async () => ({ sleepMode: 'while-working' as const }));

        expect(container.querySelector('[role="listitem"] [aria-label="Docker 1"]')).not.toBeNull();

        const baseRequest = bridge.request.getMockImplementation()!;
        bridge.request.mockImplementation(req =>
            req.method === 'GET' && req.path === '/v1/client-trust'
                ? new Promise(resolve => {
                      resolveTrust = resolve;
                  })
                : baseRequest(req)
        );
        act(() => root.unmount());
        root = createRoot(container);
        act(() =>
            root.render(
                <RootStoreProvider value={new RootStore(daemon.transport, { backends: store() })}>
                    <MachinesPage />
                </RootStoreProvider>
            )
        );

        expect(container.querySelector('[role="listitem"] [aria-label="Docker 1"]')).not.toBeNull();
        resolveTrust?.(ok({ id: 'desktop:current', trusted: true, requests: [], clients: [] }));
        await settle();
    });

    it('keeps trusted Cloud devices visible when a later check of the access fails', async () => {
        const docker1 = machine({ id: 'machine_docker_1', name: 'Docker 1', platform: 'linux' });
        let trust = ok({ id: 'desktop:current', trusted: true, requests: [], clients: [] });
        await draw(
            [CLOUD_IN],
            [MINE, docker1],
            [{ backendId: 'backend_other', url: 'u', machineId: 'machine_me', pinnedCa: false }],
            { 'GET /v1/client-trust': () => trust }
        );
        trust = refused('rate_limited', 'Too many requests. Try again in a minute.', 429);
        act(() => root.unmount());
        root = createRoot(container);
        act(() => root.render(<MachinesPage />));
        await settle();

        expect(container.querySelector('[role="listitem"] [aria-label="Docker 1"]')).not.toBeNull();
        expect(text(container)).not.toContain(m.web_couldn_t_check_access_to_your_machines());
    });

    describe('while Cloud does not answer', () => {
        const AWAY = { ...CLOUD_IN, status: 'unreachable' as const, detail: 'No answer from the backend' };
        const MEMBERSHIPS = [
            { backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false },
        ];
        const row = (name: string) => container.querySelector(`[role="listitem"] [aria-label="${name}"]`);

        beforeEach(async () => {
            const startedRemote = remoteEnvironments.start(mockBridge({ environments: [], statuses: {} }));
            stopRemote = startedRemote.stop;
            await startedRemote.loaded;
        });

        it('keeps the known devices and the state of Remote access, with nothing to change on them', async () => {
            await draw([CLOUD_IN], [{ ...MINE, controllerRequired: true }, OTHER], MEMBERSHIPS);
            expect(row('Build box')).not.toBeNull();

            await act(async () => bridge.send([AWAY]));
            await settle();

            expect(text(row('Build box'))).toContain("Can't reach Clowdy Cloud");
            expect(text(row('Build box'))).not.toContain('Offline');
            expect(buttonNamed(container, 'Build box actions')).toBeUndefined();
            expect(row('Build box')?.querySelector<HTMLInputElement>('input[role="switch"]')?.disabled).toBe(true);
            expect(text(container)).not.toContain('Connect to a device');
            expect(remoteSwitch().checked).toBe(true);
            expect(remoteSwitch().disabled).toBe(true);

            await act(async () => bridge.send([CLOUD_IN]));
            await settle();
            expect(remoteSwitch().disabled).toBe(false);
        });

        it('says that it cannot reach Cloud when no devices were ever read', async () => {
            await draw([AWAY], [OTHER], MEMBERSHIPS);

            expect(text(container)).toContain("Can't reach Clowdy Cloud");
            expect(text(container)).toContain('Your devices will show here once the connection is back');
            expect(text(container)).not.toContain('Connect to a device');
            expect(buttonNamed(container, 'Connect device')).toBeDefined();
        });

        it('says why the devices of a connected Cloud could not be read', async () => {
            await draw([CLOUD_IN], [OTHER], MEMBERSHIPS, {
                'GET /v1/machines': refused('busy', 'The backend is busy', 503),
            });

            expect(text(container)).toContain("Couldn't read the devices: The backend is busy");
            expect(text(container)).not.toContain('Connect to a device');
        });

        it('shows a device that also has SSH once', async () => {
            const ssh = mockBridge({
                environments: [{ ...BUILD, name: 'Build SSH', remoteMachineIds: { backend_cloud: OTHER.id } }],
                statuses: {},
            });
            stopRemote?.();
            const startedRemote = remoteEnvironments.start(ssh);
            stopRemote = startedRemote.stop;
            await startedRemote.loaded;
            await draw([CLOUD_IN], [MINE, OTHER], MEMBERSHIPS);
            await act(async () => bridge.send([AWAY]));
            await settle();

            expect(container.querySelectorAll('[role="listitem"]')).toHaveLength(1);
            expect(row('Build SSH')).not.toBeNull();
        });
    });

    it('keeps paired SSH machineId order and avoids duplicate alias keys while Cloud is locked', async () => {
        const sshEnv1 = {
            ...BUILD,
            id: 'env_1',
            name: 'Docker 1',
            remoteMachineIds: { [CLOUD_IN.backendId!]: 'machine_docker_1' },
        };
        const sshEnv2 = { ...BUILD, id: 'env_2', name: 'Docker 2' };
        const ssh = mockBridge({ environments: [sshEnv1, sshEnv2], statuses: {} });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;

        deviceOrder.setOrder([{ primaryKey: 'ssh:env_2' }, { primaryKey: 'machine_docker_1' }]);

        await draw(
            [CLOUD_IN],
            [MINE],
            [
                { backendId: 'backend_other', url: 'u', machineId: 'machine_me', pinnedCa: false },
                { backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false },
            ],
            {
                'GET /v1/client-trust': ok({ id: 'desktop:current', trusted: false, requests: [], clients: [] }),
            }
        );
        daemon.transport.getPowerSettings = vi.fn(async () => ({ sleepMode: 'while-working' as const }));
        const rootStore = new RootStore(daemon.transport, { backends: store() });
        await act(async () =>
            root.render(
                <RootStoreProvider value={rootStore}>
                    <MachinesPage />
                </RootStoreProvider>
            )
        );
        await settle();

        const rowNames = () =>
            [
                ...container.querySelectorAll<HTMLElement>(
                    '[role="list"] [role="listitem"] [aria-label]:not(button):not(input)'
                ),
            ].map(el => el.getAttribute('aria-label'));
        expect(rowNames()).toEqual(['Docker 2', 'Docker 1']);

        const sortable = sortables.get(m.desktop_connections_remote_machines());
        await act(async () => sortable!.onChange([sortable!.items[1], sortable!.items[0]]));
        await settle();

        expect(rowNames()).toEqual(['Docker 1', 'Docker 2']);
        expect(deviceOrder.order).toEqual(['machine_docker_1', 'ssh:env_2']);
    });
    it('keeps an owned device in Settings when account usage is disabled', async () => {
        let enabled = true;
        await draw([CLOUD_IN], [MINE, OTHER], [], {
            'GET /v1/machines': () => ok([MINE, { ...OTHER, accountEnabled: enabled }]),
            'PUT /v1/machines/machine_other/account-preference': request => {
                enabled = (request.body as { enabled: boolean }).enabled;
                return ok({ enabled });
            },
        });
        const toggle = () =>
            container.querySelector<HTMLInputElement>(
                `input[aria-label="${m.device_sharing_use_device({ device: OTHER.name })}"]`
            )!;
        expect(toggle().checked).toBe(true);
        await act(async () => toggle().click());
        await settle();
        expect(enabled).toBe(false);
        expect(toggle().checked).toBe(false);
        expect(container.querySelector('[aria-label="Build box"]')).not.toBeNull();
    });

    it('opens Sharing in device settings from the local, Cloud, and paired SSH device menus', async () => {
        const paired = machine({ id: 'machine_ssh', name: 'SSH build box', platform: 'linux' });
        const sshEnv = { ...BUILD, name: paired.name, remoteMachineIds: { [CLOUD_IN.backendId!]: paired.id } };
        const started = remoteEnvironments.start(mockBridge({ environments: [sshEnv], statuses: {} }));
        stopRemote = started.stop;
        await started.loaded;
        await draw(
            [CLOUD_IN],
            [MINE, OTHER, paired],
            [{ backendId: CLOUD_IN.backendId!, url: CLOUD_IN.url, machineId: MINE.id, pinnedCa: false }],
            {
                'GET /v1/directory': ok({
                    account: CLOUD_IN.user,
                    organizations: [
                        { id: 'team_a', shortId: 'teamaa', name: 'Team A', role: 'admin', personal: false },
                    ],
                    spaces: [],
                }),
            }
        );
        daemon.transport.getPowerSettings = vi.fn(async () => ({ sleepMode: 'while-working' as const }));
        const rootStore = new RootStore(daemon.transport, { backends: store() });
        try {
            await act(async () =>
                root.render(
                    <RootStoreProvider value={rootStore}>
                        <MachinesPage />
                    </RootStoreProvider>
                )
            );
            await settle();

            for (const device of [MINE, OTHER, paired]) {
                const actions = buttonNamed(container, `${device.name} actions`);
                expect(actions, `${device.name} actions`).toBeDefined();
                await press(actions);
                await settle();
                const share = document.body.querySelector('[role="menuitem"][data-key="organizations"]');
                expect(share?.textContent, `${device.name} sharing shortcut`).toContain(m.device_sharing_menu_entry());
                await press(share);
                await settle();
                const dialog = named(document.body, '[role="dialog"]', m.desktop_settings_device_section())!;
                expect(dialog.querySelector('[role="tab"][aria-selected="true"]')?.textContent, device.name).toBe(
                    m.device_settings_sharing()
                );
                const generalTab = [...dialog.querySelectorAll('[role="tab"]')].find(
                    tab => tab.textContent === m.device_settings_general()
                );
                await press(generalTab);
                const name = named<HTMLInputElement>(dialog, 'input[type="text"]', m.device_settings_name());
                expect(name?.value).toBe(device.name);
                await act(async () => Modal.opened.at(-1)!.close(false));
            }
        } finally {
            rootStore.dispose();
        }
    });

    it('lets a device owner detach an existing share after losing organization administration', async () => {
        const owned = {
            ...OTHER,
            organizationShares: [
                { teamId: 'team_a', mode: 'automations' as const, userIds: [], canUse: true, canManage: false },
            ],
        };
        let attached = true;
        await draw([CLOUD_IN], [MINE, owned], [], {
            'GET /v1/machines': () =>
                ok([MINE, { ...owned, organizationShares: attached ? owned.organizationShares : [] }]),
            'DELETE /v1/organizations/team_a/resources/machine/machine_other/access': () => {
                attached = false;
                return ok({ ok: true });
            },
        });
        expect(buttonNamed(container, m.device_sharing_menu_entry())).toBeUndefined();
        await press(container.querySelector<HTMLButtonElement>(`button[aria-label="${OTHER.name} actions"]`));
        await settle();
        const shareAction = document.body.querySelector<HTMLElement>('[role="menuitem"][data-key="organizations"]');
        expect(shareAction?.textContent).toContain(m.device_sharing_menu_entry());
        await press(shareAction);
        await settle();
        const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
        expect(buttonNamed(dialog, m.device_sharing_edit_permissions())).toBeUndefined();
        const detach = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(button =>
            button.textContent?.includes(m.resource_access_detach())
        )!;
        await press(detach);
        expect(attached).toBe(true);
        await act(async () => confirm.mock.calls[0]![0].onConfirm());
        await settle();
        expect(attached).toBe(false);
        expect(
            store()
                .directories.get(CLOUD_IN.id)
                ?.machines.find(item => item.id === OTHER.id)?.organizationShares
        ).toEqual([]);
    });
    it('attaches an owned device to an administered organization with automations-only access', async () => {
        let attached = false;
        const share = { teamId: 'team_a', mode: 'automations' as const, userIds: [], canUse: true, canManage: true };
        const directory = Promise.withResolvers<ReturnType<typeof ok>>();
        await draw([CLOUD_IN, TEAM_BACKEND], [OTHER], [], {
            'GET /v1/directory': () => directory.promise,
            'GET /v1/machines': () => ok([{ ...OTHER, organizationShares: attached ? [share] : [] }]),
            'PUT /v1/organizations/team_a/resources/machine/machine_other/access': request => {
                expect(request.body).toEqual({ mode: 'automations' });
                attached = true;
                return ok({ ...share, resourceType: 'machine', resourceId: OTHER.id, updatedAt: 1 });
            },
            'DELETE /v1/organizations/team_a/resources/machine/machine_other/access': () => {
                attached = false;
                return ok({ ok: true });
            },
        });
        daemon.transport.getPowerSettings = vi.fn(async () => ({ sleepMode: 'while-working' as const }));
        const rootStore = new RootStore(daemon.transport, { backends: store() });
        await act(async () =>
            root.render(
                <RootStoreProvider value={rootStore}>
                    <MachinesPage />
                </RootStoreProvider>
            )
        );
        await settle();
        expect(buttonNamed(container, m.device_sharing_menu_entry())).toBeUndefined();
        const row = () => container.querySelector<HTMLElement>(`[aria-label="${OTHER.name}"]`)!;
        expect(row().textContent).not.toContain('Team A');
        await press(container.querySelector<HTMLButtonElement>(`button[aria-label="${OTHER.name} actions"]`));
        await settle();
        await press(document.body.querySelector<HTMLElement>('[role="menuitem"][data-key="settings"]'));
        await settle();
        const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
        expect(dialog.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
            m.device_settings_general()
        );
        await press(
            [...dialog.querySelectorAll('[role="tab"]')].find(tab => tab.textContent === m.device_settings_sharing())
        );
        await act(async () =>
            directory.resolve(
                ok({
                    account: CLOUD_IN.user,
                    organizations: [
                        { id: 'personal', shortId: 'person', name: 'Personal', personal: true, role: 'admin' },
                        { id: 'team_a', shortId: 'teamaa', name: 'Team A', role: 'admin' },
                        { id: 'team_b', shortId: 'teambb', name: 'Team B', role: 'member' },
                    ],
                    spaces: [],
                })
            )
        );
        await settle();
        expect(dialog.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
        await act(async () => dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
        await settle();
        expect(attached).toBe(true);
        expect(buttonNamed(dialog, m.device_sharing_edit_permissions())).toBeDefined();
        expect(row().textContent).toContain(m.device_sharing_shared_with({ organizations: 'Team A' }));
        await act(async () => dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
        await settle();
        expect(attached).toBe(false);
        expect(buttonNamed(dialog, m.device_sharing_edit_permissions())).toBeUndefined();
    });

    it('shows the account-scope tooltip when hovering the remote device switch', async () => {
        await draw([CLOUD_IN], [MINE, OTHER]);

        const toggle = container.querySelector<HTMLInputElement>(
            `input[aria-label="${m.device_sharing_use_device({ device: OTHER.name })}"]`
        );
        const wrapper = toggle?.closest('label')?.parentElement;
        expect(wrapper?.tagName).toBe('SPAN');

        const pointer = { bubbles: true, pointerType: 'mouse', isPrimary: true };
        act(() => {
            document.dispatchEvent(new PointerEvent('pointermove', pointer));
            wrapper!.dispatchEvent(new PointerEvent('pointerover', pointer));
        });
        await act(async () => void (await new Promise(resolve => setTimeout(resolve, 650))));
        expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(m.device_sharing_use_account_tooltip());
    });

    it('duplicates Use on this account in Cloud and paired SSH device menus', async () => {
        let enabled = true;
        await draw([CLOUD_IN], [MINE, OTHER], [], {
            'GET /v1/machines': () => ok([MINE, { ...OTHER, accountEnabled: enabled }]),
            'PUT /v1/machines/machine_other/account-preference': request => {
                enabled = (request.body as { enabled: boolean }).enabled;
                return ok({ enabled });
            },
        });

        const rowToggle = () =>
            container.querySelector<HTMLInputElement>(
                `input[aria-label="${m.device_sharing_use_device({ device: OTHER.name })}"]`
            )!;
        expect(rowToggle().checked).toBe(true);

        await press(container.querySelector<HTMLButtonElement>(`button[aria-label="${OTHER.name} actions"]`));
        await settle();
        const menuToggle = () =>
            document.body.querySelector<HTMLElement>('[role="menuitemcheckbox"][data-key="use-on-account"]')!;
        expect(menuToggle()).not.toBeNull();
        expect(menuToggle().textContent).toContain(m.device_sharing_use_on_account());
        expect(menuToggle().getAttribute('aria-checked')).toBe('true');

        await press(menuToggle());
        await settle();
        expect(enabled).toBe(false);
        expect(rowToggle().checked).toBe(false);
        expect(menuToggle().getAttribute('aria-checked')).toBe('false');

        // Re-enable from the menu too.
        await press(menuToggle());
        await settle();
        expect(enabled).toBe(true);
        expect(rowToggle().checked).toBe(true);
        expect(menuToggle().getAttribute('aria-checked')).toBe('true');

        // Paired SSH row also duplicates the toggle in its menu.
        const sshBridge = mockBridge({
            environments: [{ ...BUILD, remoteMachineIds: { [CLOUD_IN.backendId!]: OTHER.id } }],
            statuses: { [BUILD.id]: { state: 'connected', serverVersion: '1', protocol: 1 } },
        });
        const startedRemote = remoteEnvironments.start(sshBridge);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;
        await settle();
        await press(container.querySelector<HTMLButtonElement>(`button[aria-label="${OTHER.name} actions"]`));
        await settle();
        const sshMenuToggle = document.body.querySelector<HTMLElement>(
            '[role="menuitemcheckbox"][data-key="use-on-account"]'
        )!;
        expect(sshMenuToggle).not.toBeNull();
        await press(sshMenuToggle);
        await settle();
        expect(enabled).toBe(false);
    });

    it('blocks turning off a remote device in Settings while active chats are running on it', async () => {
        let enabled = true;
        let activeRuns = 1;
        const putSpy = vi.fn((request: { body?: unknown }) => {
            enabled = (request.body as { enabled: boolean }).enabled;
            return ok({ enabled });
        });
        await draw([CLOUD_IN], [MINE, OTHER], [], {
            'GET /v1/machines': () => ok([MINE, { ...OTHER, accountEnabled: enabled }]),
            'PUT /v1/machines/machine_other/account-preference': putSpy,
        });
        const remoteData = createFixtureData();
        for (const run of remoteData.runs) run.status = 'succeeded';
        const remoteTransport = new FixtureTransport({ data: remoteData });
        const baseHealth = await remoteTransport.getHealth();
        vi.spyOn(remoteTransport, 'getHealth').mockImplementation(async () => ({ ...baseHealth, activeRuns }));

        daemon.transport.getPowerSettings = vi.fn(async () => ({ sleepMode: 'while-working' as const }));
        const rootStore = new RootStore(daemon.transport, {
            backends: store(),
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                connectionId,
                machineId,
                backendId: CLOUD_IN.backendId!,
                url: 'https://cloud.clowdy.app',
                token: 't',
                status: 'connected',
            }),
            createEnrolledTransport: () => remoteTransport,
        });
        await rootStore.openEnrolledDaemon({
            connectionId: CLOUD_IN.id,
            machineId: OTHER.id,
            backendId: CLOUD_IN.backendId!,
        });

        await act(async () =>
            root.render(
                <RootStoreProvider value={rootStore}>
                    <MachinesPage />
                </RootStoreProvider>
            )
        );
        await settle();

        const rowToggle = () =>
            container.querySelector<HTMLInputElement>(
                `input[aria-label="${m.device_sharing_use_device({ device: OTHER.name })}"]`
            )!;
        await vi.waitFor(() => expect(rowToggle().disabled).toBe(true));

        await press(container.querySelector<HTMLButtonElement>(`button[aria-label="${OTHER.name} actions"]`));
        await settle();
        const menuToggle = document.body.querySelector<HTMLElement>(
            '[role="menuitemcheckbox"][data-key="use-on-account"]'
        )!;
        expect(menuToggle.getAttribute('aria-disabled')).toBe('true');
        expect(menuToggle.getAttribute('title')).toBe(m.device_sharing_disable_active_chats());
        await press(menuToggle);
        await settle();
        expect(putSpy).not.toHaveBeenCalled();

        // Disconnecting clears the stale active-run lock immediately.
        const daemonId = `enrolled:${CLOUD_IN.id}:${OTHER.id}`;
        await act(async () => {
            rootStore.applyWorkspaceStatus({ daemonId, status: 'offline' });
        });
        await vi.waitFor(() => expect(rowToggle().disabled).toBe(false));

        // Reconnecting after active runs finish keeps the toggle unlocked and lets it turn off.
        activeRuns = 0;
        await act(async () => {
            rootStore.applyWorkspaceStatus({ daemonId, status: 'connected' });
        });
        await settle();
        expect(rowToggle().disabled).toBe(false);
        await act(async () => rowToggle().click());
        await settle();
        expect(putSpy).toHaveBeenCalledTimes(1);
        expect(enabled).toBe(false);
        rootStore.dispose();
    });
});
