import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createUnavailableTransport } from '../daemon/config';
import {
    createFixtureData,
    FIXTURE_EMPTY_PROJECT_ID,
    FIXTURE_PERSONAL_PROJECT_ID,
    FIXTURE_PROJECT_ID as PROJECT,
} from '../daemon/fixtureData';
import { FixtureTransport } from '../daemon/fixtureTransport';
import { overrideTransport } from '../daemon/testing';
import { Backends } from '../features/backends/backendsStore';
import { keyOf } from '../features/backends/sharedSpaceDirectory';
import { CLOUD_IN, machine, mockBackends, ok } from '../features/backends/testing';
import { FEED_RECOVERY_MS, RESYNC_STALL_MS, RootStore } from './RootStore';

import type {
    ActivityChat,
    ActivityRun,
    BackendBrowserOrganization,
    Chat,
    ClowdyEvent,
    RootSnapshot,
    Run,
} from '@clowdy/protocol';
import type { BackendWorkspaceStatus } from '../bridge/backends';
import type { FeedStatus, Transport } from '../daemon/transport';
import type { KeyValueStorage } from './storage';

const SERVER = 'enrolled:cloud:m_server';
const SELECTED = 'clowdy:selected-project';
const SPACE = { id: 'space_site', teamId: 'team', name: 'Website', createdAt: 1 };
const SPACE_KEY = keyOf({ connection: CLOUD_IN, space: SPACE });
const LINK = { projectId: PROJECT, backendId: 'backend_cloud', spaceId: SPACE.id };

type Memory = KeyValueStorage & { data: Record<string, string> };
const memoryStorage = (data: Record<string, string> = {}): Memory => ({
    data,
    getItem: key => data[key] ?? null,
    setItem: (key, value) => void (data[key] = value),
    removeItem: key => void delete data[key],
});
const pause = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

const cleanups: Array<() => void> = [];
beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
});
afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    vi.useRealTimers();
});

/** A device whose snapshot and feed a test holds in its hands. */
function device(isLocal: boolean, chats: Chat[] = [], runs: Run[] = []) {
    const base = new FixtureTransport({ data: createFixtureData() });
    const control = {
        snapshots: 0,
        feeds: 0,
        edit: (snapshot: RootSnapshot): RootSnapshot => snapshot,
        gate: undefined as Promise<void> | undefined,
        fail: false,
        chats: chats as ActivityChat[],
        runs: runs as ActivityRun[],
        read: {} as Record<string, string>,
        cursor: 100,
        status: (_status: FeedStatus, _itemsSkipped?: boolean): void => undefined,
        connects: true,
        stopped: false,
        subscribed: (_cursor: number): void => undefined,
        emit: (_event: ClowdyEvent): void => undefined,
        push: (cursor: number, data: ClowdyEvent['data']) =>
            control.emit({ cursor, at: cursor, projectId: PROJECT, data }),
    };
    const transport: Transport = Object.assign(
        overrideTransport(base, {
            getRootSnapshot: async () => {
                control.snapshots++;
                await control.gate;
                if (control.fail) throw new Error('Not there yet');
                const snapshot = await base.getRootSnapshot();
                return control.edit({
                    ...snapshot,
                    cursor: control.cursor,
                    activity: {
                        chatCompletions: true,
                        chats: [...control.chats],
                        runs: [...control.runs],
                        readStates: { [PROJECT]: { since: 1, seen: { ...control.read } } },
                    },
                });
            },
            subscribe: (cursor, onEvent, onStatus) => {
                control.feeds++;
                control.subscribed(cursor);
                control.emit = onEvent;
                control.status = onStatus;
                if (control.connects) queueMicrotask(() => onStatus('connected'));
                return () => undefined;
            },
        }),
        { isLocal }
    );
    Object.defineProperty(base, 'feedStopped', { get: () => control.stopped });
    return { transport, control };
}

