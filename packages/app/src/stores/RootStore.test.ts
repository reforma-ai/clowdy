import { defaultAutopilotPolicy, placeInOrder, preferencesFromAutopilotPolicy } from '@clowdy/protocol';
import { autorun, runInAction } from 'mobx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createUnavailableTransport } from '../daemon/config';
import {
    createFixtureData,
    FIXTURE_EMPTY_PROJECT_ID,
    FIXTURE_PERSONAL_PROJECT_ID,
    FIXTURE_PROJECT_ID,
} from '../daemon/fixtureData';
import { FixtureTransport } from '../daemon/fixtureTransport';
import { overrideTransport } from '../daemon/testing';
import { TransportError } from '../daemon/transport';
import { linkProjectToBackend, prepareRemoteSpace } from '../features/backends/backendActions';
import { Backends } from '../features/backends/backendsStore';
import { keyOf } from '../features/backends/sharedSpaceDirectory';
import { BackendTaskSource } from '../features/backends/taskSource';
import { CLOUD_IN, CLOUD_OUT, mockBackends, ok, TEAM_BACKEND } from '../features/backends/testing';
import { composerDraftSync } from '../features/chats/draftSync';
import { remoteEnvironments } from '../features/remote/remoteStore';
import { BUILD, mockBridge } from '../features/remote/testing';
import { ProjectState } from './ProjectState';
import { BANNER_DELAY_MS, ENROLLED_OFFLINE_STALE_MS, FEED_RECOVERY_MS, RootStore } from './RootStore';

import type { BackendMachineView, ClowdyEvent, WorkerBackendLink } from '@clowdy/protocol';
import type { CommunicationStatus, FeedStatus } from '../daemon/transport';
import type { KeyValueStorage } from './storage';

function memoryStorage(initial: Record<string, string> = {}): KeyValueStorage & { data: Record<string, string> } {
    const data = { ...initial };

    return {
        data,
        getItem: key => data[key] ?? null,
        setItem: (key, value) => void (data[key] = value),
        removeItem: key => void delete data[key],
    };
}

