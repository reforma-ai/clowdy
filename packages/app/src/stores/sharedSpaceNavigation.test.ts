// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { Backends } from '../features/backends/backendsStore';
import { keyOf } from '../features/backends/sharedSpaceDirectory';
import { CLOUD_IN, mockBackends, ok, TEAM_BACKEND } from '../features/backends/testing';
import { RootStore } from './RootStore';

it('selects same-named backend Spaces without local writes and refuses a revoked captured selection', async () => {
    const backends = new Backends();
    let teamAccess = true;
    let archived = false;
    const space = { id: 'space_site', teamId: 'team', name: 'Website' };
    const bridge = mockBackends([CLOUD_IN, TEAM_BACKEND], {
        'GET /v1/spaces': request =>
            ok(request.connectionId === 'team' && !teamAccess ? [] : [{ ...space, archivedAt: archived ? 100 : null }]),
        'GET /v1/spaces/space_site/tasks': ok({
            space,
            prefix: 'WEB',
            revision: 1,
            statuses: [],
            labels: [],
            tasks: [],
        }),
        'GET /v1/spaces/space_site/revision': ok({ revision: 1 }),
        'GET /v1/spaces/space_site/folders': ok([]),
        'GET /v1/spaces/space_site/assignees': ok([]),
        'GET /v1/machines': ok([]),
    });
    const started = backends.start(bridge);
    const transport = new FixtureTransport();
    const localCommand = vi.spyOn(transport, 'command');
    const localSnapshot = vi.spyOn(transport, 'getProjectSnapshot');
    const root = new RootStore(transport, { backends });
    try {
        await started.loaded;
        await root.refreshSharedSpaces();
        expect(root.sharedSpaces).toHaveLength(2);
        const [cloud, team] = root.sharedSpaces;
        expect(keyOf(cloud)).not.toBe(keyOf(team));
        root.selectProject(keyOf(team));
        const selected = root.selectedProject!;
        expect(selected.backendOnly).toBe(true);
        expect(selected.project.folders).toEqual([]);
        expect(localSnapshot).not.toHaveBeenCalled();
        expect(root.projects).toHaveLength(0);
        await vi.waitFor(() => {
            expect(selected.source?.loaded).toBe(true);
        });
        const teamTaskCalls = () =>
            bridge.request.mock.calls.filter(
                ([req]) => req.connectionId === 'team' && req.path === '/v1/spaces/space_site/tasks'
            );
        expect(teamTaskCalls()).toHaveLength(1);

        // Switching to another Space and back polls /revision without resetting loaded or re-fetching /tasks.
        root.selectProject(keyOf(cloud), { instant: true });
        root.selectProject(keyOf(team), { instant: true });
        expect(selected.source?.loaded).toBe(true);
        await vi.waitFor(() => {
            expect(
                bridge.request.mock.calls.filter(
                    ([req]) => req.connectionId === 'team' && req.path === '/v1/spaces/space_site/revision'
                )
            ).toHaveLength(1);
        });
        expect(teamTaskCalls()).toHaveLength(1);
        archived = true;
        await root.refreshSharedSpaces();
        expect(root.navigationProjects).toHaveLength(0);
        expect(root.projectState(selected.id)).toBeUndefined();
        expect(
            (
                await root.commandForProject(selected, {
                    type: 'task.create',
                    projectId: selected.id,
                    title: 'Archived Space must not accept work',
                })
            ).ok
        ).toBe(false);
        archived = false;
        await root.refreshSharedSpaces();
        expect(root.navigationProjects.map(project => project.id)).toEqual([keyOf(cloud), keyOf(team)]);
        teamAccess = false;
        await root.refreshSharedSpaces();
        expect(root.projectState(selected.id)).toBeUndefined();
        expect(root.navigationProjects.map(project => project.id)).toEqual([keyOf(cloud)]);
        const result = await root.commandForProject(selected, {
            type: 'task.create',
            projectId: selected.id,
            title: 'Must not write',
        });
        expect(result.ok).toBe(false);
        expect(localCommand).not.toHaveBeenCalled();
    } finally {
        root.dispose();
        started.stop();
    }
});

it('resolves a remembered offline enrolled selection back to the cloud Space in cloudOnly mode', async () => {
    const data: Record<string, string> = {};
    const storage = {
        getItem: (key: string) => data[key] ?? null,
        setItem: (key: string, value: string) => {
            data[key] = value;
        },
        removeItem: (key: string) => {
            delete data[key];
        },
    };
    const spaceProjectId = keyOf({ connection: CLOUD_IN, space: { id: 'spc_1', teamId: 'team_1', name: 'Cloud App' } });
    storage.setItem(
        'clowdy:selected-project',
        JSON.stringify({ projectId: spaceProjectId, daemonId: 'enrolled:cloud:mach_1' })
    );
    const backends = new Backends();
    let spacesList: { id: string; name: string; teamId: string; createdAt: number }[] = [];
    const bridge = mockBackends([CLOUD_IN], {
        'GET /v1/machines': ok([]),
        'GET /v1/teams': ok([{ id: 'team_1', name: 'Core', role: 'owner', createdAt: 1 }]),
        'GET /v1/spaces': () => ok(spacesList),
        'GET /v1/spaces/spc_1/tasks': ok({
            revision: 1,
            statuses: [],
            tasks: [],
            labels: [],
            links: [],
        }),
        'GET /v1/spaces/spc_1/folders': ok([]),
        'GET /v1/spaces/spc_1/assignees': ok([]),
    });
    const ensureWorkspace = vi.fn(async () => ({
        daemonId: 'enrolled:cloud:mach_1',
        url: 'https://cloud.clowdy.app/v1/machines/mach_1/daemon',
        token: 'live-token',
        status: 'offline' as const,
        backendTunnel: true,
    }));

    const started = backends.start(bridge);
    await started.loaded;
    const root = new RootStore(new FixtureTransport(), {
        storage,
        backends,
        ensureWorkspace,
        cloudOnly: true,
    });
    try {
        await root.load();
        await vi.waitFor(() => {
            expect(root.daemons.entryOf('enrolled:cloud:mach_1')?.status).toBe('offline');
        });
        expect(root.pendingRemoteSelection).toBeDefined();

        spacesList = [{ id: 'spc_1', name: 'Cloud App', teamId: 'team_1', createdAt: 1 }];
        await backends.refresh();
        await root.refreshSharedSpaces(true);

        expect(root.pendingRemoteSelection).toBeUndefined();
        expect(root.selectedProjectId).toBe(spaceProjectId);
        expect(root.selectedProject?.backendOnly).toBe(true);
    } finally {
        root.dispose();
        started.stop();
    }
});
