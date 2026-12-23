import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    disableRemoteControl,
    enableRemoteControl,
    linkProjectToBackend,
    migrateSpaceToBackend,
    pairThisComputer,
    prepareLocalSpace,
    prepareRemoteSpace,
    renameMachine,
    selectAuthorizedSpace,
    unpairMachine,
} from './backendActions';
import { Backends } from './backendsStore';
import {
    type Answer,
    LOCAL,
    ME,
    type MockBackends,
    type MockDaemon,
    machine,
    mockBackends,
    mockDaemon,
    ok,
    refused,
    TEAM_BACKEND,
} from './testing';

import type { WorkerBackendState } from '@clowdy/protocol';

let store: Backends;
let bridge: MockBackends;
let daemon: MockDaemon;

afterEach(() => {
    vi.unstubAllGlobals();
});

async function start(routes: Record<string, Answer> = {}, state: WorkerBackendState = { memberships: [], links: [] }) {
    bridge = mockBackends([TEAM_BACKEND], {
        'POST /v1/pairings': ok({ code: 'CODE', expiresAt: 1 }),
        'POST /v1/machines/machine_me/spaces': ok({ ok: true }),
        'GET /v1/machines': ok([]),
        'GET /v1/teams': ok([]),
        ...routes,
    });
    daemon = mockDaemon(state);
    store = new Backends();
    await store.start(bridge, daemon.transport).loaded;
    await store.refreshWorker();
}

