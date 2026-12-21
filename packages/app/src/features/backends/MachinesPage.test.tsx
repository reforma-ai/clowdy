// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RootStore, RootStoreProvider } from '../../stores';
import { remoteEnvironments } from '../remote/remoteStore';
import { BUILD, buttonNamed, mockBridge, press, settle, type } from '../remote/testing';
import { Backends } from './backendsStore';
import { MachinesPage } from './MachinesPage';
import {
    type Answer,
    CLOUD_IN,
    CLOUD_OUT,
    LOCAL,
    type MockBackends,
    type MockDaemon,
    machine,
    mockBackends,
    mockDaemon,
    ok,
} from './testing';

import type { OpenConfirmModalOptions } from '@clowdy/components/modals';
import type { BackendMachineView, SleepMode, WorkerBackendMembership } from '@clowdy/protocol';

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

vi.mock('@clowdy/components/modals', async importOriginal => ({
    ...(await importOriginal<typeof import('@clowdy/components/modals')>()),
    openConfirmModal: confirm,
}));
vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));
vi.mock('./backendsStore', async importOriginal => {
    const actual = await importOriginal<typeof import('./backendsStore')>();
    const store = new actual.Backends();

    shared.store = store;

    return { ...actual, backends: store };
});

const store = () => shared.store as Backends;

const MINE = machine({ id: 'machine_me', name: 'Studio Mac', arch: 'arm64' });
const OTHER = machine({ id: 'machine_other', name: 'Build box', platform: 'linux' });

let container: HTMLDivElement;
let root: Root;
let stop: () => void;
let stopRemote: (() => void) | undefined;
let bridge: MockBackends;
let daemon: MockDaemon;

