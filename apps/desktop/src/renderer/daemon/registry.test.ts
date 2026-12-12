import { describe, expect, it, vi } from 'vitest';

import { enrolledDaemonId, LOCAL_DAEMON_ID } from '../../shared/daemons';
import { filesStoreOf } from '../features/files/useFilesStore';
import { homeFolder } from '../shared/homeFolder';
import { RootStore } from '../stores/RootStore';
import { createFixtureData } from './fixtureData';
import { FixtureTransport } from './fixtureTransport';
import { DaemonRegistry } from './registry';

import type { BackendWorkspaceBinding } from '../../shared/backends';
import type { KeyValueStorage } from '../stores/storage';

function memoryStorage(initial: Record<string, string> = {}): KeyValueStorage & { data: Record<string, string> } {
    const data = { ...initial };
    return {
        data,
        getItem: key => data[key] ?? null,
        setItem: (key, value) => void (data[key] = value),
        removeItem: key => void delete data[key],
    };
}

describe('DaemonRegistry', () => {
    it('routes local IDs to primary and fails closed for unknown or revoked enrolled IDs', async () => {
        const local = new FixtureTransport();
        const remote = new FixtureTransport();
        const ensureWorkspace = vi.fn(
            async (): Promise<BackendWorkspaceBinding> => ({
                daemonId: enrolledDaemonId('conn_1', 'mach_1'),
                url: 'http://127.0.0.1:4444',
                token: 'loopback-secret',
                status: 'connected',
            })
        );
        const registry = new DaemonRegistry(local, {
            ensureWorkspace,
            createEnrolledTransport: () => Object.assign(remote, { isLocal: false }),
        });

        expect(registry.transportOf(LOCAL_DAEMON_ID)).toBe(local);
        expect(registry.transportOf('enrolled:conn_missing:mach_missing')).not.toBe(local);
        await expect(registry.transportOf('enrolled:conn_missing:mach_missing').getRootSnapshot()).rejects.toThrow(
            'unavailable'
        );

        const [first, second] = await Promise.all([
            registry.openEnrolled({ connectionId: 'conn_1', machineId: 'mach_1', backendId: 'bk_1' }),
            registry.openEnrolled({ connectionId: 'conn_1', machineId: 'mach_1', backendId: 'bk_1' }),
        ]);
        expect(first).toBe(second);
        expect(ensureWorkspace).toHaveBeenCalledTimes(1);
        expect(registry.transportOf('enrolled:conn_1:mach_1')).toBe(remote);
        expect(registry.transportOf('enrolled:conn_1:mach_1').isLocal).toBe(false);

        registry.applyWorkspaceStatus({ daemonId: 'enrolled:conn_1:mach_1', status: 'revoked' });
        await expect(registry.transportOf('enrolled:conn_1:mach_1').getRootSnapshot()).rejects.toThrow(
            'Workspace access was revoked'
        );

        registry.applyWorkspaceStatus({ daemonId: 'enrolled:conn_1:mach_1', status: 'connected' });
        expect(registry.transportOf('enrolled:conn_1:mach_1')).toBe(remote);
    });
});

