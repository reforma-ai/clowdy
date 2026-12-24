// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { Backends } from '../features/backends/backendsStore';
import { keyOf } from '../features/backends/sharedSpaceDirectory';
import { type Answer, CLOUD_IN, type MockBackends, mockBackends, ok, TEAM_BACKEND } from '../features/backends/testing';
import { RootStore } from './RootStore';

/** Every key the windows wrote to the cache of the bridge. */
const cacheKeys = (bridge: MockBackends): Set<string> =>
    new Set(vi.mocked(bridge.writeCache!).mock.calls.map(([key]) => key));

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

it('starts offline with the Spaces and boards of the last time, takes a new task, and sends it once the backend answers', async () => {
    const space = { id: 'space_site', teamId: 'team', name: 'Website', archivedAt: null };
    const saved = {
        id: 'task_1',
        backendId: 'backend_team',
        spaceId: 'space_site',
        number: 1,
        key: 'WEB-1',
        title: 'Known before',
        description: '',
        statusId: 'st_todo',
        parentId: null,
        dependsOn: [],
        labelIds: [],
        references: [],
        assigneeUserId: null,
        createdBy: { kind: 'user', userId: 'user_max' },
        createdAt: 1,
        updatedAt: 1,
        closedAt: null,
        archivedAt: null,
        revision: 1,
        claim: null,
        locations: [],
    };
    const tasks = [saved];
    let isUp = true;
    const up =
        (answer: Answer): Answer =>
        request =>
            !isUp
                ? { ok: false, status: 0, error: 'unreachable' }
                : typeof answer === 'function'
                  ? answer(request)
                  : answer;
    const bridge = mockBackends([TEAM_BACKEND], {
        'GET /v1/spaces': up(ok([space])),
        'GET /v1/spaces/space_site/tasks': up(() =>
            ok({
                space,
                prefix: 'WEB',
                revision: tasks.length,
                statuses: [{ id: 'st_todo', name: 'Todo', category: 'todo' }],
                labels: [],
                tasks,
            })
        ),
        'POST /v1/spaces/space_site/tasks': up(request => {
            const made = { ...saved, ...(request.body as object), id: 'task_2', number: 2, key: 'WEB-2' };

            tasks.push(made);

            return ok(made);
        }),
        'GET /v1/spaces/space_site/revision': up(() => ok({ revision: tasks.length })),
        'GET /v1/spaces/space_site/folders': up(ok([])),
        'GET /v1/spaces/space_site/assignees': up(ok([])),
        'GET /v1/machines': up(ok([])),
        'GET /v1/teams': up(ok([])),
    });
    const open = async () => {
        const backends = new Backends();
        const started = backends.start(bridge);
        const root = new RootStore(new FixtureTransport(), { backends, cloudOnly: true });
        const stops = [root.watchOutboxes(), root.startSharedRefresh()];

        await started.loaded;

        return {
            root,
            close: () => {
                stops.forEach(stop => stop());
                started.stop();
                root.dispose();
            },
        };
    };
    const boardOf = async (root: RootStore) => {
        await vi.waitFor(() => expect(root.sharedSpaces).toHaveLength(1));
        root.selectProject(keyOf(root.sharedSpaces[0]!), { instant: true });

        const project = root.selectedProject!;

        await vi.waitFor(() => expect(project.taskList.map(task => task.title)).toContain('Known before'));

        return project;
    };

    const first = await open();

    await boardOf(first.root);
    // The cache is written a moment after the read.
    await vi.waitFor(async () => {
        const kept = await Promise.all([...cacheKeys(bridge)].map(key => bridge.readCache!(key)));

        expect(kept.some(value => value?.includes('Known before'))).toBe(true);
        expect(kept.some(value => value?.includes('"Website"'))).toBe(true);
    }, 5000);
    first.close();

    isUp = false;
    bridge.list.mockResolvedValue([{ ...TEAM_BACKEND, status: 'unreachable' }]);

    const second = await open();

    try {
        const project = await boardOf(second.root);
        const made = await second.root.commandForProject(project, {
            type: 'task.create',
            projectId: project.id,
            title: 'Made offline',
        });

        expect(made.ok).toBe(true);
        expect(project.taskList.map(task => task.title)).toEqual(
            expect.arrayContaining(['Known before', 'Made offline'])
        );
        expect(tasks).toHaveLength(1);

        const provisional = project.taskList.find(task => task.title === 'Made offline')!.id;

        second.root.ui.forProject(project.id).openTask(provisional);
        isUp = true;
        bridge.send([TEAM_BACKEND]);

        await vi.waitFor(() => expect(project.tasks.has('task_2')).toBe(true), 5000);
        expect(tasks).toHaveLength(2);
        expect(project.tasks.has(provisional)).toBe(false);
        // What was open under the provisional id stays open under the real one.
        await vi.waitFor(() => expect(second.root.ui.forProject(project.id).taskId).toBe('task_2'));
    } finally {
        second.close();
    }
}, 20_000);

it('does not show saved remote copies of linked local Spaces while daemon worker links are still loading', async () => {
    const linked = { id: 'space_linked', teamId: 'team_1', name: 'Flexbe' };
    const remote = { id: 'space_remote', teamId: 'team_1', name: 'Docs' };
    const bridge = mockBackends([TEAM_BACKEND], {});
    bridge.request.mockImplementation(() => new Promise(() => undefined));
    await bridge.writeCache!(
        `${TEAM_BACKEND.backendId}:${TEAM_BACKEND.user!.id}:shared`,
        JSON.stringify({
            v: 1,
            value: {
                rawSpaces: [linked, remote],
                organizations: [{ id: 'team_1', name: 'Acme', shortId: 'acme' }],
                pendingInvitations: [],
            },
        })
    );

    let resolveWorker!: (worker: {
        memberships: [];
        links: Array<{ projectId: string; backendId: string; spaceId: string }>;
    }) => void;
    const workerReady = new Promise<{
        memberships: [];
        links: Array<{ projectId: string; backendId: string; spaceId: string }>;
    }>(resolve => {
        resolveWorker = resolve;
    });
    const transport = new FixtureTransport();
    const localSnapshot = await transport.getRootSnapshot();
    const localProject = { ...localSnapshot.projects[0]!, id: 'prj_flexbe', name: 'Flexbe', personal: false };
    vi.spyOn(transport, 'getRootSnapshot').mockResolvedValue({ ...localSnapshot, projects: [localProject] });
    vi.spyOn(transport, 'getBackendWorker').mockImplementation(() => workerReady);

    const backends = new Backends();
    const started = backends.start(bridge, transport);
    const root = new RootStore(transport, { backends });
    const stopShared = root.startSharedRefresh();
    try {
        await started.loaded;
        await root.load();
        await vi.waitFor(() => expect(root.organizations.map(org => org.id)).toEqual(['team_1']));

        expect(root.sharedSpaces).toEqual([]);
        expect(root.navigationProjects.map(project => project.name)).toEqual(['Flexbe']);

        resolveWorker({
            memberships: [],
            links: [{ projectId: 'prj_flexbe', backendId: TEAM_BACKEND.backendId!, spaceId: 'space_linked' }],
        });

        await vi.waitFor(() => expect(root.sharedSpaces.map(choice => choice.space.id)).toEqual(['space_remote']));
        expect(root.navigationProjects.map(project => project.name)).toEqual(['Flexbe', 'Docs']);
    } finally {
        stopShared();
        started.stop();
        root.dispose();
    }
});
