// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { remoteEnvironments } from '../remote/remoteStore';
import { buttonNamed, press, settle, watching } from '../remote/testing';
import { Backends } from './backendsStore';
import { MachinesPage, useMachinesPolling } from './MachinesPage';
import {
    DOWN,
    LOCAL,
    type MockBackends,
    type MockDaemon,
    machine,
    mockBackends,
    mockDaemon,
    ok,
    TEAM_BACKEND,
} from './testing';

import type { OpenConfirmModalOptions } from '@clowdy/components/modals';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const confirm = vi.hoisted(() => vi.fn());
const toasts = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn(), success: vi.fn() }));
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
const Page = watching(MachinesPage);

const MINE = machine({ id: 'machine_me', name: 'Studio Mac' });
const SHARED = machine({
    id: 'machine_box',
    name: 'Build box',
    platform: 'linux',
    teamId: 't1',
    online: false,
    lastSeenAt: Date.now() - 3 * 3_600_000,
});
const THEIRS = machine({
    id: 'machine_other',
    name: 'Ana laptop',
    ownerUserId: 'user_ana',
    teamId: 't1',
    platform: 'windows',
});

let container: HTMLDivElement;
let root: Root;
let stop: () => void;
let bridge: MockBackends;
let daemon: MockDaemon;

async function draw(
    connections = [LOCAL, TEAM_BACKEND],
    machines = [MINE, SHARED, THEIRS],
    state: Parameters<typeof mockDaemon>[0] = { memberships: [], links: [] }
) {
    bridge = mockBackends(connections, {
        'GET /v1/machines': ok(machines),
        'GET /v1/teams': ok([{ id: 't1', name: 'Design' }]),
        'POST /v1/pairings': ok({ code: 'K7QX-92MD', expiresAt: Date.now() + 10 * 60_000 }),
        'PATCH /v1/machines/machine_box': ok({}),
        'DELETE /v1/machines/machine_box': ok({ ok: true }),
    });
    daemon = mockDaemon(state);

    const started = store().start(bridge, daemon.transport);

    stop = started.stop;
    await started.loaded;
    await store().refresh();
    act(() => root.render(<Page />));
    await settle();
}

const group = (title: string) => container.querySelector<HTMLElement>(`section[aria-label="${title}"]`)!;
const text = (node: Element | null | undefined) => node?.textContent ?? '';

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    confirm.mockReset();
    toasts.error.mockReset();
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
});

afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    act(() => root.unmount());
    stop?.();
    container.remove();
    document.body.innerHTML = '';
});