describe('pairing this computer', () => {
    it('makes a code and redeems it with the connection address and certificate authority', async () => {
        await start();

        expect(await pairThisComputer(store, TEAM_BACKEND)).toBe('machine_me');
        expect(daemon.pairBackendWorker).toHaveBeenCalledWith({
            url: 'https://backend.example:8443',
            code: 'CODE',
            ca: '-----BEGIN CERTIFICATE-----',
        });
        expect(store.worker.memberships).toHaveLength(1);
    });

    it('seeds a friendly hardware model title on first pairing and ignores raw identifiers or bridge failures', async () => {
        const computerInfo = vi
            .fn()
            .mockResolvedValueOnce({ model: 'MacBook Pro (16-inch, 2023)' })
            .mockResolvedValueOnce({ model: 'Mac14,6' })
            .mockRejectedValueOnce(new Error('IPC unavailable'));
        vi.stubGlobal('window', { desktop: { computerInfo } });

        await start();
        await pairThisComputer(store, TEAM_BACKEND);
        expect(daemon.pairBackendWorker).toHaveBeenCalledWith({
            url: 'https://backend.example:8443',
            code: 'CODE',
            name: 'MacBook Pro',
            ca: '-----BEGIN CERTIFICATE-----',
        });

        await start();
        await pairThisComputer(store, TEAM_BACKEND);
        expect(daemon.pairBackendWorker).toHaveBeenCalledWith({
            url: 'https://backend.example:8443',
            code: 'CODE',
            ca: '-----BEGIN CERTIFICATE-----',
        });

        await start();
        await pairThisComputer(store, TEAM_BACKEND);
        expect(daemon.pairBackendWorker).toHaveBeenCalledWith({
            url: 'https://backend.example:8443',
            code: 'CODE',
            ca: '-----BEGIN CERTIFICATE-----',
        });
    });

    it('preserves an existing custom machine name from another connected backend instead of computerInfo', async () => {
        const computerInfo = vi.fn(async () => ({ model: 'MacBook Pro (16-inch, 2023)' }));
        vi.stubGlobal('window', { desktop: { computerInfo } });

        bridge = mockBackends([LOCAL, TEAM_BACKEND], {
            'POST /v1/pairings': ok({ code: 'CODE', expiresAt: 1 }),
            'GET /v1/machines': req =>
                req.connectionId === LOCAL.id ? ok([machine({ id: 'machine_local', name: 'Studio Mac' })]) : ok([]),
            'GET /v1/teams': ok([]),
        });
        daemon = mockDaemon({
            memberships: [{ backendId: LOCAL.backendId!, url: LOCAL.url, machineId: 'machine_local', pinnedCa: false }],
            links: [],
        });
        store = new Backends();
        await store.start(bridge, daemon.transport).loaded;
        await store.refresh();

        await pairThisComputer(store, TEAM_BACKEND);

        expect(daemon.pairBackendWorker).toHaveBeenCalledWith({
            url: 'https://backend.example:8443',
            code: 'CODE',
            name: 'Studio Mac',
            ca: '-----BEGIN CERTIFICATE-----',
        });
        expect(computerInfo).not.toHaveBeenCalled();
    });

    it('does not redeem a code after the connected account changed while it was being created', async () => {
        await start();
        let answer: (value: unknown) => void = () => undefined;
        bridge.request.mockImplementationOnce(async () => new Promise(resolve => (answer = resolve as typeof answer)));
        const pairing = pairThisComputer(store, TEAM_BACKEND);
        bridge.send([{ ...TEAM_BACKEND, user: { id: 'another-account', name: 'Other' } }]);
        answer(ok({ code: 'OLD-ACCOUNT', expiresAt: Date.now() + 60000 }));
        await expect(pairing).rejects.toThrow();
        expect(daemon.pairBackendWorker).not.toHaveBeenCalled();
    });

    it('asks for nothing when this computer is already a machine of the backend', async () => {
        await start(
            {},
            {
                memberships: [
                    { backendId: 'backend_team', url: TEAM_BACKEND.url, machineId: 'machine_old', pinnedCa: true },
                ],
                links: [],
            }
        );

        expect(await pairThisComputer(store, TEAM_BACKEND)).toBe('machine_old');
        expect(bridge.request).not.toHaveBeenCalled();
    });

    it('enables remote access using the current membership after the backend address changes', async () => {
        const link = { projectId: 'project', backendId: 'backend_team', spaceId: 'space' };
        await start(
            {
                'PATCH /v1/machines/machine_old': refused('not_found', undefined, 404),
                'PATCH /v1/machines/machine_me': ok({}),
            },
            {
                memberships: [
                    {
                        backendId: 'backend_team',
                        url: 'https://previous.example',
                        machineId: 'machine_old',
                        pinnedCa: false,
                    },
                ],
                links: [link],
            }
        );

        await expect(enableRemoteControl(store, TEAM_BACKEND)).resolves.toBeUndefined();
        expect(store.worker).toEqual({
            memberships: [
                { backendId: 'backend_team', url: TEAM_BACKEND.url, machineId: 'machine_me', pinnedCa: true },
            ],
            links: [link],
        });
    });

    it('enrolls again when the saved device was removed from the current backend', async () => {
        await start(
            {
                'PATCH /v1/machines/machine_old': refused('not_found', undefined, 404),
                'PATCH /v1/machines/machine_me': ok({}),
            },
            {
                memberships: [
                    { backendId: 'backend_team', url: TEAM_BACKEND.url, machineId: 'machine_old', pinnedCa: true },
                ],
                links: [],
            }
        );

        await expect(enableRemoteControl(store, TEAM_BACKEND)).resolves.toBeUndefined();
    });

    it('disables remote access without leaving the backend or dropping Space links', async () => {
        const state: WorkerBackendState = {
            memberships: [
                { backendId: 'backend_team', url: TEAM_BACKEND.url, machineId: 'machine_me', pinnedCa: true },
            ],
            links: [{ projectId: 'project', backendId: 'backend_team', spaceId: 'space' }],
        };
        await start({ 'PATCH /v1/machines/machine_me': ok({}) }, state);
        await disableRemoteControl(store, TEAM_BACKEND, { id: 'machine_me' });
        expect(bridge.request).toHaveBeenCalledWith(
            expect.objectContaining({
                method: 'PATCH',
                path: '/v1/machines/machine_me',
                body: { controllerRequired: false },
            })
        );
        expect(daemon.leaveBackendWorker).not.toHaveBeenCalled();
        expect(store.worker).toEqual(state);
    });

    it('leaves an existing device paired when the remote access update is unavailable', async () => {
        await start(
            { 'GET /v1/machines': ok([machine({ id: 'machine_me', name: 'My Mac' })]) },
            {
                memberships: [
                    { backendId: 'backend_team', url: TEAM_BACKEND.url, machineId: 'machine_me', pinnedCa: true },
                ],
                links: [],
            }
        );

        await expect(enableRemoteControl(store, TEAM_BACKEND)).rejects.toMatchObject({ status: 404 });
        expect(daemon.pairBackendWorker).not.toHaveBeenCalled();
    });
});