async function settle() {
    await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe('RootStore', () => {
    it.each([
        { enabled: true, approved: false, expected: true },
        { enabled: false, approved: false, expected: false },
        { enabled: true, approved: true, expected: false },
    ])(
        'confirms shared-only web clients with enabled=$enabled approved=$approved',
        ({ enabled, approved, expected }) => {
            const backends = new Backends();
            backends.connections = [TEAM_BACKEND];
            backends.workerStatus = 'ready';
            const machine: BackendMachineView = {
                id: 'shared',
                name: 'Shared',
                ownerUserId: 'other',
                platform: 'linux',
                arch: 'arm64',
                online: true,
                lastSeenAt: null,
                capabilities: null,
                controllerRequired: true,
                accountEnabled: enabled,
                usableTeamIds: ['org_a'],
                workspace: { access: approved ? 'member' : 'none' },
            };
            backends.directories.set(TEAM_BACKEND.id, { teams: [], machines: [machine] });
            const root = new RootStore(undefined, { storage: memoryStorage(), backends, cloudOnly: true });
            try {
                root.phase = 'ready';
                expect(root.needsWebClientConfirmation).toBe(expected);
            } finally {
                root.dispose();
            }
        }
    );

    it.each([
        { teamId: 'org_a', expected: ['enrolled:team:owned', 'enrolled:team:shared'] },
        { teamId: 'org_b', expected: ['enrolled:team:owned'] },
        { teamId: 'personal', expected: ['enrolled:team:owned'] },
        { teamId: undefined, expected: ['enrolled:team:owned'] },
    ])('scopes enabled shared devices to the Space organization $teamId', ({ teamId, expected }) => {
        const backends = new Backends();
        backends.connections = [TEAM_BACKEND];
        backends.workerStatus = 'ready';
        const owned: BackendMachineView = {
            id: 'owned',
            name: 'Owned',
            ownerUserId: 'usr_1',
            platform: 'linux',
            arch: 'arm64',
            online: true,
            lastSeenAt: null,
            capabilities: null,
            workspace: { access: 'owner' },
        };
        backends.directories.set(TEAM_BACKEND.id, {
            teams: [],
            machines: [
                owned,
                { ...owned, id: 'muted', accountEnabled: false },
                {
                    ...owned,
                    id: 'shared',
                    ownerUserId: 'other',
                    workspace: { access: 'member' },
                    usableTeamIds: ['org_a'],
                },
                {
                    ...owned,
                    id: 'muted_shared',
                    ownerUserId: 'other',
                    workspace: { access: 'member' },
                    usableTeamIds: ['org_a'],
                    accountEnabled: false,
                },
            ],
        });
        const root = new RootStore(new FixtureTransport(), { storage: memoryStorage(), backends, cloudOnly: true });
        try {
            if (teamId)
                root.sharedSpaces = [{ connection: TEAM_BACKEND, space: { id: 'scope', name: 'Scope', teamId } }];
            const projectId = teamId ? keyOf(root.sharedSpaces[0]!) : 'unknown';
            expect(root.spaceMachineChoices(projectId).map(choice => choice.daemonId)).toEqual(expected);
            expect(root.availableCreateMachines({ ownerOnly: true }).map(choice => choice.daemonId)).toEqual([
                'enrolled:team:owned',
            ]);
        } finally {
            root.dispose();
        }
    });

    it('disconnects an enrolled device immediately when its account preference is disabled', async () => {
        const backends = new Backends();
        backends.connections = [TEAM_BACKEND];
        backends.workerStatus = 'ready';
        const machine: BackendMachineView = {
            id: 'owned',
            name: 'Owned',
            ownerUserId: 'usr_1',
            platform: 'linux',
            arch: 'arm64',
            online: true,
            lastSeenAt: null,
            capabilities: null,
            workspace: { access: 'owner' },
        };
        backends.directories.set(TEAM_BACKEND.id, { machines: [machine], teams: [] });
        const remote = new FixtureTransport();
        const close = vi.fn();
        const root = new RootStore(new FixtureTransport(), {
            storage: memoryStorage(),
            backends,
            cloudOnly: true,
            ensureWorkspace: async () => ({
                daemonId: 'enrolled:team:owned',
                url: 'https://team.example',
                token: 'token',
                status: 'connected',
                backendTunnel: true,
            }),
            createEnrolledTransport: () => overrideTransport(remote, { close }),
        });
        try {
            await root.openEnrolledDaemon({
                connectionId: TEAM_BACKEND.id,
                machineId: machine.id,
                backendId: TEAM_BACKEND.backendId!,
            });
            backends.setMachineAccountEnabled(TEAM_BACKEND, machine.id, false);
            expect(root.enrolled.has('enrolled:team:owned')).toBe(false);
            expect(root.daemons.entryOf('enrolled:team:owned')).toBeUndefined();
            expect(close).toHaveBeenCalled();
            root.applyWorkspaceStatus({ daemonId: 'enrolled:team:owned', status: 'connected' });
            expect(root.daemons.entryOf('enrolled:team:owned')).toBeUndefined();
            await expect(
                root.openEnrolledDaemon({ connectionId: TEAM_BACKEND.id, machineId: machine.id })
            ).rejects.toThrow();
            backends.setMachineAccountEnabled(TEAM_BACKEND, machine.id, true);
            expect(root.availableCreateMachines({ ownerOnly: true }).map(choice => choice.daemonId)).toEqual([
                'enrolled:team:owned',
            ]);
        } finally {
            root.dispose();
        }
    });

    it('settles the default chat stream without waiting for a view to select the chat', async () => {
        const data = createFixtureData();
        data.chats = data.chats
            .filter(chat => chat.projectId === FIXTURE_PROJECT_ID && chat.orchestratorRunId)
            .slice(0, 1);
        const transport = new FixtureTransport({ data });
        const items = vi.spyOn(transport, 'getItems');
        const root = new RootStore(transport, { storage: memoryStorage() });
        try {
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await settle();
            expect(root.projectUi(FIXTURE_PROJECT_ID).chatId).toBeNull();
            expect(items).toHaveBeenCalled();
            expect(root.openChatSettled(FIXTURE_PROJECT_ID)).toBe(true);
        } finally {
            root.dispose();
        }
    });

    it('loads, switches local Spaces and sends while a device never answers', async () => {
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        const root = new RootStore(new FixtureTransport(), {
            storage: memoryStorage(),
            ensureWorkspace: async () => {
                await gate;
                return {
                    daemonId: 'enrolled:scratch:absent',
                    url: 'http://127.0.0.1:1',
                    token: 'scratch',
                    status: 'offline',
                    backendTunnel: true,
                };
            },
        });
        const connecting = root.openEnrolledDaemon({ connectionId: 'scratch', machineId: 'absent' });
        try {
            await root.load();
            await settle();
            expect(root.selectedProject?.status).toBe('ready');
            root.selectProject(FIXTURE_EMPTY_PROJECT_ID, { instant: true });
            await settle();
            const made = await root.command({
                type: 'chat.create',
                projectId: FIXTURE_EMPTY_PROJECT_ID,
                title: 'Local work',
            });
            await settle();
            const chat = [...root.selectedProject!.chats.values()].find(chat => chat.title === 'Local work')!;
            const sent = await root.command({ type: 'chat.send', chatId: chat.id, text: 'Continue locally' });
            expect({ phase: root.phase, selected: root.selectedProjectId, made: made.ok, sent: sent.ok }).toEqual({
                phase: 'ready',
                selected: FIXTURE_EMPTY_PROJECT_ID,
                made: true,
                sent: true,
            });
        } finally {
            release();
            await connecting;
            root.dispose();
        }
    });

    it("shows a project's screen only once the projects are loaded, the selected project has arrived, and Settings is shut", async () => {
        const root = new RootStore(new FixtureTransport(), { storage: memoryStorage() });

        expect(root.showsProjectScreen).toBe(false);

        await root.load();
        await settle();

        expect(root.showsProjectScreen).toBe(true);

        root.ui.openSettings();
        expect(root.showsProjectScreen).toBe(false);
        // Settings is a window over the project's screen: the screen is still there to be drawn, with its panel, behind it.
        expect(root.projectScreenReady).toBe(true);

        root.ui.closeSettings();
        expect(root.showsProjectScreen).toBe(true);
    });

    it("shows no project's screen while the selected project is still loading, nor when it failed to load", async () => {
        let fail: (error: Error) => void = () => undefined;
        const getProjectSnapshot = () =>
            new Promise<never>((_resolve, reject) => {
                fail = reject;
            });
        const root = new RootStore(overrideTransport(new FixtureTransport(), { getProjectSnapshot }), {
            storage: memoryStorage(),
        });

        await root.load();
        await settle();

        expect(root.phase).toBe('ready');
        expect(root.selectedProject?.status).toBe('loading');
        expect(root.showsProjectScreen).toBe(false);

        fail(new Error('offline'));
        await settle();

        expect(root.selectedProject?.status).toBe('failed');
        expect(root.showsProjectScreen).toBe(false);
    });

    it('tells the draft sync when a snapshot was asked for, so a late one does not clear newer drafts', async () => {
        // The clock of these tests stands still, so the two readings are the same.
        const reconcile = vi.spyOn(composerDraftSync, 'reconcileProjectSnapshot');
        const transport = new FixtureTransport();
        let asked = -1;
        const root = new RootStore(
            overrideTransport(transport, {
                getProjectSnapshot: async (...args) => {
                    asked = performance.now();
                    return { ...(await transport.getProjectSnapshot(...args)), composerDrafts: [] };
                },
            }),
            { storage: memoryStorage() }
        );

        await root.load();
        await settle();

        expect(reconcile.mock.lastCall?.[4]).toBe(asked);
        reconcile.mockRestore();
    });

    it("loads the projects with the personal space first, and selects the first project of the person's own, with its snapshot", async () => {
        const root = new RootStore(new FixtureTransport(), { storage: memoryStorage() });

        await root.load();
        await settle();

        expect(root.phase).toBe('ready');
        expect(root.projects.map(project => project.name)).toEqual(['Personal', 'Car Rental', 'Clowdy']);
        expect(root.selectedProjectId).toBe(FIXTURE_PROJECT_ID);
        expect(root.selectedProject?.status).toBe('ready');
        // The eleven tasks of the board, the seven of the tree of Payments; the three archived tasks are not in the snapshot.
        expect(root.selectedProject?.tasks.size).toBe(18);
        root.dispose();
    });

    it('selects the project it showed last time', async () => {
        const storage = memoryStorage({ 'clowdy:selected-project': JSON.stringify(FIXTURE_EMPTY_PROJECT_ID) });
        const root = new RootStore(new FixtureTransport(), { storage });

        await root.load();

        expect(root.selectedProjectId).toBe(FIXTURE_EMPTY_PROJECT_ID);
        root.dispose();
    });

    it('reports an unreachable daemon, and loads once a retry reaches it', async () => {
        const transport = new FixtureTransport();
        let down = true;
        const flaky = overrideTransport(transport, {
            getRootSnapshot: () =>
                down ? Promise.reject(new Error('connect ECONNREFUSED')) : transport.getRootSnapshot(),
        });
        const root = new RootStore(flaky, { storage: memoryStorage() });

        await root.load();
        expect(root.phase).toBe('unreachable');
        expect(root.loadError).toBe('connect ECONNREFUSED');

        down = false;
        await root.load();
        expect(root.phase).toBe('ready');
        expect(root.loadError).toBe('');
        root.dispose();
    });

    it('applies the events of a command to the loaded project', async () => {
        const root = new RootStore(new FixtureTransport(), { storage: memoryStorage() });

        await root.load();
        await settle();

        const result = await root.command({
            type: 'task.create',
            projectId: FIXTURE_PROJECT_ID,
            title: 'Write the release notes',
        });

        await settle();

        expect(result.ok).toBe(true);
        expect(
            [...root.selectedProject!.tasks.values()].find(task => task.title === 'Write the release notes')?.key
        ).toBe('CAR-41');
        root.dispose();
    });

    it('feeds stream items of the project to the streams that were opened', async () => {
        const root = new RootStore(new FixtureTransport(), { storage: memoryStorage() });

        await root.load();
        await settle();

        // The orchestrator of this chat has finished, so the message goes to it at once (a busy one would queue it).
        const stream = root.streams.of('r-orch-2');

        await stream.load();
        const before = stream.items.length;

        await root.command({ type: 'chat.send', chatId: 'c-2', text: 'Also add a dark theme' });
        await settle();

        expect(stream.items).toHaveLength(before + 1);
        expect(stream.items.at(-1)?.body).toEqual({ kind: 'user', text: 'Also add a dark theme' });
        root.dispose();
    });

    it('applies a truncation of a run to its stream and forgets the runs it removed: the cut, the new message at the freed number, a feed resync', async () => {
        const transport = new FixtureTransport();
        const root = new RootStore(transport, { storage: memoryStorage() });

        await root.load();
        await settle();

        const stream = root.streams.of('r-orch-2');

        root.streams.hold(stream);
        await stream.load();

        const first = stream.items[0];
        const state = root.projectState(FIXTURE_PROJECT_ID)!;
        const kept = stream.items.length;

        expect(first.canEdit).toBe(true);
        expect(kept).toBeGreaterThan(1);

        // The fixture daemon announces the cut the way the real one does, then the new message.
        const result = await root.command({ type: 'chat.edit', chatId: 'c-2', itemId: first.id, text: 'Start again' });

        await settle();

        expect(result.ok).toBe(true);
        expect(
            stream.items.map(item => [item.seq, item.body.kind === 'user' ? item.body.text : item.body.kind])
        ).toEqual([[1, 'Start again']]);
        expect(stream.items[0].id).not.toBe(first.id);
        expect(state.runs.get('r-orch-2')?.sessionId).toBeUndefined();

        // The turn the edit started answers on the new stream.
        await vi.advanceTimersByTimeAsync(2000);
        expect(stream.items.map(item => item.body.kind)).toEqual(['user', 'assistant']);

        // A resync reads the same state from the daemon.
        root.handleFeedStatus('resync');
        await vi.advanceTimersByTimeAsync(100);
        expect(stream.items.map(item => item.body.kind)).toEqual(['user', 'assistant']);
        root.dispose();
    });

    it('lists a project that appears by event, and adding one in a new folder selects it', async () => {
        const root = new RootStore(new FixtureTransport(), { storage: memoryStorage() });

        await root.load();
        await settle();

        const result = await root.addProject({ name: 'Garden Planner', folders: [] });

        await settle();

        expect(result).toMatchObject({
            ok: true,
            data: {
                project: { name: 'Garden Planner', folders: [{ path: '/Users/dev/Clowdy/projects/garden-planner' }] },
                existing: false,
            },
        });
        expect(root.projects.map(project => project.name)).toEqual([
            'Personal',
            'Car Rental',
            'Clowdy',
            'Garden Planner',
        ]);
        expect(root.selectedProject?.project.name).toBe('Garden Planner');
        expect(root.selectedProject?.project.taskPrefix).toBe('GAR');
        root.dispose();
    });

    it('makes a new Space on the account that is signed in, and adds nothing while it cannot be reached', async () => {
        const base = new FixtureTransport();
        const command = vi.fn(base.command.bind(base));
        const backends = new Backends();
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/teams': ok([{ id: 'personal', name: 'Personal' }]),
            'POST /v1/spaces': ok({ id: 'new', teamId: 'personal', name: 'Garden' }),
            'POST /v1/machines/local_machine/spaces': ok({}),
        });
        const transport = overrideTransport(base, {
            command,
            getBackendWorker: async () => ({
                memberships: [
                    { backendId: 'backend_team', url: TEAM_BACKEND.url, machineId: 'local_machine', pinnedCa: false },
                ],
                links: [],
            }),
        });
        await backends.start(bridge, transport).loaded;
        const root = new RootStore(transport, { storage: memoryStorage(), backends });
        await root.load();
        expect(await root.addProject({ name: 'Garden', folders: [] })).toMatchObject({ ok: true });
        expect(command).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'project.add',
                backend: { backendId: 'backend_team', spaceId: 'new' },
            })
        );
        command.mockClear();
        backends.apply([]);
        expect(await root.addProject({ name: 'Unavailable', folders: [] })).toMatchObject({
            ok: false,
            error: { code: 'unavailable' },
        });
        expect(command).not.toHaveBeenCalled();
        root.dispose();
    });

    it('keeps the local Space and its chat when connecting it after sign-in', async () => {
        const transport = new FixtureTransport();
        const backends = new Backends();
        const storage = memoryStorage();
        const bridge = mockBackends([CLOUD_OUT], {
            'GET /v1/teams': ok([{ id: 'personal', name: 'Personal' }]),
            'POST /v1/pairings': ok({ code: 'CODE' }),
            'POST /v1/spaces': ok({ id: 'garden', teamId: 'personal', name: 'Garden' }),
        });
        const started = backends.start(bridge, transport);
        await started.loaded;
        const root = new RootStore(transport, { storage, backends });
        try {
            await root.load();
            root.continueWithoutAccount();
            const added = await root.addProject({ name: 'Garden', folders: [] });
            if (!added.ok) throw new Error(added.error.message);
            const { id, folders } = added.data.project;
            const made = await root.command({ type: 'chat.create', projectId: id, title: 'Local conversation' });
            if (!made.ok) throw new Error(made.error.message);
            await settle();

            bridge.send([CLOUD_IN]);
            const reopened = await root.addProject({ folders: folders.map(folder => folder.path) });
            expect(reopened).toMatchObject({ ok: true, data: { existing: true, project: { id } } });
            expect(await transport.getBackendWorker()).toMatchObject({ links: [] });

            const prepared = await prepareRemoteSpace(backends, CLOUD_IN, 'Garden');
            const result = await linkProjectToBackend(backends, id, {
                connection: CLOUD_IN,
                space: { id: prepared.spaceId },
            });
            expect(result.ok).toBe(true);
            await root.refreshAttachedSpace(root.daemons.primaryId);

            expect({
                spaces: root.projects
                    .filter(project => project.name === 'Garden')
                    .map(({ id, folders }) => ({ id, folders })),
                link: root.spaceForUiProject(id),
                chats: [...(root.selectedProject?.chats.values() ?? [])].map(chat => chat.title),
            }).toEqual({
                spaces: [{ id, folders }],
                link: { backendId: CLOUD_IN.backendId, spaceId: 'garden' },
                chats: ['Local conversation'],
            });
        } finally {
            root.dispose();
            started.stop();
        }
    });

    describe('adding a Space while one that is only in the account is open', () => {
        async function openCloudSpace(command: (base: FixtureTransport) => FixtureTransport['command']) {
            const base = new FixtureTransport();
            const sent = vi.fn(command(base));
            const spaces = [{ id: 'cloud', teamId: 'personal', name: 'Cloud' }];
            let made = 0;
            // What a test changes on the way: links made here, and requests or a daemon that fail.
            const state = {
                links: [] as WorkerBackendLink[],
                daemonDown: false,
                deleteFails: false,
                revision: 0,
                notes: [] as object[],
            };
            const backends = new Backends();
            const bridge = mockBackends([TEAM_BACKEND], {
                'GET /v1/teams': ok([{ id: 'personal', name: 'Personal' }]),
                'GET /v1/spaces/new_1': () => ok(spaces.find(space => space.id === 'new_1')),
                'GET /v1/spaces/new_1/folders': ok([]),
                'GET /v1/spaces/new_1/revision': () => ok({ revision: state.revision }),
                'GET /v1/spaces/new_1/memory': () => ok({ notes: state.notes }),
                'GET /v1/spaces': () => ok([...spaces]),
                'POST /v1/spaces': req => {
                    const { name } = req.body as { name: string };
                    const space = { id: `new_${++made}`, teamId: 'personal', name };
                    spaces.push(space);
                    return ok(space);
                },
                'PATCH /v1/spaces/new_1': req => {
                    const space = spaces.find(({ id }) => id === 'new_1')!;
                    space.name = (req.body as { name: string }).name;
                    return ok(space);
                },
                'DELETE /v1/spaces/new_1': () => {
                    if (state.deleteFails) throw new Error('offline');
                    spaces.splice(
                        spaces.findIndex(({ id }) => id === 'new_1'),
                        1
                    );
                    return ok({ spaceId: 'new_1' });
                },
            });
            const transport = overrideTransport(base, {
                command: sent,
                getBackendWorker: async () => {
                    if (state.daemonDown) throw new Error('fetch failed');
                    return {
                        memberships: [
                            {
                                backendId: 'backend_team',
                                url: TEAM_BACKEND.url,
                                machineId: 'local_machine',
                                pinnedCa: false,
                            },
                        ],
                        links: state.links,
                    };
                },
            });
            await backends.start(bridge, transport).loaded;
            const root = new RootStore(transport, { storage: memoryStorage(), backends });
            await root.load();
            // The account's Spaces show once this computer has said which of them it already has.
            await backends.refreshWorker();
            await root.refreshSharedSpaces(true);
            root.selectProject(keyOf(root.sharedSpaces[0]!), { instant: true });
            expect(root.selectedProjectId).toBe(keyOf(root.sharedSpaces[0]!));
            return { root, sent, spaces, state };
        }

        it('adds it on this computer', async () => {
            const { root, sent, spaces } = await openCloudSpace(base => base.command.bind(base));

            expect(await root.addProject({ name: 'Garden', folders: [] })).toMatchObject({ ok: true });
            expect(sent).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'project.add',
                    backend: { backendId: 'backend_team', spaceId: 'new_1' },
                })
            );
            expect(spaces.map(space => space.name)).toEqual(['Cloud', 'Garden']);
            root.dispose();
        });

        it('saves a setting of this computer', async () => {
            const { root, sent } = await openCloudSpace(() => async () => ({ ok: true, requestId: 'r', data: {} }));

            expect(await root.command({ type: 'settings.setWorkflowConcurrency', value: 3 })).toMatchObject({
                ok: true,
            });
            expect(sent).toHaveBeenCalledWith(
                expect.objectContaining({ type: 'settings.setWorkflowConcurrency', value: 3 })
            );
            root.dispose();
        });

        const refused = () => async () =>
            ({ ok: false, requestId: 'r', error: { code: 'invalid', message: 'No such folder' } }) as const;

        it('leaves no Space behind when the folder is refused', async () => {
            const { root, spaces } = await openCloudSpace(refused);

            expect(await root.addProject({ name: 'Garden', folders: [] })).toMatchObject({
                ok: false,
                error: { message: 'No such folder' },
            });

            expect(spaces.map(space => space.name)).toEqual(['Cloud']);
            root.dispose();
        });

        it('discards the new cloud Space if the daemon opens an existing local project', async () => {
            const { root, spaces } = await openCloudSpace(base => async () => ({
                ok: true,
                requestId: 'r',
                data: {
                    project: (await base.getRootSnapshot()).projects.find(project => project.id === FIXTURE_PROJECT_ID),
                    existing: true,
                },
            }));

            const added = await root.addProject({ folders: ['/Users/dev/path-alias'] });

            expect({
                added,
                link: root.spaceForUiProject(FIXTURE_PROJECT_ID),
                names: spaces.map(space => space.name),
            }).toMatchObject({
                added: { ok: true, data: { existing: true, project: { id: FIXTURE_PROJECT_ID } } },
                link: undefined,
                names: ['Cloud'],
            });
            root.dispose();
        });

        it('leaves no Space behind when the device is too old to add one', async () => {
            const { root, spaces, state } = await openCloudSpace(() => async () => ({
                ok: false,
                requestId: 'r',
                error: { code: 'unavailable', message: 'Update Clowdy', details: { reason: 'unsupported' } },
            }));
            // It does not say which Spaces it has either.
            const { getRootSnapshot } = root.transport;
            root.transport.getRootSnapshot = async () => {
                state.daemonDown = true;
                return { ...(await getRootSnapshot.call(root.transport)), spaceLinks: undefined };
            };

            expect(await root.addProject({ name: 'Garden', folders: [] })).toMatchObject({ ok: false });
            expect(spaces.map(space => space.name)).toEqual(['Cloud']);
            root.dispose();
        });

        it('makes one Space however often it is tried while the one before cannot be deleted', async () => {
            const { root, spaces, state } = await openCloudSpace(refused);
            state.deleteFails = true;

            for (const name of ['Garden', 'Garden', 'Orchard']) await root.addProject({ name, folders: [] });

            expect(spaces.map(space => space.name)).toEqual(['Cloud', 'Orchard']);
            root.dispose();
        });

        it.each([
            ['has tasks by now', { revision: 4 }],
            ['has a note by now', { notes: [{ name: 'deploy' }] }],
            [
                'a project here is linked to',
                { links: [{ projectId: 'p1', backendId: 'backend_team', spaceId: 'new_1' }] },
            ],
        ])('leaves alone a Space it could not delete that %s', async (_, use) => {
            const { root, spaces, state } = await openCloudSpace(refused);
            state.deleteFails = true;
            await root.addProject({ name: 'Garden', folders: [] });
            Object.assign(state, use);

            await root.addProject({ name: 'Orchard', folders: [] });

            expect(spaces.map(space => space.name)).toEqual(['Cloud', 'Garden', 'Orchard']);
            root.dispose();
        });

        it('makes one Space however often it is tried while the daemon is away', async () => {
            const { root, spaces, state } = await openCloudSpace(() => async () => {
                state.daemonDown = true;
                throw new Error('fetch failed');
            });

            for (let tries = 0; tries < 3; tries++)
                expect(await root.addProject({ name: 'Garden', folders: [] })).toMatchObject({ ok: false });

            expect(spaces.map(space => space.name)).toEqual(['Cloud', 'Garden']);
            root.dispose();
        });
    });

    describe('the order of the Spaces', () => {
        /** Site, Shop and Blog of one account: the local Spaces are linked to Site and Shop, Blog has no folder here. `position` is what the account keeps. */
        async function openAccount({
            order,
            answer,
            linked = ['site', 'shop'],
            cloudOnly = false,
        }: {
            order?: string[];
            answer?: (order: string[]) => unknown;
            linked?: string[];
            cloudOnly?: boolean;
        }) {
            const account = { order };
            const puts: { spaceIds: string[]; onlyIfUnset?: boolean }[] = [];
            const spaces = () =>
                ['blog', 'shop', 'site']
                    .map(id => {
                        const position = account.order?.indexOf(id) ?? -1;
                        return { id, teamId: 'personal', name: id, ...(position >= 0 && { position }) };
                    })
                    .sort((a, b) => (a.position ?? 99) - (b.position ?? 99));
            const base = new FixtureTransport();
            const local = (await base.getRootSnapshot()).projects.filter(project => !project.personal);
            const membership = { backendId: 'backend_team', url: TEAM_BACKEND.url, machineId: 'm1', pinnedCa: false };
            const transport = overrideTransport(base, {
                getBackendWorker: async () => ({
                    memberships: [membership],
                    links: linked.map((spaceId, index) => ({
                        projectId: local[index]!.id,
                        backendId: 'backend_team',
                        spaceId,
                    })),
                }),
            });
            const backends = new Backends();
            const bridge = mockBackends([TEAM_BACKEND], {
                'GET /v1/spaces': () => ok(spaces()),
                'PUT /v1/space-order': req => {
                    const body = req.body as { spaceIds: string[]; onlyIfUnset?: boolean };
                    puts.push(body);
                    const refused = answer?.(body.spaceIds);
                    if (refused) return refused as ReturnType<typeof ok>;
                    const all = spaces().map(space => space.id);
                    account.order = body.onlyIfUnset
                        ? [...body.spaceIds, ...all.filter(id => !body.spaceIds.includes(id))]
                        : placeInOrder(all, body.spaceIds);
                    return ok(spaces());
                },
            });
            await backends.start(bridge, cloudOnly ? undefined : transport).loaded;
            const root = new RootStore(cloudOnly ? createUnavailableTransport() : transport, {
                storage: memoryStorage(),
                backends,
                cloudOnly,
            });
            await root.load();
            if (!cloudOnly) await backends.refreshWorker();
            await root.refreshSharedSpaces(true);
            const idOf = (space: string) =>
                root.navigationProjects.find(project => root.spaceForUiProject(project.id)?.spaceId === space)!.id;
            const names = () =>
                root.navigationProjects
                    .filter(project => !project.personal)
                    .map(project => root.spaceForUiProject(project.id)?.spaceId ?? project.name);
            return { root, account, puts, idOf, names };
        }

        it('is the one of the account, with and without folders here', async () => {
            const { root, puts, names } = await openAccount({ order: ['blog', 'site', 'shop'] });

            expect(names()).toEqual(['blog', 'site', 'shop']);
            expect(root.navigationProjects[0]!.personal).toBe(true);
            expect(puts).toEqual([]);
            root.dispose();
        });

        it('is saved in the account when it is changed, and shows at once', async () => {
            const { root, account, idOf, names } = await openAccount({ order: ['blog', 'site', 'shop'] });

            const saving = root.reorderSpaces(['shop', 'blog', 'site'].map(idOf));
            expect(names()).toEqual(['shop', 'blog', 'site']);

            expect(await saving).toBeUndefined();
            expect(account.order).toEqual(['shop', 'blog', 'site']);
            await root.refreshSharedSpaces(true);
            expect(names()).toEqual(['shop', 'blog', 'site']);
            root.dispose();
        });

        it('goes back when the account cannot save it', async () => {
            const { root, idOf, names } = await openAccount({
                order: ['blog', 'site', 'shop'],
                answer: () => {
                    throw new Error('offline');
                },
            });

            expect(await root.reorderSpaces(['shop', 'blog', 'site'].map(idOf))).toBeTruthy();
            await settle();

            expect(names()).toEqual(['blog', 'site', 'shop']);
            root.dispose();
        });

        it('is saved from the web, where there is no computer to tell', async () => {
            const { root, account, idOf, names } = await openAccount({
                order: ['blog', 'site', 'shop'],
                linked: [],
                cloudOnly: true,
            });

            expect(await root.reorderSpaces(['shop', 'blog', 'site'].map(idOf))).toBeUndefined();

            expect(account.order).toEqual(['shop', 'blog', 'site']);
            expect(names()).toEqual(['shop', 'blog', 'site']);
            root.dispose();
        });

        it('shows the last order asked for, whatever a read or an earlier save says', async () => {
            let refuse = (_: unknown) => {};
            const { root, account, puts, idOf, names } = await openAccount({
                order: ['blog', 'site', 'shop'],
                answer: () =>
                    puts.length === 1
                        ? new Promise((_, reject) => {
                              refuse = reject;
                          })
                        : undefined,
            });

            const first = root.reorderSpaces(['shop', 'blog', 'site'].map(idOf));
            await root.refreshSharedSpaces(true);
            expect(names()).toEqual(['shop', 'blog', 'site']);
            const second = root.reorderSpaces(['shop', 'site', 'blog'].map(idOf));
            await settle();
            expect(puts).toHaveLength(1);
            refuse(new Error('offline'));

            expect(await first).toBeTruthy();
            expect(names()).toEqual(['shop', 'site', 'blog']);
            expect(await second).toBeUndefined();
            expect(account.order).toEqual(['shop', 'site', 'blog']);
            expect(names()).toEqual(['shop', 'site', 'blog']);
            root.dispose();
        });

        it('is kept on this device while the backend is too old to keep one', async () => {
            const { root, idOf, names } = await openAccount({
                answer: () => ({ ok: false, status: 404, error: 'not_found' }),
            });

            expect(await root.reorderSpaces(['shop', 'blog', 'site'].map(idOf))).toBeUndefined();
            await root.refreshSharedSpaces(true);

            expect(names()).toEqual(['shop', 'blog', 'site']);
            root.dispose();
        });

        it('keeps a Space that is only here between the ones it was put between', async () => {
            const { root, puts, idOf, names } = await openAccount({
                order: ['shop', 'blog', 'site'],
                linked: ['site'],
            });
            const here = root.projects.find(project => !project.personal && !root.spaceForUiProject(project.id))!;

            await root.reorderSpaces([idOf('blog'), here.id, idOf('site'), idOf('shop')]);
            await root.refreshSharedSpaces(true);

            expect(names()).toEqual(['blog', here.name, 'site', 'shop']);
            expect(puts).toEqual([{ spaceIds: ['blog', 'site', 'shop'] }]);
            root.dispose();
        });

        it('moves a Space that is only here while the account is out of reach', async () => {
            const { root, puts, idOf, names } = await openAccount({
                order: ['shop', 'blog', 'site'],
                linked: ['site'],
                answer: () => {
                    throw new Error('offline');
                },
            });
            const here = root.projects.find(project => !project.personal && !root.spaceForUiProject(project.id))!;

            expect(await root.reorderSpaces([idOf('shop'), here.id, idOf('blog'), idOf('site')])).toBeUndefined();

            expect(names()).toEqual(['shop', here.name, 'blog', 'site']);
            expect(puts).toEqual([]);
            root.dispose();
        });

        it('is offered again after the account was out of reach', async () => {
            let offline = true;
            const { root, puts, names } = await openAccount({
                answer: () => {
                    if (offline) throw new Error('offline');
                },
            });
            await settle();
            offline = false;
            await root.refreshSharedSpaces(true);
            await settle();

            expect(puts).toHaveLength(2);
            expect(names()).toEqual(['site', 'shop', 'blog']);
            root.dispose();
        });

        it('is offered to an account that has none by a device with several of its Spaces, once', async () => {
            const { root, puts, names } = await openAccount({});
            await settle();
            await root.refreshSharedSpaces(true);

            expect(puts).toEqual([{ spaceIds: ['site', 'shop'], onlyIfUnset: true }]);
            expect(names()).toEqual(['site', 'shop', 'blog']);
            root.dispose();

            const fresh = await openAccount({ linked: ['site'] });
            await settle();
            expect(fresh.puts).toEqual([]);
            fresh.root.dispose();
        });
    });

    describe('hiding a Space on this device', () => {
        const shownIds = (root: RootStore) => root.shownProjects.map(project => project.id);

        it('keeps it out of the lists until it is shown again, also after a restart', async () => {
            const storage = memoryStorage();
            const root = new RootStore(new FixtureTransport(), { storage });
            await root.load();
            const [personal, space] = [root.projects.find(p => p.personal)!, root.projects.find(p => !p.personal)!];
            root.selectProject(space.id, { instant: true });

            root.setSpaceHidden(space, true);

            // It was open: the window goes on to another Space.
            expect(root.selectedProjectId).not.toBe(space.id);
            expect(shownIds(root)).not.toContain(space.id);
            expect(root.navigationProjects.map(project => project.id)).toContain(space.id);
            root.setSpaceHidden(personal, true);
            expect(shownIds(root)).toContain(personal.id);
            root.dispose();

            const again = new RootStore(new FixtureTransport(), { storage });
            await again.load();
            expect(shownIds(again)).not.toContain(space.id);
            // Opened from Settings or a link it is listed while it is open.
            again.selectProject(space.id, { instant: true });
            expect(shownIds(again)).toContain(space.id);
            again.setSpaceHidden(space, false);
            again.selectProject(personal.id, { instant: true });
            expect(shownIds(again)).toContain(space.id);
            again.dispose();
        });

        it('goes to the personal space when the hidden one was the last of its organization', async () => {
            const backends = new Backends();
            const transport = overrideTransport(new FixtureTransport(), {
                getBackendWorker: async () => ({ memberships: [], links: [] }),
            });
            const bridge = mockBackends([TEAM_BACKEND], {
                'GET /v1/spaces': ok([{ id: 'site', teamId: 'acme', name: 'Site' }]),
                'GET /v1/organizations': ok([
                    { id: 'own', shortId: 'own', name: 'Personal', role: 'admin', personal: true },
                    { id: 'acme', shortId: 'acme', name: 'Acme', role: 'member' },
                ]),
            });
            await backends.start(bridge, transport).loaded;
            const root = new RootStore(transport, { storage: memoryStorage(), backends });
            await root.load();
            await backends.refreshWorker();
            await root.refreshSharedSpaces(true);
            root.setActiveOrganization('acme');
            const site = root.sharedProject(root.sharedSpaces[0]!);
            expect(root.navigationProjects.map(project => project.id)).toEqual([site.id]);
            root.selectProject(site.id, { instant: true });

            root.setSpaceHidden(site, true);

            expect(root.selectedProjectId).toBe(root.projects.find(project => project.personal)!.id);
            expect(shownIds(root)).not.toContain(site.id);
            root.dispose();
        });

        it('starts on a Space that is not hidden, and keeps what another window hid', async () => {
            const storage = memoryStorage();
            const [root, other] = [0, 1].map(() => new RootStore(new FixtureTransport(), { storage })) as [
                RootStore,
                RootStore,
            ];
            await Promise.all([root.load(), other.load()]);
            const [first, second] = root.projects.filter(p => !p.personal);

            root.setSpaceHidden(first!, true);
            other.setSpaceHidden(second!, true);
            root.dispose();
            other.dispose();
            delete storage.data['clowdy:selected-project'];

            const again = new RootStore(new FixtureTransport(), { storage });
            await again.load();
            expect([first!, second!].map(space => again.isSpaceHidden(space))).toEqual([true, true]);
            expect(again.selectedProjectId).toBe(again.projects.find(p => p.personal)!.id);
            again.dispose();
        });

        it('keeps a Space of the account hidden once it has a folder here, and once it is deleted there', async () => {
            const base = new FixtureTransport();
            const membership = { backendId: 'backend_team', url: TEAM_BACKEND.url, machineId: 'm1', pinnedCa: false };
            let spaces = [{ id: 'site', teamId: 'personal', name: 'Site' }];
            let links: WorkerBackendLink[] = [];
            const worker = async () => ({ memberships: [membership], links });
            const verify = vi.fn(async () => {
                links = [];
                return worker();
            });
            const backends = new Backends();
            const transport = overrideTransport(base, { getBackendWorker: worker, verifyBackendWorkerLinks: verify });
            await backends.start(mockBackends([TEAM_BACKEND], { 'GET /v1/spaces': () => ok(spaces) }), transport)
                .loaded;
            const root = new RootStore(transport, { storage: memoryStorage(), backends });
            const stop = root.startSharedRefresh();
            await root.load();
            await backends.refreshWorker();
            await root.refreshSharedSpaces(true);
            const local = root.projects.find(project => !project.personal)!;

            root.setSpaceHidden(root.sharedProject(root.sharedSpaces[0]!), true);
            links = [{ projectId: local.id, backendId: 'backend_team', spaceId: 'site' }];
            await backends.refreshWorker();
            expect(root.isSpaceHidden(local)).toBe(true);
            await root.refreshSharedSpaces(true);
            expect(verify).not.toHaveBeenCalled();

            // The account no longer lists it: this computer finds out why, once.
            spaces = [];
            await root.refreshSharedSpaces(true);
            await vi.waitFor(() => expect(backends.worker.links).toEqual([]));
            await root.refreshSharedSpaces(true);
            expect(verify).toHaveBeenCalledOnce();
            expect(root.projects).toContainEqual(expect.objectContaining({ id: local.id }));
            expect(root.isSpaceHidden(local)).toBe(true);
            stop();
            root.dispose();
        });
    });

    it('adds a project of several folders in their order, named after the main one unless a name is given', async () => {
        const root = new RootStore(new FixtureTransport(), { storage: memoryStorage() });

        await root.load();

        const named = await root.addProject({ folders: ['/Users/dev/web', '/Users/dev/api'] });
        const renamed = await root.addProject({ name: 'Shop', folders: ['/Users/dev/shop'] });

        expect(named).toMatchObject({
            ok: true,
            data: {
                project: { name: 'web', folders: [{ path: '/Users/dev/web' }, { path: '/Users/dev/api' }] },
                existing: false,
            },
        });
        expect(renamed).toMatchObject({ ok: true, data: { project: { name: 'Shop' } } });
        expect(root.selectedProject?.project.name).toBe('Shop');
        root.dispose();
    });

    it('switches to the project that has the same folders instead of adding another, and says it existed', async () => {
        const root = new RootStore(new FixtureTransport(), { storage: memoryStorage() });

        await root.load();

        const result = await root.addProject({ name: 'Ignored', folders: ['/Users/dev/clowdy'] });

        await settle();

        expect(result).toMatchObject({
            ok: true,
            data: { project: { id: FIXTURE_EMPTY_PROJECT_ID, name: 'Clowdy' }, existing: true },
        });
        expect(root.projects).toHaveLength(3);
        expect(root.selectedProjectId).toBe(FIXTURE_EMPTY_PROJECT_ID);
        root.dispose();
    });

    it('keeps the list and the open project when the daemon refuses to add one', async () => {
        const root = new RootStore(new FixtureTransport(), { storage: memoryStorage() });

        await root.load();

        // Without folders the new folder is named after the project, so a name is needed.
        const result = await root.addProject({ folders: [] });

        expect(result).toMatchObject({ ok: false, error: { code: 'invalid' } });
        expect(root.projects).toHaveLength(3);
        expect(root.selectedProjectId).toBe(FIXTURE_PROJECT_ID);
        root.dispose();
    });

    it('turns a daemon that cannot be reached into an unavailable result for a command', async () => {
        const transport = new FixtureTransport();
        const root = new RootStore(
            overrideTransport(transport, { command: () => Promise.reject(new Error('fetch failed')) }),
            { storage: memoryStorage() }
        );

        const result = await root.command({ type: 'chat.rename', chatId: 'c-1', title: 'x' });

        expect(result).toMatchObject({ ok: false, error: { code: 'unavailable', message: 'fetch failed' } });
    });

    it('passes daemon notices on to the person', async () => {
        const notify = vi.fn();
        const root = new RootStore(new FixtureTransport(), { storage: memoryStorage(), notify });
        const notice: ClowdyEvent = {
            cursor: 5000,
            at: 0,
            projectId: FIXTURE_PROJECT_ID,
            data: { type: 'notice', level: 'warn', text: 'The disk is almost full' },
        };

        root.handleEvent(notice);

        expect(notify).toHaveBeenCalledWith({ level: 'warn', text: 'The disk is almost full' });
    });

    it('shows the first project that appears while none is selected, and leaves a later one alone', async () => {
        const root = new RootStore(new FixtureTransport(), { storage: memoryStorage() });
        const project = {
            ...createFixtureData().projects[0],
            id: 'prj-new',
            name: 'Opened elsewhere',
            path: '/tmp/opened-elsewhere',
        };
        const upsert = (cursor: number, id: string, position: number): ClowdyEvent => ({
            cursor,
            at: 0,
            projectId: id,
            data: { type: 'project.upserted', project: { ...project, id, position }, statuses: [] },
        });

        root.handleEvent(upsert(6000, 'prj-new', 1));
        root.handleEvent(upsert(6001, 'prj-later', 2));

        expect(root.selectedProjectId).toBe('prj-new');
        expect(root.projects.map(candidate => candidate.id)).toEqual(['prj-new', 'prj-later']);
        root.dispose();
    });
});