/** This computer, an account with one Space, and a server that opens once `server.status` says so. */
async function setup({
    web = false,
    stored,
    accountHeld = false,
    organizations,
    chats = [],
    runs = [],
    activityEvent,
}: {
    web?: boolean;
    stored?: unknown;
    accountHeld?: boolean;
    organizations?: BackendBrowserOrganization[];
    chats?: Chat[];
    runs?: Run[];
    activityEvent?: (event: ClowdyEvent, root: RootStore, daemonId?: string) => void;
} = {}) {
    const storage = memoryStorage(stored === undefined ? {} : { [SELECTED]: JSON.stringify(stored) });
    const mac = device(true, chats, runs);
    const server = device(false, chats, runs);
    server.control.edit = snapshot => ({ ...snapshot, spaceLinks: [LINK] });
    const workspace = { status: 'connected' as BackendWorkspaceStatus };
    let release = () => undefined as void;
    const gate = accountHeld ? new Promise<void>(resolve => (release = resolve)) : undefined;
    const backends = new Backends();
    const bridge = mockBackends([CLOUD_IN], {
        'GET /v1/machines': () => ok([machine({ id: 'm_server', name: 'Server', workspace: { access: 'owner' } })]),
        'GET /v1/spaces': ok([SPACE]),
        'GET /v1/teams': ok([]),
        ...(organizations && { 'GET /v1/organizations': ok(organizations) }),
    });
    const account = { fails: false };
    const request = bridge.request.getMockImplementation()!;
    bridge.request.mockImplementation(async input => {
        if (input.path === '/v1/spaces') {
            await gate;
            if (account.fails) throw new Error('Not there yet');
        }
        return request(input);
    });
    const started = backends.start(bridge, web ? undefined : mac.transport);
    await started.loaded;
    const root = new RootStore(web ? createUnavailableTransport('No daemon here', false) : mac.transport, {
        backends,
        storage,
        cloudOnly: web,
        activityEvent,
        ensureWorkspace: async () => ({ daemonId: SERVER, url: 'http://127.0.0.1:1', token: 't', ...workspace }),
        createEnrolledTransport: () => server.transport,
    });
    cleanups.push(() => {
        root.dispose();
        started.stop();
    });
    return { root, backends, storage, workspace, account, mac: mac.control, server: server.control, release };
}
const open = (root: RootStore) => root.openEnrolledDaemon({ connectionId: 'cloud', machineId: 'm_server' });

describe('the Space a start shows', () => {
    it('is chosen when the first read failed and a later one got through', async () => {
        const { root, mac } = await setup({ stored: FIXTURE_EMPTY_PROJECT_ID });
        mac.fail = true;
        await root.load();
        expect(root.phase).toBe('unreachable');
        mac.fail = false;
        await pause(2000);
        expect([root.phase, root.selectedProjectId]).toEqual(['ready', FIXTURE_EMPTY_PROJECT_ID]);
    });

    it('is chosen when the daemon moved during the first read', async () => {
        const { root, mac } = await setup({ stored: FIXTURE_EMPTY_PROJECT_ID });
        let go = () => undefined as void;
        mac.gate = new Promise<void>(resolve => (go = resolve));
        const loading = root.load();
        await pause();
        mac.gate = undefined;
        root.applyDaemonChange({ url: 'http://127.0.0.1:2', token: 'new' });
        await pause();
        go();
        await loading;
        expect([root.phase, root.selectedProjectId]).toEqual(['ready', FIXTURE_EMPTY_PROJECT_ID]);
    });

    it('is there as soon as the window is ready', async () => {
        const { root } = await setup({ stored: PROJECT });
        void root.load();
        await vi.waitFor(() => expect(root.phase).toBe('ready'), { interval: 0 });
        expect(root.selectedProjectId).toBe(PROJECT);
        expect(root.selectedProject?.id).toBe(PROJECT);
        await vi.waitFor(() => expect(root.selectedProject?.status).toBe('ready'));
    });

    it.each([true, false])(
        'is the one of the account that was open last, also before its Spaces are read (web: %s)',
        async web => {
            const { root, storage, release } = await setup({ web, stored: SPACE_KEY, accountHeld: true });
            void root.load();
            await pause();
            expect(root.selectedProjectId).toBe(SPACE_KEY);
            expect(root.selectedProject).toBeUndefined();
            release();
            await pause(200);
            expect(root.phase).toBe('ready');
            expect(root.selectedProjectId).toBe(SPACE_KEY);
            expect(root.selectedProject?.id).toBe(SPACE_KEY);
            expect(storage.data[SELECTED]).toBe(JSON.stringify(SPACE_KEY));
        }
    );

    it('is the first one when the last one is gone', async () => {
        const { root } = await setup({ stored: 'prj_gone' });
        await root.load();
        await pause(200);
        expect(root.projects.map(({ id }) => id)).toContain(root.selectedProjectId);
        expect(root.selectedProjectId).not.toBe(FIXTURE_PERSONAL_PROJECT_ID);
        expect(root.pendingRemoteSelection).toBeUndefined();
    });

    it.each([true, false])('is still the last one when its account did not answer at first (web: %s)', async web => {
        const first = await setup({ web, stored: SPACE_KEY });
        first.account.fails = true;
        await first.root.load();
        await pause(200);
        expect(first.storage.data[SELECTED]).toBe(JSON.stringify(SPACE_KEY));
        // This computer has other Spaces to show meanwhile, and stays on the one it shows.
        expect(first.root.selectedProject === undefined).toBe(web);
        const shown = first.root.selectedProjectId;
        first.account.fails = false;
        await first.root.refreshSharedSpaces();
        expect(first.root.selectedProjectId).toBe(web ? SPACE_KEY : shown);
        expect(first.root.selectedProject).toBeDefined();
    });
});

