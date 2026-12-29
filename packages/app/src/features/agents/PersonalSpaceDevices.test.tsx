// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createUnavailableTransport } from '../../daemon/config';
import { createFixtureData, FIXTURE_PERSONAL_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { RootStore, RootStoreProvider } from '../../stores';
import { Backends } from '../backends/backendsStore';
import { fixtureBackends } from '../backends/fixtureBackends';
import { refused } from '../backends/testing';
import { press } from '../remote/testing';
import { Screen } from './Screen';

import type { BackendMachineView, Project } from '@clowdy/protocol';
import type { BackendConnection, BackendsBridge } from '../../bridge/backends';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CONNECTION: BackendConnection = {
    id: 'cloud',
    kind: 'remote',
    name: 'Cloud',
    url: 'https://cloud.example',
    backendId: 'backend',
    user: { id: 'user', name: 'Max' },
    ca: null,
    status: 'connected',
};
const FOLDER = { id: 'cloud_personal', spaceId: 'space_personal', name: 'Personal', git: null };
const link = (projectId: string) => ({ projectId, backendId: 'backend', spaceId: 'space_personal' });
const daemonOf = (name: string) => `enrolled:cloud:machine_${name}`;
/** A device from before the Personal Space could open on every device. */
const OUTDATED = 'outdated';
const ObservedScreen = observer(Screen);

describe('the Personal Space on other devices', () => {
    let container: HTMLDivElement;
    let reactRoot: Root;
    let root: RootStore | undefined;
    let stop: (() => void) | undefined;

    beforeEach(() => {
        localStorage.clear();
        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
    });
    afterEach(() => {
        act(() => reactRoot.unmount());
        container.remove();
        root?.dispose();
        stop?.();
        root = stop = undefined;
    });

    /** This computer has the Personal Space. Each other device has a personal project of its own, which joins the Space once it is asked to. */
    async function open(names: readonly string[], linked: readonly string[] = [], cloudOnly = false) {
        const ready = new Set(linked);
        const ensured: { machine: string; body: unknown }[] = [];
        const machines = names.map(
            (name): BackendMachineView => ({
                id: `machine_${name}`,
                name,
                ownerUserId: 'user',
                platform: 'linux',
                arch: 'x64',
                capabilities: null,
                online: true,
                lastSeenAt: 1,
                workspace: { access: 'owner' },
            })
        );
        const projects = new Map(
            names.map((name): [string, Project] => [
                name,
                {
                    id: `prj_${name}`,
                    name: 'Personal',
                    personal: true,
                    folders: [{ id: `fld_${name}`, path: `/home/${name}/Clowdy/Personal` }],
                    taskPrefix: '',
                    settings: {},
                    createdAt: 1,
                    position: 0,
                },
            ])
        );
        const transports = new Map(
            names.map(name => {
                const data = createFixtureData();
                const project = projects.get(name)!;
                data.projects = [project];
                data.chats = [
                    {
                        id: `cht_${name}`,
                        projectId: project.id,
                        folderId: project.folders[0]!.id,
                        title: `Chat of ${name}`,
                        mode: 'default',
                        createdAt: 200,
                        updatedAt: 200,
                    },
                ];
                data.runs = [];
                data.tasks = [];
                const transport = Object.assign(new FixtureTransport({ data }), { isLocal: false });
                return [
                    `machine_${name}`,
                    overrideTransport(transport, {
                        isLocal: false,
                        getRootSnapshot: async () => ({
                            home: `/home/${name}`,
                            projects: [project],
                            spaceLinks: ready.has(name) ? [link(project.id)] : [],
                            cursor: 1,
                        }),
                    }),
                ] as const;
            })
        );
        const bridge: BackendsBridge = {
            ...fixtureBackends(),
            list: async () => [CONNECTION],
            request: (async ({ method, path, body }) => {
                const ok = (value: unknown) => ({ ok: true, status: 200, body: value });
                if (method === 'GET' && path === '/v1/machines') return ok(machines);
                if (method === 'GET' && path === '/v1/spaces/space_personal/folders') return ok([FOLDER]);
                if (method === 'GET' && path === '/v1/teams') return ok([{ id: 'org', name: 'Personal' }]);
                if (cloudOnly && method === 'GET' && path === '/v1/spaces')
                    return ok([
                        { id: 'space_personal', name: 'Personal', teamId: 'org', personal: true, createdAt: 1 },
                    ]);
                const machine = /^\/v1\/machines\/machine_(\w+)\/spaces\/space_personal\/ensure$/.exec(path)?.[1];
                if (method === 'POST' && machine) {
                    ensured.push({ machine, body });
                    if (machine === OUTDATED)
                        return refused('conflict', 'This folder needs an explicit machine mapping', 409);
                    ready.add(machine);
                    return ok({
                        projectId: `prj_${machine}`,
                        folders: [{ id: `fld_${machine}`, backendFolderId: FOLDER.id, name: 'Personal' }],
                    });
                }
                return { ok: false, status: 404, error: { code: 'not_found', message: 'Not found' } };
            }) as BackendsBridge['request'],
        };
        const backends = new Backends();
        const store = new RootStore(
            cloudOnly
                ? createUnavailableTransport('No daemon', false)
                : new FixtureTransport({ data: createFixtureData() }),
            {
                backends,
                cloudOnly,
                ensureWorkspace: async ({ connectionId, machineId }) => ({
                    daemonId: `enrolled:${connectionId}:${machineId}`,
                    url: `http://127.0.0.1/${machineId}`,
                    token: 'token',
                    status: 'connected',
                }),
                createEnrolledTransport: binding => transports.get(`machine_${binding.daemonId.split('machine_')[1]}`)!,
            }
        );
        root = store;
        const started = backends.start(bridge);
        stop = started.stop;
        await started.loaded;
        await backends.refreshDirectory(backends.connectionOf('cloud')!);
        if (!cloudOnly)
            runInAction(() => {
                backends.worker = { memberships: [], links: [link(FIXTURE_PERSONAL_PROJECT_ID)] };
            });
        await store.load();
        if (cloudOnly) await store.refreshSharedSpaces(true);
        const projectId = cloudOnly ? store.navigationProjects[0]!.id : FIXTURE_PERSONAL_PROJECT_ID;
        store.selectProject(projectId, { instant: true });
        await expect.poll(() => names.every(name => store.enrolled.get(daemonOf(name))?.phase === 'ready')).toBe(true);
        const ui = store.ui.forProject(projectId);
        const draw = () =>
            act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={store}>
                        <ObservedScreen />
                    </RootStoreProvider>
                )
            );
        return { store, ui, ensured, draw };
    }

    it('starts a new chat here when there is no other device', async () => {
        const { store, ui, draw } = await open([]);
        ui.openDraft();
        await draw();

        expect(store.spaceMachineChoices(FIXTURE_PERSONAL_PROJECT_ID)).toHaveLength(1);
        expect(container.querySelector('[aria-label^="Machine:"]')).toBeNull();
    });

    it.each([[['studio']], [['studio', 'server']]])('starts a new chat on a picked device out of %j', async names => {
        const { store, ui, ensured, draw } = await open(names);
        ui.openDraft();
        await draw();
        const picked = names.at(-1)!;
        await press(container.querySelector('[aria-label="Machine: This Mac"]')!);
        const items = [...document.querySelectorAll('[role="menuitemradio"]')];
        expect(items.map(item => [item.getAttribute('data-key'), item.getAttribute('aria-disabled')])).toEqual(
            expect.arrayContaining(names.map(name => [daemonOf(name), null]))
        );
        await press(items.find(item => item.getAttribute('data-key') === daemonOf(picked))!);

        await expect.poll(() => ui.draftDaemonId).toBe(daemonOf(picked));
        expect(ensured).toEqual([{ machine: picked, body: { folderIds: [FOLDER.id] } }]);
        expect(store.activePlaceBinding()?.project.id).toBe(`prj_${picked}`);
        expect(store.navigationProjects.filter(project => project.personal)).toHaveLength(1);
        expect(container.textContent).not.toContain(m.desktop_conversation_folder_no_git_remote());
    });

    it('asks to update a device that is too old for the Personal Space', async () => {
        const { ui, draw } = await open([OUTDATED]);
        ui.openDraft();
        await draw();
        await press(container.querySelector('[aria-label="Machine: This Mac"]')!);
        await press(document.querySelector(`[role="menuitemradio"][data-key="${daemonOf(OUTDATED)}"]`)!);

        await expect
            .poll(() => container.textContent)
            .toContain(m.desktop_personal_space_update_device({ device: OUTDATED }));
    });

    it('lists the chats of every device under the one Personal Space', async () => {
        const names = ['studio', 'server'];
        const { store, draw } = await open(names, names);
        await draw();

        await expect.poll(() => names.every(name => container.textContent?.includes(`Chat of ${name}`))).toBe(true);
        expect(store.navigationProjects.filter(project => project.personal)).toHaveLength(1);
        const labels = [...container.querySelectorAll('*')].filter(({ children }) => children.length === 0);
        for (const name of names) expect(labels.some(label => label.textContent === name)).toBe(true);
    });

    it('prepares a device by itself in a window without a device of its own', async () => {
        const { store, ensured, draw } = await open(['studio'], [], true);
        await draw();

        await expect.poll(() => store.activePlaceBinding()?.project.id).toBe('prj_studio');
        expect(ensured.map(({ machine }) => machine)).toEqual(['studio']);
        expect(store.navigationProjects.map(({ personal }) => personal)).toEqual([true]);
    });
});
