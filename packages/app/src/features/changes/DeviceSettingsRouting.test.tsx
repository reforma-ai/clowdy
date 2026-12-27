// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { ProjectProvider, ProjectUiProvider, RootStore, RootStoreProvider } from '../../stores';
import { Backends } from '../backends/backendsStore';
import { fixtureBackends } from '../backends/fixtureBackends';
import { CommitBox } from './CommitBox';
import { PUBLISH_REPOSITORY_TEXT } from './changesActions';
import { GitHubSetup } from './GitHubSetup';
import { GitLabSetup } from './GitLabSetup';
import { type GitPlaceKey, gitFactsOf, type PlaceFacts } from './gitFacts';
import { placeChangesOf } from './PlaceChanges';
import { RemoteMenu } from './RemoteMenu';

import type { BackendMachineView, GitStatus, Project, RootSnapshot } from '@clowdy/protocol';
import type { BackendConnection, BackendsBridge, BackendWorkspaceBinding } from '../../bridge/backends';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function setupDeviceSpace({ withLocalProject }: { withLocalProject: boolean }) {
    const localTransport = new FixtureTransport({ data: createFixtureData() });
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
            title: 'Remote work',
            mode: 'default',
            createdAt: 200,
            updatedAt: 200,
        },
    ];
    const remoteBase = new FixtureTransport({
        data: remoteData,
        gitWrites: { github: 'not_signed_in', remote: 'no_origin' },
    });
    const remoteStatus: GitStatus = {
        isRepository: true,
        head: { kind: 'branch', name: 'main', commit: 'a'.repeat(40) },
        origin: false,
        base: {
            state: 'ready',
            name: 'main',
            commit: 'a'.repeat(40),
            mergeBase: 'a'.repeat(40),
            ahead: 0,
            behind: 0,
            commits: [],
        },
        entries: [{ path: 'README.md', unstaged: 'modified' }],
    };
    const remoteWrapped = overrideTransport(remoteBase, {
        isLocal: false,
        getRootSnapshot: async (): Promise<RootSnapshot> => ({
            home: '/home/build',
            projects: [remoteProject],
            spaceLinks: [{ projectId: 'prj_remote', backendId: 'backend_team', spaceId: 'space_site' }],
            cursor: 1,
        }),
        getGitStatus: async () => remoteStatus,
        getGitChanges: async () => ({
            isRepository: true as const,
            scope: 'uncommitted' as const,
            files: [],
            fileCount: 0,
            additions: 0,
            deletions: 0,
            statsComplete: true,
        }),
        getAgents: async () => [],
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
            if (method === 'GET' && path === '/v1/machines') return { ok: true, status: 200, body: [remoteMachine] };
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
        createEnrolledTransport: () => remoteWrapped,
    });
    const started = backends.start(bridge);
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
            root.projectBindings(uiProject.id).some(binding => !binding.isLocal && binding.state?.status === 'ready')
        ).toBe(true)
    );
    const binding = root.projectBindings(uiProject.id).find(candidate => !candidate.isLocal)!;
    runInAction(() => root.ui.forProject(uiProject.id).openChat('cht_remote_1'));

    return {
        root,
        uiProjectId: uiProject.id,
        binding,
        stop: () => {
            started.stop();
            root.dispose();
        },
    };
}

