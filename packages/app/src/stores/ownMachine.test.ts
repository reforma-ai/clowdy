import { plainTextToDoc } from '@clowdy/components/RichInput';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createUnavailableTransport } from '../daemon/config';
import { createFixtureData, FIXTURE_EMPTY_PROJECT_ID, FIXTURE_PROJECT_ID as PROJECT } from '../daemon/fixtureData';
import { FixtureTransport } from '../daemon/fixtureTransport';
import { overrideTransport } from '../daemon/testing';
import { Backends } from '../features/backends/backendsStore';
import { CLOUD_IN, machine, mockBackends, ok } from '../features/backends/testing';
import { RootStore } from './RootStore';
import { UiStore } from './UiStore';

import type { WorkerBackendState } from '@clowdy/protocol';
import type { KeyValueStorage } from './storage';
import type { ProjectView } from './UiStore';

const OWN = 'enrolled:cloud:m_mac';
const SERVER = 'enrolled:cloud:m_server';
const LINK = { projectId: PROJECT, backendId: 'backend_cloud', spaceId: 'space_site' };
const WORKER: WorkerBackendState = {
    memberships: [{ backendId: 'backend_cloud', url: CLOUD_IN.url, machineId: 'm_mac', pinnedCa: false }],
    links: [LINK],
};

const memoryStorage = (data: Record<string, string> = {}): KeyValueStorage => ({
    getItem: key => data[key] ?? null,
    setItem: (key, value) => void (data[key] = value),
});

let storage = memoryStorage();
const cleanups: (() => void)[] = [];
afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    storage = memoryStorage();
});

/** This computer and a server, both in the account; `readWorker` is what this computer's daemon says it is paired with. */
async function setup(readWorker: () => Promise<WorkerBackendState>, stored?: unknown, isOff = false) {
    const linked = (isLocal: boolean) => {
        const base = new FixtureTransport({ data: createFixtureData() });
        return Object.assign(
            overrideTransport(base, {
                getRootSnapshot: async () => ({ ...(await base.getRootSnapshot()), spaceLinks: [LINK] }),
                getBackendWorker: readWorker,
            }),
            { isLocal }
        );
    };
    const mac = linked(true);
    if (stored !== undefined) storage.setItem('clowdy:selected-project', JSON.stringify(stored));
    const opened: string[] = [];
    const backends = new Backends();
    const root = new RootStore(isOff ? createUnavailableTransport('') : mac, {
        ...(isOff && { cloudOnly: true, computer: mac }),
        backends,
        storage,
        ensureWorkspace: async ({ machineId }) => {
            opened.push(machineId);
            return {
                daemonId: `enrolled:cloud:${machineId}`,
                url: 'http://127.0.0.1:1',
                token: 't',
                status: 'connected',
            };
        },
        createEnrolledTransport: () => linked(false),
    });
    const stopLinks = root.watchLinks();
    const started = backends.start(
        mockBackends([CLOUD_IN], {
            'GET /v1/machines': () =>
                ok([
                    machine({ id: 'm_mac', name: 'Macbook Pro', workspace: { access: 'owner' } }),
                    machine({ id: 'm_server', name: 'Server', workspace: { access: 'owner' } }),
                ]),
            'GET /v1/spaces': ok([{ id: 'space_site', teamId: 'team', name: 'Website' }]),
            'GET /v1/teams': ok([]),
        }),
        isOff ? undefined : mac,
        mac
    );
    cleanups.push(() => {
        root.dispose();
        stopLinks();
        started.stop();
    });
    await started.loaded;
    await root.load();
    if (stored === undefined) root.selectProject(PROJECT);
    const devices = () => root.projectBindings(PROJECT).map(({ daemonId }) => daemonId);
    const choices = () => root.spaceMachineChoices(PROJECT).map(({ daemonId }) => daemonId);
    return { root, mac, backends, opened, devices, choices };
}