describe('Multi-daemon RootStore routing & fail-closed persistence', () => {
    it('isolates projects, streams, files, and home folders across local and enrolled daemons', async () => {
        const localData = createFixtureData();
        const remoteData = createFixtureData();
        remoteData.projects = [
            {
                id: 'prj_remote_space',
                name: 'Car Rental (Remote)',
                folders: [{ id: 'fld_rem', path: '/srv/team/car-rental' }],
                taskPrefix: 'CR',
                settings: {},
                createdAt: 1,
                position: 0,
            },
        ];
        remoteData.chats = [
            {
                id: 'cht_remote_1',
                projectId: 'prj_remote_space',
                title: 'Remote work',
                mode: 'default',
                orchestratorRunId: 'run_remote_1',
                folderId: 'fld_rem',
                createdAt: 10,
                updatedAt: 10,
            },
        ];
        remoteData.runs = [];
        remoteData.items = {};

        const localTransport = new FixtureTransport({ data: localData });
        const remoteTransport = Object.assign(new FixtureTransport({ data: remoteData }), {
            isLocal: false as const,
            async getRootSnapshot() {
                const snap = await FixtureTransport.prototype.getRootSnapshot.call(this);
                return {
                    ...snap,
                    home: '/home/bob-remote',
                    spaceLinks: [{ projectId: 'prj_remote_space', backendId: 'bk_team', spaceId: 'spc_1' }],
                };
            },
        });
        const storage = memoryStorage();
        const root = new RootStore(localTransport, {
            storage,
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: enrolledDaemonId(connectionId, machineId),
                url: 'http://127.0.0.1:4555',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: () => remoteTransport,
        });

        await root.load();
        const peer = await root.openEnrolledDaemon({
            connectionId: 'conn_team',
            machineId: 'mach_studio',
            backendId: 'bk_team',
        });
        expect(peer.phase).toBe('ready');
        expect(homeFolder.forTransport(localTransport)).toBeDefined();
        expect(homeFolder.forTransport(remoteTransport)).toBe('/home/bob-remote');

        root.selectProject('prj_remote_space', { instant: true, daemonId: peer.daemonId });
        expect(storage.data['clowdy:selected-project']).toBe(
            JSON.stringify({ projectId: 'prj_remote_space', daemonId: peer.daemonId })
        );
        expect(root.transportFor({ projectId: 'prj_remote_space' })).toBe(remoteTransport);
        expect(root.streamsFor({ projectId: 'prj_remote_space' })).toBe(peer.streams);
        expect(root.streamsFor({ projectId: localData.projects[0]!.id })).toBe(root.streams);
        expect(filesStoreOf(root, remoteTransport)).not.toBe(filesStoreOf(root, localTransport));
        root.dispose();
    });

    it('holds remembered remote selection fail-closed when daemon is offline or unreachable on startup', async () => {
        const daemonId = enrolledDaemonId('conn_1', 'mach_offline');
        const storage = memoryStorage({
            'clowdy:selected-project': JSON.stringify({ projectId: 'prj_remote_99', daemonId }),
        });
        const localTransport = new FixtureTransport();
        const root = new RootStore(localTransport, { storage });

        await root.load();

        expect(root.selectedProjectId).toBe('prj_remote_99');
        expect(root.pendingRemoteSelection).toMatchObject({ projectId: 'prj_remote_99', daemonId });
        expect(root.transportFor()).not.toBe(localTransport);
        expect(root.transportFor().isLocal).toBe(false);

        root.clearPendingSelection();
        expect(root.pendingRemoteSelection).toBeUndefined();
        expect(root.selectedProjectId).not.toBe('prj_remote_99');
        root.dispose();
    });

    it('routes run.* commands by runId to enrolled daemons and replaces stale transports on reconnect', async () => {
        const local = new FixtureTransport();
        const localCmd = vi.spyOn(local, 'command');
        const remoteData = createFixtureData();
        remoteData.projects = [
            {
                id: 'prj_rem',
                name: 'Remote Project',
                folders: [{ id: 'fld_rem', path: '/srv/rem' }],
                taskPrefix: 'REM',
                settings: {},
                createdAt: 1,
                position: 0,
            },
        ];
        remoteData.chats = [
            {
                id: 'cht_rem',
                projectId: 'prj_rem',
                title: 'Remote Chat',
                mode: 'default',
                orchestratorRunId: 'run_rem',
                folderId: 'fld_rem',
                createdAt: 10,
                updatedAt: 10,
            },
        ];
        remoteData.runs = [
            {
                id: 'run_rem',
                chatId: 'cht_rem',
                projectId: 'prj_rem',
                rootRunId: 'run_rem',
                role: 'orchestrator',
                name: 'Orchestrator',
                summary: 'Working',
                status: 'running',
                engine: 'claude',
                createdAt: 10,
            },
        ];
        let attempt = 0;
        const remote = Object.assign(new FixtureTransport({ data: remoteData }), { isLocal: false as const });
        const remoteCmd = vi.spyOn(remote, 'command');
        const root = new RootStore(local, {
            ensureWorkspace: async ({ connectionId, machineId }) => {
                attempt++;
                return {
                    daemonId: enrolledDaemonId(connectionId, machineId),
                    url: `http://127.0.0.1:${4600 + attempt}`,
                    token: `tok-${attempt}`,
                    status: attempt === 1 ? 'offline' : 'connected',
                };
            },
            createEnrolledTransport: binding =>
                binding.status === 'offline'
                    ? Object.assign(new FixtureTransport(), { isLocal: false as const })
                    : remote,
        });

        await root.load();
        // First connect is offline; applyWorkspaceStatus -> 'connecting' then retry must re-call ensureWorkspace and bind remote.
        await root.openEnrolledDaemon({ connectionId: 'conn_1', machineId: 'mach_retry' });
        root.daemons.applyWorkspaceStatus({ daemonId: 'enrolled:conn_1:mach_retry', status: 'connecting' });
        const peer = await root.openEnrolledDaemon({ connectionId: 'conn_1', machineId: 'mach_retry' });
        expect(peer.phase).toBe('ready');
        expect(peer.transport).toBe(remote);
        await root.prepareProject('prj_rem')?.load();

        await root.command({ type: 'run.cancel', runId: 'run_rem' });
        expect(remoteCmd).toHaveBeenCalledWith(expect.objectContaining({ type: 'run.cancel', runId: 'run_rem' }));
        expect(localCmd).not.toHaveBeenCalled();

        root.daemons.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline' });
        await expect(root.daemons.transportOf(peer.daemonId).getRootSnapshot()).rejects.toThrow('offline');
        root.daemons.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'revoked' });
        await expect(root.daemons.transportOf(peer.daemonId).getRootSnapshot()).rejects.toThrow('revoked');
        root.dispose();
    });
});
