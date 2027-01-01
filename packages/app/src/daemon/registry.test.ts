import { runInAction } from 'mobx';
import { describe, expect, it, vi } from 'vitest';

import { enrolledDaemonId, LOCAL_DAEMON_ID, sshDaemonId } from '../bridge/daemons';
import { keyOf } from '../features/backends/sharedSpaceDirectory';
import { filesStoreOf } from '../features/files/useFilesStore';
import { homeFolder } from '../shared/homeFolder';
import { RootStore, UNRESOLVED_DAEMON_ID } from '../stores/RootStore';
import { createFixtureData } from './fixtureData';
import { FixtureTransport } from './fixtureTransport';
import { DaemonRegistry, enrolledTransport } from './registry';

import type { BackendWorkspaceBinding } from '../bridge/backends';
import type { RemoteDaemonBinding } from '../bridge/remote';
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
    it('records a cold SSH failure and replaces its unavailable placeholder on retry', async () => {
        const daemonId = sshDaemonId('env_cold');
        const remote = Object.assign(new FixtureTransport(), { isLocal: false });
        const ensureSshDaemon = vi.fn(
            async (): Promise<RemoteDaemonBinding> => ({
                daemonId,
                environmentId: 'env_cold',
                url: 'http://127.0.0.1:4444',
                token: 'token',
                status: 'connected',
            })
        );
        ensureSshDaemon.mockRejectedValueOnce(new Error('Host is offline'));
        const createSshTransport = vi.fn(() => remote);
        const registry = new DaemonRegistry(new FixtureTransport(), { ensureSshDaemon, createSshTransport });
        try {
            await expect(registry.openSsh('env_cold')).rejects.toThrow('Host is offline');
            registry.applyWorkspaceStatus({ daemonId, status: 'offline', error: 'Host is offline' });
            const placeholder = registry.entryOf(daemonId)!;
            expect(placeholder).toMatchObject({
                daemonId,
                kind: 'ssh',
                environmentId: 'env_cold',
                status: 'offline',
                error: 'Host is offline',
            });
            await expect(registry.transportOf(daemonId).getRootSnapshot()).rejects.toThrow('Host is offline');
            const reopened = await registry.openSsh('env_cold');
            expect(reopened.transport).toBe(remote);
            expect(reopened.transport).not.toBe(placeholder.transport);
            expect(reopened.status).toBe('connected');
            expect(reopened.error).toBeUndefined();
            expect(createSshTransport).toHaveBeenCalledTimes(1);
            expect(registry.transportOf(daemonId)).toBe(remote);
        } finally {
            registry.dispose();
        }
    });

    it('deduplicates direct SSH opens and preserves the transport across reconnects and address changes', async () => {
        let port = 4444;
        const ensureSshDaemon = vi.fn(
            async (environmentId: string): Promise<RemoteDaemonBinding> => ({
                daemonId: sshDaemonId(environmentId),
                environmentId,
                url: `http://127.0.0.1:${port}`,
                token: `token-${port}`,
                status: 'connected',
            })
        );
        const setAddress = vi.fn();
        const close = vi.fn();
        const remote = Object.assign(new FixtureTransport(), { isLocal: false, setAddress, close });
        const createSshTransport = vi.fn(() => remote);
        const local = new FixtureTransport();
        const registry = new DaemonRegistry(local, { ensureSshDaemon, createSshTransport });
        try {
            const [first, duplicate] = await Promise.all([registry.openSsh('env_1'), registry.openSsh('env_1')]);
            expect(first).toBe(duplicate);
            expect(first).toMatchObject({ daemonId: 'ssh:env_1', environmentId: 'env_1', kind: 'ssh' });
            expect(ensureSshDaemon).toHaveBeenCalledTimes(1);
            expect(registry.transportOf(first.daemonId)).toBe(remote);
            expect(await registry.openSsh('env_1')).toBe(first);
            registry.applyWorkspaceStatus({ daemonId: first.daemonId, status: 'offline' });
            expect(registry.transportOf(first.daemonId)).not.toBe(remote);
            port = 5555;
            const reopened = await registry.openSsh('env_1');
            expect(reopened.transport).toBe(remote);
            expect(createSshTransport).toHaveBeenCalledTimes(1);
            expect(setAddress).toHaveBeenLastCalledWith({ url: 'http://127.0.0.1:5555', token: 'token-5555' });
            registry.applyDaemonChange({ daemonId: first.daemonId, url: 'http://127.0.0.1:6666', token: 'new' });
            expect(setAddress).toHaveBeenLastCalledWith({ url: 'http://127.0.0.1:6666', token: 'new' });
            expect(registry.transportOf(LOCAL_DAEMON_ID)).toBe(local);
            registry.dropSsh('env_1');
            expect(close).toHaveBeenCalledTimes(1);
            expect(registry.entryOf(first.daemonId)).toBeUndefined();
            await expect(registry.transportOf(first.daemonId).getRootSnapshot()).rejects.toThrow('unavailable');
            expect((await registry.openSsh('env_1')).status).toBe('connected');
            expect(createSshTransport).toHaveBeenCalledTimes(2);
        } finally {
            registry.dispose();
        }
    });

    it.each(['drop', 'pause', 'dispose'] as const)('invalidates a pending SSH open on %s', async action => {
        let settle!: (binding: RemoteDaemonBinding) => void;
        const createSshTransport = vi.fn(() => new FixtureTransport());
        const registry = new DaemonRegistry(new FixtureTransport(), {
            ensureSshDaemon: () =>
                new Promise(resolve => {
                    settle = resolve;
                }),
            createSshTransport,
        });
        const opening = registry.openSsh('env_pending');
        const rejected = expect(opening).rejects.toThrow(action === 'dispose' ? 'disposed' : 'changed');
        if (action === 'drop') registry.dropSsh('env_pending');
        else if (action === 'pause') registry.setEnrolledPaused(true);
        else registry.dispose();
        settle({
            daemonId: 'ssh:env_pending',
            environmentId: 'env_pending',
            url: 'http://127.0.0.1:4444',
            token: 'token',
            status: 'connected',
        });
        await rejected;
        expect(createSshTransport).not.toHaveBeenCalled();
        expect(registry.entries.has('ssh:env_pending')).toBe(false);
        registry.dispose();
    });

    it('pauses all remote devices and allows SSH again when resumed', async () => {
        const close = vi.fn();
        const local = new FixtureTransport();
        const registry = new DaemonRegistry(local, {
            ensureSshDaemon: async environmentId => ({
                daemonId: sshDaemonId(environmentId),
                environmentId,
                url: 'http://127.0.0.1:4444',
                token: 'token',
                status: 'connected',
            }),
            createSshTransport: () => Object.assign(new FixtureTransport(), { close }),
        });
        try {
            await registry.openSsh('env_1');
            registry.setEnrolledPaused(true);
            expect(close).toHaveBeenCalledTimes(1);
            expect([...registry.entries.keys()]).toEqual([LOCAL_DAEMON_ID]);
            await expect(registry.openSsh('env_1')).rejects.toThrow('paused');
            registry.setEnrolledPaused(false);
            expect((await registry.openSsh('env_1')).status).toBe('connected');
        } finally {
            registry.dispose();
        }
    });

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

    it.each([undefined, true] as const)(
        'preserves device transport identity on reopen with turn pinning %s',
        async workspaceTurnPinning => {
            const setAddress = vi.fn();
            let port = 4445;
            const registry = new DaemonRegistry(new FixtureTransport(), {
                ensureWorkspace: async () => ({
                    daemonId: 'enrolled:conn_1:mach_1',
                    url: `http://127.0.0.1:${port}`,
                    token: 'rotated',
                    status: 'connected',
                    workspaceTurnPinning,
                }),
                createEnrolledTransport: () => Object.assign(new FixtureTransport(), { setAddress }),
            });
            try {
                const first = await registry.openEnrolled({ connectionId: 'conn_1', machineId: 'mach_1' });
                registry.applyWorkspaceStatus({ daemonId: first.daemonId, status: 'offline' });
                port = 5556;
                const reopened = await registry.openEnrolled({ connectionId: 'conn_1', machineId: 'mach_1' });
                expect(reopened.transport).toBe(first.transport);
                expect(setAddress).toHaveBeenCalledWith({
                    url: 'http://127.0.0.1:5556',
                    token: 'rotated',
                    ...(workspaceTurnPinning && { workspaceTurnPinning }),
                });
            } finally {
                registry.dispose();
            }
        }
    );

    it('forwards applyDaemonChange and applyEnrolledToken to wrapped transports without instanceof HttpTransport', async () => {
        const primarySetAddress = vi.fn();
        const enrolledSetToken = vi.fn();
        const primary = Object.assign(new FixtureTransport(), { setAddress: primarySetAddress });
        const wrappedRemote = Object.assign(new FixtureTransport(), { isLocal: false, setToken: enrolledSetToken });
        const registry = new DaemonRegistry(primary, {
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: enrolledDaemonId(connectionId, machineId),
                url: 'http://127.0.0.1:4445',
                token: 'tok-1',
                status: 'connected',
            }),
            createEnrolledTransport: () => wrappedRemote,
        });

        await registry.openEnrolled({ connectionId: 'conn_1', machineId: 'mach_wrap' });
        registry.applyDaemonChange({ url: 'http://127.0.0.1:4999', token: 'tok-new' });
        expect(primarySetAddress).toHaveBeenCalledWith({ url: 'http://127.0.0.1:4999', token: 'tok-new' });

        registry.applyEnrolledToken('conn_1', 'tok-rotated');
        expect(enrolledSetToken).toHaveBeenCalledWith('tok-rotated');
    });
});