describe('a web account that is refused before its Spaces were read', () => {
    it('does not keep the window waiting', async () => {
        const { root, backends, account } = await setup({ web: true, stored: SPACE_KEY });
        account.fails = true;
        await root.load();
        await pause(200);
        expect(root.pendingRemoteSelection).toBeDefined();
        backends.apply([{ ...CLOUD_IN, status: 'unauthorized' }]);
        await root.refreshSharedSpaces();
        expect(root.pendingRemoteSelection).toBeUndefined();
    });
});

describe('an organization without Spaces', () => {
    it('stays open when the account is read again', async () => {
        const { root } = await setup({
            organizations: [
                { id: 'team', name: 'Personal', shortId: 'team', role: 'admin', personal: true },
                { id: 'empty', name: 'Empty', shortId: 'empty', role: 'admin' },
            ],
        });
        await root.load();
        await root.refreshSharedSpaces();
        root.setActiveOrganization('empty');
        expect(root.selectedProjectId).toBeNull();
        await root.refreshSharedSpaces();
        expect([root.activeOrganizationId, root.selectedProjectId]).toEqual(['empty', null]);
    });
});

describe('a remembered Space of another device', () => {
    it.each([true, false])('opens when the device comes back, without a retry (web: %s)', async web => {
        const { root, workspace } = await setup({ web, stored: { projectId: PROJECT, daemonId: SERVER } });
        workspace.status = 'offline';
        void root.load();
        await pause(200);
        if (!web) expect(root.pendingRemoteSelection?.status).toBe('offline');

        workspace.status = 'connected';
        await open(root);
        await pause(200);
        expect(root.selectedProjectId).toBe(SPACE_KEY);
        expect(root.selectedProject).toBeDefined();
        expect(root.pendingRemoteSelection).toBeUndefined();
    });
});

