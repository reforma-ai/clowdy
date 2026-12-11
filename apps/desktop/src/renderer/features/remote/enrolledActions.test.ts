import { afterEach, expect, it, vi } from 'vitest';

import { Backends } from '../backends/backendsStore';
import { machine, mockBackends, ok, TEAM_BACKEND } from '../backends/testing';
import { sameDaemonSelection } from './daemonSelection';
import { openEnrolledWorkspace } from './enrolledActions';
import { remoteEnvironments } from './remoteStore';

import type { RemoteBridge } from '../../../shared/remote';

afterEach(() => {
    remoteEnvironments.start(undefined);
});

it('opens only a canonical authorized online machine and sends only IDs', async () => {
    const item = machine({ id: 'm', name: 'VPS', workspace: { access: 'granted' } });
    const bridge = mockBackends([TEAM_BACKEND], { 'GET /v1/machines': ok([item]), 'GET /v1/teams': ok([]) });
    const store = new Backends();
    const run = store.start(bridge);
    await run.loaded;
    const connectEnrolled = vi.fn(async () => undefined);
    remoteEnvironments.bridge = { connectEnrolled } as unknown as RemoteBridge;
    try {
        await openEnrolledWorkspace(store, TEAM_BACKEND, 'm');
        expect(connectEnrolled).toHaveBeenCalledExactlyOnceWith(TEAM_BACKEND.id, 'm');
        item.workspace = { access: 'none' };
        await expect(openEnrolledWorkspace(store, TEAM_BACKEND, 'm')).rejects.toThrow('Workspace unavailable');
        item.workspace = { access: 'owner' };
        item.online = false;
        await expect(openEnrolledWorkspace(store, TEAM_BACKEND, 'm')).rejects.toThrow('Workspace unavailable');
        bridge.send([{ ...TEAM_BACKEND, user: { id: 'other', name: 'Other' } }]);
        await expect(openEnrolledWorkspace(store, TEAM_BACKEND, 'm')).rejects.toThrow('account changed');
        expect(connectEnrolled).toHaveBeenCalledOnce();
    } finally {
        run.stop();
    }
});

it('rejects older shells rather than claiming a connection', async () => {
    await expect(openEnrolledWorkspace(new Backends(), TEAM_BACKEND, 'm')).rejects.toThrow('cannot open');
});

it('reuses address rotation only for the same trusted mode and full identity', () => {
    const selection = { connectionId: 'c', backendId: 'b', userId: 'u', machineId: 'm' };
    const address = { url: 'http://localhost:1', token: 't', mode: 'enrolled-http-sse' as const, selection };
    expect(sameDaemonSelection(address, { ...address, url: 'http://localhost:2', token: 'new' })).toBe(true);
    for (const key of ['connectionId', 'backendId', 'userId', 'machineId'] as const)
        expect(sameDaemonSelection(address, { ...address, selection: { ...selection, [key]: 'other' } })).toBe(false);
    expect(sameDaemonSelection(address, { url: address.url, token: 't' })).toBe(false);
    expect(sameDaemonSelection({ ...address, selection: undefined }, { ...address, selection: undefined })).toBe(false);
    expect(sameDaemonSelection({ url: 'a', token: 't' }, { url: 'b', token: 'new' })).toBe(true);
});
