import { runInAction } from 'mobx';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Backends } from '../backends/backendsStore';
import { fixtureBackends } from '../backends/fixtureBackends';
import { mockDaemon } from '../backends/testing';
import { MemorySettingsStore, personalHomeOf } from './memoryDelivery';

import type { BackendConnection } from '../../bridge/backends';
import type { Transport } from '../../daemon/transport';

const stops: Array<() => void> = [];

afterEach(() => {
    stops.splice(0).forEach(stop => stop());
});

async function start({ refuse = false } = {}) {
    const bridge = fixtureBackends();
    const daemon = mockDaemon({
        memberships: [],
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

    return { bridge, daemon, command, backends, memory, transport };
}

const homeCalls = (command: ReturnType<typeof vi.fn>) =>
    command.mock.calls
        .map(([sent]) => sent as { personalBackendId?: string })
        .filter(sent => sent.personalBackendId !== undefined)
        .map(sent => sent.personalBackendId);

const setConnections = (backends: Backends, change: (c: BackendConnection) => BackendConnection) =>
    runInAction(() => backends.apply(backends.connections.map(change)));

describe('the personal memory home', () => {
    it('is the active remote while the user is signed in to it, and nothing otherwise', async () => {
        const { backends, bridge } = await start();

        expect(personalHomeOf(backends)?.id).toBe('team');

        setConnections(backends, c => (c.id === 'team' ? { ...c, status: 'signedOut', user: null } : c));

        expect(personalHomeOf(backends)).toBeUndefined();
    });
});

describe('telling the daemon', () => {
    it('pairs with the remote home, and tells the daemon once', async () => {
        const { memory, command, daemon, transport } = await start();

        memory.connect({ enabled: true, personalBackendId: null }, transport);
        await vi.waitFor(() => expect(homeCalls(command)).toEqual(['backend_team']));
        await memory.deliver();

        expect(daemon.pairBackendWorker).toHaveBeenCalledTimes(1);
        expect(command).toHaveBeenCalledWith({ type: 'settings.setMemory', personalBackendId: 'backend_team' });
        expect(memory.settings).toEqual({ enabled: true, personalBackendId: 'backend_team' });

        await memory.deliver();
        expect(homeCalls(command)).toEqual(['backend_team']);
    });

    it('keeps the home it told the daemon through a sign-out and the next sign-in', async () => {
        const { memory, command, bridge, backends, transport } = await start();

        memory.connect({ enabled: true, personalBackendId: null }, transport);
        await vi.waitFor(() => expect(homeCalls(command)).toEqual(['backend_team']));

        await bridge.signOut('team');
        await memory.deliver();
        expect(personalHomeOf(backends)).toBeUndefined();

        setConnections(backends, c => (c.id === 'team' ? { ...c, status: 'connected' } : c));
        await memory.deliver();
        expect(homeCalls(command)).toEqual(['backend_team']);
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
