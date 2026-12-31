import { runInAction } from 'mobx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID as PROJECT } from '../daemon/fixtureData';
import { FixtureTransport } from '../daemon/fixtureTransport';
import { Backends } from '../features/backends/backendsStore';
import { CLOUD_IN, machine, mockBackends, ok } from '../features/backends/testing';
import { projectsInfoOf } from '../features/openWith/projectsInfoStore';
import { worktreeCache } from '../features/worktrees/worktreeCache';
import { RootStore } from './RootStore';

const SERVER = 'enrolled:cloud:m_server';
const LINK = { projectId: PROJECT, backendId: 'backend_cloud', spaceId: 'space_site' };

let root: RootStore;
let server: FixtureTransport;
let stop: () => void;

/** The Space is on this computer and on the server. */
beforeEach(async () => {
    const linked = () => {
        const transport = new FixtureTransport({ data: createFixtureData() });
        const read = transport.getRootSnapshot.bind(transport);
        transport.getRootSnapshot = async () => ({ ...(await read()), spaceLinks: [LINK] });
        return transport;
    };
    const mac = linked();
    server = Object.assign(linked(), { isLocal: false });
    const backends = new Backends();
    const started = backends.start(
        mockBackends([CLOUD_IN], {
            'GET /v1/machines': () => ok([machine({ id: 'm_server', name: 'Server', workspace: { access: 'owner' } })]),
            'GET /v1/spaces': ok([{ id: 'space_site', teamId: 'team', name: 'Website' }]),
            'GET /v1/teams': ok([]),
        }),
        mac
    );
    stop = started.stop;
    await started.loaded;
    root = new RootStore(mac, {
        backends,
        storage: undefined,
        ensureWorkspace: async () => ({ daemonId: SERVER, url: 'http://127.0.0.1:1', token: 't', status: 'connected' }),
        createEnrolledTransport: () => server,
    });
    await root.load();
    await backends.refresh();
    await root.openEnrolledDaemon({ connectionId: 'cloud', machineId: 'm_server' });
    root.selectProject(PROJECT);
    await vi.waitFor(() =>
        expect(root.projectBindings(PROJECT).map(({ state }) => state?.status)).toEqual(['ready', 'ready'])
    );
});
afterEach(() => {
    root.dispose();
    stop();
});

describe('the device the window asks for', () => {
    it('is the one of the draft or the checkout, and none for a draft without one', () => {
        const ui = root.projectUi(PROJECT);
        ui.openDraft([], null, null, null, SERVER);
        expect(root.requestedDaemonId()).toBe(SERVER);
        ui.draftDaemonId = null;
        expect(root.requestedDaemonId()).toBeUndefined();
    });

    it('is the owner of the open chat, also while that device is offline', () => {
        const chat = [...root.projectState(PROJECT)!.chats.values()][0]!;
        root.rememberChatDaemon(chat.id, SERVER);
        root.projectUi(PROJECT).openChat(chat.id);
        expect(root.requestedDaemonId(PROJECT)).toBe(SERVER);
        root.applyWorkspaceStatus({ daemonId: SERVER, status: 'offline' });
        expect(root.requestedDaemonId(PROJECT)).toBe(SERVER);
    });
});