describe('linking a Space to a backend Space', () => {
    it('picks the Space, pairs, grants the machine the Space, then links, in that order', async () => {
        await start();

        const result = await linkProjectToBackend(store, 'p1', { connection: TEAM_BACKEND, space: { id: 's1' } });

        expect(result).toEqual({ ok: true });
        const requestAt = (path: string) =>
            bridge.request.mock.invocationCallOrder[
                bridge.request.mock.calls.findIndex(([request]) => request.path === path)
            ]!;
        const steps = [
            requestAt('/v1/pairings'),
            daemon.pairBackendWorker.mock.invocationCallOrder[0]!,
            daemon.linkProjectToBackend.mock.invocationCallOrder[0]!,
        ];

        expect(steps).toEqual([...steps].sort((a, b) => a - b));
        expect(daemon.linkProjectToBackend).toHaveBeenCalledWith('p1', { backendId: 'backend_team', spaceId: 's1' });
        expect(store.linkOf('p1')).toEqual({ projectId: 'p1', backendId: 'backend_team', spaceId: 's1' });
    });

    it('creates the Space first when asked to, and links that one', async () => {
        await start({ 'POST /v1/spaces': ok({ id: 's_new', teamId: 't1', name: 'Site' }) });

        const result = await linkProjectToBackend(store, 'p1', {
            connection: TEAM_BACKEND,
            space: { create: { teamId: 't1', name: 'Site' } },
        });

        expect(result).toEqual({ ok: true });
        expect(bridge.request.mock.calls[0]![0]).toMatchObject({
            method: 'POST',
            path: '/v1/spaces',
            body: { teamId: 't1', name: 'Site' },
        });
        expect(daemon.linkProjectToBackend).toHaveBeenCalledWith('p1', { backendId: 'backend_team', spaceId: 's_new' });
    });

    it('stops at the Space step when the backend refuses it, and touches nothing else', async () => {
        await start({ 'POST /v1/spaces': refused('forbidden', 'Only a team admin can do that') });

        const result = await linkProjectToBackend(store, 'p1', {
            connection: TEAM_BACKEND,
            space: { create: { teamId: 't1', name: 'Site' } },
        });

        expect(result).toEqual({
            ok: false,
            step: 'space',
            message: "Couldn't create the Space on the backend: Only a team admin can do that",
        });
        expect(daemon.pairBackendWorker).not.toHaveBeenCalled();
        expect(daemon.linkProjectToBackend).not.toHaveBeenCalled();
    });

    it('names the pairing step when the daemon refuses the code, and links nothing', async () => {
        await start();
        daemon.pairBackendWorker.mockRejectedValueOnce(new Error('Already paired with another user'));

        const result = await linkProjectToBackend(store, 'p1', { connection: TEAM_BACKEND, space: { id: 's1' } });

        expect(result).toEqual({
            ok: false,
            step: 'pair',
            message: "Couldn't make this computer a machine of the backend: Already paired with another user",
        });
        expect(daemon.linkProjectToBackend).not.toHaveBeenCalled();
    });

    it('names the link step when the daemon refuses the link', async () => {
        await start();
        daemon.linkProjectToBackend.mockRejectedValueOnce(new Error('Unknown project'));

        expect(await linkProjectToBackend(store, 'p1', { connection: TEAM_BACKEND, space: { id: 's1' } })).toEqual({
            ok: false,
            step: 'link',
            message: "Couldn't link the Space: Unknown project",
        });
    });

    it('does not pair again on a second try', async () => {
        await start();
        daemon.linkProjectToBackend.mockRejectedValueOnce(new Error('Busy'));

        await linkProjectToBackend(store, 'p1', { connection: TEAM_BACKEND, space: { id: 's1' } });
        await linkProjectToBackend(store, 'p1', { connection: TEAM_BACKEND, space: { id: 's1' } });

        expect(daemon.pairBackendWorker).toHaveBeenCalledTimes(1);
        expect(store.linkOf('p1')).toBeDefined();
    });
});

