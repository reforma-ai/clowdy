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
