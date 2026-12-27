// @vitest-environment happy-dom
import { runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { RootStore, RootStoreProvider } from '../../stores';
import { Backends } from '../backends/backendsStore';
import { fixtureBackends } from '../backends/fixtureBackends';
import { type RailChanges, useChangesSummary } from './useChangesSummary';

import type { BackendMachineView, GitStatus, Project, RootSnapshot } from '@clowdy/protocol';
import type { BackendConnection, BackendsBridge, BackendWorkspaceBinding } from '../../bridge/backends';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeRemoteGitStatus(branch: string): GitStatus {
    return {
        isRepository: true,
        head: { kind: 'branch', name: branch, commit: 'a'.repeat(40) },
        origin: true,
        upstream: { name: `origin/${branch}`, ahead: 0, behind: 0 },
        base: {
            state: 'ready',
            name: 'main',
            commit: 'a'.repeat(40),
            mergeBase: 'a'.repeat(40),
            ahead: 1,
            behind: 0,
            commits: [],
        },
        entries: [],
    };
}

describe('useChangesSummary with a second device', () => {
    let container: HTMLDivElement;
    let reactRoot: Root;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
    });

    afterEach(() => {
        act(() => reactRoot.unmount());
        container.remove();
        vi.restoreAllMocks();
    });

    it.each([
        ['with a local project and panelPlace override', true],
        ['without a local project', false],
    ])('reads branch pull requests from the active device transport (%s)', async (_label, withLocalProject) => {
        const localTransport = new FixtureTransport({ data: createFixtureData() });
        const localPrRead = vi.spyOn(localTransport, 'getGitBranchPullRequests');

        const remoteProject: Project = {
            id: 'prj_remote',
            name: 'Remote Site',
            folders: [{ id: 'fld_remote', path: '/home/build/site' }],
            taskPrefix: 'REM',
            settings: {},
            createdAt: 100,
            position: 0,
        };
        const remoteData = createFixtureData();
        remoteData.projects = [remoteProject];
        remoteData.chats = [
            {
                id: 'cht_remote_1',
                projectId: 'prj_remote',
                folderId: 'fld_remote',
                title: 'Remote PR work',
                mode: 'default',
                createdAt: 200,
                updatedAt: 200,
            },
        ];
        const remoteBase = new FixtureTransport({ data: remoteData });
        const remotePrRead = vi.fn(async () => ({
            branch: 'feat/device-pr',
            access: 'ready' as const,
            pullRequests: [
                {
                    number: 42,
                    title: 'Ship device parity',
                    url: 'https://github.com/acme/site/pull/42',
                    state: 'open' as const,
                    head: 'feat/device-pr',
                    base: 'main',
                    updatedAt: Date.now(),
                },
            ],
        }));
        const remoteTransport = overrideTransport(remoteBase, {
            isLocal: false,
            getRootSnapshot: async (): Promise<RootSnapshot> => ({
                home: '/home/build',
                projects: [remoteProject],
                spaceLinks: [{ projectId: 'prj_remote', backendId: 'backend_team', spaceId: 'space_site' }],
                cursor: 1,
            }),
            getGitStatus: async () => makeRemoteGitStatus('feat/device-pr'),
            getGitPullRequest: async () => ({ isRepository: true as const, access: 'ready' as const }),
            getGitBranchPullRequests: remotePrRead,
        });

        const connection: BackendConnection = {
            id: 'team',
            kind: 'remote',
            name: 'Design team',
            url: 'https://backend.example:8443',
            backendId: 'backend_team',
            user: { id: 'user_max', name: 'Max' },
            ca: null,
            status: 'connected',
        };
        const remoteMachine: BackendMachineView = {
            id: 'machine_build',
            name: 'Build box',
            ownerUserId: 'user_max',
            platform: 'linux',
            arch: 'x64',
            capabilities: null,
            online: true,
            lastSeenAt: Date.now(),
            workspace: { access: 'owner' },
        };
        const bridge: BackendsBridge = {
            ...fixtureBackends(),
            list: async () => [connection],
            request: (async ({ method, path }) => {
                if (method === 'GET' && path === '/v1/machines')
                    return { ok: true, status: 200, body: [remoteMachine] };
                if (method === 'GET' && path === '/v1/teams')
                    return { ok: true, status: 200, body: [{ id: 'team_design', name: 'Design team' }] };
                return { ok: false, status: 404, error: { code: 'not_found', message: 'Not found' } };
            }) as BackendsBridge['request'],
        };

        const backends = new Backends();
        const root = new RootStore(localTransport, {
            backends,
            ensureWorkspace: async ({ connectionId, machineId }): Promise<BackendWorkspaceBinding> => ({
                daemonId: `enrolled:${connectionId}:${machineId}`,
                url: 'http://127.0.0.1:49999',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: () => remoteTransport,
        });
        const started = backends.start(bridge);
        try {
            await started.loaded;
            await backends.refreshDirectory(backends.connectionOf('team')!);
            runInAction(() => {
                backends.worker = {
                    memberships: [
                        {
                            backendId: 'backend_team',
                            machineId: 'machine_mac',
                            url: 'https://backend.example:8443',
                            pinnedCa: false,
                        },
                    ],
                    links: withLocalProject
                        ? [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_team', spaceId: 'space_site' }]
                        : [],
                };
            });
            await root.load();
            if (!withLocalProject) {
                runInAction(() => {
                    root.sharedSpaces = [
                        {
                            connection: backends.connectionOf('team')!,
                            space: { id: 'space_site', name: 'Remote Site', teamId: 'team_design' },
                        },
                    ];
                });
            }
            const uiProject = root.navigationProjects.find(
                project => root.spaceForUiProject(project.id)?.spaceId === 'space_site'
            )!;
            root.selectProject(uiProject.id, { instant: true });
            await vi.waitFor(() =>
                expect(
                    root
                        .projectBindings(uiProject.id)
                        .some(binding => !binding.isLocal && binding.state?.status === 'ready')
                ).toBe(true)
            );
            runInAction(() => {
                const ui = root.ui.forProject(uiProject.id);
                if (withLocalProject) {
                    // Main chat stays local while the side panel explicitly targets the remote folder.
                    ui.openChat('c-1');
                    ui.setSidePanelPlace({ folder: remoteProject.folders[0]! });
                } else {
                    ui.openChat('cht_remote_1');
                }
            });

            let latest: RailChanges | undefined;
            const Probe = observer(function Probe() {
                latest = useChangesSummary(true);
                return null;
            });

            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <Probe />
                    </RootStoreProvider>
                )
            );

            await vi.waitFor(() => expect(latest?.pullRequest).toBe(true));
            expect(latest?.dot).toEqual({ tone: 'success', label: 'Open PR #42' });
            expect(remotePrRead).toHaveBeenCalledWith('prj_remote', 'fld_remote', 'feat/device-pr', 'badge');
            expect(localPrRead).not.toHaveBeenCalledWith('prj_remote', 'fld_remote', 'feat/device-pr', 'badge');
        } finally {
            started.stop();
            root.dispose();
        }
    });
});