describe('the device to work on in a Space', () => {
    it('is the kept one or none, never another', () => {
        expect(root.preferredSpaceMachine(PROJECT, SERVER)?.daemonId).toBe(SERVER);
        root.applyWorkspaceStatus({ daemonId: SERVER, status: 'offline' });
        expect(root.preferredSpaceMachine(PROJECT, SERVER)).toBeUndefined();
        expect(root.preferredSpaceMachine(PROJECT)?.daemonId).toBe('local');
    });

    it('prefers a device that has the Space loaded to one that is still loading it', () => {
        root.primarySession!.states.get(PROJECT)!.status = 'loading';
        expect(root.preferredSpaceMachine(PROJECT)?.daemonId).toBe(SERVER);
        expect(root.defaultPlaceBinding(PROJECT)?.daemonId).toBe(SERVER);
    });

    it('is for a new chat the last one used, while that device can be used', () => {
        root.rememberSpaceDevice(PROJECT, SERVER);
        // A chat that is there to show comes first, and a draft without a device stays where it was.
        expect(root.activePlaceBinding(PROJECT)?.daemonId).toBe('local');
        expect(root.defaultPlaceBinding(PROJECT)?.daemonId).toBe('local');
        runInAction(() => root.projectBindings(PROJECT).forEach(({ state }) => state!.chats.clear()));
        expect(root.activePlaceBinding(PROJECT)?.daemonId).toBe(SERVER);
        root.applyWorkspaceStatus({ daemonId: SERVER, status: 'offline' });
        expect(root.activePlaceBinding(PROJECT)?.daemonId).toBe('local');
    });

    it('is for a new chat a device with the files of the Space before one that never got them', async () => {
        const { transport, project } = root.projectBindings(PROJECT)[0]!;
        const [info] = await transport.getProjectsInfo(project.id);
        vi.spyOn(transport, 'getProjectsInfo').mockResolvedValue([
            {
                ...info!,
                folders: info!.folders.map(folder => ({ ...folder, setup: { cloneUrl: 'https://e.com/a.git' } })),
            },
        ]);
        await projectsInfoOf(transport).refreshProject(project.id);
        expect(root.newChatBinding(PROJECT)?.daemonId).toBe(SERVER);
    });
});

describe('the last chat place remembered per Space', () => {
    it('remembers device, folder, and worktree choice and degrades cleanly when device or worktree is gone', async () => {
        const serverBinding = root.projectBindings(PROJECT).find(binding => binding.daemonId === SERVER)!;
        const folderId = serverBinding.project.folders[0]!.id;

        root.rememberSpaceChatPlace(PROJECT, SERVER, null, { mode: 'new', base: 'next' });
        expect(root.lastSpaceChatPlace(PROJECT)).toMatchObject({
            daemonId: SERVER,
            folderId: null,
            workspace: { mode: 'new' },
        });

        root.rememberSpaceChatPlace(PROJECT, SERVER, folderId, { mode: 'existing', path: '/wt/missing' });
        const cache = worktreeCache(serverBinding.transport);
        const repoEntry = cache.repositories.entry(JSON.stringify([serverBinding.project.id, folderId]));
        cache.repositories.set(repoEntry, {
            status: 'ready',
            git: {
                isRepository: true,
                branch: 'main',
                defaultBranch: 'main',
                branches: [],
                worktrees: [{ path: '/project', branch: 'main', head: 'abc1234', dirty: false, main: true }],
            },
        });
        expect(root.lastSpaceChatPlace(PROJECT)).toMatchObject({
            daemonId: SERVER,
            folderId: null,
            workspace: { mode: 'new' },
        });

        // A non-git folder cannot create worktrees, so a missing remembered worktree degrades to folder checkout.
        cache.repositories.set(repoEntry, {
            status: 'ready',
            git: { isRepository: false },
        });
        expect(root.lastSpaceChatPlace(PROJECT)).toMatchObject({
            daemonId: SERVER,
            folderId: null,
            workspace: null,
        });

        root.rememberSpaceChatPlace(PROJECT, SERVER, folderId, { mode: 'existing', path: '/wt/prunable' });
        const projectsEntry = cache.projects.entry(serverBinding.project.id);
        cache.repositories.set(repoEntry, { status: 'loading' });
        cache.projects.set(projectsEntry, {
            failed: false,
            refreshing: false,
            worktreesSeq: 1,
            folders: [
                {
                    folderId,
                    name: 'project',
                    isRepository: true,
                    worktrees: [
                        {
                            path: '/wt/prunable',
                            branch: 'clowdy/prunable',
                            head: 'abc1234',
                            main: false,
                            missing: true,
                            changes: 0,
                            submodules: false,
                            managed: true,
                            chats: [],
                        },
                    ],
                },
            ],
        });
        expect(root.lastSpaceChatPlace(PROJECT)).toMatchObject({
            daemonId: SERVER,
            folderId: null,
            workspace: { mode: 'new' },
        });

        root.rememberSpaceChatPlace(PROJECT, SERVER, null, null);
        root.applyWorkspaceStatus({ daemonId: SERVER, status: 'offline' });
        expect(root.lastSpaceChatPlace(PROJECT)).toEqual({
            binding: undefined,
            daemonId: undefined,
            folderId: null,
            workspace: { mode: 'new' },
        });
    });
});
