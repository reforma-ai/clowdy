import { runInAction } from 'mobx';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Backends } from '../backends/backendsStore';
import { fixtureBackends } from '../backends/fixtureBackends';
import { LOCAL, mockDaemon } from '../backends/testing';
import { MemorySettingsStore, personalHomeOf } from './memoryDelivery';

import type { MemoryNoteSummary } from '@clowdy/protocol';
import type { BackendConnection, BackendsBridge } from '../../bridge/backends';
import type { Transport } from '../../daemon/transport';

const stops: Array<() => void> = [];

afterEach(() => {
    stops.splice(0).forEach(stop => stop());
});

async function start({ refuse = false } = {}) {
    const bridge = fixtureBackends();
    const original = bridge.request.bind(bridge);
    const request = vi.spyOn(bridge, 'request');
    const daemon = mockDaemon({
        memberships: [{ backendId: LOCAL.backendId!, url: LOCAL.url, machineId: 'm_local', pinnedCa: false }],
        links: [],
    });
    const command = vi.fn(async () =>
        refuse
            ? { ok: false as const, requestId: 'r', error: { code: 'invalid' as const, message: 'No' } }
            : { ok: true as const, requestId: 'r', data: {} }
    );
    const transport = Object.assign(daemon.transport, { command }) as Transport;
    const backends = new Backends();
    const started = backends.start(bridge, transport);

    await started.loaded;
    await backends.refreshWorker();

    const memory = new MemorySettingsStore(backends);

    stops.push(started.stop, () => memory.dispose());

    return { bridge, original, request, daemon, command, backends, memory, transport };
}

const personalNames = async (bridge: BackendsBridge, connectionId: string) => {
    const response = await bridge.request<{ notes: MemoryNoteSummary[] }>({
        connectionId,
        method: 'GET',
        path: '/v1/memory',
    });

    return response.ok ? response.body.notes.map(note => note.name) : [];
};

const homeCalls = (command: ReturnType<typeof vi.fn>) =>
    command.mock.calls
        .map(([sent]) => sent as { personalBackendId?: string })
        .filter(sent => sent.personalBackendId !== undefined)
        .map(sent => sent.personalBackendId);

const setConnections = (backends: Backends, change: (c: BackendConnection) => BackendConnection) =>
    runInAction(() => backends.apply(backends.connections.map(change)));

describe('the personal memory home', () => {
    it('is the active remote while the user is signed in to it, and this computer otherwise', async () => {
        const { backends, bridge } = await start();

        expect(personalHomeOf(backends)?.id).toBe('team');

        setConnections(backends, c => (c.id === 'team' ? { ...c, status: 'signedOut', user: null } : c));

        expect(personalHomeOf(backends)?.id).toBe('local');
    });
});

