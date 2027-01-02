import { defaultAutopilotPolicy, preferencesFromAutopilotPolicy } from '@clowdy/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createUnavailableTransport } from '../daemon/config';
import { createFixtureData, FIXTURE_EMPTY_PROJECT_ID, FIXTURE_PROJECT_ID } from '../daemon/fixtureData';
import { FixtureTransport } from '../daemon/fixtureTransport';
import { overrideTransport } from '../daemon/testing';
import { TransportError } from '../daemon/transport';
import { Backends } from '../features/backends/backendsStore';
import { keyOf } from '../features/backends/sharedSpaceDirectory';
import { mockBackends, ok, TEAM_BACKEND } from '../features/backends/testing';
import { BANNER_DELAY_MS, ENROLLED_OFFLINE_STALE_MS, FEED_RECOVERY_MS, RootStore, WAKE_DEBOUNCE_MS } from './RootStore';

import type { BackendFolder, ClowdyEvent, WorkerBackendLink } from '@clowdy/protocol';
import type { BackendResponse } from '../bridge/backends';
import type { FeedStatus, Transport } from '../daemon/transport';
import type { KeyValueStorage } from './storage';

function memoryStorage(): KeyValueStorage {
    const data: Record<string, string> = {};
    return {
        getItem: key => data[key] ?? null,
        setItem: (key, value) => void (data[key] = value),
        removeItem: key => void delete data[key],
    };
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const unreachable: BackendResponse = { ok: false, status: 0, error: 'unreachable', message: 'timed out' };

const SPACES = [
    { id: 'spc_1', name: 'Site', teamId: 'team_1', createdAt: 1 },
    { id: 'spc_2', name: 'Docs', teamId: 'team_2', createdAt: 2 },
];
const ORGS = [
    { id: 'team_1', name: 'Personal', shortId: 'personal', personal: true },
    { id: 'team_2', name: 'Acme', shortId: 'acme' },
];

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe('RootStore shared Spaces on a flaky network', () => {
    async function setup() {
        let spaces: BackendResponse = ok(SPACES);
        let orgs: BackendResponse = ok(ORGS);
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces': () => spaces,
            'GET /v1/organizations': () => orgs,
            'GET /v1/teams': () => unreachable,
            'GET /v1/invitations/mine': ok([]),
            'GET /v1/machines': ok([]),
        });
        const backends = new Backends();
        await backends.start(bridge, undefined).loaded;
        const root = new RootStore(createUnavailableTransport('Local unavailable', false), {
            storage: memoryStorage(),
            backends,
            cloudOnly: true,
        });
        await root.load();
        await root.refreshSharedSpaces(true);
        await settle();
        return {
            root,
            bridge,
            fail: () => {
                spaces = unreachable;
                orgs = unreachable;
            },
            recover: () => {
                spaces = ok(SPACES);
                orgs = ok(ORGS);
            },
            answerSpaces: (list: typeof SPACES) => {
                spaces = ok(list);
            },
        };
    }

    it('coalesces simultaneous directory and Space refresh triggers', async () => {
        const { root, bridge } = await setup();
        try {
            bridge.request.mockClear();
            root.scheduleSharedRefresh({ directory: true });
            root.scheduleSharedRefresh();
            root.scheduleSharedRefresh({ directory: true });
            await vi.advanceTimersByTimeAsync(100);
            await settle();

            expect(bridge.request.mock.calls.filter(([request]) => request.path === '/v1/spaces')).toHaveLength(1);
            expect(bridge.request.mock.calls.filter(([request]) => request.path === '/v1/machines')).toHaveLength(1);
        } finally {
            root.dispose();
        }
    });

    it('keeps the last good Spaces, organization and selection when a read fails', async () => {
        const { root, fail } = await setup();
        try {
            root.setActiveOrganization('team_2');
            const docs = keyOf({ connection: TEAM_BACKEND, space: SPACES[1]! });
            root.selectProject(docs, { instant: true });
            const shared = root.allSharedSpaces;
            const project = root.navigationProjects.find(candidate => candidate.id === docs);

            fail();
            await root.refreshSharedSpaces();

            expect(root.allSharedSpaces).toBe(shared);
            expect(root.organizations.map(org => org.id)).toEqual(['team_1', 'team_2']);
            expect(root.activeOrganizationId).toBe('team_2');
            expect(root.selectedProjectId).toBe(docs);
            expect(root.navigationProjects.find(candidate => candidate.id === docs)).toBe(project);
        } finally {
            root.dispose();
        }
    });

    it('keeps the last good Spaces while the connection is only unreachable and drops them once it signs out', async () => {
        const { root, bridge } = await setup();
        try {
            bridge.send([{ ...TEAM_BACKEND, status: 'unreachable', detail: 'timed out' }]);
            await root.refreshSharedSpaces();
            expect(root.allSharedSpaces.map(choice => choice.space.id)).toEqual(['spc_1', 'spc_2']);

            bridge.send([{ ...TEAM_BACKEND, status: 'signedOut', user: null, backendId: null }]);
            await root.refreshSharedSpaces();
            expect(root.allSharedSpaces).toEqual([]);
            expect(root.organizations).toEqual([]);
        } finally {
            root.dispose();
        }
    });

    it('forgets the Project of a shared Space that is gone', async () => {
        const { root, answerSpaces } = await setup();
        try {
            root.setActiveOrganization('team_2');
            const docs = keyOf({ connection: TEAM_BACKEND, space: SPACES[1]! });
            const before = root.navigationProjects.find(project => project.id === docs);
            expect(before).toBeDefined();

            answerSpaces([SPACES[0]!]);
            await root.refreshSharedSpaces();
            expect(root.allSharedSpaces.map(choice => choice.space.id)).toEqual(['spc_1']);

            answerSpaces(SPACES);
            await root.refreshSharedSpaces();
            const after = root.navigationProjects.find(project => project.id === docs);
            expect(after).toEqual(before);
            expect(after).not.toBe(before);
        } finally {
            root.dispose();
        }
    });

    it('changes nothing observable when a poll answers the same', async () => {
        const { root, recover, fail } = await setup();
        try {
            const shared = root.allSharedSpaces;
            const organizations = root.organizations;
            const invitations = root.pendingInvitations;
            const projects = root.navigationProjects;
            const rehydrate = vi.spyOn(root.activity, 'rehydratePeerReadStates');

            await root.refreshSharedSpaces();
            fail();
            await root.refreshSharedSpaces();
            recover();
            await root.refreshSharedSpaces();

            expect(root.allSharedSpaces).toBe(shared);
            expect(root.organizations).toBe(organizations);
            expect(root.pendingInvitations).toBe(invitations);
            expect(root.navigationProjects).toEqual(projects);
            root.navigationProjects.forEach((project, index) => expect(project).toBe(projects[index]));
            expect(rehydrate).not.toHaveBeenCalled();
        } finally {
            root.dispose();
        }
    });
});

