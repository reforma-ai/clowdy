import { beforeEach, describe, expect, it } from 'vitest';

import { Backends } from './backendsStore';
import { DOWN, LOCAL, machine, mockBackends, mockDaemon, ok, refused, TEAM_BACKEND } from './testing';

let store: Backends;

beforeEach(() => {
    store = new Backends();
});

describe('Backends store', () => {
    it('has nothing to follow without a bridge', async () => {
        const started = store.start(undefined);

        await started.loaded;

        expect(store.available).toBe(false);
        expect(store.connections).toEqual([]);
    });

    it('reads the list, follows its changes, and lists the connected ones that know their backend', async () => {
        const bridge = mockBackends([LOCAL, DOWN]);
        const started = store.start(bridge);

        await started.loaded;

        expect(store.loaded).toBe(true);
        expect(store.connected.map(connection => connection.id)).toEqual(['local']);

        bridge.send([LOCAL, TEAM_BACKEND]);

        expect(store.connected.map(connection => connection.id)).toEqual(['local', 'team']);

        started.stop();
        expect(bridge.onChange).toHaveBeenCalledTimes(1);
    });

    it('prefers a change that came during the first read', async () => {
        const bridge = mockBackends([LOCAL]);
        const started = store.start(bridge);

        bridge.send([LOCAL, TEAM_BACKEND]);
        await started.loaded;

        expect(store.connections).toHaveLength(2);
    });

    it('says the first read failed', async () => {
        const bridge = mockBackends([LOCAL]);

        bridge.list.mockRejectedValueOnce(new Error('no'));
        await store.start(bridge).loaded;

        expect(store.readFailed).toBe(true);
        expect(store.loaded).toBe(false);
    });

    it('reads the machines and teams of each connected backend, and drops a backend that went away', async () => {
        const bridge = mockBackends([LOCAL, TEAM_BACKEND], {
            'GET /v1/machines': ok([machine({ id: 'm1', name: 'Mac' })]),
            'GET /v1/teams': ok([{ id: 't1', name: 'Design' }]),
        });

        await store.start(bridge, mockDaemon().transport).loaded;
        await store.refresh();

        expect([...store.directories.keys()]).toEqual(['local', 'team']);
        expect(store.directories.get('team')).toEqual({
            machines: [expect.objectContaining({ id: 'm1' })],
            teams: [{ id: 't1', name: 'Design' }],
        });

        bridge.send([LOCAL]);

        expect([...store.directories.keys()]).toEqual(['local']);
    });

    it('keeps the last machines and says why a read failed', async () => {
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/machines': ok([machine({ id: 'm1', name: 'Mac' })]),
            'GET /v1/teams': ok([]),
        });

        await store.start(bridge).loaded;
        await store.refreshDirectory(TEAM_BACKEND);
        bridge.request.mockResolvedValue({ ok: false, status: 0, error: 'unreachable' });
        await store.refreshDirectory(TEAM_BACKEND);

        expect(store.directories.get('team')).toMatchObject({
            machines: [expect.objectContaining({ id: 'm1' })],
            error: "Couldn't read the machines: Can't reach the backend",
        });
    });

    it('lets the machines in when only the teams fail, keeps the teams it knew and says so', async () => {
        let teamsDown = false;
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/machines': ok([machine({ id: 'm1', name: 'Mac' })]),
            'GET /v1/teams': () => (teamsDown ? refused('forbidden', 'Not now') : ok([{ id: 't1', name: 'Design' }])),
        });

        await store.start(bridge).loaded;
        await store.refreshDirectory(TEAM_BACKEND);
        teamsDown = true;
        bridge.request.mockImplementationOnce(async () => ok([machine({ id: 'm2', name: 'Box' })]));
        await store.refreshDirectory(TEAM_BACKEND);

        expect(store.directories.get('team')).toEqual({
            machines: [expect.objectContaining({ id: 'm2' })],
            teams: [{ id: 't1', name: 'Design' }],
            error: "Couldn't read the teams: Not now",
        });
    });

    it('drops an answer that comes after a newer read', async () => {
        const answers: ((value: unknown) => void)[] = [];
        const bridge = mockBackends([TEAM_BACKEND], { 'GET /v1/teams': ok([]) });

        bridge.request.mockImplementation(async request =>
            request.path === '/v1/machines'
                ? new Promise(resolve => answers.push(resolve as (value: unknown) => void))
                : ok([])
        );
        await store.start(bridge).loaded;

        const older = store.refreshDirectory(TEAM_BACKEND);
        const newer = store.refreshDirectory(TEAM_BACKEND);

        answers[1]!(ok([machine({ id: 'new', name: 'New' })]));
        await newer;
        answers[0]!(ok([machine({ id: 'old', name: 'Old' })]));
        await older;

        expect(store.directories.get('team')?.machines.map(item => item.id)).toEqual(['new']);
    });

    it('drops an answer for a connection that went away or now serves another backend', async () => {
        let answer: (value: unknown) => void = () => undefined;
        const bridge = mockBackends([LOCAL, TEAM_BACKEND], {
            'GET /v1/machines': ok([machine({ id: 'm1', name: 'Mac' })]),
            'GET /v1/teams': ok([]),
        });

        await store.start(bridge).loaded;
        await store.refreshDirectory(LOCAL);

        bridge.send([{ ...LOCAL, backendId: 'backend_reset' }, TEAM_BACKEND]);
        expect(store.directories.has('local')).toBe(false);

        bridge.request.mockImplementationOnce(async () => new Promise(resolve => (answer = resolve as typeof answer)));
        const read = store.refreshDirectory(TEAM_BACKEND);

        bridge.send([LOCAL]);
        answer(ok([machine({ id: 'm1', name: 'Mac' })]));
        await read;

        expect(store.directories.has('team')).toBe(false);
    });

    it('isolates two backend directories and discards old account results after sign-in changes', async () => {
        const bridge = mockBackends([LOCAL, TEAM_BACKEND], {
            'GET /v1/machines': request => ok([machine({ id: request.connectionId, name: request.connectionId })]),
            'GET /v1/teams': ok([]),
        });
        await store.start(bridge).loaded;
        await store.refresh();
        expect(store.directories.get('local')?.machines[0]?.id).toBe('local');
        expect(store.directories.get('team')?.machines[0]?.id).toBe('team');
        let answer: (value: unknown) => void = () => undefined;
        bridge.request.mockImplementationOnce(async () => new Promise(resolve => (answer = resolve as typeof answer)));
        const read = store.refreshDirectory(TEAM_BACKEND);
        bridge.send([LOCAL, { ...TEAM_BACKEND, user: { id: 'other-account', name: 'Other' } }]);
        expect(store.directories.has('team')).toBe(false);
        bridge.send([LOCAL, TEAM_BACKEND]);
        answer(ok([machine({ id: 'private-old-account', name: 'Private' })]));
        await read;
        expect(store.directories.has('team')).toBe(false);
        expect(store.directories.get('local')?.machines[0]?.id).toBe('local');
    });

    it('throws the backend reason, or words for its error code', async () => {
        const bridge = mockBackends([TEAM_BACKEND], {
            'POST /v1/spaces': refused('forbidden', 'Only a team admin can do that'),
            'GET /v1/spaces': refused('unauthorized', undefined, 401),
        });

        await store.start(bridge).loaded;

        await expect(store.request('team', 'POST', '/v1/spaces', {})).rejects.toThrow('Only a team admin can do that');
        await expect(store.request('team', 'GET', '/v1/spaces')).rejects.toThrow('The backend refused the credential');
    });

    it('finds the link of a project and the connection of a backend', async () => {
        const daemon = mockDaemon({
            memberships: [],
            links: [{ projectId: 'p1', backendId: 'backend_team', spaceId: 's1' }],
        });

        await store.start(mockBackends([LOCAL, TEAM_BACKEND]), daemon.transport).loaded;
        await store.refreshWorker();

        expect(store.linkOf('p1')?.spaceId).toBe('s1');
        expect(store.linkOf('p2')).toBeUndefined();
        expect(store.connectionOfBackend('backend_team')?.id).toBe('team');
    });

    it('says the daemon read failed and keeps what it had', async () => {
        const daemon = mockDaemon();

        await store.start(mockBackends([LOCAL]), daemon.transport).loaded;
        daemon.getBackendWorker.mockRejectedValueOnce(new Error('down'));
        await store.refreshWorker();

        expect(store.workerFailed).toBe(true);
    });

    it('knows the routed chats only once a read answers with them', async () => {
        const daemon = mockDaemon({ memberships: [], links: [] });

        await store.start(mockBackends([LOCAL]), daemon.transport).loaded;
        expect(store.workerChats).toBe('loading');
        daemon.getBackendWorker.mockRejectedValueOnce(new Error('down'));
        await store.refreshWorker();
        expect(store.workerChats).toBe('failed');
        await store.refreshWorker();
        // An older daemon answers without the routed chats: still not known.
        expect(store.workerChats).toBe('failed');
        daemon.getBackendWorker.mockResolvedValueOnce({ memberships: [], links: [], chats: [] });
        await store.refreshWorker();
        expect(store.workerChats).toBe('ready');
        // A later failed read keeps what was known.
        daemon.getBackendWorker.mockRejectedValueOnce(new Error('down'));
        await store.refreshWorker();
        expect(store.workerChats).toBe('ready');
    });
});
