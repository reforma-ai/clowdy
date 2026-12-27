// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { RootStore } from '../../stores';
import { Backends } from './backendsStore';
import { CLOUD_IN, machine, mockBackends, ok } from './testing';

const LINK = { projectId: FIXTURE_PROJECT_ID, backendId: 'backend_cloud', spaceId: 'space_site' };
let root: RootStore;
let stop: () => void;

afterEach(() => {
    root.dispose();
    stop();
});

/** This computer and a server that both hold the Space, which the account calls `name.current`. */
async function start(access: 'owner' | 'none' = 'owner') {
    const name = { current: 'Car Rental' };
    const device = (isLocal: boolean) => {
        const base = new FixtureTransport({ data: createFixtureData() });
        const getRootSnapshot = base.getRootSnapshot.bind(base);
        return Object.assign(
            overrideTransport(base, {
                getRootSnapshot: async () => ({ ...(await getRootSnapshot()), spaceLinks: [LINK] }),
            }),
            { isLocal }
        );
    };
    const mac = device(true);
    const server = device(false);
    const backends = new Backends();
    const started = backends.start(
        mockBackends([CLOUD_IN], {
            'GET /v1/machines': () => ok([machine({ id: 'm_server', name: 'Server', workspace: { access } })]),
            'GET /v1/spaces': () => ok([{ id: 'space_site', teamId: 'team', name: name.current }]),
            'GET /v1/teams': ok([{ id: 'team', name: 'Team', role: 'admin' }]),
        }),
        mac
    );
    stop = started.stop;
    await started.loaded;
    root = new RootStore(mac, {
        backends,
        ensureWorkspace: async () => ({
            daemonId: 'enrolled:cloud:m_server',
            url: 'http://127.0.0.1:49999',
            token: 'tok',
            status: 'connected',
        }),
        createEnrolledTransport: () => server,
    });
    await root.load();
    await backends.refresh();
    await root.openEnrolledDaemon({ connectionId: 'cloud', machineId: 'm_server' });
    const nameOn = async (transport: typeof mac) =>
        (await transport.getRootSnapshot()).projects.find(({ id }) => id === FIXTURE_PROJECT_ID)?.name;
    return { name, mac, server, nameOn };
}

it('gives a Space renamed in the account the new name on every device of the user', async () => {
    const { name, mac, server, nameOn } = await start();
    name.current = 'Shop';
    await root.refreshSharedSpaces(true);

    await vi.waitFor(async () => {
        expect(await nameOn(mac)).toBe('Shop');
        expect(await nameOn(server)).toBe('Shop');
    });
});

it('leaves the device of someone else alone, and asks one that refuses only once for a name', async () => {
    const { name, mac, server, nameOn } = await start('none');
    const refused = vi.spyOn(mac, 'command').mockRejectedValue(new Error('refused'));
    const other = vi.spyOn(server, 'command');
    name.current = 'Shop';
    await root.refreshSharedSpaces(true);
    await root.refreshSharedSpaces(true);

    expect(refused.mock.calls.filter(([command]) => command.type === 'project.update')).toHaveLength(1);
    expect(other).not.toHaveBeenCalled();
    expect(await nameOn(server)).not.toBe('Shop');
});
