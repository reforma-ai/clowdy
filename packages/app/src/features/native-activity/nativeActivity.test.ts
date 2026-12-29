// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';

import { parseNativeActivitySnapshot } from '../../bridge/nativeActivity';
import { createFixtureData } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { RootStore } from '../../stores/RootStore';
import { Backends } from '../backends/backendsStore';
import { keyOf } from '../backends/sharedSpaceDirectory';
import { CLOUD_IN, mockBackends, ok } from '../backends/testing';
import { notificationPreferences } from '../notifications/notificationPreferences';
import { nativeActivitySnapshot, openNativeActivity, watchNativeActivity } from './nativeActivity';

import type { Project, Run } from '@clowdy/protocol';
import type { NativeActivitySnapshot } from '../../bridge/nativeActivity';

describe('native activity publisher', () => {
    it('publishes exclusive placement changes and removes its listener on disposal', async () => {
        const updates: NativeActivitySnapshot[] = [];
        const stopOpen = vi.fn();
        const previous = window.desktop;
        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: {
                platform: 'darwin',
                nativeActivity: {
                    update: async (snapshot: NativeActivitySnapshot) => {
                        updates.push(snapshot);
                    },
                    onOpen: () => stopOpen,
                },
            },
        });
        const root = new RootStore(new FixtureTransport(), { storage: { getItem: () => null, setItem: () => {} } });
        notificationPreferences.setIndicator('header');
        const stop = watchNativeActivity(root);
        try {
            expect(updates.at(-1)?.enabled).toBe(false);
            notificationPreferences.setIndicator('menu-bar');
            await vi.waitFor(() => expect(updates.at(-1)?.enabled).toBe(true));
            notificationPreferences.setIndicator('hidden');
            await vi.waitFor(() => expect(updates.at(-1)?.enabled).toBe(false));
        } finally {
            stop();
            root.dispose();
            notificationPreferences.setIndicator('header');
            Object.defineProperty(window, 'desktop', { configurable: true, value: previous });
        }
        expect(stopOpen).toHaveBeenCalledOnce();
    });

    it('routes native settings requests to notifications settings', () => {
        let openSettings: (() => void) | undefined;
        const previous = window.desktop;
        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: {
                platform: 'win32',
                nativeActivity: {
                    update: async () => {},
                    onOpen: () => () => {},
                    onOpenSettings: (listener: () => void) => {
                        openSettings = listener;
                        return () => {};
                    },
                },
            },
        });
        const root = new RootStore(new FixtureTransport(), { storage: { getItem: () => null, setItem: () => {} } });
        const spy = vi.spyOn(root.ui, 'openSettings');
        const stop = watchNativeActivity(root);
        try {
            openSettings?.();
            expect(spy).toHaveBeenCalledWith('notifications');
        } finally {
            stop();
            root.dispose();
            Object.defineProperty(window, 'desktop', { configurable: true, value: previous });
        }
    });

    it('keeps publishing notch placement while clamshelled so main can restore on lid open', async () => {
        const updates: NativeActivitySnapshot[] = [];
        let emitCapabilities: ((caps: { tray: boolean; notch: boolean; dynamicIsland: boolean }) => void) | undefined;
        const previous = window.desktop;
        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: {
                platform: 'darwin',
                nativeActivity: {
                    update: async (snapshot: NativeActivitySnapshot) => {
                        updates.push(snapshot);
                    },
                    onOpen: () => () => {},
                    capabilities: async () => ({ tray: true, notch: true, dynamicIsland: false }),
                    onCapabilitiesChange: (
                        listener: (caps: { tray: boolean; notch: boolean; dynamicIsland: boolean }) => void
                    ) => {
                        emitCapabilities = listener;
                        return () => {};
                    },
                },
            },
        });
        const root = new RootStore(new FixtureTransport(), { storage: { getItem: () => null, setItem: () => {} } });
        notificationPreferences.setCapabilities({ tray: true, notch: true, dynamicIsland: false });
        notificationPreferences.setIndicator('notch');
        const stop = watchNativeActivity(root);
        try {
            await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ enabled: true, placement: 'notch' }));
            emitCapabilities?.({ tray: true, notch: false, dynamicIsland: false });
            await vi.waitFor(() => expect(notificationPreferences.effectiveIndicator()).toBe('menu-bar'));
            expect(updates.at(-1)).toMatchObject({ enabled: true, placement: 'notch' });
        } finally {
            stop();
            root.dispose();
            notificationPreferences.setIndicator('header');
            notificationPreferences.setCapabilities({ tray: false, notch: false, dynamicIsland: false });
            Object.defineProperty(window, 'desktop', { configurable: true, value: previous });
        }
    });

    it('follows the displays with the automatic place and sends island rows only to the island', async () => {
        const updates: NativeActivitySnapshot[] = [];
        const previous = window.desktop;
        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: {
                platform: 'darwin',
                nativeActivity: {
                    update: async (snapshot: NativeActivitySnapshot) => {
                        updates.push(snapshot);
                    },
                    onOpen: () => () => {},
                },
            },
        });
        const root = new RootStore(new FixtureTransport(), { storage: { getItem: () => null, setItem: () => {} } });
        notificationPreferences.setCapabilities({ tray: true, notch: true, dynamicIsland: true, islandDisplay: false });
        notificationPreferences.setIndicator('auto');
        const stop = watchNativeActivity(root);
        try {
            await vi.waitFor(() =>
                expect(updates.at(-1)).toMatchObject({ enabled: true, placement: 'notch', automatic: true })
            );
            expect(updates.at(-1)).not.toHaveProperty('island');
            notificationPreferences.setCapabilities({
                tray: true,
                notch: false,
                dynamicIsland: true,
                islandDisplay: true,
            });
            await vi.waitFor(() =>
                expect(updates.at(-1)).toMatchObject({ enabled: true, placement: 'dynamic-island', island: [] })
            );
            notificationPreferences.setCapabilities({ tray: true, notch: false, dynamicIsland: true });
            await vi.waitFor(() => expect(updates.at(-1)).toMatchObject({ enabled: false, automatic: true }));
        } finally {
            stop();
            root.dispose();
            notificationPreferences.setIndicator('header');
            notificationPreferences.setCapabilities({ tray: false, notch: false, dynamicIsland: false });
            Object.defineProperty(window, 'desktop', { configurable: true, value: previous });
        }
    });

    it.each(['notch', 'dynamic-island'] as const)(
        'publishes and clears the countdown for a question in another Space over %s IPC',
        async placement => {
            const data = createFixtureData();
            const at = Date.now();
            data.runs = data.projects.slice(0, 2).map(
                (project, index): Run => ({
                    id: `run_${index}`,
                    rootRunId: `run_${index}`,
                    projectId: project.id,
                    chatId: `chat_${index}`,
                    role: 'orchestrator',
                    engine: 'codex',
                    name: 'Test',
                    summary: '',
                    status: 'running',
                    createdAt: at,
                })
            );
            data.chats = data.runs.map(run => ({
                id: run.chatId!,
                projectId: run.projectId,
                title: run.name,
                mode: 'default',
                orchestratorRunId: run.id,
                createdAt: at,
                updatedAt: at,
            }));

            let received: NativeActivitySnapshot | undefined;
            const previous = window.desktop;
            Object.defineProperty(window, 'desktop', {
                configurable: true,
                value: {
                    platform: 'darwin',
                    nativeActivity: {
                        update: async (snapshot: NativeActivitySnapshot) => {
                            received = parseNativeActivitySnapshot(structuredClone(snapshot));
                        },
                        onOpen: () => () => {},
                    },
                },
            });
            const root = new RootStore(new FixtureTransport({ data }), {
                storage: { getItem: () => null, setItem: () => {} },
            });
            notificationPreferences.setCapabilities({ tray: true, notch: true, dynamicIsland: true });
            notificationPreferences.setIndicator(placement);
            const stop = watchNativeActivity(root);
            const active = data.runs[1];
            const waiting: Run = { ...active, status: 'waiting_user', awaitingUser: true };
            const autoAnswer = { from: at, at: at + 300_000 };
            const questionEntry = () =>
                received?.groups.find(group => group.projectId === waiting.projectId)?.entries[0];
            const islandQuestion = () => received?.island?.find(group => group.waiting)?.entries[0];
            try {
                await root.load();
                root.selectProject(data.projects[0].id, { instant: true });
                await vi.waitFor(() =>
                    expect(received).toMatchObject({ placement, counts: { working: 2, attention: 0 } })
                );

                root.handleEvent({
                    cursor: 10_000,
                    at,
                    projectId: waiting.projectId,
                    data: { type: 'run.upserted', run: { ...waiting, autoAnswer } },
                });
                await vi.waitFor(() => expect(questionEntry()).toMatchObject({ attention: true, autoAnswer }));
                expect(received?.counts).toMatchObject({ working: 1, attention: 1 });
                if (placement === 'dynamic-island') expect(islandQuestion()).toMatchObject({ autoAnswer });

                root.handleEvent({
                    cursor: 10_001,
                    at,
                    projectId: waiting.projectId,
                    data: { type: 'run.upserted', run: waiting },
                });
                await vi.waitFor(() => expect(questionEntry()?.autoAnswer).toBeUndefined());
                expect(questionEntry()?.attention).toBe(true);
                if (placement === 'dynamic-island') {
                    expect(islandQuestion()).toMatchObject({ tone: 'accent' });
                    expect(islandQuestion()).not.toHaveProperty('autoAnswer');
                }
            } finally {
                stop();
                root.dispose();
                notificationPreferences.setIndicator('header');
                notificationPreferences.setCapabilities({ tray: false, notch: false, dynamicIsland: false });
                Object.defineProperty(window, 'desktop', { configurable: true, value: previous });
            }
        }
    );

    it('includes shared spaces from enrolled peers in native activity groups and opens their chats', async () => {
        const space = { id: 'spc_cloud', teamId: 'team_1', name: 'Cloud Space' };
        const otherSpace = { id: 'spc_other', teamId: 'team_1', name: 'Other Space' };
        const uiId = keyOf({ connection: CLOUD_IN, space });
        const otherUiId = keyOf({ connection: CLOUD_IN, space: otherSpace });
        const remoteProject: Project = {
            id: 'prj_remote',
            name: 'Remote Project',
            folders: [{ id: 'fld_remote', path: '/srv/cloud-space' }],
            taskPrefix: 'CLD',
            settings: {},
            createdAt: 100,
            position: 0,
        };
        const remoteData = createFixtureData();
        remoteData.projects = [remoteProject];
        remoteData.chats = [
            {
                id: 'cht_remote',
                projectId: 'prj_remote',
                folderId: 'fld_remote',
                title: 'Deploy fix',
                mode: 'default',
                createdAt: 200,
                updatedAt: 200,
            },
        ];
        remoteData.runs = [
            {
                id: 'run_remote',
                rootRunId: 'run_remote',
                projectId: 'prj_remote',
                chatId: 'cht_remote',
                role: 'orchestrator',
                engine: 'codex',
                name: 'Deploy fix',
                summary: '',
                status: 'running',
                awaitingUser: false,
                createdAt: 200,
                startedAt: 200,
            },
        ];
        const remoteTransport = overrideTransport(
            Object.assign(new FixtureTransport({ data: remoteData }), { isLocal: false }),
            {
                isLocal: false,
                getRootSnapshot: async () => ({
                    home: '/srv',
                    projects: [remoteProject],
                    spaceLinks: [{ projectId: 'prj_remote', backendId: 'backend_cloud', spaceId: 'spc_cloud' }],
                    activity: {
                        chats: [
                            {
                                id: 'cht_remote',
                                projectId: 'prj_remote',
                                title: 'Deploy fix',
                                orchestratorRunId: 'run_remote',
                            },
                        ],
                        runs: [
                            {
                                id: 'run_remote',
                                rootRunId: 'run_remote',
                                projectId: 'prj_remote',
                                chatId: 'cht_remote',
                                name: 'Deploy fix',
                                summary: '',
                                status: 'running',
                                awaitingUser: false,
                            },
                        ],
                    },
                    cursor: 1,
                }),
            }
        );

        const backends = new Backends();
        const bridge = mockBackends([CLOUD_IN], {
            'GET /v1/machines': ok([
                {
                    id: 'mach_1',
                    name: 'Build box',
                    ownerUserId: 'user_max',
                    platform: 'linux',
                    arch: 'x64',
                    capabilities: null,
                    online: true,
                    lastSeenAt: Date.now(),
                    workspace: { access: 'owner' },
                },
            ]),
            'GET /v1/teams': ok([{ id: 'team_1', name: 'Core', role: 'owner', createdAt: 1 }]),
            'GET /v1/spaces': ok([
                { ...space, createdAt: 1 },
                { ...otherSpace, createdAt: 2 },
            ]),
            'GET /v1/spaces/spc_cloud/tasks': ok({
                revision: 1,
                statuses: [],
                tasks: [],
                labels: [],
                links: [],
            }),
            'GET /v1/spaces/spc_cloud/folders': ok([]),
            'GET /v1/spaces/spc_cloud/assignees': ok([]),
            'GET /v1/spaces/spc_other/tasks': ok({
                revision: 1,
                statuses: [],
                tasks: [],
                labels: [],
                links: [],
            }),
            'GET /v1/spaces/spc_other/folders': ok([]),
            'GET /v1/spaces/spc_other/assignees': ok([]),
        });
        const started = backends.start(bridge);
        await started.loaded;

        const root = new RootStore(new FixtureTransport(), {
            storage: { getItem: () => null, setItem: () => {} },
            backends,
            cloudOnly: true,
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'https://cloud.clowdy.app/v1/machines/mach_1/daemon',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: () => remoteTransport,
        });
        try {
            await backends.refreshDirectory(backends.connectionOf('cloud')!);
            await root.load();
            await root.refreshSharedSpaces(true);
            root.selectProject(uiId, { instant: true });
            await vi.waitFor(() => {
                expect(root.activity.total).toBe(1);
            });
            root.selectProject(otherUiId, { instant: true });
            expect(root.selectedProjectId).toBe(otherUiId);

            const snapshot = nativeActivitySnapshot(root, true);
            expect(snapshot.groups).toHaveLength(1);
            expect(snapshot.groups[0]).toMatchObject({
                projectId: uiId,
                name: 'Cloud Space',
            });
            expect(snapshot.groups[0]?.entries.map(entry => entry.title)).toEqual(['Deploy fix']);

            openNativeActivity(root, snapshot.groups[0]!.entries[0]!.target);
            await vi.waitFor(() => {
                expect(root.selectedProjectId).toBe(uiId);
                expect(root.ui.forProject(uiId).chatId).toBe('cht_remote');
            });
        } finally {
            root.dispose();
            started.stop();
        }
    });
});