describe('leaving a machine', () => {
    it("forgets the membership when the unpaired machine is this computer's own", async () => {
        await start(
            { 'DELETE /v1/machines/machine_me': ok({ ok: true }) },
            {
                memberships: [
                    { backendId: 'backend_team', url: TEAM_BACKEND.url, machineId: 'machine_me', pinnedCa: true },
                ],
                links: [],
            }
        );

        await unpairMachine(store, TEAM_BACKEND, { id: 'machine_me' });

        expect(bridge.leave).toHaveBeenCalledWith(TEAM_BACKEND.id);
        expect(bridge.request).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'DELETE' }));
    });

    it('says so when this computer is disconnected but the backend has not revoked it yet', async () => {
        await start(
            {},
            {
                memberships: [
                    { backendId: 'backend_team', url: TEAM_BACKEND.url, machineId: 'machine_me', pinnedCa: true },
                ],
                links: [],
            }
        );
        bridge.leave.mockResolvedValueOnce({
            ...TEAM_BACKEND,
            revocationPending: { machineId: 'machine_me' },
            detail: 'This computer is disconnected here but still enrolled on the backend',
        });

        await expect(unpairMachine(store, TEAM_BACKEND, { id: 'machine_me' })).rejects.toThrow('still enrolled');
    });

    it('leaves the daemon alone when another machine is unpaired', async () => {
        await start({ 'DELETE /v1/machines/other': ok({ ok: true }) });

        await unpairMachine(store, TEAM_BACKEND, { id: 'other' });

        expect(daemon.leaveBackendWorker).not.toHaveBeenCalled();
        expect(bridge.leave).not.toHaveBeenCalled();
    });
});

describe('canonical task backend choice', () => {
    it('provisions only the automatically paired local backend', async () => {
        bridge = mockBackends([LOCAL, TEAM_BACKEND], {
            // Only the Organization the local user administers takes the new Space.
            'GET /v1/teams': ok([
                { id: 'personal', name: 'Personal', role: 'admin' },
                { id: 'joined', name: 'Joined', role: 'member' },
            ]),
            'POST /v1/spaces': ok({ id: 'new', name: 'New', teamId: 'personal' }),
            'POST /v1/machines/local_machine/spaces': ok({}),
        });
        daemon = mockDaemon({
            memberships: [{ backendId: 'backend_local', machineId: 'local_machine', url: LOCAL.url, pinnedCa: false }],
            links: [],
        });
        store = new Backends();
        await store.start(bridge, daemon.transport).loaded;
        expect(await prepareLocalSpace(store, 'New')).toEqual({ backendId: 'backend_local', spaceId: 'new' });
        expect(bridge.request.mock.calls.find(([request]) => request.method === 'POST')?.[0].body).toEqual({
            teamId: 'personal',
            name: 'New',
        });
        expect(bridge.request.mock.calls.every(([request]) => request.connectionId === 'local')).toBe(true);
        expect(daemon.pairBackendWorker).not.toHaveBeenCalled();
    });

    it('changes only the link to a previously authorized Space on a second backend', async () => {
        await start(
            {
                'GET /v1/spaces': ok([{ id: 's1', teamId: 't1', name: 'New' }]),
            },
            {
                memberships: [
                    { backendId: 'backend_team', machineId: 'machine_me', url: TEAM_BACKEND.url, pinnedCa: true },
                ],
                links: [{ projectId: 'p1', backendId: 'backend_local', spaceId: 'old' }],
            }
        );
        expect(await selectAuthorizedSpace(store, 'p1', { connection: TEAM_BACKEND, space: { id: 's1' } })).toEqual({
            ok: true,
        });
        expect(store.linkOf('p1')).toEqual({ projectId: 'p1', backendId: 'backend_team', spaceId: 's1' });
        expect(bridge.request.mock.calls.every(([request]) => request.method === 'GET')).toBe(true);
        expect(daemon.pairBackendWorker).not.toHaveBeenCalled();
    });

    it('provisions a remote Space for owned machines without posting per-machine grants', async () => {
        await start({
            'GET /v1/teams': ok([
                { id: 'personal', name: 'Personal', role: 'admin' },
                { id: 'org', name: 'Acme', role: 'owner' },
            ]),
            'POST /v1/spaces': ok({ id: 'remote_space', name: 'Cloud Space', teamId: 'personal' }),
        });

        expect(await prepareRemoteSpace(store, TEAM_BACKEND, 'Cloud Space')).toEqual({
            backendId: TEAM_BACKEND.backendId,
            spaceId: 'remote_space',
        });

        const grants = bridge.request.mock.calls
            .filter(([req]) => req.method === 'POST' && req.path.includes('/machines/') && req.path.endsWith('/spaces'))
            .map(([req]) => req.path);
        expect(grants).toEqual([]);
    });
});