describe('RootStore projects', () => {
    it('opens on the personal space when the person has no project of their own', async () => {
        const data = createFixtureData();

        data.projects = data.projects.filter(project => project.personal);

        const root = new RootStore(new FixtureTransport({ data }), { storage: memoryStorage() });

        await root.load();
        await settle();

        expect(root.selectedProjectId).toBe(FIXTURE_PERSONAL_PROJECT_ID);
        expect(root.selectedProject?.status).toBe('ready');
        root.dispose();
    });

    it('keeps the personal space first and the rest by position when a project is renamed or moved in the order', async () => {
        const root = new RootStore(new FixtureTransport(), { storage: memoryStorage() });

        await root.load();
        await settle();
        await root.command({
            type: 'project.update',
            projectId: FIXTURE_PERSONAL_PROJECT_ID,
            settings: { chatMode: 'default' },
        });
        await root.command({ type: 'project.update', projectId: FIXTURE_PROJECT_ID, name: 'Car Rental 2' });
        await settle();

        expect(root.projects.map(project => project.name)).toEqual(['Personal', 'Car Rental 2', 'Clowdy']);
        root.dispose();
    });

    it('drops a removed project with its state and remembered window, and moves a window that was on it to the first project', async () => {
        const storage = memoryStorage({
            [`clowdy:ui:${FIXTURE_EMPTY_PROJECT_ID}`]: JSON.stringify({ section: 'docs' }),
        });
        const root = new RootStore(new FixtureTransport(), { storage });

        await root.load();
        root.selectProject(FIXTURE_EMPTY_PROJECT_ID);
        await settle();
        root.ui.openProjectSettings(FIXTURE_EMPTY_PROJECT_ID);

        const result = await root.command({ type: 'project.delete', projectId: FIXTURE_EMPTY_PROJECT_ID });

        await settle();

        expect(result.ok).toBe(true);
        expect(root.projects.map(project => project.name)).toEqual(['Personal', 'Car Rental']);
        expect(root.projectState(FIXTURE_EMPTY_PROJECT_ID)).toBeUndefined();
        expect(root.selectedProjectId).toBe(FIXTURE_PERSONAL_PROJECT_ID);
        expect(root.selectedProject?.status).toBe('ready');
        expect(root.ui.settingsProjectId).toBeNull();
        expect(storage.data).not.toHaveProperty(`clowdy:ui:${FIXTURE_EMPTY_PROJECT_ID}`);
        root.dispose();
    });

    it('hands a switch between projects to the space switch, and applies an instant one at once', async () => {
        const root = new RootStore(new FixtureTransport(), { storage: memoryStorage() });
        const switches: Array<() => void> = [];
        const after = vi.fn();

        await root.load();
        root.setSpaceSwitch(apply => switches.push(apply));
        root.selectProject(FIXTURE_EMPTY_PROJECT_ID, { after });
        expect([root.selectedProjectId, after.mock.calls.length]).toEqual([FIXTURE_PROJECT_ID, 0]);
        switches[0]();
        expect([root.selectedProjectId, after.mock.calls.length]).toEqual([FIXTURE_EMPTY_PROJECT_ID, 1]);

        root.selectProject(FIXTURE_PERSONAL_PROJECT_ID, { instant: true });
        root.selectProject(FIXTURE_PERSONAL_PROJECT_ID);
        expect([root.selectedProjectId, switches.length]).toEqual([FIXTURE_PERSONAL_PROJECT_ID, 1]);

        const staleAfter = vi.fn();
        root.selectProject(FIXTURE_EMPTY_PROJECT_ID, { after: staleAfter });
        root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
        switches[1]();
        expect([root.selectedProjectId, staleAfter.mock.calls.length]).toEqual([FIXTURE_PROJECT_ID, 0]);
        root.dispose();
    });

    it('leaves the selection alone when another project is removed', async () => {
        const root = new RootStore(new FixtureTransport(), { storage: memoryStorage() });

        await root.load();
        await settle();
        await root.command({ type: 'project.delete', projectId: FIXTURE_EMPTY_PROJECT_ID });
        await settle();

        expect(root.selectedProjectId).toBe(FIXTURE_PROJECT_ID);
        root.dispose();
    });

    it('puts the projects in the dragged order at once, and back when the daemon refuses', async () => {
        const transport = new FixtureTransport();
        let refuse = false;
        const flaky = overrideTransport(transport, {
            command: input =>
                refuse
                    ? Promise.resolve({ ok: false, requestId: 'x', error: { code: 'conflict', message: 'No' } })
                    : transport.command(input),
        });
        const root = new RootStore(flaky, { storage: memoryStorage() });

        await root.load();
        await settle();

        const pending = root.reorderProjects([FIXTURE_EMPTY_PROJECT_ID, FIXTURE_PROJECT_ID]);

        expect(root.projects.map(project => [project.name, project.position])).toEqual([
            ['Personal', 0],
            ['Clowdy', 1],
            ['Car Rental', 2],
        ]);
        await pending;
        await settle();
        expect(root.projects.map(project => project.name)).toEqual(['Personal', 'Clowdy', 'Car Rental']);

        refuse = true;

        const result = await root.reorderProjects([FIXTURE_PROJECT_ID, FIXTURE_EMPTY_PROJECT_ID]);

        expect(result.ok).toBe(false);
        expect(root.projects.map(project => project.name)).toEqual(['Personal', 'Clowdy', 'Car Rental']);
        root.dispose();
    });

    it('keeps the personal space first however the order names it', async () => {
        const root = new RootStore(new FixtureTransport(), { storage: memoryStorage() });

        await root.load();
        await settle();
        await root.reorderProjects([FIXTURE_EMPTY_PROJECT_ID, FIXTURE_PERSONAL_PROJECT_ID, FIXTURE_PROJECT_ID]);
        await settle();

        expect(root.projects.map(project => project.name)).toEqual(['Personal', 'Clowdy', 'Car Rental']);
        root.dispose();
    });
});