describe('Changes settings buttons route to the active device', () => {
    let container: HTMLDivElement;
    let reactRoot: Root;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
    });

    afterEach(async () => {
        for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
        act(() => reactRoot.unmount());
        container.remove();
        vi.restoreAllMocks();
    });

    it.each([
        ['with a local project', true],
        ['without a local project', false],
    ])(
        'GitHubSetup, GitLabSetup, CommitBox and RemoteMenu select the remote device in Settings (%s)',
        async (_label, withLocalProject) => {
            const setup = await setupDeviceSpace({ withLocalProject });
            try {
                const { root, binding, uiProjectId } = setup;
                const ui = root.ui.forProject(uiProjectId);
                const key: GitPlaceKey = { projectId: binding.project.id, folderId: 'fld_remote' };
                const stubFacts = {
                    key,
                    access: 'not_signed_in',
                    pullRequest: { loading: false },
                } as PlaceFacts;

                // 1. GitHubSetup
                runInAction(() => {
                    root.ui.setSettingsDaemonId(root.daemons.primaryId);
                    root.ui.closeSettings();
                });
                await act(async () =>
                    reactRoot.render(
                        <RootStoreProvider value={root}>
                            <PlaceTransportProvider value={binding.transport}>
                                <GitHubSetup facts={stubFacts} />
                            </PlaceTransportProvider>
                        </RootStoreProvider>
                    )
                );
                const ghButton = [...container.querySelectorAll('button')].find(btn =>
                    btn.textContent?.includes('Set up GitHub')
                )!;
                await act(async () => ghButton.click());
                expect(root.ui.settingsOpen).toBe(true);
                expect(root.ui.settingsPage).toBe('source-control');
                expect(root.ui.settingsDaemonId).toBe(binding.daemonId);

                // 2. GitLabSetup
                runInAction(() => {
                    root.ui.setSettingsDaemonId(root.daemons.primaryId);
                    root.ui.closeSettings();
                });
                await act(async () =>
                    reactRoot.render(
                        <RootStoreProvider value={root}>
                            <PlaceTransportProvider value={binding.transport}>
                                <GitLabSetup facts={stubFacts} />
                            </PlaceTransportProvider>
                        </RootStoreProvider>
                    )
                );
                const glButton = [...container.querySelectorAll('button')].find(btn =>
                    btn.textContent?.includes('Set up GitLab')
                )!;
                await act(async () => glButton.click());
                expect(root.ui.settingsOpen).toBe(true);
                expect(root.ui.settingsPage).toBe('source-control');
                expect(root.ui.settingsDaemonId).toBe(binding.daemonId);

                // 3. CommitBox commit message generation setup button
                const facts = gitFactsOf(binding.transport).of(key);
                const stopFacts = gitFactsOf(binding.transport).observe(key);
                const model = placeChangesOf(binding.transport, facts);
                const place = { folder: binding.project.folders[0]! };
                await vi.waitFor(() => expect(facts.status.value?.isRepository).toBe(true));

                runInAction(() => {
                    root.ui.setSettingsDaemonId(root.daemons.primaryId);
                    root.ui.closeSettings();
                });
                await act(async () =>
                    reactRoot.render(
                        <RootStoreProvider value={root}>
                            <ProjectUiProvider value={ui}>
                                <ProjectProvider value={binding.state!}>
                                    <PlaceTransportProvider value={binding.transport}>
                                        <CommitBox model={model} place={place} />
                                    </PlaceTransportProvider>
                                </ProjectProvider>
                            </ProjectUiProvider>
                        </RootStoreProvider>
                    )
                );
                const generateBtn = await vi.waitFor(() => {
                    const btn = container.querySelector<HTMLButtonElement>(
                        'button[aria-label="Generate commit message"]'
                    );
                    expect(btn).not.toBeNull();
                    return btn!;
                });
                await act(async () => generateBtn.click());
                expect(root.ui.settingsOpen).toBe(true);
                expect(root.ui.settingsPage).toBe('source-control');
                expect(root.ui.settingsDaemonId).toBe(binding.daemonId);

                // 4. RemoteMenu -> PublishRepositoryDialog -> openSettings
                runInAction(() => {
                    root.ui.setSettingsDaemonId(root.daemons.primaryId);
                    root.ui.closeSettings();
                });
                await act(async () =>
                    reactRoot.render(
                        <RootStoreProvider value={root}>
                            <ProjectUiProvider value={ui}>
                                <ProjectProvider value={binding.state!}>
                                    <PlaceTransportProvider value={binding.transport}>
                                        <RemoteMenu facts={facts} folderPath="/home/build/site" />
                                    </PlaceTransportProvider>
                                </ProjectProvider>
                            </ProjectUiProvider>
                        </RootStoreProvider>
                    )
                );
                const syncRoot = container.querySelector('[data-sync]');
                expect(syncRoot?.getAttribute('data-sync')).toBe('publish_repository');
                const publishBtn = container.querySelector<HTMLButtonElement>(
                    `button[aria-label="${PUBLISH_REPOSITORY_TEXT.action}"]`
                )!;
                expect(publishBtn).not.toBeNull();
                await act(async () => publishBtn.click());
                const modalSetupBtn = await vi.waitFor(() => {
                    const btn = [...document.querySelectorAll('button')].find(item =>
                        item.textContent?.includes(m.desktop_git_publish_opensettings())
                    );
                    expect(btn).toBeDefined();
                    return btn as HTMLButtonElement;
                });
                await act(async () => modalSetupBtn.click());
                expect(root.ui.settingsOpen).toBe(true);
                expect(root.ui.settingsPage).toBe('source-control');
                expect(root.ui.settingsDaemonId).toBe(binding.daemonId);

                stopFacts();
            } finally {
                setup.stop();
            }
        }
    );

    it('refreshes an idle GitHub or GitLab store on this computer too (not only on other devices)', async () => {
        const localTransport = new FixtureTransport({ data: createFixtureData() });
        const root = new RootStore(localTransport);
        await root.load();
        const ghRefresh = vi.spyOn(root.github, 'refresh').mockResolvedValue(undefined);
        const glRefresh = vi.spyOn(root.gitlab, 'refresh').mockResolvedValue(undefined);
        runInAction(() => {
            (root.github as { status: string }).status = 'idle';
            (root.gitlab as { status: string }).status = 'idle';
        });
        const stubFacts = {
            key: { projectId: FIXTURE_PROJECT_ID, folderId: 'fld_car_rental' },
            access: 'no_gh',
            pullRequest: { loading: false },
        } as PlaceFacts;
        try {
            await act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <GitHubSetup facts={stubFacts} />
                        <GitLabSetup facts={stubFacts} />
                    </RootStoreProvider>
                )
            );
            expect(ghRefresh).toHaveBeenCalledTimes(1);
            expect(glRefresh).toHaveBeenCalledTimes(1);
        } finally {
            root.dispose();
        }
    });
});