describe('renaming a machine', () => {
    it('trims the name, updates the backend, and refreshes the directory', async () => {
        const renamed = machine({ id: 'machine_other', name: 'Renamed box', platform: 'linux' });
        let machines = [machine({ id: 'machine_other', name: 'Old box', platform: 'linux' })];
        await start({
            'GET /v1/machines': () => ok(machines),
            'PATCH /v1/machines/machine_other': req => {
                const body = req.body as { name?: string };
                machines = [{ ...renamed, name: body.name ?? renamed.name }];
                return ok(machines[0]!);
            },
        });

        const result = await renameMachine(store, TEAM_BACKEND, { id: 'machine_other' }, '  Renamed box  ');

        expect(result.name).toBe('Renamed box');
        expect(bridge.request).toHaveBeenCalledWith(
            expect.objectContaining({
                method: 'PATCH',
                path: '/v1/machines/machine_other',
                body: { name: 'Renamed box' },
            })
        );
        expect(store.directories.get(TEAM_BACKEND.id)?.machines.find(m => m.id === 'machine_other')?.name).toBe(
            'Renamed box'
        );
    });

    it('keeps the renamed machine when the follow-up directory read is superseded or fails', async () => {
        await start({
            'GET /v1/machines': ok([machine({ id: 'machine_other', name: 'Old box', platform: 'linux' })]),
            'PATCH /v1/machines/machine_other': ok(
                machine({ id: 'machine_other', name: 'Renamed box', platform: 'linux' })
            ),
        });
        await store.refreshDirectory(TEAM_BACKEND);
        bridge.request.mockImplementation(async req => {
            if (req.method === 'PATCH') {
                return ok(machine({ id: 'machine_other', name: 'Renamed box', platform: 'linux' }));
            }
            return refused('unavailable', 'Temporary outage');
        });

        const result = await renameMachine(store, TEAM_BACKEND, { id: 'machine_other' }, 'Renamed box');

        expect(result.name).toBe('Renamed box');
        expect(store.directories.get(TEAM_BACKEND.id)?.machines.find(m => m.id === 'machine_other')?.name).toBe(
            'Renamed box'
        );
    });

    it.each(['   ', 'a'.repeat(201)])('rejects invalid name %# without sending a PATCH', async input => {
        await start();

        await expect(renameMachine(store, TEAM_BACKEND, { id: 'machine_other' }, input)).rejects.toThrow();
        expect(bridge.request).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'PATCH' }));
    });

    it('rejects when the connected account changes during the rename', async () => {
        await start({
            'GET /v1/machines': ok([machine({ id: 'machine_other', name: 'Old box', platform: 'linux' })]),
        });
        let resolvePatch: (value: unknown) => void = () => undefined;
        bridge.request.mockImplementationOnce(
            async () => new Promise(resolve => (resolvePatch = resolve as typeof resolvePatch))
        );

        const pending = renameMachine(store, TEAM_BACKEND, { id: 'machine_other' }, 'Renamed box');
        bridge.send([{ ...TEAM_BACKEND, user: { id: 'another-account', name: 'Other' } }]);
        resolvePatch(ok(machine({ id: 'machine_other', name: 'Renamed box', platform: 'linux' })));

        await expect(pending).rejects.toThrow();
    });

    it('fails when the PATCH response does not match the requested name', async () => {
        await start({
            'GET /v1/machines': ok([machine({ id: 'machine_other', name: 'Old box', platform: 'linux' })]),
            'PATCH /v1/machines/machine_other': ok(
                machine({ id: 'machine_other', name: 'Old box', platform: 'linux' })
            ),
        });

        await expect(renameMachine(store, TEAM_BACKEND, { id: 'machine_other' }, 'Renamed box')).rejects.toThrow();
    });
});