describe('RootStore sync status', () => {
    it('keeps the warning while either requests or watches are delayed and clears the recovery notice', () => {
        let update: (status: CommunicationStatus) => void = () => {};
        const unsubscribe = vi.fn();
        const transport = overrideTransport(new FixtureTransport(), {
            subscribeCommunication: listener => {
                update = listener;
                return unsubscribe;
            },
        });
        const root = new RootStore(transport, { storage: memoryStorage() });
        update({ requests: [{ kind: 'message', method: 'POST' }], unavailableWatches: 1 });
        update({ requests: [], unavailableWatches: 1 });
        expect(root.communicationRecovered).toBe(false);
        expect(root.communication.unavailableWatches).toBe(1);
        update({ requests: [], unavailableWatches: 0 });
        expect(root.communicationRecovered).toBe(true);
        vi.advanceTimersByTime(BANNER_DELAY_MS);
        expect(root.communicationRecovered).toBe(false);
        root.dispose();
        expect(unsubscribe).toHaveBeenCalledOnce();
    });

    it('shows nothing while the feed is healthy', async () => {
        const root = new RootStore(new FixtureTransport(), { storage: memoryStorage() });

        await root.load();
        await settle();
        await vi.advanceTimersByTimeAsync(BANNER_DELAY_MS * 2);

        expect(root.syncStatus).toBe('connected');
        expect(root.bannerVisible).toBe(false);
        root.dispose();
    });

    it('stays quiet for a drop shorter than the delay, then shows the banner for a longer one', () => {
        const root = new RootStore(new FixtureTransport(), { storage: memoryStorage() });

        root.handleFeedStatus('reconnecting');
        vi.advanceTimersByTime(BANNER_DELAY_MS - 1);
        expect(root.syncStatus).toBe('reconnecting');
        expect(root.bannerVisible).toBe(false);

        root.handleFeedStatus('connected');
        vi.advanceTimersByTime(BANNER_DELAY_MS);
        expect(root.bannerVisible).toBe(false);

        root.handleFeedStatus('reconnecting');
        vi.advanceTimersByTime(BANNER_DELAY_MS);
        expect(root.bannerVisible).toBe(true);

        root.handleFeedStatus('connected');
        expect(root.bannerVisible).toBe(false);
        expect(root.syncStatus).toBe('connected');
    });

    it('counts the delay from the first failure, not from each retry', () => {
        const root = new RootStore(new FixtureTransport(), { storage: memoryStorage() });

        root.handleFeedStatus('reconnecting');
        vi.advanceTimersByTime(BANNER_DELAY_MS - 1000);
        root.handleFeedStatus('reconnecting');
        vi.advanceTimersByTime(1000);

        expect(root.bannerVisible).toBe(true);
    });

    it('takes everything again when the feed stays down after the daemon moved, until it is back', async () => {
        const transport = new FixtureTransport();
        const feeds: Array<(status: FeedStatus) => void> = [];
        // The second feed, the one followed at the new address, never answers: the window must not wait on it for good.
        const spy = overrideTransport(transport, {
            subscribe: (cursor, onEvent, onStatus) => {
                feeds.push(onStatus);
                return feeds.length === 2 ? () => undefined : transport.subscribe(cursor, onEvent, onStatus);
            },
        });
        const root = new RootStore(spy, { storage: memoryStorage() });
        vi.spyOn(console, 'info').mockImplementation(() => undefined);

        await root.load();
        await settle();
        expect(root.syncStatus).toBe('connected');

        // The daemon is replaced: its socket closes, and the window is told the new address.
        feeds[0]!('reconnecting');
        root.applyDaemonChange({ url: 'http://127.0.0.1:4311', token: 'new' });
        await vi.advanceTimersByTimeAsync(BANNER_DELAY_MS);
        expect(feeds).toHaveLength(2);
        expect(root.bannerVisible).toBe(true);

        await vi.advanceTimersByTimeAsync(FEED_RECOVERY_MS);
        expect(feeds).toHaveLength(3);
        expect(root.syncStatus).toBe('connected');
        expect(root.bannerVisible).toBe(false);

        // Back for good: no more rounds.
        await vi.advanceTimersByTimeAsync(FEED_RECOVERY_MS * 2);
        expect(feeds).toHaveLength(3);
        root.dispose();
    });

    it('lets a slow resync finish instead of starting it over each recovery period', async () => {
        const transport = new FixtureTransport();
        let slow = false;
        let snapshots = 0;
        const spy = overrideTransport(transport, {
            getRootSnapshot: async () => {
                snapshots++;
                // A big snapshot over a slow link: longer than one recovery period.
                if (slow) await new Promise(resolve => setTimeout(resolve, FEED_RECOVERY_MS * 1.5));
                return transport.getRootSnapshot();
            },
        });
        const root = new RootStore(spy, { storage: memoryStorage() });
        vi.spyOn(console, 'info').mockImplementation(() => undefined);

        await root.load();
        await settle();
        slow = true;
        const before = snapshots;
        root.handleFeedStatus('reconnecting');
        root.applyDaemonChange({ url: 'http://127.0.0.1:4311', token: 'new' });

        // The recovery period passes while the first resync still reads: it is not started over.
        await vi.advanceTimersByTimeAsync(FEED_RECOVERY_MS + 1);
        expect(snapshots - before).toBe(1);
        await vi.advanceTimersByTimeAsync(FEED_RECOVERY_MS / 2);
        expect(root.syncStatus).toBe('connected');
        root.dispose();
    });
});