describe('telling the daemon', () => {
    it('pairs with the remote home, tells the daemon, and moves the local personal notes there once', async () => {
        const { memory, command, daemon, bridge, request, transport } = await start();

        memory.connect({ enabled: true, personalBackendId: null }, transport);
        await vi.waitFor(() => expect(homeCalls(command)).toEqual(['backend_team']));
        await memory.deliver();

        expect(daemon.pairBackendWorker).toHaveBeenCalledTimes(1);
        expect(command).toHaveBeenCalledWith({ type: 'settings.setMemory', personalBackendId: 'backend_team' });
        expect(memory.settings).toEqual({ enabled: true, personalBackendId: 'backend_team' });
        expect(await personalNames(bridge, 'team')).toEqual(['role', 'prefers-short-replies']);
        expect(await personalNames(bridge, 'local')).toEqual([]);

        await memory.deliver();

        const imports = request.mock.calls.filter(([sent]) => sent.path === '/v1/memory/import');
        expect(imports).toHaveLength(1);
        expect(imports[0]![0].connectionId).toBe('team');
    });

    it('keeps a local note whose name the remote already has, and the remote one stays as it is', async () => {
        const { memory, bridge, transport } = await start();

        await bridge.request({
            connectionId: 'team',
            method: 'POST',
            path: '/v1/memory',
            body: { name: 'role', description: 'Set on the Cloud', type: 'user', body: 'Remote' },
        });
        memory.connect({ enabled: true, personalBackendId: null }, transport);
        await vi.waitFor(() => expect(memory.settings?.personalBackendId).toBe('backend_team'));
        await memory.deliver();

        expect(await personalNames(bridge, 'local')).toEqual(['role']);
        const remote = await bridge.request<{ notes: MemoryNoteSummary[] }>({
            connectionId: 'team',
            method: 'GET',
            path: '/v1/memory',
        });
        expect(remote.ok && remote.body.notes.find(note => note.name === 'role')?.description).toBe('Set on the Cloud');
    });

    it('does not offer a refused local note again until it changes', async () => {
        const { memory, bridge, request, transport } = await start();

        await bridge.request({
            connectionId: 'team',
            method: 'POST',
            path: '/v1/memory',
            body: { name: 'role', description: 'Set on the Cloud', type: 'user', body: 'Remote' },
        });
        memory.connect({ enabled: true, personalBackendId: null }, transport);
        await vi.waitFor(() => expect(memory.settings?.personalBackendId).toBe('backend_team'));
        await memory.deliver();
        await memory.deliver();

        const imports = () => request.mock.calls.filter(([sent]) => sent.path === '/v1/memory/import');
        expect(imports()).toHaveLength(1);

        await bridge.request({
            connectionId: 'local',
            method: 'PATCH',
            path: '/v1/memory/role',
            body: { description: 'Changed here' },
        });
        await memory.deliver();

        expect(imports()).toHaveLength(2);
        expect(await personalNames(bridge, 'local')).toEqual(['role']);
    });

    it('keeps a local note that changed after it was copied instead of deleting the edit', async () => {
        const { memory, bridge, original: send, request, transport } = await start();
        let edited = false;

        request.mockImplementation(async sent => {
            const answer = await send(sent);
            // An agent edits a local note right after the import was answered.
            if (sent.path === '/v1/memory/import' && !edited) {
                edited = true;
                await send({
                    connectionId: 'local',
                    method: 'PATCH',
                    path: '/v1/memory/role',
                    body: { description: 'Edited meanwhile' },
                });
            }
            return answer as never;
        });

        memory.connect({ enabled: true, personalBackendId: null }, transport);
        await vi.waitFor(() => expect(memory.settings?.personalBackendId).toBe('backend_team'));
        await memory.deliver();

        expect(await personalNames(bridge, 'local')).toEqual(['role']);
        expect(await personalNames(bridge, 'team')).toEqual(['role', 'prefers-short-replies']);
    });

    it('tells the daemon this computer on sign-out and the remote again on sign-in', async () => {
        const { memory, command, bridge, backends, transport } = await start();

        memory.connect({ enabled: true, personalBackendId: null }, transport);
        await vi.waitFor(() => expect(homeCalls(command)).toEqual(['backend_team']));

        await bridge.signOut('team');
        await vi.waitFor(() => expect(homeCalls(command)).toEqual(['backend_team', 'backend_local']));
        expect(personalHomeOf(backends)?.id).toBe('local');

        setConnections(backends, c => (c.id === 'team' ? { ...c, status: 'connected' } : c));
        await vi.waitFor(() => expect(homeCalls(command)).toEqual(['backend_team', 'backend_local', 'backend_team']));
    });

    it('sends nothing when the daemon already knows the home, and nothing to a daemon without memory', async () => {
        const known = await start();

        known.memory.connect({ enabled: true, personalBackendId: 'backend_team' }, known.transport);
        await known.memory.deliver();
        expect(homeCalls(known.command)).toEqual([]);

        const older = await start();

        older.memory.connect(undefined, older.transport);
        await older.memory.deliver();
        expect(older.command).not.toHaveBeenCalled();
        expect(older.memory.supported).toBe(false);
    });
});

describe('the memory switch', () => {
    it('sends the switch and keeps it', async () => {
        const { memory, command, transport } = await start();

        memory.connect({ enabled: true, personalBackendId: 'backend_team' }, transport);

        expect(await memory.setEnabled(false)).toBe(true);
        expect(command).toHaveBeenCalledWith({ type: 'settings.setMemory', enabled: false });
        expect(memory.enabled).toBe(false);
    });

    it('puts the switch back when the daemon refuses it', async () => {
        const { memory, transport } = await start({ refuse: true });

        memory.connect({ enabled: true, personalBackendId: 'backend_team' }, transport);

        expect(await memory.setEnabled(false)).toBe(false);
        expect(memory.enabled).toBe(true);
    });
});