describe('Multi-daemon RootStore routing & fail-closed persistence', () => {
    it('never exposes or refreshes this computer projects for an unknown device transport', async () => {
        const local = new FixtureTransport();
        const root = new RootStore(local, { storage: memoryStorage() });
        try {
            await root.load();
            const transport = root.daemons.transportOf('enrolled:unknown:device');
            expect(root.projectsFor(transport)).toEqual([]);
            const read = vi.spyOn(local, 'getAgents');
            await root.refreshAgentsFor(transport);
            expect(read).not.toHaveBeenCalled();
        } finally {
            root.dispose();
        }
    });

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

    it('gates peer states, streams, and models on offline/revoked status and resets phase on resync recovery', async () => {
        const local = new FixtureTransport();
        const remoteData = createFixtureData();
        remoteData.projects = [
            {
                id: 'prj_gated',
                name: 'Gated Remote',
                folders: [{ id: 'fld_g', path: '/srv/gated' }],
                taskPrefix: 'GAT',
                settings: {},
                createdAt: 1,
                position: 0,
            },
        ];
        remoteData.chats = [];
        remoteData.runs = [];
        const remote = Object.assign(new FixtureTransport({ data: remoteData }), { isLocal: false as const });
        const root = new RootStore(local, {
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: enrolledDaemonId(connectionId, machineId),
                url: 'http://127.0.0.1:4701',
                token: 'tok-gated',
                status: 'connected',
            }),
            createEnrolledTransport: () => remote,
        });

        await root.load();
        const peer = await root.openEnrolledDaemon({ connectionId: 'conn_g', machineId: 'mach_g' });
        const state = root.prepareProject('prj_gated')!;
        await state.load();
        expect(peer.phase).toBe('ready');

        // Going offline must fail closed on peer.states / peer.streams / peer.models too (not bypass via raw peer.transport).
        root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline', error: 'Peer offline' });
        expect(peer.phase).toBe('unreachable');
        expect(peer.loadError).toBe('Peer offline');
        await expect(state.transport.getRootSnapshot()).rejects.toThrow('Peer offline');
        const offlineStream = peer.streams.of('run_offline_check');
        await offlineStream.load();
        expect(offlineStream.error).toContain('Peer offline');
        const offlineModels = peer.models.of('claude');
        await offlineModels.load();
        expect(offlineModels.error).toContain('Peer offline');

        // Coming back connected triggers #resyncPeer which must reset peer.phase = 'ready' and clear loadError.
        root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'connected' });
        await vi.waitFor(() => {
            expect(peer.phase).toBe('ready');
            expect(peer.loadError).toBe('');
        });

        // Revoked must also fail closed on peer.states / peer.streams / peer.models.
        root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'revoked' });
        await expect(state.transport.getRootSnapshot()).rejects.toThrow('revoked');
        root.dispose();
    });

    it('records chat and workspace daemon ownership synchronously on command success and cleans up on project.deleted', async () => {
        const local = new FixtureTransport();
        const localCmd = vi.spyOn(local, 'command');
        const remoteData = createFixtureData();
        remoteData.projects = [
            {
                id: 'prj_sync_rem',
                name: 'Remote Sync',
                folders: [{ id: 'fld_sr', path: '/srv/sync' }],
                taskPrefix: 'SR',
                settings: {},
                createdAt: 1,
                position: 0,
            },
        ];
        remoteData.chats = [];
        remoteData.runs = [];
        let emitPeerEvent: ((event: import('@clowdy/protocol').ClowdyEvent) => void) | undefined;
        const remote = Object.assign(new FixtureTransport({ data: remoteData }), {
            isLocal: false as const,
            subscribe: vi.fn((_cursor, onEvent) => {
                emitPeerEvent = onEvent;
                return () => undefined;
            }),
        });
        const remoteCmd = vi.spyOn(remote, 'command').mockImplementation(async input => {
            if (input.type === 'chat.create') {
                return {
                    ok: true,
                    requestId: 'req-create',
                    data: {
                        chat: {
                            id: 'cht_brand_new_remote',
                            projectId: 'prj_sync_rem',
                            folderId: 'fld_sr',
                            title: 'New remote chat',
                            mode: 'default',
                            createdAt: 1,
                            updatedAt: 1,
                        },
                    },
                };
            }
            if (input.type === 'workspace.open') {
                return {
                    ok: true,
                    requestId: 'req-ws',
                    data: {
                        workspace: {
                            id: 'ws_remote_open_1',
                            folderId: 'fld_sr',
                            path: '/srv/sync-wt',
                            branch: 'feat/x',
                            ready: true,
                        },
                    },
                };
            }
            return { ok: true, requestId: 'req-ok', data: { runId: 'run_1' } };
        });

        const root = new RootStore(local, {
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: enrolledDaemonId(connectionId, machineId),
                url: 'http://127.0.0.1:4702',
                token: 'tok-sync',
                status: 'connected',
            }),
            createEnrolledTransport: () => remote,
        });

        await root.load();
        const peer = await root.openEnrolledDaemon({ connectionId: 'conn_s', machineId: 'mach_s' });
        await root.prepareProject('prj_sync_rem')?.load();

        // chat.create followed IMMEDIATELY by chat.send (no projectId, before SSE chat.upserted arrives) must route to remote!
        const created = await root.command({ type: 'chat.create', projectId: 'prj_sync_rem', mode: 'default' });
        expect(created.ok).toBe(true);
        await root.command({ type: 'chat.send', chatId: 'cht_brand_new_remote', text: 'hello remote' });
        expect(remoteCmd).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'chat.send', chatId: 'cht_brand_new_remote' })
        );
        expect(localCmd).not.toHaveBeenCalled();

        // workspace.open must record #workspaceDaemons synchronously so workspace commands route to remote.
        await root.command({
            type: 'workspace.open',
            projectId: 'prj_sync_rem',
            folderId: 'fld_sr',
            path: '/srv/sync-wt',
        });
        expect(root.resolveDaemonId({ workspaceId: 'ws_remote_open_1' })).toBe(peer.daemonId);

        // project.deleted must clean up #projectDaemons, #chatDaemons, #workspaceDaemons, and #runDaemons.
        const state = peer.states.get('prj_sync_rem')!;
        state.chats.set('cht_brand_new_remote', {
            id: 'cht_brand_new_remote',
            projectId: 'prj_sync_rem',
            folderId: 'fld_sr',
            title: 'New remote chat',
            mode: 'default',
            workspace: {
                id: 'ws_remote_open_1',
                folderId: 'fld_sr',
                path: '/srv/sync-wt',
                branch: 'feat/x',
                managed: true,
                ready: true,
            },
            createdAt: 1,
            updatedAt: 1,
        });
        emitPeerEvent?.({
            cursor: 99,
            projectId: 'prj_sync_rem',
            at: Date.now(),
            data: { type: 'project.deleted' },
        });
        expect(root.resolveDaemonId({ projectId: 'prj_sync_rem' })).toBe(UNRESOLVED_DAEMON_ID);
        expect(root.resolveDaemonId({ chatId: 'cht_brand_new_remote' })).toBe(UNRESOLVED_DAEMON_ID);
        expect(root.resolveDaemonId({ workspaceId: 'ws_remote_open_1' })).toBe(UNRESOLVED_DAEMON_ID);
        await expect(
            root.transportFor({ projectId: 'prj_sync_rem' }).command({ type: 'chat.rename', chatId: 'x', title: 'y' })
        ).rejects.toThrow('This device is unavailable');
        expect(localCmd).not.toHaveBeenCalled();

        // homeFolder.forTransport never falls back to local home for an unknown remote transport.
        homeFolder.set('/Users/local-alice');
        expect(homeFolder.forTransport({ isLocal: false })).toBeUndefined();

        root.dispose();
    });

    it('retryEnrolledDaemon opens a peer even from a cold offline start with no prior enrolled session', async () => {
        const local = new FixtureTransport();
        const remote = Object.assign(new FixtureTransport(), { isLocal: false as const });
        let online = false;
        const root = new RootStore(local, {
            ensureWorkspace: async ({ connectionId, machineId }) => {
                if (!online) throw new Error('Machine is offline');
                return {
                    daemonId: enrolledDaemonId(connectionId, machineId),
                    url: 'http://127.0.0.1:4709',
                    token: 'tok-cold',
                    status: 'connected',
                };
            },
            createEnrolledTransport: () => remote,
        });

        await root.load();
        const daemonId = enrolledDaemonId('conn_cold', 'mach_cold');
        root.daemons.applyWorkspaceStatus({ daemonId, status: 'offline', error: 'Offline at boot' });
        expect(root.enrolled.has(daemonId)).toBe(false);

        // Retry while still offline keeps offline status with error.
        await root.retryEnrolledDaemon(daemonId);
        expect(root.daemons.entryOf(daemonId)?.status).toBe('offline');

        // Once online, retry opens and connects the session without any prior root.enrolled entry.
        online = true;
        await root.retryEnrolledDaemon(daemonId);
        expect(root.enrolled.get(daemonId)?.phase).toBe('ready');
        expect(root.daemons.entryOf(daemonId)?.status).toBe('connected');
        root.dispose();
    });

    it('keeps peer phase unreachable when resync ProjectState.load fails or peer goes offline mid-resync, and does not spin retries offline', async () => {
        const local = new FixtureTransport();
        const remoteData = createFixtureData();
        remoteData.projects = [
            {
                id: 'prj_resync',
                name: 'Resync Remote',
                folders: [{ id: 'fld_r', path: '/srv/resync' }],
                taskPrefix: 'RS',
                settings: {},
                createdAt: 1,
                position: 0,
            },
        ];
        remoteData.chats = [];
        remoteData.runs = [];
        let failProjectSnapshot = false;
        let snapshotCalls = 0;
        const remote = Object.assign(new FixtureTransport({ data: remoteData }), {
            isLocal: false as const,
            async getRootSnapshot() {
                snapshotCalls++;
                return FixtureTransport.prototype.getRootSnapshot.call(this);
            },
            async getProjectSnapshot(projectId: string) {
                if (failProjectSnapshot) throw new Error('snapshot failed');
                return FixtureTransport.prototype.getProjectSnapshot.call(this, projectId);
            },
            // The outage outlived what the feed keeps, so the device asks for a full reload.
            subscribe(...args: Parameters<FixtureTransport['subscribe']>) {
                if (!failProjectSnapshot) return FixtureTransport.prototype.subscribe.apply(this, args);
                queueMicrotask(() => args[2]('resync'));
                return () => undefined;
            },
        });
        const root = new RootStore(local, {
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: enrolledDaemonId(connectionId, machineId),
                url: 'http://127.0.0.1:4710',
                token: 'tok-resync',
                status: 'connected',
            }),
            createEnrolledTransport: () => remote,
        });

        await root.load();
        const peer = await root.openEnrolledDaemon({ connectionId: 'conn_r', machineId: 'mach_r' });
        const state = root.prepareProject('prj_resync')!;
        await state.load();
        expect(peer.phase).toBe('ready');

        // Go offline then reconnect while ProjectState.load() fails: peer must NOT become 'ready'.
        root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline', error: 'Offline' });
        expect(peer.phase).toBe('unreachable');
        failProjectSnapshot = true;
        root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'connected' });
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(peer.phase).toBe('unreachable');
        expect(snapshotCalls).toBe(2);

        // Going offline cancels retries and stops spinning snapshot calls.
        root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline', error: 'Down again' });
        const callsAfterOffline = snapshotCalls;
        expect(peer.phase).toBe('unreachable');
        await new Promise(resolve => setTimeout(resolve, 40));
        expect(snapshotCalls).toBe(callsAfterOffline);
        root.dispose();
    });

    it('guards concurrent #resyncPeer calls so a slower earlier resync cannot overwrite a newer resync', async () => {
        const local = new FixtureTransport();
        const remoteData = createFixtureData();
        remoteData.projects = [
            {
                id: 'prj_gen',
                name: 'Initial',
                folders: [{ id: 'fld_g', path: '/srv/g' }],
                taskPrefix: 'GN',
                settings: {},
                createdAt: 1,
                position: 0,
            },
        ];
        remoteData.chats = [];
        remoteData.runs = [];
        let call = 0;
        let resolveFirst!: (snap: Awaited<ReturnType<FixtureTransport['getRootSnapshot']>>) => void;
        const base = new FixtureTransport({ data: remoteData });
        const remote = Object.assign(base, {
            isLocal: false as const,
            async getRootSnapshot() {
                call++;
                if (call === 2) {
                    return new Promise<Awaited<ReturnType<FixtureTransport['getRootSnapshot']>>>(resolve => {
                        resolveFirst = resolve;
                    });
                }
                const snap = await FixtureTransport.prototype.getRootSnapshot.call(this);
                if (call === 3) {
                    return {
                        ...snap,
                        cursor: 42,
                        projects: [{ ...snap.projects[0]!, name: 'Newer' }],
                    };
                }
                return snap;
            },
        });
        const root = new RootStore(local, {
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: enrolledDaemonId(connectionId, machineId),
                url: 'http://127.0.0.1:4711',
                token: 'tok-gen',
                status: 'connected',
            }),
            createEnrolledTransport: () => remote,
        });

        await root.load();
        const peer = await root.openEnrolledDaemon({ connectionId: 'conn_gen', machineId: 'mach_gen' });
        // Trigger first (slow) resync, then immediately trigger second (fast) resync.
        root.applyDaemonChange({ daemonId: peer.daemonId, url: 'http://127.0.0.1:4712', token: 'tok-2' });
        root.applyDaemonChange({ daemonId: peer.daemonId, url: 'http://127.0.0.1:4713', token: 'tok-3' });
        await vi.waitFor(() => expect(peer.cursor).toBe(42));
        expect(peer.projects[0]?.name).toBe('Newer');

        // Resolving the stale first resync must NOT overwrite the newer snapshot/cursor.
        resolveFirst({
            ...(await FixtureTransport.prototype.getRootSnapshot.call(base)),
            cursor: 5,
            projects: [{ ...remoteData.projects[0]!, name: 'Stale' }],
        });
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(peer.cursor).toBe(42);
        expect(peer.projects[0]?.name).toBe('Newer');
        root.dispose();
    });

    it('retryEnrolledDaemon keeps connecting status during in-flight proxy reconnect and ensures pending Space on connect', async () => {
        const local = new FixtureTransport();
        const remoteData = createFixtureData();
        remoteData.projects = [
            {
                id: 'prj_ensured',
                name: 'Ensured Space',
                folders: [{ id: 'fld_e', path: '/srv/ensured' }],
                taskPrefix: 'EN',
                settings: {},
                createdAt: 1,
                position: 0,
            },
        ];
        remoteData.chats = [];
        remoteData.runs = [];
        let provisioned = false;
        const remote = Object.assign(new FixtureTransport({ data: remoteData }), {
            isLocal: false as const,
            async getRootSnapshot() {
                const snap = await FixtureTransport.prototype.getRootSnapshot.call(this);
                return {
                    ...snap,
                    projects: provisioned ? snap.projects : [],
                    spaceLinks: provisioned ? [{ projectId: 'prj_ensured', backendId: 'bk_1', spaceId: 'spc_1' }] : [],
                };
            },
        });
        const request = vi.fn(async (_connectionId: string, _method: string, path: string) => {
            if (path.endsWith('/ensure')) {
                provisioned = true;
                return { projectId: 'prj_ensured' };
            }
            return {};
        });
        const mockBackends = {
            linkOf: () => undefined,
            connectionOf: () => ({ id: 'conn_1', backendId: 'bk_1', status: 'connected' }),
            connectionOfBackend: () => ({ id: 'conn_1', backendId: 'bk_1', status: 'connected' }),
            connected: [],
            worker: { memberships: [], links: [] },
            directories: new Map(),
            request,
        } as unknown as import('../features/backends/backendsStore').Backends;

        vi.stubGlobal('document', {
            visibilityState: 'visible',
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
        });
        try {
            const daemonId = enrolledDaemonId('conn_1', 'mach_async');
            const root = new RootStore(local, {
                backends: mockBackends,
                ensureWorkspace: async () => ({
                    daemonId,
                    url: 'http://127.0.0.1:4714',
                    token: 'tok-async',
                    status: 'connecting',
                }),
                createEnrolledTransport: () => remote,
            });
            await root.load();
            const sharedChoice = {
                connection: {
                    id: 'conn_1',
                    backendId: 'bk_1',
                    name: 'Team',
                    url: 'https://b',
                    status: 'connected',
                    user: { id: 'u1', name: 'Max' },
                },
                space: { id: 'spc_1', name: 'Site', role: 'member' },
            } as unknown as (typeof root.sharedSpaces)[number];
            runInAction(() => {
                root.sharedSpaces = [sharedChoice];
            });
            const uiProjectId = keyOf(sharedChoice);

            await root.retryEnrolledDaemon(daemonId, uiProjectId);
            // Must remain 'connecting' (NOT overwritten back to 'offline').
            expect(root.daemons.entryOf(daemonId)?.status).toBe('connecting');
            expect(root.enrolled.get(daemonId)?.phase).toBe('loading');

            // When the proxy later finishes reconnecting, #resyncPeer runs and ensures the pending backendOnly Space.
            root.applyWorkspaceStatus({ daemonId, status: 'connected' });
            await vi.waitFor(() => {
                expect(request).toHaveBeenCalledWith(
                    'conn_1',
                    'POST',
                    '/v1/machines/mach_async/spaces/spc_1/ensure',
                    {}
                );
                expect(root.projectState('prj_ensured')?.status).toBe('ready');
            });
            root.dispose();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('githubFor, gitlabFor, and agentsFor do not fall back to primary stores for unavailable peer transports', async () => {
        const local = new FixtureTransport();
        const remote = Object.assign(new FixtureTransport(), { isLocal: false as const });
        const root = new RootStore(local, {
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: enrolledDaemonId(connectionId, machineId),
                url: 'http://127.0.0.1:4715',
                token: 'tok-iso',
                status: 'connected',
            }),
            createEnrolledTransport: () => remote,
        });
        await root.load();
        const peer = await root.openEnrolledDaemon({ connectionId: 'conn_iso', machineId: 'mach_iso' });
        expect(root.daemonIdForTransport(peer.gatedTransport)).toBe(peer.daemonId);

        // Take enrolled peer offline so transportOf returns an unavailable transport.
        root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline', error: 'Offline peer' });
        const offlineTransport = root.daemons.transportOf(peer.daemonId);
        expect(offlineTransport).not.toBe(local);
        expect(root.githubFor(offlineTransport)).toBe(peer.github);
        expect(root.githubFor(offlineTransport)).not.toBe(root.github);
        expect(root.gitlabFor(offlineTransport)).toBe(peer.gitlab);
        expect(root.gitlabFor(offlineTransport)).not.toBe(root.gitlab);
        expect(root.agentsFor({ transport: offlineTransport }).agents).toBe(peer.agents);

        // Even an un-enrolled unknown remote daemon ID must never fall back to primary stores.
        const unknownTransport = root.daemons.transportOf('enrolled:conn_none:mach_none');
        expect(root.githubFor(unknownTransport)).not.toBe(root.github);
        expect(root.gitlabFor(unknownTransport)).not.toBe(root.gitlab);
        expect(root.agentsFor({ transport: unknownTransport }).status).toBe('failed');
        expect(root.agentsFor({ transport: unknownTransport }).agents).toEqual([]);
        root.dispose();
    });

    it('keeps ActivityStore.status ready while an enrolled peer is connected even if primary feed is reconnecting', async () => {
        const local = new FixtureTransport();
        const remote = Object.assign(new FixtureTransport(), { isLocal: false as const });
        const root = new RootStore(local, {
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: enrolledDaemonId(connectionId, machineId),
                url: 'http://127.0.0.1:4716',
                token: 'tok-act',
                status: 'connected',
            }),
            createEnrolledTransport: () => remote,
        });
        await root.load();
        const peer = await root.openEnrolledDaemon({ connectionId: 'conn_act', machineId: 'mach_act' });
        expect(root.activity.status).toBe('ready');

        root.handleFeedStatus('reconnecting');
        expect(root.activity.status).toBe('ready');

        root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline' });
        expect(root.activity.status).toBe('unavailable');
        root.dispose();
    });

    it('resolves backendOnly shared spaces as UNRESOLVED_DAEMON_ID and binds the shared Space to the ready peer that has it', async () => {
        const local = new FixtureTransport();
        const remoteData = createFixtureData();
        remoteData.projects = [
            {
                id: 'prj_shared_native',
                name: 'Shared Space',
                folders: [{ id: 'fld_s', path: '/srv/shared' }],
                taskPrefix: 'SH',
                settings: {},
                createdAt: 1,
                position: 0,
            },
        ];
        remoteData.chats = [];
        remoteData.runs = [];
        const remote = Object.assign(new FixtureTransport({ data: remoteData }), {
            isLocal: false as const,
            async getRootSnapshot() {
                const snap = await FixtureTransport.prototype.getRootSnapshot.call(this);
                return {
                    ...snap,
                    spaceLinks: [{ projectId: 'prj_shared_native', backendId: 'bk_1', spaceId: 'spc_shared' }],
                };
            },
        });
        const mockBackends = {
            loaded: true,
            readFailed: false,
            linkOf: () => undefined,
            connectionOf: () => ({ id: 'conn_1', backendId: 'bk_1', status: 'connected' }),
            connectionOfBackend: () => ({ id: 'conn_1', backendId: 'bk_1', status: 'connected' }),
            connected: [],
            connections: [],
            worker: { memberships: [], links: [] },
            directories: new Map(),
        } as unknown as import('../features/backends/backendsStore').Backends;
        const root = new RootStore(local, {
            backends: mockBackends,
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: enrolledDaemonId(connectionId, machineId),
                url: 'http://127.0.0.1:4718',
                token: 'tok-shared',
                status: 'connected',
            }),
            createEnrolledTransport: () => remote,
        });
        await root.load();
        const choice = {
            connection: {
                id: 'conn_1',
                backendId: 'bk_1',
                name: 'Cloud',
                url: 'https://cloud.clowdy.app',
                status: 'connected',
                user: { id: 'u1', name: 'Ada' },
            },
            space: { id: 'spc_shared', name: 'Shared Space', role: 'member' },
        } as unknown as (typeof root.sharedSpaces)[number];
        runInAction(() => {
            root.sharedSpaces = [choice];
        });
        const sharedKey = keyOf(choice);
        // Materialize backendOnly state into #states (happens when opening a shared Space).
        const backendState = root.prepareProject(sharedKey);
        expect(backendState?.backendOnly).toBe(true);
        // Must NEVER resolve a backendOnly shared Space to the local primary daemon.
        expect(root.resolveDaemonId({ projectId: sharedKey })).toBe(UNRESOLVED_DAEMON_ID);

        // Once an enrolled peer provides the Space, its binding is that peer's project.
        const peer = await root.openEnrolledDaemon({ connectionId: 'conn_1', machineId: 'mach_shared' });
        await root.prepareProject('prj_shared_native')?.load();
        expect(root.projectBindings(sharedKey)).toEqual([
            expect.objectContaining({
                daemonId: peer.daemonId,
                isLocal: false,
                project: expect.objectContaining({ id: 'prj_shared_native' }),
            }),
        ]);
        root.dispose();
    });

    it('returns UNRESOLVED_DAEMON_ID for empty targets in cloudOnly mode and preserves queued shared refreshes during backends.refresh()', async () => {
        let resolveRefresh!: () => void;
        let refreshCalls = 0;
        const mockBackends = {
            loaded: true,
            readFailed: false,
            linkOf: () => undefined,
            connectionOf: () => undefined,
            connectionOfBackend: () => undefined,
            connected: [],
            connections: [],
            worker: { memberships: [], links: [] },
            directories: new Map(),
            refresh: vi.fn(async () => {
                refreshCalls++;
                if (refreshCalls === 1) {
                    await new Promise<void>(resolve => {
                        resolveRefresh = resolve;
                    });
                }
            }),
        } as unknown as import('../features/backends/backendsStore').Backends;

        const root = new RootStore(undefined, { cloudOnly: true, backends: mockBackends });
        await root.load();
        expect(root.resolveDaemonId()).toBe(UNRESOLVED_DAEMON_ID);
        expect(root.resolveDaemonId({})).toBe(UNRESOLVED_DAEMON_ID);

        vi.useFakeTimers();
        try {
            const sharedSpy = vi.spyOn(root, 'refreshSharedSpaces');
            root.scheduleSharedRefresh({ directory: true });
            await vi.advanceTimersByTimeAsync(100);
            expect(refreshCalls).toBe(1);

            // Queue another shared refresh while backends.refresh() is still awaiting.
            root.scheduleSharedRefresh({ directory: true });
            resolveRefresh();
            await vi.advanceTimersByTimeAsync(150);
            expect(refreshCalls).toBe(2);
            expect(sharedSpy).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
            root.dispose();
        }
    });

    it('suppresses async DaemonSession.refreshAgents follow-up writes after RootStore.dispose()', async () => {
        let resolveAgents!: (agents: import('@clowdy/protocol').AgentInfo[]) => void;
        const local = Object.assign(new FixtureTransport(), {
            getAgents: () =>
                new Promise<import('@clowdy/protocol').AgentInfo[]>(resolve => {
                    resolveAgents = resolve;
                }),
        });
        const root = new RootStore(local);
        const session = root.primarySession!;
        const pending = session.refreshAgents();
        root.dispose();

        resolveAgents([
            { id: 'claude', name: 'Claude', custom: false, enabled: true, status: 'ready', launch: 'claude' },
        ]);
        await pending;
        expect(session.agents).toEqual([]);
        expect(session.agentsStatus).toBe('loading');
    });

    it('drops only the specified connection entries and cancels its in-flight opens on dropConnection', async () => {
        const closed: string[] = [];
        let resolveSlow!: (binding: import('../bridge/backends').BackendWorkspaceBinding) => void;
        const registry = new DaemonRegistry(new FixtureTransport(), {
            ensureWorkspace: ({ connectionId, machineId }) => {
                if (connectionId === 'conn_a' && machineId === 'mach_slow') {
                    return new Promise(resolve => {
                        resolveSlow = resolve;
                    });
                }
                return Promise.resolve({
                    daemonId: enrolledDaemonId(connectionId, machineId),
                    url: `http://127.0.0.1:41${connectionId === 'conn_a' ? '01' : '02'}`,
                    token: 'tok',
                    status: 'connected',
                });
            },
            createEnrolledTransport: binding =>
                Object.assign(new FixtureTransport(), {
                    isLocal: false as const,
                    close: () => {
                        closed.push(binding.daemonId);
                    },
                }),
        });

        await registry.openEnrolled({ connectionId: 'conn_a', machineId: 'mach_1' });
        await registry.openEnrolled({ connectionId: 'conn_b', machineId: 'mach_2' });
        const slowOpen = registry.openEnrolled({ connectionId: 'conn_a', machineId: 'mach_slow' });

        registry.dropConnection('conn_a');

        expect(closed).toEqual([enrolledDaemonId('conn_a', 'mach_1')]);
        expect(registry.entryOf(enrolledDaemonId('conn_a', 'mach_1'))).toBeUndefined();
        expect(registry.entryOf(enrolledDaemonId('conn_b', 'mach_2'))?.status).toBe('connected');

        resolveSlow({
            daemonId: enrolledDaemonId('conn_a', 'mach_slow'),
            url: 'http://127.0.0.1:4103',
            token: 'tok',
            status: 'connected',
        });
        await expect(slowOpen).rejects.toThrow('The remote device connection changed');
        expect(registry.entryOf(enrolledDaemonId('conn_a', 'mach_slow'))).toBeUndefined();
        registry.dispose();
    });

    it('falls back to a local project on startup when a remembered remote selection belongs to a signed-out connection', async () => {
        const daemonId = enrolledDaemonId('cloud', 'mach_remote');
        const storage = memoryStorage({
            'clowdy:selected-project': JSON.stringify({ projectId: 'prj_remote_99', daemonId }),
        });
        const localTransport = new FixtureTransport();
        const backends = new (await import('../features/backends/backendsStore')).Backends();
        backends.apply([
            {
                id: 'cloud',
                kind: 'remote',
                builtin: true,
                name: 'Clowdy Cloud',
                url: 'https://cloud.clowdy.app',
                backendId: null,
                ca: null,
                status: 'signedOut',
                user: null,
            },
        ]);
        const root = new RootStore(localTransport, { storage, backends });
        try {
            await root.load();
            await vi.waitFor(() => expect(root.pendingRemoteSelection).toBeUndefined());
            expect(root.selectedProjectId).not.toBe('prj_remote_99');
            expect(root.daemons.entryOf(daemonId)).toBeUndefined();
        } finally {
            root.dispose();
        }
    });
});

describe('enrolledTransport', () => {
    const binding: BackendWorkspaceBinding = {
        daemonId: enrolledDaemonId('conn_1', 'mach_1'),
        url: 'https://backend.example/v1/machines/mach_1/daemon',
        token: 'client-token',
        status: 'connected',
    };

    it('reaches the device through the network it is given', async () => {
        const opened: string[] = [];
        class NativeSocket {
            readyState = 0;
            constructor(url: string) {
                opened.push(url);
            }
            send() {}
            close() {}
        }
        const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response('icon'));
        const transport = enrolledTransport(binding, { fetch, WebSocket: NativeSocket as unknown as typeof WebSocket });

        const stop = transport.subscribe(
            0,
            () => undefined,
            () => undefined
        );
        await transport.getAttachment('p1', 'a1');

        expect(opened).toEqual([
            expect.stringContaining('wss://backend.example/v1/machines/mach_1/daemon/v1/interactive'),
        ]);
        expect(new Headers(fetch.mock.calls[0]![1]?.headers).get('authorization')).toBe('Bearer client-token');
        stop();
        transport.close?.();
    });
});