describe('RootStore resync', () => {
    it('takes every snapshot again and follows from the new cursor when the daemon forgot the old one', async () => {
        const data = createFixtureData();
        const transport = new FixtureTransport({ data });
        const feeds: Array<{ cursor: number; status: (status: FeedStatus) => void }> = [];
        const spy = overrideTransport(transport, {
            subscribe: (cursor, onEvent, onStatus) => {
                feeds.push({ cursor, status: onStatus });

                return transport.subscribe(cursor, onEvent, onStatus);
            },
        });
        const root = new RootStore(spy, { storage: memoryStorage() });

        await root.load();
        await settle();
        expect(feeds.map(feed => feed.cursor)).toEqual([1000]);

        // The tasks change while the feed is gone; the old cursor can no longer be resumed.
        data.tasks[0].title = 'Changed while offline';
        await transport.command({ type: 'chat.rename', chatId: 'c-1', title: 'Renamed' });
        feeds[0].status('resync');
        await settle();

        expect(root.syncStatus).toBe('connected');
        expect(root.selectedProject?.tasks.get(data.tasks[0].id)?.title).toBe('Changed while offline');
        expect(root.selectedProject?.chats.get('c-1')?.title).toBe('Renamed');
        expect(feeds.map(feed => feed.cursor)).toEqual([1000, 1001]);
        root.dispose();
    });

    it('reads the model lists that were opened again, for an agents.changed it may have missed', async () => {
        const transport = new FixtureTransport();
        const feeds: Array<(status: FeedStatus) => void> = [];
        const asked: string[] = [];
        const spy = overrideTransport(transport, {
            getAgentModels: (agentId: string) => {
                asked.push(agentId);

                return transport.getAgentModels(agentId);
            },
            subscribe: (cursor, onEvent, onStatus) => {
                feeds.push(onStatus);

                return transport.subscribe(cursor, onEvent, onStatus);
            },
        });
        const root = new RootStore(spy, { storage: memoryStorage() });

        await root.load();
        await root.models.of('claude').load();
        root.models.of('codex');
        asked.length = 0;
        feeds[0]('resync');
        await settle();

        expect(asked).toEqual(['claude']);
        root.dispose();
    });

    it('forgets a project that was removed while the feed was away', async () => {
        const data = createFixtureData();
        const transport = new FixtureTransport({ data });
        const feeds: Array<(status: FeedStatus) => void> = [];
        const spy = overrideTransport(transport, {
            subscribe: (cursor, onEvent, onStatus) => {
                feeds.push(onStatus);

                return transport.subscribe(cursor, onEvent, onStatus);
            },
        });
        const root = new RootStore(spy, { storage: memoryStorage() });
        // Something on screen watches the list, as the window does; MobX complains about a change made outside an action only then.
        const stopWatching = autorun(() => void root.projects.length);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        await root.load();
        root.selectProject(FIXTURE_EMPTY_PROJECT_ID);
        await settle();
        data.projects = data.projects.filter(project => project.id !== FIXTURE_EMPTY_PROJECT_ID);
        feeds[0]('resync');
        await settle();

        expect(root.projects.map(project => project.name)).toEqual(['Personal', 'Car Rental']);
        expect(root.selectedProjectId).toBe(FIXTURE_PERSONAL_PROJECT_ID);
        expect(root.syncStatus).toBe('connected');
        expect(feeds).toHaveLength(2);
        expect(warn).not.toHaveBeenCalled();
        stopWatching();
        warn.mockRestore();
        root.dispose();
    });

    it('tries again while the daemon stays out of reach', async () => {
        const transport = new FixtureTransport();
        let down = false;
        const feeds: Array<(status: FeedStatus) => void> = [];
        const flaky = overrideTransport(transport, {
            getRootSnapshot: () => (down ? Promise.reject(new Error('offline')) : transport.getRootSnapshot()),
            subscribe: (cursor, onEvent, onStatus) => {
                feeds.push(onStatus);

                return transport.subscribe(cursor, onEvent, onStatus);
            },
        });
        const root = new RootStore(flaky, { storage: memoryStorage() });

        await root.load();
        await settle();
        down = true;
        feeds[0]('resync');
        await vi.advanceTimersByTimeAsync(5000);
        expect(feeds).toHaveLength(1);

        down = false;
        await vi.advanceTimersByTimeAsync(2000);
        expect(feeds).toHaveLength(2);
        root.dispose();
    });

    it('re-subscribes and clears the sync banner after resync even when a held stream fails recovery', async () => {
        const transport = new FixtureTransport();
        const feeds: Array<(status: FeedStatus) => void> = [];
        let failing = false;
        const broken = overrideTransport(transport, {
            getHistoryChanges: () => Promise.reject(new Error('stream unavailable')),
            getItems: (target, afterSeq) =>
                failing ? Promise.reject(new Error('stream unavailable')) : transport.getItems(target, afterSeq),
            subscribe: (cursor, onEvent, onStatus) => {
                feeds.push(onStatus);

                return transport.subscribe(cursor, onEvent, onStatus);
            },
        });
        const root = new RootStore(broken, { storage: memoryStorage() });

        await root.load();
        await settle();
        const stream = root.streams.of('r-1');
        const release = root.streams.hold(stream);
        await stream.load();

        failing = true;
        feeds[0]('resync');
        await vi.advanceTimersByTimeAsync(BANNER_DELAY_MS);
        await settle();

        expect(feeds).toHaveLength(2);
        expect(root.syncStatus).toBe('connected');
        expect(root.bannerVisible).toBe(false);
        expect(stream.status).toBe('failed');
        release();
        root.dispose();
    });

    it('loads a chat whose history failed again when the feed is back', async () => {
        const transport = new FixtureTransport();
        let failing = true;
        const root = new RootStore(
            overrideTransport(transport, {
                getItems: (target, afterSeq) =>
                    failing
                        ? Promise.reject(new Error('Lost the connection to the daemon'))
                        : transport.getItems(target, afterSeq),
            }),
            { storage: memoryStorage() }
        );

        await root.load();
        await settle();
        const stream = root.streams.of('r-1');
        const release = root.streams.hold(stream);
        await stream.load();
        expect(stream.status).toBe('failed');

        failing = false;
        root.handleFeedStatus('reconnecting');
        root.handleFeedStatus('connected');
        await settle();

        expect(stream.status).toBe('ready');
        release();
        root.dispose();
    });

    it('boots in cloudOnly mode without querying local daemon APIs or advertising a local machine', async () => {
        const getRootSnapshot = vi.fn(() => Promise.reject(new Error('should not call getRootSnapshot')));
        const getAgents = vi.fn(() => Promise.reject(new Error('should not call getAgents')));
        const getBrowserSettings = vi.fn(() => Promise.reject(new Error('should not call getBrowserSettings')));
        const transport = overrideTransport(new FixtureTransport(), {
            getRootSnapshot,
            getAgents,
            getBrowserSettings,
        });
        const backends = new Backends();
        const bridge = mockBackends(
            [
                {
                    id: 'cloud',
                    kind: 'remote',
                    builtin: true,
                    name: 'Clowdy Cloud',
                    url: 'https://cloud.clowdy.app',
                    backendId: 'backend_cloud',
                    user: { id: 'usr_1', name: 'Ada', disabled: false },
                    ca: null,
                    status: 'connected',
                },
            ],
            {
                'GET /v1/machines': ok([
                    {
                        id: 'mach_1',
                        name: 'Studio Mac',
                        platform: 'darwin',
                        ownerUserId: 'usr_1',
                        online: true,
                        createdAt: 1,
                        workspace: { access: 'owner' },
                    },
                ]),
                'GET /v1/teams': ok([]),
            }
        );
        await backends.start(bridge, undefined).loaded;
        await backends.refresh();

        const root = new RootStore(transport, {
            storage: memoryStorage(),
            backends,
            cloudOnly: true,
        });
        await root.load();
        await root.refreshAgents();

        expect(root.phase).toBe('ready');
        expect(root.agentsStatus).toBe('ready');
        expect(root.browserSettings.enabled).toBe(false);
        expect(getRootSnapshot).not.toHaveBeenCalled();
        expect(getAgents).not.toHaveBeenCalled();
        expect(getBrowserSettings).not.toHaveBeenCalled();
        expect(root.availableCreateMachines()).toEqual([
            {
                daemonId: 'enrolled:cloud:mach_1',
                name: 'Studio Mac',
                isLocal: false,
                connectionId: 'cloud',
                machineId: 'mach_1',
                backendId: 'backend_cloud',
            },
        ]);
        root.dispose();
    });

    it('defers linked Desktop Space board loading behind the open chat stream and never fetches background Spaces', async () => {
        const base = new FixtureTransport();
        let releaseStream!: () => void;
        const streamGate = new Promise<void>(resolve => {
            releaseStream = resolve;
        });
        const transport = overrideTransport(base, {
            getItems: async (target, afterSeq) => {
                await streamGate;
                return base.getItems(target, afterSeq);
            },
            getBackendWorker: async () => ({
                memberships: [],
                links: [
                    { projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_active' },
                    { projectId: FIXTURE_EMPTY_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_bg' },
                ],
            }),
        });
        const backends = new Backends();
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces/space_active/tasks': ok({
                space: { id: 'space_active', teamId: 'team', name: 'Active' },
                prefix: 'ACT',
                revision: 1,
                statuses: [{ id: 'st_todo', name: 'Todo', category: 'todo' }],
                labels: [],
                tasks: [],
            }),
            'GET /v1/spaces/space_active/revision': ok({ revision: 1 }),
            'GET /v1/spaces/space_active/folders': ok([]),
            'GET /v1/spaces/space_active/assignees': ok([]),
            'GET /v1/spaces/space_bg/tasks': ok({
                space: { id: 'space_bg', teamId: 'team', name: 'Background' },
                prefix: 'BG',
                revision: 1,
                statuses: [],
                labels: [],
                tasks: [],
            }),
            'GET /v1/machines': ok([]),
        });
        await backends.start(bridge, transport).loaded;
        await backends.refreshWorker();

        const storage = memoryStorage({
            [`clowdy:ui:${FIXTURE_PROJECT_ID}`]: JSON.stringify({ chatId: 'c-1' }),
        });
        const root = new RootStore(transport, { storage, backends });
        const stopLinks = root.watchLinks();
        try {
            await root.load();
            await settle();

            // Background Space prepared without selection must not fetch /tasks.
            root.prepareProject(FIXTURE_EMPTY_PROJECT_ID);
            await settle();

            const activeTasksCalls = () =>
                bridge.request.mock.calls.filter(([req]) => req.path === '/v1/spaces/space_active/tasks');
            const bgTasksCalls = () =>
                bridge.request.mock.calls.filter(([req]) => req.path === '/v1/spaces/space_bg/tasks');

            expect(root.openChatSettled(FIXTURE_PROJECT_ID)).toBe(false);
            expect(activeTasksCalls()).toHaveLength(0);
            expect(bgTasksCalls()).toHaveLength(0);

            // Start loading the open chat's stream; tasks remain deferred until it settles.
            const streamLoad = root.streams.of('r-orch-1').load();
            await settle();
            expect(activeTasksCalls()).toHaveLength(0);

            releaseStream();
            await streamLoad;
            await settle();

            expect(root.openChatSettled(FIXTURE_PROJECT_ID)).toBe(true);
            expect(activeTasksCalls()).toHaveLength(1);
            expect(bgTasksCalls()).toHaveLength(0);

            // Switching away and back to the already-loaded Space polls /revision instead of wiping loaded or re-fetching /tasks.
            root.selectProject(FIXTURE_PERSONAL_PROJECT_ID, { instant: true });
            await settle();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await settle();

            expect(root.selectedProject?.source?.loaded).toBe(true);
            expect(activeTasksCalls()).toHaveLength(1);
            expect(
                bridge.request.mock.calls.filter(([req]) => req.path === '/v1/spaces/space_active/revision')
            ).toHaveLength(1);
        } finally {
            stopLinks();
            root.dispose();
        }
    });

    it('loads a deferred linked Space board immediately when the Tasks side panel tab opens', async () => {
        const base = new FixtureTransport();
        const transport = overrideTransport(base, {
            getItems: () => new Promise(() => undefined),
            getBackendWorker: async () => ({
                memberships: [],
                links: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_active' }],
            }),
        });
        const backends = new Backends();
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces/space_active/tasks': ok({
                space: { id: 'space_active', teamId: 'team', name: 'Active' },
                prefix: 'ACT',
                revision: 1,
                statuses: [],
                labels: [],
                tasks: [],
            }),
            'GET /v1/spaces/space_active/folders': ok([]),
            'GET /v1/spaces/space_active/assignees': ok([]),
            'GET /v1/machines': ok([]),
        });
        await backends.start(bridge, transport).loaded;
        await backends.refreshWorker();

        const storage = memoryStorage({
            [`clowdy:ui:${FIXTURE_PROJECT_ID}`]: JSON.stringify({ chatId: 'c-1' }),
        });
        const root = new RootStore(transport, { storage, backends });
        const stopLinks = root.watchLinks();
        try {
            await root.load();
            await settle();

            const activeTasksCalls = () =>
                bridge.request.mock.calls.filter(([req]) => req.path === '/v1/spaces/space_active/tasks');
            expect(root.openChatSettled(FIXTURE_PROJECT_ID)).toBe(false);
            expect(activeTasksCalls()).toHaveLength(0);

            root.ui.forProject(FIXTURE_PROJECT_ID).openSidePanelTab('tasks');
            await settle();

            expect(activeTasksCalls()).toHaveLength(1);
            expect(root.selectedProject?.source?.loaded).toBe(true);
        } finally {
            stopLinks();
            root.dispose();
        }
    });

    it('hydrates an enrolled peer BackendTaskSource when active in the selected Space without extra retry after revocation', async () => {
        const transport = new FixtureTransport();
        const backends = new Backends();
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces/space_active/tasks': ok({
                space: { id: 'space_active', teamId: 'team', name: 'Active' },
                prefix: 'ACT',
                revision: 1,
                statuses: [{ id: 'st_todo', name: 'To do', category: 'todo' }],
                labels: [],
                tasks: [],
            }),
            'GET /v1/spaces/space_active/folders': ok([]),
            'GET /v1/spaces/space_active/assignees': ok([]),
            'GET /v1/machines': ok([]),
        });
        await backends.start(bridge, transport).loaded;

        const root = new RootStore(transport, { storage: memoryStorage(), backends });
        try {
            await root.load();
            root.selectProject(FIXTURE_PROJECT_ID, { instant: true });
            await settle();

            // Simulate an enrolled peer hosting a Space-linked project with its own deferred BackendTaskSource.
            const peerState = new ProjectState(transport, {
                ...root.projectById(FIXTURE_PROJECT_ID)!,
                id: 'p-peer',
            });
            peerState.status = 'ready';
            const peerSource = new BackendTaskSource(
                {
                    backendId: 'backend_team',
                    spaceId: 'space_active',
                    uiProjectId: FIXTURE_PROJECT_ID,
                },
                backends
            );
            peerState.useSource(peerSource, { deferInitialRefresh: true });
            const bindingSpy = vi.spyOn(root, 'activePlaceBinding').mockImplementation(() => ({
                daemonId: 'enrolled:conn:m1',
                isLocal: false,
                projectId: 'p-peer',
                project: peerState.project,
                status: 'connected',
                state: peerState,
                transport,
            }));

            // Force reaction re-evaluation when activePlaceBinding resolves to peerState.
            root.ui.forProject(FIXTURE_PROJECT_ID).openSidePanelTab('tasks');
            await settle();

            expect(peerSource.loaded).toBe(true);

            // Simulating 403 revocation drops loaded -> false and sets failure: must NOT re-trigger an extra GET /tasks.
            const beforeRevoke = bridge.request.mock.calls.filter(
                ([req]) => req.path === '/v1/spaces/space_active/tasks'
            ).length;
            bridge.request.mockImplementation(async req => {
                if (req.path === '/v1/spaces/space_active/tasks')
                    return { ok: false, status: 403, error: 'forbidden', message: 'Revoked' };
                return ok([]);
            });
            await peerSource.refresh({ force: true });
            await settle();

            const afterRevoke = bridge.request.mock.calls.filter(
                ([req]) => req.path === '/v1/spaces/space_active/tasks'
            ).length;
            expect(peerSource.loaded).toBe(false);
            expect(peerSource.failure).toBe('Revoked');
            expect(afterRevoke).toBe(beforeRevoke + 1);
            bindingSpy.mockRestore();
            peerSource.dispose();
        } finally {
            root.dispose();
        }
    });

    it('resolves per-space Autopilot profiles over globals and applies only the active tab to all spaces and globals', async () => {
        const root = new RootStore(new FixtureTransport(), { storage: memoryStorage() });

        try {
            await root.load();
            await settle();

            const offFull = {
                ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('off')),
                permissions: 'full' as const,
            };
            const safeNoGrill = { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')), grill: false };
            const safeAccept = {
                ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')),
                permissions: 'accept-edits' as const,
            };
            const fullCustom = { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('full')), grill: true };

            await root.saveAutopilotProfiles({ off: offFull, safe: safeNoGrill });
            await root.saveSpaceAutopilotProfiles(FIXTURE_PROJECT_ID, { safe: safeAccept });
            await root.saveSpaceAutopilotProfiles(FIXTURE_EMPTY_PROJECT_ID, {
                safe: safeNoGrill,
                full: fullCustom,
            });
            await settle();

            expect(root.profilesForProject(FIXTURE_PROJECT_ID).off?.permissions).toBe('full');
            expect(root.profilesForProject(FIXTURE_PROJECT_ID).safe?.permissions).toBe('accept-edits');
            expect(root.profilesForProject(FIXTURE_PERSONAL_PROJECT_ID).safe?.grill).toBe(false);

            const applied = await root.applyAutopilotProfileToAll('safe', safeAccept);
            expect(applied).toBe(true);
            await settle();

            expect(root.autopilotProfiles.safe?.permissions).toBe('accept-edits');
            expect(root.autopilotProfiles.off?.permissions).toBe('full');
            expect(root.profilesForProject(FIXTURE_EMPTY_PROJECT_ID).safe?.permissions).toBe('accept-edits');
            expect(root.profilesForProject(FIXTURE_EMPTY_PROJECT_ID).full?.grill).toBe(true);
            expect(root.profilesForProject(FIXTURE_PERSONAL_PROJECT_ID).safe?.permissions).toBe('accept-edits');

            // A thrown transport failure rolls back space overrides and global profiles, and stops Apply to all spaces before touching spaces.
            const transportError = new Error('Daemon offline');
            const origCommand = root.transport.command.bind(root.transport);
            const spy = vi.spyOn(root.transport, 'command').mockRejectedValue(transportError);

            expect(await root.saveSpaceAutopilotProfiles(FIXTURE_PROJECT_ID, { off: offFull })).toBe(false);
            expect(root.profilesForProject(FIXTURE_PROJECT_ID).off?.permissions).toBe('full');
            expect(root.projectById(FIXTURE_PROJECT_ID)?.settings.autopilotProfiles?.off).toBeUndefined();

            expect(await root.applyAutopilotProfileToAll('off', { ...offFull, permissions: 'accept-edits' })).toBe(
                false
            );
            expect(root.autopilotProfiles.off?.permissions).toBe('full');
            expect(spy).toHaveBeenCalledTimes(2);
            spy.mockImplementation(origCommand);
        } finally {
            root.dispose();
        }
    });

    it('clears stale enrolled peer chat states after 30s offline, keeps short drops intact, and reloads on reconnect', async () => {
        const localTransport = new FixtureTransport();
        const remoteTransport = new FixtureTransport();
        const remoteRootSnap = await remoteTransport.getRootSnapshot();
        vi.spyOn(remoteTransport, 'getRootSnapshot').mockResolvedValue({
            ...remoteRootSnap,
            spaceLinks: [{ projectId: FIXTURE_PROJECT_ID, backendId: TEAM_BACKEND.backendId!, spaceId: 'spc_1' }],
        });

        const backends = new Backends();
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces': ok([{ id: 'spc_1', name: 'clowdy', teamId: 'team_1', createdAt: 1, folders: [] }]),
            'GET /v1/organizations': ok([{ id: 'team_1', name: 'Personal', shortId: 'personal', personal: true }]),
            'GET /v1/invitations/mine': ok([]),
            'GET /v1/machines': ok([
                {
                    id: 'mach_remote',
                    name: 'Macbook Pro',
                    platform: 'darwin',
                    ownerUserId: 'usr_1',
                    online: true,
                    createdAt: 1,
                    workspace: { access: 'owner' },
                },
            ]),
            'GET /v1/teams': ok([]),
        });
        await backends.start(bridge, undefined).loaded;
        await backends.refresh();

        const root = new RootStore(localTransport, {
            storage: memoryStorage(),
            backends,
            cloudOnly: true,
            ensureWorkspace: async () => ({
                daemonId: 'enrolled:team:mach_remote',
                url: 'https://team.clowdy.app/v1/machines/mach_remote/daemon',
                token: 'tkn',
                status: 'connected',
                backendTunnel: true,
            }),
            createEnrolledTransport: () => remoteTransport,
        });

        try {
            await root.load();
            await root.refreshSharedSpaces(true);
            await settle();

            const uiId = keyOf({
                connection: backends.connected[0]!,
                space: { id: 'spc_1', teamId: 'team_1', name: 'clowdy' },
            });
            root.selectProject(uiId, { instant: true });
            const peer = await root.openEnrolledDaemon({
                connectionId: TEAM_BACKEND.id,
                machineId: 'mach_remote',
                backendId: TEAM_BACKEND.backendId!,
            });
            await settle();

            const firstChat = [...peer.states.get(FIXTURE_PROJECT_ID)!.chats.values()][0]!;
            root.ui.forProject(uiId).openChat(firstChat.id);
            expect(root.projectBindings(uiId)[0]?.state?.chats.has(firstChat.id)).toBe(true);

            // Brief outage (< 30s): keep cached chats visible.
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline' });
            await vi.advanceTimersByTimeAsync(ENROLLED_OFFLINE_STALE_MS - 1000);
            expect(peer.offlineStale).toBe(false);
            expect(root.projectBindings(uiId)[0]?.state?.chats.has(firstChat.id)).toBe(true);

            // Crossing 30s offline: drop frozen cached states so the chat list recomputes cleanly.
            await vi.advanceTimersByTimeAsync(1000);
            expect(peer.offlineStale).toBe(true);
            expect(peer.states.size).toBe(0);
            expect(root.projectBindings(uiId)[0]?.state).toBeUndefined();
            // Active place resolution still knows which offline daemon owns the selected chat.
            expect(root.activePlaceBinding(uiId)?.daemonId).toBe(peer.daemonId);

            // Recovering clears offlineStale and reloads the peer's Space state.
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'connected' });
            await settle();
            expect(peer.offlineStale).toBe(false);
            expect(root.projectBindings(uiId)[0]?.state?.chats.has(firstChat.id)).toBe(true);
        } finally {
            root.dispose();
        }
    });

    it('marks a failing cloudOnly enrolled peer offline on resync failure and auto-recovers via directory or wake', async () => {
        const remoteBase = new FixtureTransport();
        const remoteRootSnap = await remoteBase.getRootSnapshot();
        const peerFeeds: Array<(status: FeedStatus) => void> = [];
        let tunnelDown = false;
        let machineOnline = true;
        const ensureCalls: string[] = [];

        const createRemoteTransport = () =>
            overrideTransport(remoteBase, {
                getRootSnapshot: async () => {
                    if (tunnelDown) throw new TransportError("Couldn't reach the daemon", 503);
                    return {
                        ...remoteRootSnap,
                        spaceLinks: [
                            { projectId: FIXTURE_PROJECT_ID, backendId: TEAM_BACKEND.backendId!, spaceId: 'spc_1' },
                        ],
                    };
                },
                subscribe: (cursor, onEvent, onStatus) => {
                    peerFeeds.push(onStatus);
                    return remoteBase.subscribe(cursor, onEvent, onStatus);
                },
            });

        const backends = new Backends();
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces': ok([{ id: 'spc_1', name: 'clowdy', teamId: 'team_1', createdAt: 1, folders: [] }]),
            'GET /v1/organizations': ok([{ id: 'team_1', name: 'Personal', shortId: 'personal', personal: true }]),
            'GET /v1/invitations/mine': ok([]),
            'GET /v1/machines': () =>
                ok([
                    {
                        id: 'mach_remote',
                        name: 'Macbook Pro',
                        platform: 'darwin',
                        ownerUserId: 'usr_1',
                        online: machineOnline,
                        createdAt: 1,
                        workspace: { access: 'owner' },
                    },
                ]),
            'GET /v1/teams': ok([]),
        });
        await backends.start(bridge, undefined).loaded;
        await backends.refresh();

        const root = new RootStore(createUnavailableTransport('Local unavailable', false), {
            storage: memoryStorage(),
            backends,
            cloudOnly: true,
            ensureWorkspace: async ({ machineId }) => {
                ensureCalls.push(machineId);
                return {
                    daemonId: `enrolled:team:${machineId}`,
                    url: `https://team.clowdy.app/v1/machines/${machineId}/daemon`,
                    token: 'tkn',
                    status: tunnelDown ? 'offline' : 'connected',
                    backendTunnel: true,
                };
            },
            createEnrolledTransport: createRemoteTransport,
        });

        try {
            await root.load();
            await root.refreshSharedSpaces(true);
            await settle();

            const uiId = keyOf({
                connection: backends.connected[0]!,
                space: { id: 'spc_1', teamId: 'team_1', name: 'clowdy' },
            });
            root.selectProject(uiId, { instant: true });
            const peer = await root.openEnrolledDaemon({
                connectionId: TEAM_BACKEND.id,
                machineId: 'mach_remote',
                backendId: TEAM_BACKEND.backendId!,
            });
            await settle();
            expect(peer.phase).toBe('ready');
            expect(root.projectBindings(uiId)[0]?.state?.chats.size).toBeGreaterThan(0);

            // When the tunnel fails on resync in cloudOnly, RootStore marks the enrolled machine offline immediately.
            tunnelDown = true;
            peerFeeds[0]!('resync');
            await settle();
            expect(root.daemons.entryOf(peer.daemonId)?.status).toBe('offline');
            expect(peer.phase).toBe('unreachable');

            // Failed retries within the 30s grace window preserve cached states and projects even when ensureWorkspace runs.
            await root.retryEnrolledDaemon(peer.daemonId, uiId);
            await settle();
            expect(root.daemons.entryOf(peer.daemonId)?.status).toBe('offline');
            expect(root.projectBindings(uiId)[0]?.state?.chats.size).toBeGreaterThan(0);

            // Even while directory reports online (Settings = Online), periodic refresh recovers automatically after cooldown.
            tunnelDown = false;
            machineOnline = true;
            await vi.advanceTimersByTimeAsync(10_500);
            const callsBeforeRefresh = ensureCalls.length;
            await root.refreshSharedSpaces(true);
            await settle();
            expect(ensureCalls.length).toBeGreaterThan(callsBeforeRefresh);
            expect(root.daemons.entryOf(peer.daemonId)?.status).toBe('connected');
            expect(root.enrolled.get(peer.daemonId)?.phase).toBe('ready');

            // Explicit wake() bypasses cooldown and immediately recovers an offline peer too.
            tunnelDown = true;
            peerFeeds[peerFeeds.length - 1]!('resync');
            await settle();
            expect(root.daemons.entryOf(peer.daemonId)?.status).toBe('offline');

            tunnelDown = false;
            root.wake();
            await settle();
            expect(root.daemons.entryOf(peer.daemonId)?.status).toBe('connected');
            expect(root.enrolled.get(peer.daemonId)?.phase).toBe('ready');
        } finally {
            root.dispose();
        }
    });

    it('merges paired SSH and Cloud machines in availableCreateMachines and spaceMachineChoices via remoteMachineIds', async () => {
        const sshMachine = {
            id: 'machine_ssh',
            name: 'Docker 2',
            ownerUserId: 'usr_1',
            platform: 'linux' as const,
            arch: 'arm64' as const,
            capabilities: null,
            online: true,
            lastSeenAt: null,
            workspace: { access: 'owner' as const },
        };
        const cloudMachine = { ...sshMachine, id: 'machine_cloud' };
        const otherMachine = { ...sshMachine, id: 'machine_other' };
        const backends = new Backends();
        const connection = { user: { id: 'usr_1', name: 'Owner' }, ca: null, status: 'connected' as const };
        backends.connections = [
            {
                ...connection,
                id: 'cloud',
                kind: 'remote',
                name: 'Cloud',
                backendId: 'backend_cloud',
                url: 'https://cloud.example',
            },
            {
                ...connection,
                id: 'home',
                kind: 'remote',
                name: 'Home server',
                backendId: 'backend_home',
                url: 'https://home.example',
            },
        ];
        backends.directories.set('home', { machines: [sshMachine], teams: [] });
        backends.directories.set('cloud', { machines: [cloudMachine, otherMachine], teams: [] });

        const remote = remoteEnvironments.start(
            mockBridge({
                environments: [
                    {
                        ...BUILD,
                        name: 'Docker 2',
                        remoteMachineIds: { backend_home: 'machine_ssh', backend_cloud: 'machine_cloud' },
                    },
                ],
                statuses: {},
            })
        );
        await remote.loaded;

        const root = new RootStore(new FixtureTransport(), { storage: memoryStorage(), backends });
        try {
            await root.load();

            expect(root.availableCreateMachines().map(m => m.daemonId)).toEqual([
                'local',
                'enrolled:cloud:machine_other',
                'enrolled:cloud:machine_cloud',
            ]);
            expect(root.availableCreateMachines({ backendId: 'backend_home' }).map(device => device.daemonId)).toEqual([
                'local',
                'enrolled:home:machine_ssh',
            ]);
            expect(
                root.availableCreateMachines({ preferredDaemonId: 'enrolled:home:machine_ssh' }).map(m => m.daemonId)
            ).toEqual(['local', 'enrolled:cloud:machine_other', 'enrolled:home:machine_ssh']);

            expect(root.spaceMachineChoices(FIXTURE_PROJECT_ID).map(c => c.daemonId)).toEqual([
                'local',
                'enrolled:cloud:machine_other',
                'enrolled:cloud:machine_cloud',
            ]);

            // Removing the other connection keeps the saved machineId resolvable to the paired SSH environment.
            expect(root.deviceIdentityKey(undefined, 'machine_ssh')).toBe(`ssh:${BUILD.id}`);

            // When the Cloud route is offline and unlinked, spaceMachineChoices falls back to the online SSH route.
            backends.directories.set('cloud', {
                machines: [{ ...cloudMachine, online: false }, otherMachine],
                teams: [],
            });
            expect(root.spaceMachineChoices(FIXTURE_PROJECT_ID).map(c => c.daemonId)).toEqual([
                'local',
                'enrolled:cloud:machine_other',
                'enrolled:home:machine_ssh',
            ]);

            // Online routes always beat offline linked routes, regardless of which side is offline.
            const spaceId = 'space_local_1';
            const localLink = { projectId: FIXTURE_PROJECT_ID, backendId: 'backend_home', spaceId };
            runInAction(() => {
                root.primarySession!.spaceLinks = [localLink];
            });
            {
                const setPeer = (daemonId: string, connectionId: string, machineId: string, online: boolean) => {
                    const peerTransport = new FixtureTransport();
                    runInAction(() => {
                        root.daemons.entries.set(daemonId, {
                            daemonId,
                            kind: 'enrolled',
                            connectionId,
                            machineId,
                            backendId: 'backend_home',
                            transport: peerTransport,
                            status: online ? 'connected' : 'offline',
                        });
                        root.enrolled.set(daemonId, {
                            daemonId,
                            machineId,
                            spaceLinks: [{ projectId: 'remote_prj', backendId: 'backend_home', spaceId }],
                            projects: [
                                {
                                    id: 'remote_prj',
                                    name: 'Remote',
                                    folders: [],
                                    settings: {},
                                    createdAt: 1,
                                    position: 0,
                                },
                            ],
                            states: new Map(),
                            transport: peerTransport,
                            offlineStale: !online,
                        } as never);
                    });
                };

                // The Space is on the home server: a machine reached through another account cannot run it, also while its own one is offline.
                runInAction(() => {
                    backends.directories.set('cloud', { machines: [cloudMachine], teams: [] });
                    backends.directories.set('home', { machines: [{ ...sshMachine, online: false }], teams: [] });
                });
                setPeer('enrolled:home:machine_ssh', 'home', 'machine_ssh', false);
                expect(root.spaceMachineChoices(FIXTURE_PROJECT_ID).map(c => c.daemonId)).toEqual([
                    'local',
                    'enrolled:home:machine_ssh',
                ]);

                // A loaded directory that no longer lists the enrolled device revokes the stale binding.
                runInAction(() => backends.directories.set('home', { machines: [], teams: [] }));
                expect(root.spaceMachineChoices(FIXTURE_PROJECT_ID).map(c => c.daemonId)).toEqual(['local']);
                runInAction(() =>
                    backends.directories.set('home', { machines: [{ ...sshMachine, online: false }], teams: [] })
                );

                // Cloud offline & linked vs SSH online & unlinked -> picks online SSH route.
                runInAction(() => {
                    root.enrolled.clear();
                    root.daemons.entries.delete('enrolled:home:machine_ssh');
                });
                setPeer('enrolled:cloud:machine_cloud', 'cloud', 'machine_cloud', false);
                runInAction(() => {
                    backends.directories.set('cloud', { machines: [{ ...cloudMachine, online: false }], teams: [] });
                    backends.directories.set('home', { machines: [sshMachine], teams: [] });
                });
                expect(root.spaceMachineChoices(FIXTURE_PROJECT_ID).map(c => c.daemonId)).toEqual([
                    'local',
                    'enrolled:home:machine_ssh',
                ]);

                // Cloud offline & linked vs SSH online & linked -> picks online SSH route.
                setPeer('enrolled:home:machine_ssh', 'home', 'machine_ssh', true);
                expect(root.spaceMachineChoices(FIXTURE_PROJECT_ID).map(c => c.daemonId)).toEqual([
                    'local',
                    'enrolled:home:machine_ssh',
                ]);
            }
        } finally {
            remote.stop();
            await remoteEnvironments.start(undefined).loaded;
            root.dispose();
        }
    });
});