describe('Machines page', () => {
    it('says backends are unavailable where the app has no bridge', async () => {
        const started = store().start(undefined);

        stop = started.stop;
        act(() => root.render(<Page />));
        await settle();

        expect(text(container)).toContain('Machines are unavailable');
    });

    it('asks to connect a backend when none answers', async () => {
        await draw([DOWN], []);

        expect(text(container)).toContain('No backend is connected');
    });

    it('lists individual machines with their platform and presence', async () => {
        await draw();

        const section = container.querySelectorAll('section[aria-label]');

        expect([...section].map(node => node.getAttribute('aria-label'))).toEqual(
            expect.arrayContaining(['Studio Mac', 'Build box', 'Ana laptop'])
        );
        expect(text(group('Studio Mac'))).toContain('Studio Mac');
        expect(text(group('Studio Mac'))).toContain('macOS');
        expect(text(group('Studio Mac'))).toContain('Online');
        expect(text(group('Build box'))).toContain('Build box');
        expect(text(group('Build box'))).toContain('Linux, last seen 3 hours ago');
        expect(text(group('Build box'))).toContain('Offline');
        expect(text(group('Ana laptop'))).toContain('Ana laptop');
        expect(text(group('Ana laptop'))).toContain('Windows');
    });

    it('marks the machine this computer holds as its own on that backend', async () => {
        await draw([TEAM_BACKEND], [MINE, SHARED, THEIRS], {
            memberships: [{ backendId: 'backend_team', url: 'u', machineId: 'machine_me', pinnedCa: false }],
            links: [],
        });

        expect(text(group('Studio Mac'))).toContain('This computer');
        expect(text(group('Build box'))).not.toContain('This computer');
    });

    it('opens access settings only on machines the member owns', async () => {
        await draw([TEAM_BACKEND]);

        expect(buttonNamed(group('Studio Mac'), 'Settings for Studio Mac')).toBeDefined();
        expect(buttonNamed(group('Ana laptop'), 'Settings for Ana laptop')).toBeUndefined();
        await press(buttonNamed(group('Build box'), 'Settings for Build box'));
        await settle();
        expect(document.body.querySelector('[aria-label="Share Build box with"]')).not.toBeNull();
        expect(buttonNamed(document.body, 'Unpair Build box')).toBeDefined();
    });

    it('requires explicit trust and keeps unavailable grants revocable', async () => {
        const box = {
            ...SHARED,
            workspace: {
                access: 'owner' as const,
                grants: [
                    {
                        userId: 'missing',
                        teamId: 't1',
                        grantedByUserId: SHARED.ownerUserId,
                        grantedAt: 1,
                        confirmation: 'machine-workspace-os-account-v1' as const,
                    },
                ],
            },
        };
        await draw([TEAM_BACKEND], [box]);
        const request = bridge.request.getMockImplementation()!;
        bridge.request.mockImplementation(async input => {
            if (input.path === '/v1/users?teamId=t1') return ok([{ id: 'ana', name: 'Ana' }]);
            if (input.method === 'DELETE' && input.path.endsWith('/workspace-grants/missing')) {
                box.workspace.grants = [];
                return ok({ ok: true });
            }
            return request(input);
        });
        await press(buttonNamed(group('Build box'), 'Settings for Build box'));
        await settle();
        await press(buttonNamed(document.body, 'Grant workspace access for Ana'));
        const options = confirm.mock.calls.at(-1)![0] as OpenConfirmModalOptions;
        expect(options.message).toMatch(/files.*terminals.*processes.*credentials/);
        expect(options.message).toContain('no OS isolation');
        expect(bridge.request.mock.calls.some(([input]) => input.method === 'PUT')).toBe(false);
        await press(buttonNamed(document.body, 'Revoke workspace access for Unavailable member (missing)'));
        await settle();
        expect(buttonNamed(document.body, 'Revoke workspace access for Unavailable member (missing)')).toBeUndefined();
    });

    it('offers workspace activation only for explicit authority and reports bridge failure', async () => {
        const connectEnrolled = vi.fn(async () => {
            throw new Error('Peer does not support workspaces');
        });
        const previous = remoteEnvironments.bridge;
        remoteEnvironments.bridge = { connectEnrolled } as unknown as NonNullable<typeof previous>;
        try {
            await draw(
                [TEAM_BACKEND],
                [
                    { ...SHARED, online: true, workspace: { access: 'owner' } },
                    { ...THEIRS, workspace: { access: 'none' } },
                ]
            );
            expect(buttonNamed(group('Ana laptop'), 'Open workspace')).toBeUndefined();
            await press(buttonNamed(group('Build box'), 'Open workspace'));
            await settle();
            expect(connectEnrolled).toHaveBeenCalledExactlyOnceWith(TEAM_BACKEND.id, SHARED.id);
            expect(toasts.error).toHaveBeenCalledWith({ message: 'Peer does not support workspaces' });
        } finally {
            remoteEnvironments.bridge = previous;
        }
    });

    it('does not offer unpair for this computer on its local backend', async () => {
        await draw([LOCAL], [MINE], {
            memberships: [{ backendId: LOCAL.backendId!, url: 'u', machineId: MINE.id, pinnedCa: false }],
            links: [],
        });
        await press(buttonNamed(group('Studio Mac'), 'Settings for Studio Mac'));
        await settle();
        expect(buttonNamed(document.body, 'Unpair Studio Mac')).toBeUndefined();
    });

    it('asks before it unpairs, then removes the machine on the backend', async () => {
        await draw([TEAM_BACKEND]);
        await press(buttonNamed(group('Build box'), 'Settings for Build box'));
        await settle();
        await press(buttonNamed(document.body, 'Unpair Build box'));

        const options = confirm.mock.calls.at(-1)![0] as OpenConfirmModalOptions;

        expect(options.title).toBe('Unpair Build box?');
        expect(bridge.request).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'DELETE' }));

        await options.onConfirm();

        expect(bridge.request).toHaveBeenCalledWith(
            expect.objectContaining({ method: 'DELETE', path: '/v1/machines/machine_box' })
        );
    });

    it('offers Add this computer until this computer is a machine of the backend, and pairs it with the connection details', async () => {
        await draw([TEAM_BACKEND]);
        await press(buttonNamed(container, 'Add this computer'));

        expect(daemon.pairBackendWorker).toHaveBeenCalledWith({
            url: 'https://backend.example:8443',
            code: 'K7QX-92MD',
            ca: '-----BEGIN CERTIFICATE-----',
        });
    });

    it('hides Add this computer once it is a machine of the backend', async () => {
        await draw([TEAM_BACKEND], [MINE], {
            memberships: [{ backendId: 'backend_team', url: 'u', machineId: 'machine_me', pinnedCa: false }],
            links: [],
        });

        expect(buttonNamed(container, 'Add this computer')).toBeUndefined();
    });

    it('shows a one-time code with its expiry and the command to run on the host', async () => {
        await draw([TEAM_BACKEND]);
        await press(buttonNamed(container, 'Pair a machine'));

        const body = text(container);

        expect(body).toContain('K7QX-92MD');
        expect(body).toMatch(/Expires in (9|10) minutes/);
        expect(body).toContain('clowdy-server machine pair https://backend.example:8443 K7QX-92MD');
        expect(body).toContain('bun src/backend/worker/cli.ts pair https://backend.example:8443 K7QX-92MD');
        expect(body).not.toContain('<name>');
        expect(daemon.pairBackendWorker).not.toHaveBeenCalled();
    });

    it('uses the advertised TLS address for another machine while local enrollment retains loopback', async () => {
        await draw([{ ...LOCAL, networkUrl: 'https://studio.example:8443' }]);
        await press(buttonNamed(container, 'Pair a machine'));
        expect(text(container)).toContain('clowdy-server machine pair https://studio.example:8443 K7QX-92MD');
        await press(buttonNamed(container, 'Add this computer'));
        expect(daemon.pairBackendWorker).toHaveBeenCalledWith({ url: LOCAL.url, code: 'K7QX-92MD' });
    });

    it('offers no pairing code for the local backend, which other computers cannot reach', async () => {
        await draw([{ ...TEAM_BACKEND, kind: 'local' }]);

        expect(buttonNamed(container, 'Pair a machine')).toBeUndefined();
        expect(buttonNamed(container, 'Add this computer')).toBeDefined();
    });

    it('says why a code could not be made', async () => {
        await draw([TEAM_BACKEND]);
        bridge.request.mockResolvedValueOnce({ ok: false, status: 403, error: 'forbidden', message: 'Not allowed' });
        await press(buttonNamed(container, 'Pair a machine'));

        expect(text(container)).toContain('Not allowed');
    });

    it('still lists the machines when the teams cannot be read, and says so', async () => {
        bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/machines': ok([MINE]),
            'GET /v1/teams': { ok: false, status: 0, error: 'unreachable' },
        });
        daemon = mockDaemon();

        const started = store().start(bridge, daemon.transport);

        stop = started.stop;
        await started.loaded;
        await store().refresh();
        act(() => root.render(<Page />));
        await settle();

        expect(text(group('Studio Mac'))).toContain('Studio Mac');
        expect(container.querySelector('[role="alert"]')?.textContent).toBe(
            "Couldn't read the teams: Can't reach the backend"
        );
    });

    it('says when the daemon cannot tell which backends this computer belongs to', async () => {
        bridge = mockBackends([TEAM_BACKEND], { 'GET /v1/machines': ok([MINE]), 'GET /v1/teams': ok([]) });
        daemon = mockDaemon();
        daemon.getBackendWorker.mockRejectedValue(new Error('down'));

        const started = store().start(bridge, daemon.transport);

        stop = started.stop;
        await started.loaded;
        await store().refresh();
        act(() => root.render(<Page />));
        await settle();

        expect(text(container)).toContain("Couldn't ask the daemon which backends this computer is a machine of");
    });
});