async function draw(
    connections = [LOCAL, CLOUD_OUT],
    machines: BackendMachineView[] = [MINE, OTHER],
    memberships: WorkerBackendMembership[] = [
        { backendId: 'backend_local', url: 'u', machineId: 'machine_me', pinnedCa: false },
    ],
    extraRoutes: Record<string, Answer> = {}
) {
    let pairingCounter = 0;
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
                workspace: { access: 'owner', grants: [] },
            };
            currentMachines = currentMachines.some(item => item.id === redeemed.id)
                ? currentMachines.map(item => (item.id === redeemed.id ? redeemed : item))
                : [...currentMachines, redeemed];
            return ok({ machine: redeemed });
        },
        'POST /v1/pairings': ok({ code: 'K7QX-92MD', expiresAt: Date.now() + 10 * 60_000 }),
        'POST /v1/machines/machine_me/controller-pairings': () => {
            pairingCounter += 1;
            currentMachines = currentMachines.map(item =>
                item.id === 'machine_me' ? { ...item, controllerRequired: true } : item
            );
            return ok({
                code: pairingCounter === 1 ? 'GAW6-U78F' : 'W9KP-4M2N',
                expiresAt: Date.now() + 10 * 60_000,
            });
        },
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
        'DELETE /v1/machines/machine_me/controllers/ctrl_1': () => {
            currentMachines = currentMachines.map(item =>
                item.id === 'machine_me'
                    ? { ...item, controllers: (item.controllers ?? []).filter(c => c.id !== 'ctrl_1') }
                    : item
            );
            return ok({ ok: true });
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
        await draw([LOCAL, CLOUD_IN]);

        expect(text(container)).toContain('MacBook Pro');
        expect(text(container)).toContain('This device');
        expect(text(container)).toContain('16-inch, 32 GB, M2 Max, macOS 27.3');
        expect(text(container)).toContain('Remote access');
        expect(text(container)).not.toContain('Let another computer or phone connect');
        expect(text(container)).not.toContain('Keep this Mac awake');
        expect(text(container)).not.toContain('Devices that can control this Mac appear here');
        expect(text(container)).not.toContain('Paired devices');
        expect(buttonNamed(container, 'Get pairing code')).toBeUndefined();
        const thisMacCard = container.querySelector('section[aria-label="Studio Mac"]');
        expect(text(thisMacCard)).not.toContain('Local only');
        expect(text(thisMacCard)).not.toContain('Studio Mac');
        expect(text(thisMacCard)).not.toContain('This device');
        expect(container.querySelector('section[aria-label="Clowdy Cloud"]')).not.toBeNull();
    });

    it('guides through Clowdy Cloud sign-in straight to pairing code generation when signed out', async () => {
        await draw([LOCAL, CLOUD_OUT]);

        bridge.signIn.mockImplementation(async () => {
            bridge.send([LOCAL, CLOUD_IN]);
            return CLOUD_IN;
        });

        await press(remoteSwitch());
        await settle();
        expect(text(document.body)).toContain('Sign in to Clowdy Cloud');

        await press(buttonNamed(document.body, 'Sign in with browser'));
        await settle();
        expect(text(document.body)).not.toContain('Allow devices to control this Mac?');
        expect(daemon.transport.pairBackendWorker).toHaveBeenCalledTimes(1);
        expect(document.body.querySelector('[data-controller-code]')?.textContent).toBe('GAW6-U78F');

        await press(buttonNamed(document.body, 'Generate new pairing code'));
        await settle();
        expect(document.body.querySelector('[data-controller-code]')?.textContent).toBe('W9KP-4M2N');

        await press(buttonNamed(document.body, 'Phone'));
        await settle();
        expect(text(document.body)).toContain('QR pairing will appear here');
    });

    it('opens the pairing code modal directly when already connected to Clowdy Cloud', async () => {
        await draw([LOCAL, CLOUD_IN]);

        await press(remoteSwitch());
        await settle();
        expect(text(document.body)).not.toContain('Allow devices to control this Mac?');
        expect(document.body.querySelector('[data-controller-code]')?.textContent).toBe('GAW6-U78F');
    });

    it('lists controlling devices inside the card, supports Get a pairing code and removal, and turns off with confirmation', async () => {
        const now = Date.now();
        const enrolledMine = machine({
            id: 'machine_me',
            name: 'Studio Mac',
            arch: 'arm64',
            controllerRequired: true,
            controllers: [
                {
                    id: 'ctrl_1',
                    userId: 'user_bob',
                    userName: 'Bob',
                    name: 'Travel MacBook',
                    platform: 'darwin',
                    createdAt: now - 600_000,
                    lastSeenAt: now - 120_000,
                },
            ],
        });

        await draw(
            [LOCAL, CLOUD_IN],
            [enrolledMine, OTHER],
            [{ backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false }]
        );

        const card = container.querySelector('section[aria-label="Studio Mac"]');
        expect(remoteSwitch().checked).toBe(true);
        expect(text(card)).toContain('Remote access');
        expect(text(card)).toContain('Paired devices');
        expect(text(card)).toContain('1');
        expect(text(card)).toContain('Travel MacBook');
        expect(text(card)).toContain('macOS, Bob');
        expect(text(card)).toContain('Last seen');
        expect(text(card)).not.toContain('Connected');
        expect(text(card)).not.toContain('Build box');

        await press(buttonNamed(container, 'Pair device'));
        await settle();
        expect(document.body.querySelector('[data-controller-code]')?.textContent).toBe('GAW6-U78F');
        await press(buttonNamed(document.body, 'Done'));
        await settle();

        await press(remoteSwitch());
        const confirmBeforeRevoke = confirm.mock.calls[0]?.[0] as OpenConfirmModalOptions;
        expect(confirmBeforeRevoke.title).toBe('Turn off remote connections to this Mac?');

        await press(buttonNamed(container, 'Revoke access'));
        const revokeModal = confirm.mock.calls[1]?.[0] as OpenConfirmModalOptions;
        expect(revokeModal.title).toBe('Remove Travel MacBook?');
        await act(async () => revokeModal.onConfirm?.());
        await settle();
        expect(text(card)).toContain('Devices that can control this Mac appear here');
        expect(text(card)).toContain('Use a pairing code to connect another device');

        await press(buttonNamed(container, 'Get pairing code'));
        await settle();
        expect(document.body.querySelector('[data-controller-code]')?.textContent).toBe('W9KP-4M2N');
        await press(buttonNamed(document.body, 'Done'));
        await settle();

        let resolveLeave!: (value: typeof CLOUD_IN) => void;
        const previousLeave = bridge.leave.getMockImplementation();
        bridge.leave.mockImplementationOnce(
            id =>
                new Promise(resolve => {
                    resolveLeave = value => {
                        void previousLeave?.(id).then(() => resolve(value));
                    };
                })
        );

        await press(remoteSwitch());
        expect(remoteSwitch().closest('label')?.getAttribute('data-pending')).toBe('true');
        const pairingButton = buttonNamed(container, 'Get pairing code')!;
        expect(pairingButton.getAttribute('data-pending')).toBeNull();
        expect(pairingButton.hasAttribute('disabled')).toBe(false);

        await act(async () => resolveLeave(CLOUD_IN));
        await settle();
        expect(confirm).toHaveBeenCalledTimes(2);
        expect(bridge.leave).toHaveBeenCalledWith('cloud');
        expect(remoteSwitch().checked).toBe(false);
    });

    it('connects to another machine using the 8-character pairing code boxes after cloud sign-in', async () => {
        const ssh = mockBridge({ environments: [], statuses: {} });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;
        await draw([LOCAL, CLOUD_OUT], [MINE]);

        bridge.signIn.mockImplementation(async () => {
            bridge.send([LOCAL, CLOUD_IN]);
            return CLOUD_IN;
        });

        expect(text(container)).toContain('Connect to a device');
        expect(text(container)).toContain('Run agents on another Mac, Windows, or Linux machine via Cloud or SSH');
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
        const remoteRow = container.querySelector('li[aria-label="Build box"]');
        expect(text(remoteRow)).toContain('Build box');
        expect(text(remoteRow)).toContain('Online');
        expect(text(remoteRow)).toContain('Linux');
        expect(text(remoteRow)).toContain('Paired');
    });

    it('requires Cloud sign-in before adding a direct SSH connection and opens the form after sign-in', async () => {
        const ssh = mockBridge({ environments: [], statuses: {} });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;
        await draw([LOCAL, CLOUD_OUT], [MINE]);

        bridge.signIn.mockImplementation(async () => {
            bridge.send([LOCAL, CLOUD_IN]);
            return CLOUD_IN;
        });

        await press(buttonNamed(container, 'Connect device'));
        await settle();
        await press(buttonNamed(document.body, 'SSH'));
        await settle();
        expect(text(document.body)).toContain('Sign in to Clowdy Cloud');
        expect(document.body.querySelector('input[aria-label="Host"]')).toBeNull();
        expect(buttonNamed(document.body, 'Connect')).toBeUndefined();

        await press(buttonNamed(document.body, 'Sign in with browser'));
        await settle();
        expect(document.body.querySelector('input[aria-label="Host"]')).not.toBeNull();
        expect(document.body.querySelector('input[aria-label="Identity file"]')).not.toBeNull();
        expect(buttonNamed(document.body, 'Connect')).not.toBeUndefined();
    });

    it('shows Desktop and Linux pairing instructions with ready-to-run Linux commands inside Connect dialog', async () => {
        const ssh = mockBridge({ environments: [], statuses: {} });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;
        await draw(
            [LOCAL, CLOUD_IN],
            [MINE],
            [
                { backendId: 'backend_local', url: 'u', machineId: 'machine_me', pinnedCa: false },
                { backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false },
            ]
        );

        await press(buttonNamed(container, 'Connect device'));
        await settle();
        expect(text(document.body)).toContain('Settings > Cloud & Devices');
        expect(text(document.body)).toContain('Remote access');
        expect(text(document.body)).toContain('Get pairing code');

        await press(buttonNamed(document.body, 'Linux server'));
        await settle();
        expect(text(document.body)).toContain('curl -fsSL https://reforma-ai.github.io/clowdy/install.sh | bash');
        expect(text(document.body)).not.toContain('Skip if already installed');
        expect(text(document.body)).toContain('~/.local/bin/clowdy-server pair --code=K7QX-92MD');
        expect(text(document.body)).not.toContain('Waiting for connection…');
        expect(buttonNamed(document.body, 'Check connection')).toBeDefined();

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
        let includeOther = false;
        const customCloud = { ...CLOUD_IN, url: 'https://self.example' };
        await draw(
            [LOCAL, customCloud],
            [MINE],
            [
                { backendId: 'backend_local', url: 'u', machineId: 'machine_me', pinnedCa: false },
                { backendId: 'backend_cloud', url: customCloud.url, machineId: 'machine_me', pinnedCa: false },
            ],
            {
                'GET /v1/machines': () => {
                    if (failMachines)
                        return { ok: false, status: 503, error: 'unavailable', message: 'Backend offline' };
                    return ok(includeOther ? [MINE, OTHER] : [MINE]);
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
        expect(text(document.body)).toContain("Couldn't read the machines: Backend offline");
        expect(document.body.querySelector('[role="alert"]')?.textContent).toContain('Backend offline');

        failMachines = false;
        includeOther = true;
        await press(buttonNamed(document.body, 'Check connection'));
        await settle();
        expect(toasts.success).toHaveBeenCalledWith({ message: 'Connected to Build box' });
        expect(text(container.querySelector('li[aria-label="Build box"]'))).toContain('Build box');
    });

    it('shows matching empty-state copy when only Cloud or only SSH is available', async () => {
        await draw([LOCAL, CLOUD_OUT], [MINE]);
        expect(text(container)).toContain('Run agents on another Mac, Windows, or Linux machine via Cloud');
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

        expect(text(container)).toContain('Run agents on another Linux machine via SSH');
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
            workspace: { access: 'none', grants: [] },
        });
        await draw(
            [LOCAL, CLOUD_IN],
            [MINE, locked],
            [
                { backendId: 'backend_local', url: 'u', machineId: 'machine_me', pinnedCa: false },
                { backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false },
            ]
        );

        const section = [...container.querySelectorAll('section')].find(
            el => el.querySelector('h2')?.textContent === 'Remote devices'
        )!;
        const sshRow = section.querySelector('li[aria-label="Build server"]')!;
        expect(text(sshRow)).toContain('deploy@build.example.com:22');
        expect(text(sshRow)).toContain('SSH');
        expect(text(sshRow)).toContain('Online');

        const remoteRow = section.querySelector('li[aria-label="Office Mac"]')!;
        expect(text(remoteRow)).toContain('Pairing code required');
        await press(buttonNamed(remoteRow, 'Enter code'));
        await settle();
        expect(text(document.body)).toContain('Control another device');
        expect(document.body.querySelectorAll('[data-box]')).toHaveLength(8);
        await press(buttonNamed(document.body, 'Cancel'));
        await settle();

        await press(buttonNamed(section, 'Connect device'));
        await settle();
        expect(document.body.querySelectorAll('[role="menuitem"]')).toHaveLength(0);
        expect(buttonNamed(document.body, 'Desktop')).not.toBeNull();
        expect(buttonNamed(document.body, 'Linux server')).not.toBeNull();
        expect(buttonNamed(document.body, 'SSH')).not.toBeNull();

        await press(buttonNamed(document.body, 'SSH'));
        await settle();
        expect(text(document.body)).toContain('Connect directly over SSH');
        expect(document.body.querySelector('input[aria-label="Host"]')).not.toBeNull();
        expect(document.body.querySelector('input[aria-label="Identity file"]')).not.toBeNull();
    });

    it('lets you remove an offline paired machine from its actions menu', async () => {
        const offlinePaired = machine({
            id: 'machine_other',
            name: 'clowdy-linux-2',
            platform: 'linux',
            online: false,
            workspace: { access: 'owner', grants: [] },
        });
        await draw(
            [LOCAL, CLOUD_IN],
            [MINE, offlinePaired],
            [{ backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false }]
        );

        const row = container.querySelector<HTMLElement>('li[aria-label="clowdy-linux-2"]')!;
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

        expect(container.querySelector('li[aria-label="clowdy-linux-2"]')).toBeNull();
    });

    it('hides the actions menu for machines owned by another user, including approved controllers', async () => {
        const sharedController = machine({
            id: 'machine_shared',
            name: 'Teammate box',
            ownerUserId: 'user_other',
            platform: 'linux',
            online: true,
            controllerRequired: true,
            workspace: { access: 'owner', grants: [] },
        });
        await draw(
            [LOCAL, CLOUD_IN],
            [MINE, sharedController],
            [{ backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false }]
        );

        const row = container.querySelector<HTMLElement>('li[aria-label="Teammate box"]')!;
        expect(row).not.toBeNull();
        expect(buttonNamed(row, 'Teammate box actions')).toBeUndefined();
    });

    it('lets the owner rename a paired remote machine and handles validation, pending state, and errors', async () => {
        const remote = machine({
            id: 'machine_other',
            name: 'clowdy-linux-2',
            platform: 'linux',
            online: true,
            workspace: { access: 'owner', grants: [] },
        });
        let mode: 'reject' | 'defer' = 'reject';
        let resolvePatch: (() => void) | undefined;
        await draw(
            [LOCAL, CLOUD_IN],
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
            const row = container.querySelector<HTMLElement>('li[aria-label="clowdy-linux-2"]')!;
            await press(buttonNamed(row, 'clowdy-linux-2 actions'));
            await settle();
            const renameItem = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find(node =>
                node.textContent?.includes(m.common_rename())
            );
            await press(renameItem);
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
        expect(container.querySelector('li[aria-label="clowdy-linux-2"]')).not.toBeNull();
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
        await settle();

        expect(document.body.querySelector('[role="dialog"]')).toBeNull();
        expect(container.querySelector('li[aria-label="clowdy-linux-2"]')).toBeNull();
        expect(container.querySelector('li[aria-label="Docker 2"]')).not.toBeNull();
    });

    it('shows Keep this Mac awake when remote access is enabled and updates sleepMode', async () => {
        const enrolledMine = machine({
            id: 'machine_me',
            name: 'Studio Mac',
            arch: 'arm64',
            controllerRequired: true,
            controllers: [],
        });
        await draw(
            [LOCAL, CLOUD_IN],
            [enrolledMine],
            [{ backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'machine_me', pinnedCa: false }]
        );

        daemon.transport.getPowerSettings = vi.fn(async () => ({ sleepMode: 'while-working' as SleepMode }));
        daemon.transport.setSleepMode = vi.fn(async sleepMode => ({ sleepMode }));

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

            const switches = [...container.querySelectorAll<HTMLInputElement>('input[role="switch"]')];
            expect(switches).toHaveLength(2);
            const awakeSwitch = switches[1]!;
            expect(text(container)).toContain('Keep this Mac awake');
            expect(text(container)).toContain('Prevent idle sleep while remote access is enabled');
            expect(awakeSwitch.checked).toBe(false);

            await press(awakeSwitch);
            await settle();
            expect(daemon.transport.setSleepMode).toHaveBeenCalledWith('always');
            expect(awakeSwitch.checked).toBe(true);

            await press(awakeSwitch);
            await settle();
            expect(daemon.transport.setSleepMode).toHaveBeenCalledWith('while-working');
            expect(awakeSwitch.checked).toBe(false);
        } finally {
            rootStore.dispose();
        }
    });

    it('shows Not installed for unconfigured SSH hosts and confirms before installing', async () => {
        const ssh = mockBridge({
            environments: [BUILD],
            statuses: { [BUILD.id]: { state: 'failed', failure: 'no-daemon', message: 'Missing daemon' } },
        });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;
        await draw([LOCAL, CLOUD_IN], [MINE]);

        const sshRow = container.querySelector('li[aria-label="Build server"]')!;
        const sshChip = Array.from(sshRow.querySelectorAll('[data-shape]')).find(node => node.textContent === 'SSH');
        expect(sshChip?.getAttribute('data-tone')).toBe('success');
        expect(text(sshRow)).toContain('Not installed');
        expect(text(sshRow)).toContain('Install Clowdy server to run Spaces and agents on this machine');
        expect(text(sshRow)).not.toContain('Server unavailable');
        expect(text(sshRow)).not.toContain('Clowdy could not reach the server');

        await press(buttonNamed(sshRow, 'Install server'));
        expect(ssh.install).not.toHaveBeenCalled();
        const modal = confirm.mock.calls[0]?.[0] as OpenConfirmModalOptions;
        expect(modal.title).toBe('Install Clowdy server on Build server?');
        expect(modal.confirmLabel).toBe('Install server');
        await act(async () => modal.onConfirm?.());
        expect(ssh.install).toHaveBeenCalledExactlyOnceWith(BUILD.id);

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
        await draw([LOCAL, CLOUD_IN], [MINE]);

        const sshRow = container.querySelector('li[aria-label="Build server"]')!;
        const sshChip = Array.from(sshRow.querySelectorAll('[data-shape]')).find(node => node.textContent === 'SSH');
        expect(sshChip?.getAttribute('data-tone')).toBeNull();
        expect(text(sshRow)).toContain('Key refused');
        expect(sshRow.querySelectorAll('[role="alert"]')).toHaveLength(1);
        expect(sshRow.querySelector('[role="alert"]')?.textContent).toBe('Permission denied (publickey)');
        await press(buttonNamed(sshRow, 'Reconnect'));
        expect(ssh.connect).toHaveBeenCalledWith(BUILD.id);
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
        await draw([LOCAL, CLOUD_IN], [MINE]);

        const sshRow = container.querySelector('li[aria-label="Build server"]')!;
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

        await expect(act(async () => modal.onConfirm?.())).rejects.toThrow(
            'Automatic server installation is unavailable in this development build'
        );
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
        await draw([LOCAL, CLOUD_IN], [MINE]);
        expect(ssh.checkInstall).toHaveBeenCalledTimes(1);
        expect(text(container.querySelector('li[aria-label="Build server"]'))).toContain('Check failed');

        act(() => {
            root.unmount();
            root = createRoot(container);
            root.render(<MachinesPage />);
        });
        await settle();
        expect(ssh.checkInstall).toHaveBeenCalledTimes(1);

        let sshRow = container.querySelector('li[aria-label="Build server"]')!;
        await press(buttonNamed(sshRow, 'Check again'));
        await settle();
        expect(ssh.checkInstall).toHaveBeenCalledTimes(2);
        expect(text(sshRow)).toContain('Not installed');

        act(() => {
            root.unmount();
            root = createRoot(container);
            root.render(<MachinesPage />);
        });
        await settle();
        expect(ssh.checkInstall).toHaveBeenCalledTimes(2);
        sshRow = container.querySelector('li[aria-label="Build server"]')!;
        expect(text(sshRow)).toContain('Not installed');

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

    it('auto-checks for server updates when connected, surfaces Update server, and offers Uninstall switch inside Remove', async () => {
        const ssh = mockBridge({
            environments: [BUILD],
            statuses: { [BUILD.id]: { state: 'connected', serverVersion: '1.0.0', protocol: 1 } },
        });
        ssh.checkUpdate.mockResolvedValue({ version: 42, available: true });
        const startedRemote = remoteEnvironments.start(ssh);
        stopRemote = startedRemote.stop;
        await startedRemote.loaded;
        await draw([LOCAL, CLOUD_IN], [MINE]);

        const sshRow = container.querySelector('li[aria-label="Build server"]')!;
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
        ssh.send({
            environments: [BUILD],
            statuses: { [BUILD.id]: { state: 'connected', serverVersion: '1.0.0', protocol: 1 } },
            updatingId: BUILD.id,
        });
        await settle();
        expect(text(sshRow)).toContain('Online');
        expect(text(sshRow)).toContain('A new server version is available');
        expect(buttonNamed(sshRow, 'Updating')?.hasAttribute('data-pending')).toBe(true);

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
        expect(toasts.success).toHaveBeenCalledWith({ message: 'Server updated' });
        expect(text(sshRow)).not.toContain('Server updated');

        await press(buttonNamed(sshRow, 'Build server actions'));
        await settle();
        const menuItems = Array.from(document.body.querySelectorAll('[role="menuitem"]'));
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
        const uninstallSwitch = dialog.querySelector('input[role="switch"]') as HTMLInputElement;
        expect(uninstallSwitch.checked).toBe(false);
        expect(dialog.querySelector('input[type="checkbox"]:not([role="switch"])')).toBeNull();

        await act(async () => {
            uninstallSwitch.click();
        });
        expect(uninstallSwitch.checked).toBe(true);
        const purgeCheckbox = dialog.querySelector('input[type="checkbox"]:not([role="switch"])') as HTMLInputElement;
        expect(purgeCheckbox.checked).toBe(false);
        await act(async () => {
            purgeCheckbox.click();
        });
        expect(purgeCheckbox.checked).toBe(true);

        await press(buttonNamed(dialog, 'Remove machine'));
        await settle();
        expect(ssh.uninstall).toHaveBeenCalledExactlyOnceWith(BUILD.id, true);
        expect(ssh.remove).toHaveBeenCalledExactlyOnceWith(BUILD.id);
    });

    it('opens scoped Sharing dialog for owned paired remote machines', async () => {
        await draw([CLOUD_IN], [OTHER], []);
        bridge.request.mockImplementation(async req => {
            if (req.method === 'GET' && req.path === '/v1/teams') {
                return ok([
                    { id: 'team_personal', name: 'Personal', role: 'owner' },
                    { id: 'team_acme', name: 'Acme', role: 'admin' },
                ]);
            }
            if (req.method === 'GET' && req.path === '/v1/machines') {
                return ok([OTHER]);
            }
            if (req.method === 'GET' && req.path.startsWith('/v1/machines/machine_other/workspace-grants')) {
                return ok([]);
            }
            if (req.method === 'GET' && req.path.startsWith('/v1/members')) {
                return ok({ users: [], memberships: [] });
            }
            return ok({});
        });
        await store().refreshDirectory(CLOUD_IN);

        const row = container.querySelector('[aria-label="Build box"]') as HTMLElement;
        await press(buttonNamed(row, 'Build box actions'));
        await settle();

        const sharingItem = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find(node =>
            node.textContent?.includes(m.desktop_connections_scoped_sharing())
        );
        expect(sharingItem).not.toBeUndefined();
        await press(sharingItem);
        await settle();

        const dialog = document.body.querySelector('[role="dialog"]')!;
        expect(text(dialog)).toContain('Build box');
        expect(text(dialog)).toContain('Full workspace access');
    });
});