describe('direct SSH daemon sessions', () => {
    const daemonId = `ssh:${BUILD.id}`;
    const connected = { state: 'connected' as const, serverVersion: '1', protocol: 1, distro: 'debian' };

    async function setup(options: { storage?: KeyValueStorage; backends?: Backends } = {}) {
        remoteEnvironments.apply({ environments: [BUILD], statuses: { [BUILD.id]: connected } });
        const data = createFixtureData();
        // Different devices have different project IDs, including their own Personal Space.
        const remoteData = JSON.parse(
            JSON.stringify(data)
                .replaceAll('p-car', 'remote-car')
                .replaceAll('p-clowdy', 'remote-clowdy')
                .replaceAll('p-personal', 'remote-personal')
        ) as typeof data;
        const remote = Object.assign(new FixtureTransport({ data: remoteData }), {
            isLocal: false,
            setAddress: vi.fn(),
            close: vi.fn(),
        });
        const ensure = vi.fn(async () => ({
            daemonId,
            environmentId: BUILD.id,
            url: 'http://127.0.0.1:49999',
            token: 'ssh-token',
            status: 'connected' as const,
        }));
        const root = new RootStore(new FixtureTransport(), {
            storage: options.storage ?? memoryStorage(),
            backends: options.backends,
            ensureSshDaemon: ensure,
            wrapEnrolledTransport: () => remote,
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'http://127.0.0.1:49998',
                token: 'paired-token',
                status: 'connected',
            }),
            createEnrolledTransport: () => remote,
        });
        await root.load();
        return { root, remote, ensure, remoteData };
    }

    afterEach(() => {
        remoteEnvironments.apply({ environments: [], statuses: {} });
    });

    it('opens one signed-out SSH session with its projects, active states and device identity', async () => {
        const { root, remote, ensure, remoteData } = await setup();
        try {
            const [peer, duplicate] = await Promise.all([root.openSshDaemon(BUILD.id), root.openSshDaemon(BUILD.id)]);
            await settle();
            expect(peer).toBe(duplicate);
            expect(ensure).toHaveBeenCalledTimes(1);
            expect(peer.phase).toBe('ready');
            expect(root.ownSessions).toContain(peer);
            expect(root.daemons.entryOf(daemonId)?.kind).toBe('ssh');
            expect(root.daemonLabel(daemonId)).toBe(BUILD.name);
            expect(root.daemonSystem(daemonId)).toEqual({ platform: 'linux', distro: 'debian' });
            expect(root.isRemovedDevice(daemonId)).toBe(false);
            expect(root.deviceOrderKeys({ daemonId })).toBe(daemonId);
            const projects = remoteData.projects.filter(project => !project.personal);
            expect(root.directSshProjects.map(project => project.id)).toEqual(
                expect.arrayContaining(projects.map(project => project.id))
            );
            expect(root.directSshProjects.some(project => project.personal)).toBe(false);
            expect(root.allNavigationProjects).toEqual(expect.arrayContaining(root.directSshProjects));
            expect(root.navigationProjects).toEqual(expect.arrayContaining(root.directSshProjects));
            const project = projects[0]!;
            root.selectProject(project.id, { daemonId, instant: true });
            await settle();
            expect(peer.states.has(project.id)).toBe(true);
            expect(root.spaceMachineChoices(project.id).find(choice => choice.daemonId === daemonId)).toMatchObject({
                linked: true,
                online: true,
            });
            expect(root.availableCreateMachines()).toContainEqual({ daemonId, name: BUILD.name, isLocal: false });
            expect(
                root.availableCreateMachines({ backendId: 'account' }).some(choice => choice.daemonId === daemonId)
            ).toBe(false);
            root.applyDaemonChange({ daemonId, url: 'http://127.0.0.1:50000', token: 'rotated' });
            expect(remote.setAddress).toHaveBeenCalledWith({ url: 'http://127.0.0.1:50000', token: 'rotated' });
        } finally {
            root.dispose();
        }
    });

    it('creates a Space directly on SSH even when a Cloud bridge is available but signed out', async () => {
        const backends = new Backends();
        backends.bridge = mockBackends([CLOUD_OUT]);
        backends.connections = [CLOUD_OUT];
        backends.loaded = true;
        const { root, remote } = await setup({ backends });
        const command = vi.spyOn(remote, 'command');
        try {
            const result = await root.addProject({ name: 'SSH only', folders: [] }, { daemonId, localOnly: false });
            expect(result.ok).toBe(true);
            expect(command).toHaveBeenCalledWith(expect.objectContaining({ type: 'project.add', name: 'SSH only' }));
            const request = command.mock.calls.find(([input]) => input.type === 'project.add')?.[0];
            expect(request).not.toHaveProperty('backend');
            if (result.ok)
                expect(root.directSshProjects.some(project => project.id === result.data.project.id)).toBe(true);
        } finally {
            root.dispose();
        }
    });

    it('tracks reconnect, failure, removal and pause without replacing cached Space state', async () => {
        const { root, remote, remoteData } = await setup();
        const stop = root.watchDirectSshDaemons();
        try {
            const peer = await root.openSshDaemon(BUILD.id);
            const project = remoteData.projects.find(project => !project.personal)!;
            root.selectProject(project.id, { daemonId, instant: true });
            await settle();
            const cached = peer.states.get(project.id);
            remoteEnvironments.apply({
                environments: [BUILD],
                statuses: { [BUILD.id]: { state: 'reconnecting', since: 1, reason: 'Tunnel lost' } },
            });
            expect(root.daemons.entryOf(daemonId)?.status).toBe('connecting');
            expect(peer.states.get(project.id)).toBe(cached);
            remoteEnvironments.apply({
                environments: [BUILD],
                statuses: { [BUILD.id]: { state: 'failed', failure: 'unreachable', message: 'Host is offline' } },
            });
            expect(root.daemons.entryOf(daemonId)?.status).toBe('offline');
            expect(peer.loadError).toBe('Host is offline');
            remoteEnvironments.apply({ environments: [BUILD], statuses: { [BUILD.id]: connected } });
            await root.openSshDaemon(BUILD.id);
            expect(root.enrolled.get(daemonId)).toBe(peer);
            root.applyRemoteDevicesPaused(true);
            expect(root.enrolled.has(daemonId)).toBe(false);
            expect(root.daemons.entryOf(daemonId)).toBeUndefined();
            expect(root.availableCreateMachines().some(choice => choice.daemonId === daemonId)).toBe(false);
            root.applyRemoteDevicesPaused(false);
            await root.openSshDaemon(BUILD.id);
            remoteEnvironments.apply({ environments: [], statuses: {} });
            expect(root.enrolled.has(daemonId)).toBe(false);
            expect(root.isRemovedDevice(daemonId)).toBe(true);
            expect(remote.close).toHaveBeenCalled();
        } finally {
            stop();
            root.dispose();
        }
    });

    it('hands SSH to a connected paired account and keeps Settings, drafts and hidden-device identity', async () => {
        const backends = new Backends();
        backends.loaded = true;
        backends.workerStatus = 'ready';
        const { root, remote, remoteData } = await setup({ backends });
        const stop = root.watchDirectSshDaemons();
        try {
            const peer = await root.openSshDaemon(BUILD.id);
            const projectId = remoteData.projects.find(project => !project.personal)!.id;
            root.selectProject(projectId, { daemonId, instant: true });
            await settle();
            let linked = false;
            const snapshot = remote.getRootSnapshot.bind(remote);
            vi.spyOn(remote, 'getRootSnapshot').mockImplementation(async () => ({
                ...(await snapshot()),
                spaceLinks: linked ? [{ projectId, backendId: CLOUD_IN.backendId!, spaceId: 'ssh_space' }] : [],
            }));
            root.ui.setSettingsDaemonId(daemonId);
            root.ui.forProject(projectId).openDraft([], null, null, null, daemonId);
            root.setDeviceHidden(projectId, daemonId, true);
            const paired = { ...BUILD, remoteMachineIds: { [CLOUD_IN.backendId!]: 'ssh_machine' } };
            // A remembered pair in a signed-out account must not suppress the direct route.
            runInAction(() => {
                backends.connections = [CLOUD_OUT];
            });
            remoteEnvironments.apply({ environments: [paired], statuses: { [BUILD.id]: connected } });
            expect(root.enrolled.get(daemonId)).toBe(peer);
            runInAction(() => {
                backends.connections = [CLOUD_IN];
                backends.directories.set(CLOUD_IN.id, {
                    teams: [],
                    machines: [
                        {
                            id: 'ssh_machine',
                            name: BUILD.name,
                            ownerUserId: CLOUD_IN.user!.id,
                            platform: 'linux',
                            arch: 'arm64',
                            online: true,
                            lastSeenAt: null,
                            capabilities: null,
                            workspace: { access: 'owner' },
                        },
                    ],
                });
            });
            await settle();
            const replacement = 'enrolled:cloud:ssh_machine';
            expect(root.enrolled.has(daemonId)).toBe(false);
            expect(root.daemons.entryOf(daemonId)).toBeUndefined();
            expect(root.enrolled.get(replacement)?.phase).toBe('ready');
            expect(root.ui.settingsDaemonId).toBe(replacement);
            expect(root.ui.forProject(projectId).draftDaemonId).toBe(replacement);
            expect(root.isDeviceHidden(projectId, replacement)).toBe(true);
            expect(root.deviceIdentityKey(CLOUD_IN.backendId, 'ssh_machine')).toBe(daemonId);
            expect(root.selectedProjectId).toBe(projectId);
            expect(root.pendingRemoteSelection).toBeUndefined();
            expect(root.allNavigationProjects.some(project => project.id === projectId)).toBe(true);
            backends.bridge = mockBackends([CLOUD_IN], {
                'GET /v1/spaces': ok([{ id: 'ssh_space', name: 'SSH Space', teamId: 'ssh_team' }]),
                'GET /v1/teams': ok([{ id: 'ssh_team', name: 'Personal', role: 'admin', personal: true }]),
            });
            await root.refreshSharedSpaces(true);
            expect(root.selectedProjectId).toBe(projectId);
            linked = true;
            root.applyDaemonChange({ daemonId: replacement, url: 'http://127.0.0.1:49998', token: 'paired' });
            await settle();
            const sharedId = keyOf({
                connection: CLOUD_IN,
                space: { id: 'ssh_space', name: 'SSH Space', teamId: 'ssh_team' },
            });
            expect(root.selectedProjectId).toBe(sharedId);
            expect(root.pendingRemoteSelection).toBeUndefined();
            expect(root.ui.forProject(sharedId).draftDaemonId).toBe(replacement);
            expect(root.ui.forProject(sharedId).draftId).toBe(root.ui.forProject(projectId).draftId);

            expect(
                root
                    .availableCreateMachines()
                    .filter(choice => !choice.isLocal)
                    .map(choice => choice.daemonId)
            ).toEqual([replacement]);
        } finally {
            stop();
            root.dispose();
        }
    });

    it('reopens after pause and resume while the original SSH binding is still pending', async () => {
        const { root, ensure } = await setup();
        const deferred = Promise.withResolvers<Awaited<ReturnType<typeof ensure>>>();
        ensure.mockImplementationOnce(() => deferred.promise);
        const stop = root.watchDirectSshDaemons();
        try {
            expect(ensure).toHaveBeenCalledTimes(1);
            root.applyRemoteDevicesPaused(true);
            root.applyRemoteDevicesPaused(false);
            const peer = await root.openSshDaemon(BUILD.id);
            expect(ensure).toHaveBeenCalledTimes(2);
            expect(peer.phase).toBe('ready');
            deferred.resolve({
                daemonId,
                environmentId: BUILD.id,
                url: 'http://127.0.0.1:1',
                token: 'stale',
                status: 'connected',
            });
            await settle();
            expect(root.enrolled.get(daemonId)).toBe(peer);
            expect(root.daemons.entryOf(daemonId)?.status).toBe('connected');
        } finally {
            stop();
            root.dispose();
        }
    });

    it('omits Spaces already represented locally or in the account and retains selected SSH Personal', async () => {
        const { root } = await setup();
        try {
            const peer = await root.openSshDaemon(BUILD.id);
            const personal = peer.projects.find(project => project.personal)!;
            runInAction(() => {
                root.selectedProjectId = personal.id;
            });
            expect(root.directSshProjects).toContain(personal);
            const project = peer.projects.find(project => !project.personal)!;
            runInAction(() => {
                peer.spaceLinks = [{ projectId: project.id, backendId: CLOUD_IN.backendId!, spaceId: 'paired_space' }];
                root.sharedSpaces = [
                    { connection: CLOUD_IN, space: { id: 'paired_space', name: project.name, teamId: 'personal' } },
                ];
            });
            expect(root.directSshProjects.some(candidate => candidate.id === project.id)).toBe(false);
            runInAction(() => {
                peer.projects = [...peer.projects, root.projects.find(project => !project.personal)!];
            });
            expect(root.directSshProjects.some(candidate => candidate.id === FIXTURE_PROJECT_ID)).toBe(false);
        } finally {
            root.dispose();
        }
    });

    it('shows a retryable offline error when a remembered SSH host cannot produce its first binding', async () => {
        remoteEnvironments.apply({ environments: [BUILD], statuses: {} });
        const storage = memoryStorage({
            'clowdy:selected-project': JSON.stringify({ projectId: 'remote-car', daemonId }),
        });
        const ensure = vi.fn(async () => {
            throw new Error('SSH host is unreachable');
        });
        const root = new RootStore(new FixtureTransport(), { storage, ensureSshDaemon: ensure });
        try {
            await root.load();
            await settle();
            expect(root.pendingRemoteSelection).toMatchObject({
                daemonId,
                status: 'offline',
                error: 'SSH host is unreachable',
            });
            await root.retryPendingSelection();
            expect(ensure).toHaveBeenCalledTimes(2);
            expect(root.pendingRemoteSelection?.status).toBe('offline');
        } finally {
            root.dispose();
        }
    });

    it('restores a remembered standalone SSH Space without a backend link', async () => {
        const storage = memoryStorage();
        const first = await setup({ storage });
        const peer = await first.root.openSshDaemon(BUILD.id);
        const project = peer.projects.find(project => !project.personal)!;
        first.root.selectProject(project.id, { daemonId, instant: true });
        first.root.dispose();
        const second = await setup({ storage });
        try {
            await second.root.openSshDaemon(BUILD.id);
            await settle();
            expect(second.root.selectedProjectId).toBe(project.id);
            expect(second.root.projectBindings(project.id).some(binding => binding.daemonId === daemonId)).toBe(true);
        } finally {
            second.root.dispose();
        }
    });
});