describe('a feed that was lost', () => {
    it('is asked for again when the read that should bring it back never ends', async () => {
        const { root, mac } = await setup();
        await root.load();
        await pause();
        const { snapshots, feeds } = mac;
        mac.gate = new Promise(() => undefined);
        root.applyDaemonChange({ url: 'http://127.0.0.1:2', token: 'new' });
        await pause();
        expect(mac.snapshots).toBe(snapshots + 1);
        mac.gate = undefined;
        await pause(RESYNC_STALL_MS + FEED_RECOVERY_MS);
        expect(mac.feeds).toBeGreaterThan(feeds);
    });

    it('goes on from its cursor when the network was gone for long, and takes nothing again', async () => {
        const { root, mac } = await setup();
        await root.load();
        await pause(200);
        const cursors: number[] = [];
        mac.subscribed = cursor => void cursors.push(cursor);
        mac.push(140, { type: 'agents.changed' });
        const { snapshots } = mac;
        mac.connects = false;
        mac.status('reconnecting');
        await pause(FEED_RECOVERY_MS * 3);
        expect(cursors).toEqual([140, 140, 140]);
        expect(mac.snapshots).toBe(snapshots);
        expect(root.syncStatus).toBe('reconnecting');
    });

    it('reloads when the device refused the feed, which the cursor cannot bring back', async () => {
        const { root, mac } = await setup();
        await root.load();
        await pause(200);
        const { snapshots } = mac;
        mac.stopped = true;
        mac.status('reconnecting');
        await pause(FEED_RECOVERY_MS);
        expect(mac.snapshots).toBe(snapshots + 1);
    });

    it('reads the opened streams again until that works when the feed skipped their messages', async () => {
        const { root, mac } = await setup();
        await root.load();
        await pause(200);
        const { streams } = root;
        const reload = vi.spyOn(streams, 'reloadAll').mockResolvedValue(undefined);
        mac.status('reconnecting');
        mac.status('connected');
        await pause(10_000);
        expect(reload).not.toHaveBeenCalled();

        // The link breaks under the read: the next connection reads again, though it skipped nothing itself.
        reload.mockRejectedValueOnce(new Error('Lost'));
        mac.status('reconnecting');
        mac.status('connected', true);
        mac.status('reconnecting');
        await pause(10_000);
        expect(reload).toHaveBeenCalledTimes(1);
        reload.mockRejectedValueOnce(new Error('Busy'));
        mac.status('connected');
        await pause(10_000);
        expect(reload).toHaveBeenCalledTimes(3);
        await pause(60_000);
        expect(reload).toHaveBeenCalledTimes(3);
    });

    const chat = { id: 'c1', projectId: PROJECT, title: 'A chat', orchestratorRunId: 'r1' } as Chat;
    const run = { id: 'r1', rootRunId: 'r1', chatId: 'c1', projectId: PROJECT, name: 'r1', status: 'running' } as Run;
    const done = (id: string) => ({ ...chat, completion: { id, at: 50, runId: 'r1' } });

    describe.each(['this computer', 'another device'])('on %s', where => {
        async function lost() {
            const announced = vi.fn();
            const parts = await setup({ chats: [chat], runs: [run], activityEvent: event => announced(event.data) });
            await parts.root.load();
            await open(parts.root);
            await pause(200);
            const control = where === 'this computer' ? parts.mac : parts.server;
            control.status('reconnecting');
            await pause();
            announced.mockClear();
            return { ...parts, control, announced };
        }

        it('announces an answer once, with what comes after the catch-up', async () => {
            const { root, control, announced } = await lost();
            control.chats = [done('g2')];
            control.runs = [{ ...run, status: 'succeeded' }];
            control.cursor = 104;
            control.status('connected');
            control.push(101, { type: 'chat.upserted', chat: done('g1') });
            control.push(102, { type: 'chat.upserted', chat });
            control.push(103, { type: 'chat.upserted', chat: done('g2') });
            control.push(105, { type: 'run.upserted', run });
            expect(announced).not.toHaveBeenCalled();
            await pause();
            // Repeats that arrive late say nothing new.
            control.push(104, { type: 'chat.upserted', chat: done('g2') });
            expect(announced.mock.calls.map(([data]) => [data.type, data.chat?.completion?.id])).toEqual([
                ['chat.upserted', 'g2'],
                ['run.upserted', undefined],
            ]);
            expect(root.activity.runs.get('r1')?.status).toBe('running');
        });

        it('announces a question only while it is open, and no answer that was read elsewhere', async () => {
            const { control, announced } = await lost();
            control.chats = [done('g1')];
            control.runs = [{ ...run, status: 'succeeded' }];
            control.read = { c1: 'g1' };
            control.cursor = 103;
            control.status('connected');
            control.push(101, { type: 'run.upserted', run: { ...run, status: 'waiting_user' } });
            control.push(102, { type: 'chat.upserted', chat: done('g1') });
            await pause();
            expect(announced).not.toHaveBeenCalled();

            control.status('reconnecting');
            control.runs = [{ ...run, status: 'waiting_user' }];
            control.cursor = 104;
            control.status('connected');
            await pause();
            expect(announced.mock.calls.map(([data]) => [data.type, data.run.status])).toEqual([
                ['run.upserted', 'waiting_user'],
            ]);
        });

        it('announces a chat that began meanwhile only when it asks something', async () => {
            const { control, announced } = await lost();
            const began = (id: string, status: Run['status']) => {
                control.chats.push({ ...chat, id, orchestratorRunId: `${id}-run` });
                control.runs.push({ ...run, id: `${id}-run`, rootRunId: `${id}-run`, chatId: id, status });
            };
            control.chats = [chat];
            control.runs = [run];
            began('asks', 'waiting_user');
            began('failed', 'failed');
            began('works', 'running');
            began('done', 'succeeded');
            control.cursor = 110;
            control.status('connected');
            await pause();
            expect(announced.mock.calls.map(([data]) => data.run?.chatId)).toEqual(['asks']);
        });

        it('goes on when the feed is lost again in between, and when the snapshot fails', async () => {
            const { root, control, announced } = await lost();
            control.fail = true;
            control.status('connected');
            control.push(101, { type: 'chat.upserted', chat: done('g1') });
            await pause();
            control.status('reconnecting');
            control.fail = false;
            control.chats = [done('g1')];
            control.cursor = 101;
            control.status('connected');
            await pause(5000);
            expect(announced).toHaveBeenCalledTimes(1);
            expect(root.activity.chats.get('c1')?.completion?.id).toBe('g1');
        });
    });
});

describe('a device that is connected', () => {
    it('stays usable when it is tried again', async () => {
        const { root } = await setup();
        await root.load();
        const peer = await open(root);
        const retrying = root.retryEnrolledDaemon(SERVER);
        expect(root.daemons.entryOf(SERVER)?.status).toBe('connected');
        expect(root.daemons.transportOf(SERVER)).toBe(peer.transport);
        await retrying;
        expect(root.daemons.entryOf(SERVER)?.status).toBe('connected');
    });

    it('is not read again for a project it already has', async () => {
        const { root, mac } = await setup();
        await root.load();
        await pause();
        const { snapshots, feeds } = mac;
        const project = root.projects.find(({ id }) => id === PROJECT)!;
        mac.push(101, { type: 'project.upserted', project: { ...project, name: 'Renamed' }, statuses: [] });
        await pause();
        expect(root.projects.find(({ id }) => id === PROJECT)?.name).toBe('Renamed');
        expect([mac.snapshots, mac.feeds]).toEqual([snapshots, feeds]);
    });
});