describe('this computer in the list of machines of its account', () => {
    it('is not opened as another device when the account answers before the daemon says which machine it is', async () => {
        const worker = Promise.withResolvers<WorkerBackendState>();
        const { backends, opened, devices, choices } = await setup(() => worker.promise);
        const refreshed = backends.refresh();
        await vi.waitFor(() => expect(backends.directories.get('cloud')?.machines).toHaveLength(2));
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(opened).toEqual([]);
        expect(choices()).toEqual(['local']);

        worker.resolve(WORKER);
        await refreshed;
        await vi.waitFor(() => expect(devices()).toEqual(['local', SERVER]));
        expect(opened).toEqual(['m_server']);
        expect(choices()).toEqual(['local', SERVER]);
    });

    it('is closed as another device once a daemon that could not say which machine it is says it', async () => {
        let isDown = true;
        const { root, backends, devices, choices } = await setup(async () => {
            if (isDown) throw new Error('down');
            return WORKER;
        });
        await backends.refresh();
        await vi.waitFor(() => expect(devices().sort()).toEqual([OWN, SERVER, 'local'].sort()));
        root.projectUi(PROJECT).openDraft([], null, null, null, OWN);

        isDown = false;
        await backends.refresh();
        expect(devices()).toEqual(['local', SERVER]);
        expect(choices()).toEqual(['local', SERVER]);
        expect(root.projectUi(PROJECT).draftDaemonId).toBe('local');
        expect(root.daemons.entryOf(OWN)).toBeUndefined();

        // The connection it had can still report itself.
        root.applyWorkspaceStatus({ daemonId: OWN, status: 'offline' });
        root.retryOfflineEnrolledDaemons(true);
        await expect(root.openEnrolledDaemon({ connectionId: 'cloud', machineId: 'm_mac' })).rejects.toThrow();
        expect(devices()).toEqual(['local', SERVER]);
    });

    it('leaves a Space remembered on it for the one of this computer when the daemon says late which machine it is', async () => {
        let isDown = true;
        const { root, backends, devices } = await setup(
            async () => {
                if (isDown) throw new Error('down');
                return WORKER;
            },
            { projectId: PROJECT, daemonId: OWN }
        );
        await vi.waitFor(() => expect(backends.workerStatus).toBe('failed'));
        isDown = false;
        await backends.refresh();
        root.daemons.applyWorkspaceStatus({ daemonId: OWN, status: 'offline' });
        root.retryOfflineEnrolledDaemons(true);
        await vi.waitFor(() => expect(root.pendingRemoteSelection).toBeUndefined());
        expect(root.selectedProjectId).toBe(PROJECT);
        expect(root.daemons.entryOf(OWN)).toBeUndefined();
        expect(devices()).not.toContain(OWN);
    });

    it('keeps the drafts saved on it, also in a Space that is opened later', async () => {
        const saved = new UiStore(storage).forProject(FIXTURE_EMPTY_PROJECT_ID);
        const { id } = saved.newChatDrafts.createWithDoc(null, null, plainTextToDoc('Not sent'), OWN);
        const { root, backends } = await setup(async () => WORKER);
        await backends.refresh();
        const ui = root.projectUi(FIXTURE_EMPTY_PROJECT_ID);
        expect(ui.newChatDrafts.get(id)?.daemonId).toBe('local');
        ui.show({ chatId: null, runId: null, draft: true, draftId: id, draftDaemonId: OWN } as ProjectView);
        expect([ui.draftId, ui.draftDaemonId]).toEqual([id, 'local']);
    });

    it('shows a Space remembered on it as the one of this computer', async () => {
        const { root, opened, devices } = await setup(async () => WORKER, { projectId: PROJECT, daemonId: OWN });
        await vi.waitFor(() => expect(root.pendingRemoteSelection).toBeUndefined());
        expect(root.selectedProjectId).toBe(PROJECT);
        expect(opened).not.toContain('m_mac');
        expect(devices()).not.toContain(OWN);
    });
});

describe('this computer while work on it is off', () => {
    it('is no device of the app, not even as a machine of the account', async () => {
        const { root, backends, opened } = await setup(
            async () => WORKER,
            { projectId: PROJECT, daemonId: 'local' },
            true
        );
        await backends.refresh();
        await vi.waitFor(() => expect(opened).toEqual(['m_server']));

        expect(root.machinesExceptThis(CLOUD_IN).map(({ id }) => id)).toEqual(['m_server']);
        const project = root.allNavigationProjects.find(
            ({ id }) => root.spaceForUiProject(id)?.spaceId === 'space_site'
        )!;
        await vi.waitFor(() =>
            expect(root.projectBindings(project.id).map(({ daemonId }) => daemonId)).toEqual([SERVER])
        );
        await vi.waitFor(() =>
            expect(root.spaceMachineChoices(project.id).map(({ daemonId }) => daemonId)).toEqual([SERVER])
        );
        expect(root.isWebPage).toBe(false);
    });

    it('stays hidden when its daemon does not answer at the start', async () => {
        const saved: Record<string, string> = {
            'clowdy:own-memberships': JSON.stringify(WORKER.memberships),
        };
        vi.stubGlobal('window', { localStorage: memoryStorage(saved) });
        cleanups.push(() => vi.unstubAllGlobals());
        const { root, backends, opened } = await setup(() => Promise.reject(new Error('down')), undefined, true);
        await backends.refresh();
        await vi.waitFor(() => expect(backends.workerStatus).toBe('failed'));

        expect(root.machinesExceptThis(CLOUD_IN).map(({ id }) => id)).toEqual(['m_server']);
        expect(opened).not.toContain('m_mac');
    });

    it('still follows its daemon to a new address, for what belongs to the app', async () => {
        const { root, mac } = await setup(async () => WORKER, undefined, true);
        const setAddress = vi.fn();
        Object.assign(mac, { setAddress });
        const address = { url: 'http://127.0.0.1:2', token: 'next' };
        root.applyDaemonChange(address);
        expect(setAddress).toHaveBeenCalledExactlyOnceWith(address);
        expect(root.phase).not.toBe('unreachable');
    });
});