describe('RootStore device recovery', () => {
    async function setup({ desktop = false, failFirstSnapshot = false, readSync = false } = {}) {
        const data = createFixtureData();
        if (readSync) {
            const chat = data.chats.find(chat => chat.projectId === FIXTURE_PROJECT_ID)!;
            chat.completion = { id: 'queued-completion', at: 100, runId: chat.orchestratorRunId! };
        }
        const remoteBase = new FixtureTransport({
            data,
            ...(readSync && {
                chatCompletions: true,
                readStates: { [FIXTURE_PROJECT_ID]: { since: 0, seen: {} } },
            }),
        });
        const feeds: Array<(status: FeedStatus) => void> = [];
        let onRemoteEvent: ((event: ClowdyEvent) => void) | undefined;
        const notify = vi.fn();
        let spaceLinks: WorkerBackendLink[] = [
            { projectId: FIXTURE_PROJECT_ID, backendId: TEAM_BACKEND.backendId!, spaceId: 'spc_1' },
        ];
        let expireFeed = false;
        let holdFeed = false;
        let snapshots = 0;
        let emittedCursor = 0;
        let gate: Promise<void> | undefined;
        let failing: boolean | Error = failFirstSnapshot;
        let projectSnapshotError: Error | undefined;
        let agentsFailing = false;
        let machineOnline = true;
        const wakes = vi.fn();
        const remote: Transport = overrideTransport(remoteBase, {
            getRootSnapshot: async () => {
                snapshots++;
                const cursor = emittedCursor;
                await gate;
                if (failing) throw failing instanceof Error ? failing : new Error('The tunnel dropped');
                const snapshot = await remoteBase.getRootSnapshot();
                return {
                    ...snapshot,
                    cursor: Math.max(snapshot.cursor, cursor),
                    worktreeStart: 'base' as const,
                    autopilotProfiles: {
                        safe: {
                            ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')),
                            permissions: 'ask' as const,
                        },
                    },
                    spaceLinks,
                };
            },
            getProjectSnapshot: async (id, options) => {
                if (projectSnapshotError) throw projectSnapshotError;
                return remoteBase.getProjectSnapshot(id, options);
            },
            subscribe: (cursor, onEvent, onStatus) => {
                onRemoteEvent = onEvent;
                feeds.push(onStatus);
                // A device that has not answered the subscription yet.
                if (holdFeed) return () => undefined;
                if (expireFeed) {
                    expireFeed = false;
                    queueMicrotask(() => onStatus('resync'));
                    return () => undefined;
                }
                return remoteBase.subscribe(cursor, onEvent, onStatus);
            },
            wake: wakes,
            getAgents: async () => {
                if (agentsFailing) throw new Error('The agent read was interrupted');
                return remoteBase.getAgents();
            },
        });
        const publishedFolders: BackendFolder[] = [];
        const backends = new Backends();
        const bridge = mockBackends([TEAM_BACKEND], {
            'GET /v1/spaces': ok([{ id: 'spc_1', name: 'clowdy', teamId: 'team_1', createdAt: 1 }]),
            'GET /v1/organizations': ok([{ id: 'team_1', name: 'Personal', shortId: 'personal', personal: true }]),
            'GET /v1/invitations/mine': ok([]),
            'GET /v1/spaces/spc_1/folders': () => ok([...publishedFolders]),
            'POST /v1/machines/mach_remote/spaces/spc_1/ensure': ok({
                spaceId: 'spc_1',
                projectId: FIXTURE_PROJECT_ID,
                folders: [],
            }),
            'POST /v1/spaces/spc_1/folders': request => {
                const body = request.body as { name: string; gitUrl?: string };
                const folder = {
                    id: `folder_${body.name}`,
                    spaceId: 'spc_1',
                    name: body.name,
                    git: body.gitUrl ? { url: body.gitUrl } : null,
                };
                publishedFolders.push(folder);
                return ok(folder);
            },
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
        });
        await backends.start(bridge, undefined).loaded;
        await backends.refresh();
        const ensures: string[] = [];
        const root = new RootStore(
            desktop ? new FixtureTransport() : createUnavailableTransport('Local unavailable', false),
            {
                storage: memoryStorage(),
                notify,
                backends,
                cloudOnly: !desktop,
                ensureWorkspace: async ({ machineId }) => {
                    ensures.push(machineId);
                    return {
                        daemonId: `enrolled:team:${machineId}`,
                        url: 'https://team.clowdy.app/v1/machines/mach_remote/daemon',
                        token: 'tkn',
                        status: 'connected',
                        backendTunnel: true,
                    };
                },
                createEnrolledTransport: () => remote,
            }
        );
        await root.load();
        await root.refreshSharedSpaces(true);
        const peer = await root.openEnrolledDaemon({
            connectionId: TEAM_BACKEND.id,
            machineId: 'mach_remote',
            backendId: TEAM_BACKEND.backendId!,
        });
        await settle();
        return {
            root,
            publishedFolders,
            peer,
            answerLinks: (links: WorkerBackendLink[]) => {
                spaceLinks = links;
            },
            notify,
            emit: (event: ClowdyEvent) => {
                emittedCursor = Math.max(emittedCursor, event.cursor);
                onRemoteEvent?.(event);
            },
            feeds,
            wakes,
            ensures,
            remoteBase,
            holdFeeds: (value: boolean) => {
                holdFeed = value;
            },
            expireNextFeed: () => {
                expireFeed = true;
            },
            snapshots: () => snapshots,
            failSnapshots: (value: boolean | Error) => {
                failing = value;
            },
            failProjectSnapshots: (error: Error | undefined) => {
                projectSnapshotError = error;
            },
            setMachineOnline: (online: boolean) => {
                machineOnline = online;
            },
            backends,
            failAgents: (value: boolean) => {
                agentsFailing = value;
            },
            hold: () => {
                let release = () => undefined as void;
                gate = new Promise(resolve => {
                    release = resolve;
                });
                return () => {
                    gate = undefined;
                    release();
                };
            },
        };
    }

    it('does not restore a project deleted by the feed during an attached-folder snapshot read', async () => {
        const { root, peer, emit, remoteBase } = await setup();
        const transport = remoteBase;
        const snapshot = await transport.getRootSnapshot();
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        const read = vi.spyOn(transport, 'getRootSnapshot').mockImplementationOnce(async () => {
            await gate;
            return snapshot;
        });
        try {
            const refreshing = root.refreshAttachedSpace(peer.daemonId);
            emit({
                cursor: Math.max(snapshot.cursor, peer.cursor) + 1,
                at: Date.now(),
                projectId: FIXTURE_PROJECT_ID,
                data: { type: 'project.deleted' },
            });
            read.mockImplementation(async () => ({
                ...snapshot,
                cursor: peer.cursor,
                projects: snapshot.projects.filter(project => project.id !== FIXTURE_PROJECT_ID),
            }));
            release();
            await refreshing;
            expect(peer.projects.some(project => project.id === FIXTURE_PROJECT_ID)).toBe(false);
        } finally {
            read.mockRestore();
            root.dispose();
        }
    });

    it('recovers a device whose event counter started again after its database was reset', async () => {
        const { root, peer, remoteBase, feeds } = await setup();
        try {
            const subscriptions = feeds.length;
            const { cursor } = await remoteBase.getRootSnapshot();
            peer.cursor = cursor + 1_000;
            feeds.at(-1)!('resync');
            await settle();
            expect(peer.cursor).toBe(cursor);
            expect(feeds.length).toBe(subscriptions + 1);
        } finally {
            root.dispose();
        }
    });

    it('follows the feed again when the projects were refreshed during a recovery', async () => {
        const { root, peer, feeds } = await setup();
        try {
            const subscriptions = feeds.length;
            const state = peer.states.get(FIXTURE_PROJECT_ID)!;
            const load = state.load.bind(state);
            let release!: () => void;
            const gate = new Promise<void>(resolve => {
                release = resolve;
            });
            vi.spyOn(state, 'load').mockImplementationOnce(async () => {
                await gate;
                return load();
            });
            feeds.at(-1)!('resync');
            await settle();
            await root.refreshAttachedSpace(peer.daemonId);
            release();
            await settle();
            expect(feeds.length).toBe(subscriptions + 1);
        } finally {
            root.dispose();
        }
    });

    it('keeps a draft on its chosen computer when only another device is loaded', async () => {
        const { root, peer } = await setup({ desktop: true });
        try {
            const id = keyOf(root.allSharedSpaces[0]!);
            expect(peer.states.size).toBeGreaterThan(0);
            root.projectUi(id).openDraft([], null, null, null, root.daemons.primaryId);
            expect(root.projectUi(id).draftDaemonId).toBe(root.daemons.primaryId);
            expect(root.activePlaceBinding(id)?.daemonId).not.toBe(peer.daemonId);
            expect(root.projectUi(id).newChatDrafts.get(root.projectUi(id).draftId!)?.daemonId).toBe(
                root.daemons.primaryId
            );
        } finally {
            root.dispose();
        }
    });

    it('defaults to a provisionable device instead of an unlinked computer without a binding', async () => {
        const { root, peer } = await setup({ desktop: true });
        try {
            const id = keyOf(root.allSharedSpaces[0]!);
            peer.states.clear();
            expect((await root.ensureSpaceMachine(id))?.daemonId).toBe(peer.daemonId);
        } finally {
            root.dispose();
        }
    });

    it('refreshes attached folders without restarting the feed or loaded chat streams', async () => {
        const { root, peer, remoteBase, feeds } = await setup();
        try {
            const run = [...peer.states.get(FIXTURE_PROJECT_ID)!.runs.values()][0]!;
            const stream = peer.streams.of(run.id);
            await stream.load();
            const rows = stream.items;
            const requests = vi.spyOn(remoteBase, 'getItems');
            const subscriptions = feeds.length;
            await root.refreshAttachedSpace(peer.daemonId);
            expect(feeds.length).toBe(subscriptions);
            expect(requests).not.toHaveBeenCalled();
            expect(stream.items).toEqual(rows);
            expect(stream.items.every((row, index) => row === rows[index])).toBe(true);
            expect(stream.status).toBe('ready');
        } finally {
            root.dispose();
        }
    });

    it('does not wait for an unlinked device before folder placement can start', async () => {
        const { root, peer, emit } = await setup({ desktop: true });
        try {
            const id = keyOf(root.allSharedSpaces[0]!);
            emit({
                cursor: peer.cursor + 1,
                at: Date.now(),
                projectId: FIXTURE_PROJECT_ID,
                data: { type: 'project.spaceLink.changed', link: null },
            });
            root.selectProject(id, { instant: true });
            expect(root.spaceMachineChoices(id).some(choice => choice.isLocal && !choice.linked)).toBe(true);
            expect(root.openChatSettled(id)).toBe(true);
        } finally {
            root.dispose();
        }
    });

    it('applies permissions to every connected daemon even when this computer refuses the write', async () => {
        const { root, remoteBase } = await setup({ desktop: true });
        const original = root.transport.command.bind(root.transport);
        const command = vi
            .spyOn(root.transport, 'command')
            .mockImplementation(async input =>
                input.type === 'settings.setAutopilotProfiles'
                    ? { ok: false, requestId: 'denied', error: { code: 'invalid', message: 'Denied' } }
                    : original(input)
            );
        try {
            const preferences = {
                ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')),
                permissions: 'accept-edits' as const,
            };
            expect(await root.applyAutopilotProfileToAll('safe', preferences)).toBe(false);
            expect((await remoteBase.getRootSnapshot()).autopilotProfiles?.safe?.permissions).toBe('accept-edits');
        } finally {
            command.mockRestore();
            root.dispose();
        }
    });

    it('drops deleted project state when reopening a device after a failed full reload', async () => {
        const { root, peer, remoteBase, feeds, failSnapshots } = await setup();
        try {
            const state = root.prepareProject(FIXTURE_EMPTY_PROJECT_ID)!;
            await state.load();
            expect(peer.states.has(FIXTURE_EMPTY_PROJECT_ID)).toBe(true);
            failSnapshots(true);
            feeds.at(-1)!('resync');
            await settle();
            expect(peer.phase).toBe('unreachable');
            expect((await remoteBase.command({ type: 'project.delete', projectId: FIXTURE_EMPTY_PROJECT_ID })).ok).toBe(
                true
            );
            failSnapshots(false);
            await root.openEnrolledDaemon({
                connectionId: TEAM_BACKEND.id,
                machineId: 'mach_remote',
                backendId: TEAM_BACKEND.backendId!,
            });
            expect(peer.states.has(FIXTURE_EMPTY_PROJECT_ID)).toBe(false);
            expect(peer.phase).toBe('ready');
        } finally {
            root.dispose();
        }
    });

    it('publishes folders discovered in a connected device session during background reconciliation', async () => {
        const { root, peer, publishedFolders } = await setup();
        root.projectUi(keyOf(root.allSharedSpaces[0]!)).openDraft([], null, null, null, peer.daemonId);
        const stop = root.watchLinks();
        try {
            await settle();
            expect(publishedFolders.map(folder => folder.name)).toContain('car-rental');
        } finally {
            stop();
            root.dispose();
        }
    });

    it('offers this computer as an unlinked device for a Space set up only elsewhere', async () => {
        const { root } = await setup({ desktop: true });
        try {
            const spaceKey = keyOf(root.allSharedSpaces[0]!);
            expect(root.spaceMachineChoices(spaceKey)).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        daemonId: root.daemons.primaryId,
                        isLocal: true,
                        linked: false,
                        online: true,
                        status: 'connected',
                    }),
                ])
            );
        } finally {
            root.dispose();
        }
    });

    it('rereads a project link from older devices that announce only the project', async () => {
        const { root, peer, emit, snapshots, answerLinks } = await setup();
        try {
            const project = peer.projects.find(project => project.id === FIXTURE_EMPTY_PROJECT_ID)!;
            peer.projects = peer.projects.filter(({ id }) => id !== project.id);
            const before = snapshots();
            answerLinks([{ projectId: project.id, backendId: TEAM_BACKEND.backendId!, spaceId: 'spc_1' }]);
            emit({
                cursor: peer.cursor + 1,
                at: Date.now(),
                projectId: project.id,
                data: { type: 'project.upserted', project, statuses: [] },
            });
            await settle();
            expect(root.projectBindings(keyOf(root.allSharedSpaces[0]!)).map(binding => binding.project.id)).toEqual([
                project.id,
            ]);
            expect(snapshots()).toBe(before + 1);
        } finally {
            root.dispose();
        }
    });

    it('updates a device Space binding from link events without reconnecting', async () => {
        const { root, peer, emit, snapshots } = await setup();
        try {
            const spaceKey = keyOf(root.allSharedSpaces[0]!);
            const before = snapshots();
            const cursor = peer.cursor + 1;
            emit({
                cursor,
                at: Date.now(),
                projectId: FIXTURE_PROJECT_ID,
                data: { type: 'project.spaceLink.changed', link: null },
            });
            expect(root.projectBindings(spaceKey)).toHaveLength(0);
            emit({
                cursor: cursor + 1,
                at: Date.now(),
                projectId: FIXTURE_PROJECT_ID,
                data: {
                    type: 'project.spaceLink.changed',
                    link: { projectId: FIXTURE_PROJECT_ID, backendId: TEAM_BACKEND.backendId!, spaceId: 'spc_1' },
                },
            });
            expect(root.projectBindings(spaceKey).map(binding => binding.daemonId)).toEqual([peer.daemonId]);
            expect(snapshots()).toBe(before);
        } finally {
            root.dispose();
        }
    });

    it('flushes read marks queued during a short device outage when its retained feed resumes', async () => {
        const { root, peer, remoteBase, snapshots } = await setup({ readSync: true });
        try {
            const activity = (await remoteBase.getRootSnapshot()).activity!;
            const chat = activity.chats.find(chat => chat.projectId === FIXTURE_PROJECT_ID && chat.completion)!;
            expect(chat.completion).toBeDefined();
            const before = snapshots();
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline' });
            root.projectUi(FIXTURE_PROJECT_ID).markChatCompletionSeen(chat, undefined, true);
            await settle();
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'connected' });
            await settle();
            expect((await remoteBase.getRootSnapshot()).activity?.readStates?.[FIXTURE_PROJECT_ID]?.seen[chat.id]).toBe(
                chat.completion!.id
            );
            expect(snapshots()).toBe(before + 1);
        } finally {
            root.dispose();
        }
    });

    it('shows feed loss for the active device and retries failed agents after its feed reconnects', async () => {
        const { root, peer, feeds, failAgents } = await setup();
        try {
            failAgents(true);
            await root.refreshPeerAgents(peer);
            expect(peer.agentsStatus).toBe('failed');
            feeds.at(-1)!('reconnecting');
            expect(root.sessionForTransport(peer.transport)?.syncStatus).toBe('reconnecting');
            await vi.advanceTimersByTimeAsync(BANNER_DELAY_MS);
            expect(root.bannerVisible).toBe(true);
            failAgents(false);
            feeds.at(-1)!('connected');
            await settle();
            expect(root.bannerVisible).toBe(false);
            expect(root.sessionForTransport(peer.transport)?.syncStatus).toBe('connected');
            expect(peer.agentsStatus).toBe('ready');
        } finally {
            root.dispose();
        }
    });

    it('retries a failed first device snapshot on desktop without a wake or manual retry', async () => {
        const { root, peer, failSnapshots } = await setup({ desktop: true, failFirstSnapshot: true });
        try {
            expect(peer.phase).toBe('unreachable');
            failSnapshots(false);
            await vi.advanceTimersByTimeAsync(2000);
            expect(peer.phase).toBe('ready');
            expect(peer.projects.some(project => project.id === FIXTURE_PROJECT_ID)).toBe(true);
        } finally {
            root.dispose();
        }
    });

    it('shows the run device permissions and applies a profile to connected daemons from the web app', async () => {
        const { root, peer, remoteBase } = await setup();
        try {
            expect(root.profilesForProject(FIXTURE_PROJECT_ID).safe?.permissions).toBe('ask');
            const preferences = {
                ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')),
                permissions: 'accept-edits' as const,
            };
            expect(await root.applyAutopilotProfileToAll('safe', preferences)).toBe(true);
            expect((await remoteBase.getRootSnapshot()).autopilotProfiles?.safe?.permissions).toBe('accept-edits');
            expect(root.sessionForTransport(peer.transport)?.autopilotProfiles.safe?.permissions).toBe('accept-edits');
        } finally {
            root.dispose();
        }
    });

    it('selects the shared Space key when opening an existing project on another device', async () => {
        const { root, peer } = await setup();
        try {
            const project = peer.projects.find(project => project.id === FIXTURE_PROJECT_ID)!;
            const spaceKey = keyOf(root.allSharedSpaces[0]!);
            expect(
                (
                    await root.addProject(
                        { folders: project.folders.map(folder => folder.path) },
                        {
                            daemonId: peer.daemonId,
                        }
                    )
                ).ok
            ).toBe(true);
            expect(root.selectedProjectId).toBe(spaceKey);
            expect(root.projectUi(spaceKey).draftDaemonId).toBe(peer.daemonId);
            await root.refreshSharedSpaces();
            expect(root.selectedProjectId).toBe(spaceKey);
        } finally {
            root.dispose();
        }
    });

    it('shows a device notice once and skips notices older than its snapshot', async () => {
        const { root, peer, notify, emit } = await setup();
        try {
            const event = {
                at: Date.now(),
                cursor: peer.cursor + 1,
                projectId: FIXTURE_PROJECT_ID,
                data: { type: 'notice' as const, level: 'warn' as const, text: 'Usage limit reached' },
            };
            emit({ ...event, cursor: peer.cursor });
            expect(notify).not.toHaveBeenCalled();
            emit(event);
            emit(event);
            expect(notify).toHaveBeenCalledTimes(1);
            expect(notify).toHaveBeenCalledWith({ level: 'warn', text: 'Macbook Pro: Usage limit reached' });
        } finally {
            root.dispose();
        }
    });

    it('keeps the selected device settings from its snapshot and subsequent feed updates', async () => {
        const { root, peer, remoteBase } = await setup();
        try {
            expect({
                worktreeStart: root.sessionForTransport(peer.transport)?.worktreeStart,
                autopilotProfiles: root.sessionForTransport(peer.transport)?.autopilotProfiles,
            }).toMatchObject({
                worktreeStart: 'base',
                autopilotProfiles: { safe: { permissions: 'ask' } },
            });
            await remoteBase.command({ type: 'settings.setWorktreeStart', value: 'checkout' });
            await remoteBase.command({
                type: 'settings.setAutopilotProfiles',
                profiles: {
                    safe: { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')), permissions: 'full' },
                },
            });
            await settle();
            expect({
                worktreeStart: root.sessionForTransport(peer.transport)?.worktreeStart,
                autopilotProfiles: root.sessionForTransport(peer.transport)?.autopilotProfiles,
            }).toMatchObject({
                worktreeStart: 'checkout',
                autopilotProfiles: { safe: { permissions: 'full' } },
            });
        } finally {
            root.dispose();
        }
    });

    it('runs one resync per device reconnect however many signals report it', async () => {
        const { root, peer, feeds, snapshots, hold } = await setup();
        try {
            expect(peer.phase).toBe('ready');
            const before = snapshots();
            const release = hold();

            // The feed reports a gap, then the status flaps and reports it again while the first resync still reads.
            feeds.at(-1)!('resync');
            feeds.at(-1)!('resync');
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'connected' });
            await settle();
            expect(snapshots()).toBe(before + 1);

            release();
            await settle();
            expect(peer.phase).toBe('ready');
            expect(snapshots()).toBe(before + 1);
        } finally {
            root.dispose();
        }
    });

    it('resumes a short outage from its feed cursor without replacing cached chats', async () => {
        const { root, peer, remoteBase, snapshots } = await setup();
        try {
            const state = peer.states.get(FIXTURE_PROJECT_ID)!;
            const chats = state.chats;
            const before = snapshots();
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline' });
            const result = await remoteBase.command({
                type: 'chat.create',
                projectId: FIXTURE_PROJECT_ID,
                title: 'Created during the outage',
            });
            expect(result.ok).toBe(true);

            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'connected' });
            await settle();

            expect(peer.phase).toBe('ready');
            expect(snapshots()).toBe(before + 1);
            expect(state.chats).toBe(chats);
            expect([...state.chats.values()].filter(chat => chat.title === 'Created during the outage')).toHaveLength(
                1
            );
            expect(
                [...root.activity.chats.values()].filter(chat => chat.title === 'Created during the outage')
            ).toHaveLength(1);

            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline' });
            await root.openEnrolledDaemon({
                connectionId: TEAM_BACKEND.id,
                machineId: 'mach_remote',
                backendId: TEAM_BACKEND.backendId!,
            });
            await settle();
            expect([...state.chats.values()].filter(chat => chat.title === 'Created during the outage')).toHaveLength(
                1
            );
            expect(snapshots()).toBe(before + 2);
        } finally {
            root.dispose();
        }
    });

    it('shows the last state only once the device answers the resumed feed', async () => {
        const { root, peer, feeds, holdFeeds, snapshots } = await setup();
        try {
            const before = snapshots();
            const shown = root.activity.chats.size;
            expect(shown).toBeGreaterThan(0);
            holdFeeds(true);
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline' });
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'connected' });
            await settle();
            expect([peer.phase, root.activity.chats.size]).toEqual(['unreachable', 0]);

            // The link drops again before the answer: the next try goes on from the same place, once.
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline' });
            const subscribed = feeds.length;
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'connected' });
            const opened = root.openEnrolledDaemon({
                connectionId: TEAM_BACKEND.id,
                machineId: 'mach_remote',
                backendId: TEAM_BACKEND.backendId!,
            });
            await settle();
            expect(feeds).toHaveLength(subscribed + 1);

            feeds.at(-1)!('connected');
            expect((await opened).phase).toBe('ready');
            expect(root.activity.chats.size).toBe(shown);
            expect(snapshots()).toBe(before + 1);
        } finally {
            root.dispose();
        }
    });

    it('never shows the last state when the device has discarded the cursor', async () => {
        const { root, peer, feeds, holdFeeds, hold } = await setup();
        try {
            holdFeeds(true);
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline' });
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'connected' });
            const release = hold();
            feeds.at(-1)!('resync');
            await settle();
            expect([peer.phase, root.activity.chats.size]).toEqual(['unreachable', 0]);

            release();
            await settle();
            expect(peer.phase).toBe('ready');
            expect(root.activity.chats.size).toBeGreaterThan(0);
        } finally {
            root.dispose();
        }
    });

    it('retries interrupted agent metadata when the retained feed resumes', async () => {
        const { root, peer, failAgents } = await setup();
        try {
            failAgents(true);
            await root.refreshPeerAgents(peer);
            expect(peer.agentsStatus).toBe('failed');
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline' });
            failAgents(false);

            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'connected' });
            await settle();

            expect(peer.agentsStatus).toBe('ready');
            expect(peer.agents.length).toBeGreaterThan(0);
        } finally {
            root.dispose();
        }
    });

    it('reloads authoritative state when the resumed feed has discarded its cursor', async () => {
        const { root, peer, remoteBase, snapshots, expireNextFeed } = await setup();
        try {
            const before = snapshots();
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline' });
            await remoteBase.command({
                type: 'chat.create',
                projectId: FIXTURE_PROJECT_ID,
                title: 'Created beyond the retained feed',
            });
            expireNextFeed();

            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'connected' });
            await settle();

            expect(peer.phase).toBe('ready');
            expect(snapshots()).toBe(before + 1);
            const chats = [...peer.states.get(FIXTURE_PROJECT_ID)!.chats.values()];
            expect(chats.filter(chat => chat.title === 'Created beyond the retained feed')).toHaveLength(1);
            expect(
                [...root.activity.chats.values()].filter(chat => chat.title === 'Created beyond the retained feed')
            ).toHaveLength(1);
        } finally {
            root.dispose();
        }
    });

    it('starts a new resync after an offline spell cancels the running one', async () => {
        const { root, peer, feeds, snapshots, hold } = await setup();
        try {
            const before = snapshots();
            const release = hold();
            feeds.at(-1)!('resync');
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline' });
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'connected' });
            await settle();
            expect(snapshots()).toBe(before + 2);
            release();
            await settle();
            expect(peer.phase).toBe('ready');
        } finally {
            root.dispose();
        }
    });

    it('coalesces wakes and forces device retries at most once per cooldown', async () => {
        const { root, peer, wakes, ensures } = await setup();
        try {
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline', error: 'down' });
            const retry = vi.spyOn(root, 'retryOfflineEnrolledDaemons');

            root.wake('resume');
            root.wake('online');
            root.wake('online');
            const forced = () => retry.mock.calls.filter(([force]) => force).length;
            expect(wakes).toHaveBeenCalledTimes(1);
            expect(forced()).toBe(1);

            // The wakes that came within the window run once at its end, without forcing the retry again.
            await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
            expect(wakes).toHaveBeenCalledTimes(2);
            expect(forced()).toBe(1);

            // A quiet window ends without another pass.
            await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
            expect(wakes).toHaveBeenCalledTimes(2);
            expect(ensures.length).toBeGreaterThan(1);
        } finally {
            root.dispose();
        }
    });

    it('lets a visible tab probe the sockets once per window without retrying devices', async () => {
        const { root, peer, wakes } = await setup();
        try {
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline', error: 'down' });
            const retry = vi.spyOn(root, 'retryOfflineEnrolledDaemons');
            root.wake('visible');
            root.wake('visible');
            await settle();
            expect(wakes).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
            expect(wakes).toHaveBeenCalledTimes(2);
            // Only the cheap shared-Space refresh runs, whose own cooldown-bound retry is the periodic one.
            expect(retry).not.toHaveBeenCalledWith(true);

            // A full wake queued behind a visible one still retries the devices at the end of the window.
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline', error: 'down' });
            root.wake('visible');
            root.wake('online');
            await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS);
            expect(retry).toHaveBeenCalledWith(true);
        } finally {
            root.dispose();
        }
    });

    it('retries a resync that joined an expired-state open which then failed', async () => {
        const { root, peer, snapshots, hold, failSnapshots } = await setup();
        try {
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline', error: 'down' });
            expect(peer.phase).toBe('unreachable');
            await vi.advanceTimersByTimeAsync(ENROLLED_OFFLINE_STALE_MS);
            const release = hold();
            failSnapshots(true);
            const opening = root.openEnrolledDaemon({
                connectionId: TEAM_BACKEND.id,
                machineId: 'mach_remote',
                backendId: TEAM_BACKEND.backendId!,
            });
            await settle();
            const before = snapshots();
            // The device reports connected while the open still reads: the resync joins the open.
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'connected' });
            await settle();
            expect(snapshots()).toBe(before);

            release();
            await opening;
            await settle();
            expect(peer.phase).toBe('unreachable');

            failSnapshots(false);
            await vi.advanceTimersByTimeAsync(2000);
            expect(snapshots()).toBe(before + 1);
            expect(peer.phase).toBe('ready');
        } finally {
            root.dispose();
        }
    });

    it('clears the offline-stale expiry timer immediately when reconnecting into feed catch-up', async () => {
        const { root, peer, feeds, holdFeeds } = await setup();
        try {
            const shown = root.activity.chats.size;
            expect(shown).toBeGreaterThan(0);
            holdFeeds(true);

            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'offline' });
            await vi.advanceTimersByTimeAsync(ENROLLED_OFFLINE_STALE_MS - 1000);
            expect(peer.offlineStale).toBe(false);

            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'connected' });
            await settle();

            // Crossing the original 30 s deadline while catch-up is still in flight must not wipe Space states.
            await vi.advanceTimersByTimeAsync(2000);
            expect([peer.offlineStale, peer.states.size > 0]).toEqual([false, true]);

            feeds.at(-1)!('connected');
            await settle();
            expect([peer.phase, peer.offlineStale, root.activity.chats.size]).toEqual(['ready', false, shown]);
        } finally {
            root.dispose();
        }
    });

    it('marks a tunneled peer offline and expires stale state once its feed drops and the directory reports it offline', async () => {
        const { root, peer, feeds, wakes, backends, setMachineOnline } = await setup();
        const stopLinks = root.watchLinks();
        try {
            const uiId = keyOf(root.allSharedSpaces[0]!);
            root.selectProject(uiId, { instant: true });
            await settle();
            expect(peer.states.size).toBeGreaterThan(0);

            // Directory turns offline while the socket still looks live: probe the tunneled socket immediately.
            setMachineOnline(false);
            await backends.refresh();
            await settle();
            expect(wakes).toHaveBeenCalledTimes(1);
            expect(root.daemons.entryOf(peer.daemonId)?.status).toBe('connected');

            // Once the feed drops while the directory says offline, mark the peer offline and hide its activity.
            feeds.at(-1)!('reconnecting');
            expect([root.daemons.entryOf(peer.daemonId)?.status, peer.phase, root.activity.chats.size]).toEqual([
                'offline',
                'unreachable',
                0,
            ]);

            // After the offline grace window, stale Space state clears and stays cleared on subsequent Space preparation.
            await vi.advanceTimersByTimeAsync(ENROLLED_OFFLINE_STALE_MS);
            expect([peer.offlineStale, peer.states.size]).toEqual([true, 0]);
            root.prepareProject(uiId);
            await backends.refresh();
            await settle();
            expect([peer.offlineStale, peer.states.size]).toEqual([true, 0]);
        } finally {
            stopLinks();
            root.dispose();
        }
    });

    it('marks an already-reconnecting peer offline when a fresh directory refresh reports it offline', async () => {
        const { root, peer, feeds, backends, setMachineOnline } = await setup();
        const stopLinks = root.watchLinks();
        try {
            feeds.at(-1)!('reconnecting');
            expect(root.daemons.entryOf(peer.daemonId)?.status).toBe('connected');

            setMachineOnline(false);
            await backends.refresh();
            await settle();

            expect([root.daemons.entryOf(peer.daemonId)?.status, peer.phase, root.activity.chats.size]).toEqual([
                'offline',
                'unreachable',
                0,
            ]);
        } finally {
            stopLinks();
            root.dispose();
        }
    });

    it('marks a tunneled peer offline when feed recovery reloads against an offline machine', async () => {
        const { root, peer, feeds, failSnapshots } = await setup();
        try {
            failSnapshots(new TransportError('The machine is offline', 409));
            feeds.at(-1)!('reconnecting');
            expect(root.daemons.entryOf(peer.daemonId)?.status).toBe('connected');

            await vi.advanceTimersByTimeAsync(FEED_RECOVERY_MS);
            await settle();
            expect([root.daemons.entryOf(peer.daemonId)?.status, peer.phase, root.activity.chats.size]).toEqual([
                'offline',
                'unreachable',
                0,
            ]);
        } finally {
            root.dispose();
        }
    });

    it('marks an enrolled peer offline when loading a Space snapshot fails with a machine connectivity error and reloads it on warm resume', async () => {
        const { root, peer, failProjectSnapshots } = await setup();
        try {
            const uiId = keyOf(root.allSharedSpaces[0]!);
            failProjectSnapshots(new TransportError('Bad request', 400));
            root.selectProject(uiId, { instant: true });
            await settle();
            expect(root.daemons.entryOf(peer.daemonId)?.status).toBe('connected');

            failProjectSnapshots(new TransportError('The machine is offline', 409));
            await peer.states.get(FIXTURE_PROJECT_ID)!.load();
            await settle();

            expect([root.daemons.entryOf(peer.daemonId)?.status, peer.phase, root.activity.chats.size]).toEqual([
                'offline',
                'unreachable',
                0,
            ]);

            // Reconnecting within the grace window retries the failed Space state instead of leaving it stuck failed.
            failProjectSnapshots(undefined);
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'connected' });
            await settle();
            expect([
                root.daemons.entryOf(peer.daemonId)?.status,
                peer.phase,
                peer.states.get(FIXTURE_PROJECT_ID)?.status,
            ]).toEqual(['connected', 'ready', 'ready']);
        } finally {
            root.dispose();
        }
    });

    it('ignores a stale pre-reconnect offline directory snapshot on transient feed reconnect until a newer directory read arrives', async () => {
        const { root, peer, feeds, backends, setMachineOnline } = await setup();
        const stopLinks = root.watchLinks();
        try {
            setMachineOnline(false);
            await backends.refresh();
            feeds.at(-1)!('reconnecting');
            expect(root.daemons.entryOf(peer.daemonId)?.status).toBe('offline');

            // Peer reconnects before the post-wake directory refresh finishes, then sees a transient feed blip.
            root.applyWorkspaceStatus({ daemonId: peer.daemonId, status: 'connected' });
            await settle();
            expect(root.daemons.entryOf(peer.daemonId)?.status).toBe('connected');

            feeds.at(-1)!('reconnecting');
            expect(root.daemons.entryOf(peer.daemonId)?.status).toBe('connected');

            // A fresh directory read confirming the machine is still offline transitions the reconnecting peer offline.
            await backends.refresh();
            await settle();
            expect(root.daemons.entryOf(peer.daemonId)?.status).toBe('offline');
        } finally {
            stopLinks();
            root.dispose();
        }
    });
});