describe('polling', () => {
    it('reads again every interval while the page is open, and stops when it closes', () => {
        vi.useFakeTimers();

        const refresh = vi.fn();
        const fake = { refresh } as unknown as Backends;
        const Probe = () => {
            useMachinesPolling(fake, 10_000);

            return null;
        };

        act(() => root.render(<Probe />));
        expect(refresh).toHaveBeenCalledTimes(1);

        act(() => vi.advanceTimersByTime(30_000));
        expect(refresh).toHaveBeenCalledTimes(4);

        act(() => root.render(null));
        act(() => vi.advanceTimersByTime(30_000));
        expect(refresh).toHaveBeenCalledTimes(4);

        vi.useRealTimers();
    });

    it('skips the reads while the window is hidden and reads at once when it shows again', () => {
        vi.useFakeTimers();

        let visibility: DocumentVisibilityState = 'visible';
        const spy = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
        const refresh = vi.fn();
        const fake = { refresh } as unknown as Backends;
        const Probe = () => {
            useMachinesPolling(fake, 10_000);

            return null;
        };

        act(() => root.render(<Probe />));
        visibility = 'hidden';
        act(() => vi.advanceTimersByTime(30_000));
        expect(refresh).toHaveBeenCalledTimes(1);

        visibility = 'visible';
        act(() => document.dispatchEvent(new Event('visibilitychange')));
        expect(refresh).toHaveBeenCalledTimes(2);

        spy.mockRestore();
        vi.useRealTimers();
    });
});