describe('syncing a Space to another backend', () => {
    async function migrate(memoryRoutes: Record<string, Answer>) {
        const daemon = mockDaemon({
            memberships: [
                { backendId: LOCAL.backendId!, url: LOCAL.url, machineId: 'm_mac', pinnedCa: false },
                { backendId: TEAM_BACKEND.backendId!, url: TEAM_BACKEND.url, machineId: 'm_mac', pinnedCa: false },
            ],
            links: [{ projectId: 'p1', backendId: LOCAL.backendId!, spaceId: 's_local' }],
        });
        const bridge = mockBackends([LOCAL, TEAM_BACKEND], {
            'GET /v1/spaces/s_local/tasks': ok({ prefix: 'WEB', statuses: [], labels: [], tasks: [] }),
            'GET /v1/spaces/s_local/archive?limit=100': ok({ tasks: [], nextCursor: null }),
            'GET /v1/teams': ok([{ id: 't1', name: 'Design', role: 'owner' }]),
            'POST /v1/spaces': ok({ id: 's_cloud', teamId: 't1', name: 'Website' }),
            'GET /v1/machines': ok([]),
            'POST /v1/machines/m_mac/spaces': ok({ ok: true }),
            'POST /v1/spaces/s_cloud/import': ok({ imported: 0 }),
            ...memoryRoutes,
        });
        const backends = new Backends();
        const started = backends.start(bridge, daemon.transport);

        await started.loaded;
        await backends.refreshWorker();

        const result = await migrateSpaceToBackend(backends, {
            projectId: 'p1',
            projectName: 'Website',
            targetConnection: TEAM_BACKEND,
            teamId: 't1',
        });

        started.stop();

        return { result, bridge, daemon };
    }

    it('arrives with the notes of its agent memory', async () => {
        const note = {
            id: 'n1',
            name: 'deploy-target',
            description: 'Deploys from main',
            type: 'project',
            body: 'Every merge publishes',
            revision: 3,
            author: { kind: 'user', userId: ME.id },
            createdAt: 1,
            updatedAt: 2,
        };
        const imported: unknown[] = [];
        const { result, daemon } = await migrate({
            'GET /v1/spaces/s_local/memory': ok({ notes: [{ ...note, body: undefined }] }),
            'GET /v1/spaces/s_local/memory/n1': ok(note),
            'POST /v1/spaces/s_cloud/memory/import': request => {
                imported.push(request.body);
                return ok({ imported: 1, skipped: [] });
            },
        });

        expect(result).toEqual({ ok: true });
        expect(imported).toEqual([
            {
                notes: [
                    {
                        name: 'deploy-target',
                        description: 'Deploys from main',
                        type: 'project',
                        body: 'Every merge publishes',
                    },
                ],
            },
        ]);
        expect(daemon.linkProjectToBackend).toHaveBeenCalledWith('p1', {
            backendId: 'backend_team',
            spaceId: 's_cloud',
        });
    });

    it('links the project even when copying its notes fails', async () => {
        const { result, daemon } = await migrate({
            'GET /v1/spaces/s_local/memory': refused('unavailable', 'Down', 503),
        });

        expect(result).toEqual({ ok: true });
        expect(daemon.linkProjectToBackend).toHaveBeenCalledWith('p1', {
            backendId: 'backend_team',
            spaceId: 's_cloud',
        });
    });

    it('still syncs from a backend that has no memory', async () => {
        const { result, bridge } = await migrate({});

        expect(result).toEqual({ ok: true });
        expect(bridge.request).not.toHaveBeenCalledWith(
            expect.objectContaining({ path: '/v1/spaces/s_cloud/memory/import' })
        );
    });
});
