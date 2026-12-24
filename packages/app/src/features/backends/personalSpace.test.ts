import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Backends } from './backendsStore';
import { watchPersonalSpace } from './personalSpace';
import { CLOUD_IN, CLOUD_OUT, type MockBackends, mockBackends, mockDaemon, ok, refused, TEAM_BACKEND } from './testing';

import type { Project, WorkerBackendState } from '@clowdy/protocol';
import type { BackendConnection, BackendResponse } from '../../bridge/backends';

const PERSONAL = { id: 'p_personal', name: 'Personal', personal: true } as Project;
const SPACE = { id: 's_personal', teamId: 'org_max', name: 'Personal' };
const LINK = { projectId: 'p_personal', backendId: 'backend_team', spaceId: 's_personal' };
const MEMBER = { backendId: 'backend_team', url: TEAM_BACKEND.url, machineId: 'machine_me', pinnedCa: true };

let backends: Backends;
let bridge: MockBackends;
let daemon: ReturnType<typeof mockDaemon>;
let stops: (() => void)[];
let answerSpace: () => BackendResponse;
const onLinked = vi.fn();
const onFailure = vi.fn();

async function start(
    connections: BackendConnection[] = [CLOUD_OUT, TEAM_BACKEND],
    state: WorkerBackendState = { memberships: [], links: [] }
) {
    bridge = mockBackends(connections, {
        'GET /v1/directory': ok({ personalOrganizationId: 'org_max' }),
        'GET /v1/machines': ok([]),
        'GET /v1/teams': ok([]),
        'POST /v1/pairings': ok({ code: 'CODE', expiresAt: Date.now() + 60_000 }),
        'POST /v1/spaces': () => answerSpace(),
    });
    daemon = mockDaemon(state);
    backends = new Backends();

    const started = backends.start(bridge, daemon.transport);

    stops.push(
        started.stop,
        watchPersonalSpace(backends, () => PERSONAL, { onLinked, onFailure })
    );
    await started.loaded;
    await backends.refreshWorker();
    await vi.advanceTimersByTimeAsync(10);
}

const spaceRequests = () => bridge.request.mock.calls.filter(([sent]) => sent.path === '/v1/spaces');

beforeEach(() => {
    vi.useFakeTimers();
    stops = [];
    answerSpace = () => ok(SPACE);
    onLinked.mockReset();
    onFailure.mockReset();
});

afterEach(() => {
    stops.reverse().forEach(stop => stop());
    vi.useRealTimers();
});

describe('the Personal Space of the account', () => {
    it('enrolls this computer, takes the Personal Space of the backend and links the personal project to it', async () => {
        await start();

        expect(daemon.pairBackendWorker).toHaveBeenCalledTimes(1);
        expect(spaceRequests()).toHaveLength(1);
        expect(spaceRequests()[0]![0]).toMatchObject({
            connectionId: 'team',
            method: 'POST',
            body: { teamId: 'org_max', name: 'Personal', personal: true },
        });
        expect(daemon.linkProjectToBackend).toHaveBeenCalledWith('p_personal', {
            backendId: 'backend_team',
            spaceId: 's_personal',
        });
        expect(backends.linkOf('p_personal')).toMatchObject({ spaceId: 's_personal' });
        expect(onLinked).toHaveBeenCalledTimes(1);
    });

    it('changes nothing when the computer is enrolled and the project is linked already', async () => {
        await start(undefined, { memberships: [MEMBER], links: [LINK] });

        expect(spaceRequests()).toHaveLength(1);
        expect(daemon.pairBackendWorker).not.toHaveBeenCalled();
        expect(daemon.linkProjectToBackend).not.toHaveBeenCalled();
        expect(onLinked).not.toHaveBeenCalled();
    });

    it('leaves the project with another account that is still signed in', async () => {
        await start([CLOUD_IN, TEAM_BACKEND], {
            memberships: [MEMBER],
            links: [{ projectId: 'p_personal', backendId: 'backend_cloud', spaceId: 's_cloud' }],
        });

        expect(spaceRequests()).toHaveLength(0);
        expect(daemon.linkProjectToBackend).not.toHaveBeenCalled();
    });

    it('takes the project over from a backend that is gone, such as the retired local one', async () => {
        await start(undefined, {
            memberships: [MEMBER],
            links: [{ projectId: 'p_personal', backendId: 'backend_retired', spaceId: 's_old' }],
        });

        expect(daemon.linkProjectToBackend).toHaveBeenCalledTimes(1);
    });

    it('does nothing while nobody is signed in, and sets it up once they are', async () => {
        await start([CLOUD_OUT]);
        expect(daemon.pairBackendWorker).not.toHaveBeenCalled();

        bridge.send([CLOUD_OUT, TEAM_BACKEND]);
        await vi.advanceTimersByTimeAsync(10);
        expect(daemon.linkProjectToBackend).toHaveBeenCalledTimes(1);
    });

    it('tries again after a refusal and tells of it once', async () => {
        answerSpace = () => refused('forbidden', 'No');
        await start();
        await vi.advanceTimersByTimeAsync(20_000);

        expect(spaceRequests().length).toBeGreaterThan(1);
        expect(onFailure).toHaveBeenCalledTimes(1);

        answerSpace = () => ok(SPACE);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(daemon.linkProjectToBackend).toHaveBeenCalledTimes(1);
    });

    it('waits quietly while the backend is away', async () => {
        answerSpace = () => ({ ok: false, status: 0, error: 'unreachable' });
        await start();

        expect(onFailure).not.toHaveBeenCalled();
    });

    it('relinks when switching back from another account to an earlier one', async () => {
        const SECOND = { ...TEAM_BACKEND, id: 'other', backendId: 'backend_other', url: 'https://other.example' };
        const OTHER_SPACE = { id: 's_other', teamId: 'org_other', name: 'Personal' };
        await start([CLOUD_OUT, TEAM_BACKEND]);
        expect(daemon.linkProjectToBackend).toHaveBeenLastCalledWith('p_personal', {
            backendId: 'backend_team',
            spaceId: 's_personal',
        });

        answerSpace = () => ok(OTHER_SPACE);
        bridge.request.mockImplementation(async sent => {
            if (sent.path === '/v1/directory')
                return ok({ personalOrganizationId: sent.connectionId === 'other' ? 'org_other' : 'org_max' });
            if (sent.path === '/v1/machines') return ok([]);
            if (sent.path === '/v1/teams') return ok([]);
            if (sent.path === '/v1/pairings') return ok({ code: 'CODE', expiresAt: Date.now() + 60_000 });
            if (sent.path === '/v1/spaces') return ok(sent.connectionId === 'other' ? OTHER_SPACE : SPACE);
            return refused('not_found', 'Not found', 404);
        });
        bridge.send([CLOUD_OUT, { ...TEAM_BACKEND, status: 'signedOut' }, SECOND]);
        await vi.advanceTimersByTimeAsync(10);
        expect(daemon.linkProjectToBackend).toHaveBeenLastCalledWith('p_personal', {
            backendId: 'backend_other',
            spaceId: 's_other',
        });

        answerSpace = () => ok(SPACE);
        bridge.send([CLOUD_OUT, TEAM_BACKEND, { ...SECOND, status: 'signedOut' }]);
        await vi.advanceTimersByTimeAsync(10);
        expect(daemon.linkProjectToBackend).toHaveBeenLastCalledWith('p_personal', {
            backendId: 'backend_team',
            spaceId: 's_personal',
        });
    });
});
