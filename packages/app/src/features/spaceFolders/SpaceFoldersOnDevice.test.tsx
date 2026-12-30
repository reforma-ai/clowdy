// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { DIFFERENT_REPOSITORY } from '@clowdy/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createUnavailableTransport } from '../../daemon/config';
import { createFixtureData } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { TransportError } from '../../daemon/transport';
import { RootStore, RootStoreProvider } from '../../stores';
import { Backends } from '../backends/backendsStore';
import { CLOUD_IN, machine, mockBackends, ok } from '../backends/testing';
import { buttonNamed, press, type } from '../remote/testing';
import { SpaceFoldersEditor } from '../settings/projects/SpaceFoldersEditor';

import type { BackendFolder } from '@clowdy/protocol';
import type { BackendRequest } from '../../bridge/backends';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SERVER = 'enrolled:cloud:m_server';
const PICKED = '/Users/dev/code/notes';
let container: HTMLDivElement;
let reactRoot: Root;
let root: RootStore;
let stop: (() => void) | undefined;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
});
afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    act(() => reactRoot.unmount());
    root?.dispose();
    stop?.();
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

/** The folders of a Space as the desktop app or the web version shows them, with a server and an idle second device in the account. */
async function open({
    web,
    folders: initial,
    role = 'admin',
    offline = false,
    repositories = {},
}: {
    web: boolean;
    folders: BackendFolder[];
    role?: string;
    offline?: boolean;
    /** The repository in a folder of the device, by path. */
    repositories?: Record<string, string>;
}) {
    const localPicker = vi.fn(async () => ['/unexpected/local/path']);
    if (!web)
        vi.stubGlobal('desktop', {
            platform: 'darwin',
            chooseDirectories: localPicker,
            onFindCommand: () => () => undefined,
        });
    const folders = [...initial];
    const bridge = mockBackends([CLOUD_IN], {
        'GET /v1/spaces': ok([{ id: 's1', teamId: 'team', name: 'Opened Space' }]),
        'GET /v1/spaces/s1/folders': () => ok([...folders]),
        'POST /v1/spaces/s1/folders': (request: BackendRequest) => {
            const { name } = request.body as { name: string };
            const folder = { id: `f_${name}`, spaceId: 's1', name, git: null };
            folders.push(folder);
            return ok(folder);
        },
        'DELETE /v1/spaces/s1/folders/f_notes': () => {
            folders.splice(
                folders.findIndex(({ id }) => id === 'f_notes'),
                1
            );
            return ok({});
        },
        'GET /v1/spaces/s1/tasks': ok({ revision: 1, statuses: [], tasks: [], labels: [] }),
        'GET /v1/spaces/s1/revision': ok({ revision: 1 }),
        'GET /v1/spaces/s1/assignees': ok([]),
        'GET /v1/teams': ok([{ id: 'team', name: 'Team', role }]),
        'GET /v1/machines': ok([
            machine({ id: 'm_idle', name: 'Idle Mac', online: !offline, workspace: { access: 'owner' } }),
            machine({ id: 'm_server', name: 'Server', online: !offline, workspace: { access: 'owner' } }),
        ]),
    });

    const deviceData = createFixtureData();
    deviceData.projects = [];
    const device = new FixtureTransport({ data: deviceData });
    const paired = await device.pairBackendWorker({ url: CLOUD_IN.url, code: 'fixture' });
    const connection = { ...CLOUD_IN, backendId: paired.backendId };
    bridge.list.mockResolvedValue([connection]);
    const scope = { backendId: paired.backendId, spaceId: 's1' };
    if (initial.length) await device.placeSpaceFolders({ ...scope, spaceName: 'Opened Space', folders: initial });
    const attachOriginal = device.attachSpaceFolders.bind(device);
    const attach = vi.spyOn(device, 'attachSpaceFolders').mockImplementation(async request => {
        const [folder] = request.folders;
        if (folder?.git && !folder.create && repositories[folder.path] !== folder.git.url)
            throw new TransportError('Another repository', 409, undefined, { reason: DIFFERENT_REPOSITORY });
        return attachOriginal(request);
    });
    const place = vi.spyOn(device, 'placeSpaceFolders');
    const remote = overrideTransport(device, {
        isLocal: false,
        getRootSnapshot: async () => ({
            ...(await device.getRootSnapshot()),
            spaceLinks: (await device.getBackendWorker()).links,
        }),
        listDirectories: async () => ({ home: '/Users/dev', path: PICKED, parent: '/Users/dev/code', entries: [] }),
        getProjectsInfo: async id =>
            (await device.getProjectsInfo(id)).map(project => {
                const paths = deviceData.projects.find(item => item.id === project.projectId)?.folders ?? [];
                return {
                    ...project,
                    folders: project.folders.map(folder => ({
                        ...folder,
                        remoteUrl: repositories[paths.find(({ id }) => id === folder.folderId)?.path ?? ''],
                    })),
                };
            }),
    });

    const localData = createFixtureData();
    localData.projects = [];
    const local = web
        ? createUnavailableTransport('Local daemon is unavailable', false)
        : new FixtureTransport({ data: localData });
    const backends = new Backends();
    const started = backends.start(bridge, web ? undefined : local);
    stop = started.stop;
    await started.loaded;
    root = new RootStore(local, {
        backends,
        cloudOnly: web,
        ensureWorkspace: async ({ connectionId, machineId }) => ({
            daemonId: `enrolled:${connectionId}:${machineId}`,
            url: 'http://127.0.0.1:49999',
            token: 'tok',
            status: 'connected',
        }),
        createEnrolledTransport: () => remote,
    });
    await root.load();
    await backends.refresh();
    await root.refreshSharedSpaces(true);
    if (!offline)
        await root.openEnrolledDaemon({
            connectionId: 'cloud',
            machineId: 'm_server',
            backendId: connection.backendId,
        });
    const project = root.navigationProjects.find(item => root.spaceForUiProject(item.id)?.spaceId === 's1')!;
    root.selectProject(project.id, { instant: true });
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <SpaceFoldersEditor root={root} project={project} initialDaemonId={web ? undefined : SERVER} />
            </RootStoreProvider>
        )
    );
    const paths = (daemonId: string) =>
        root.spaceFolderDeviceProject(scope, daemonId)?.folders.map(folder => folder.path);
    const writes = () =>
        bridge.request.mock.calls.flatMap(([{ method, path, body }]) =>
            path.includes('/folders') && method !== 'GET' ? [{ method, path, body }] : []
        );
    return { attach, attachOriginal, device, localPicker, paths, place, writes };
}

const FIRST: BackendFolder = {
    id: 'f_app',
    spaceId: 's1',
    name: 'App',
    git: { url: 'https://example.com/org/app.git' },
};
const NOTES = 'https://example.com/org/notes.git';
const repositories = { [PICKED]: NOTES };
const addFolders = () => buttonNamed(container, m.desktop_settings_folder_add_folders());
const addFromGit = () => buttonNamed(container, m.desktop_settings_folder_add_git());

it('stages the default location and resets the folder on the selected device on Save', async () => {
    const { device, localPicker, paths, writes } = await open({ web: false, folders: [FIRST] });
    const reset = vi.spyOn(device, 'resetSpaceFolder');
    await vi.waitFor(() => expect(paths(SERVER)).toHaveLength(1));
    const before = paths(SERVER)!;

    const more = () => container.querySelector<HTMLButtonElement>('[data-folder-menu]');
    await vi.waitFor(() => expect(more()).not.toBeNull());
    await press(more());
    await press(document.body.querySelector('[role="menuitem"][data-key="edit"]'));
    const editor = Modal.opened.at(-1)!.windowEl!;
    const useDefault = () => buttonNamed(editor, m.desktop_settings_folder_use_default());
    await vi.waitFor(() => expect(useDefault()).toBeDefined());
    await press(useDefault());
    expect(reset).not.toHaveBeenCalled();
    expect(paths(SERVER)).toEqual(before);
    await press(buttonNamed(editor, m.common_save()));

    await vi.waitFor(() => expect(paths(SERVER)).toEqual(['/Users/dev/Clowdy/Projects/opened-space/app']));
    expect(reset.mock.calls[0]?.[0].folders).toEqual([
        { id: FIRST.id, name: FIRST.name, git: FIRST.git, previousPath: before[0] },
    ]);
    expect(localPicker).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
});

/** Picks the folder in the list of the device's folders. */
async function pick() {
    await press(addFolders());
    const choose = () => buttonNamed(Modal.opened.at(-1)!.windowEl!, 'Choose this folder');
    await vi.waitFor(() => expect(choose()?.disabled).toBe(false));
    await press(choose());
}

describe.each([
    { place: 'the desktop app', web: false },
    { place: 'the web version', web: true },
])('folders of a Space on another device, from $place', ({ web }) => {
    it.each([
        { has: 'none', folders: [], own: 1 },
        { has: 'one', folders: [FIRST], own: 2 },
    ])('adds a folder of the device to a Space that has $has', async ({ folders, own }) => {
        const { attach, localPicker, paths, place, writes } = await open({ web, folders, repositories });
        if (web && !folders.length) {
            // No device has the Space, and none is chosen for the user.
            expect(container.textContent).toContain(m.desktop_choose_device_for_this_space());
            expect(place).not.toHaveBeenCalled();
            await press(container.querySelector(`button[aria-label*="${m.desktop_settings_target_device()}"]`));
            await press([...document.querySelectorAll('[role="option"]')].find(el => el.textContent === 'Server'));
        }
        await vi.waitFor(() => expect(addFolders()).toBeTruthy());
        expect(addFromGit()).toBeTruthy();
        attach.mockClear();

        await pick();

        await vi.waitFor(() =>
            expect(writes()).toEqual([
                { method: 'POST', path: '/v1/spaces/s1/folders', body: { name: 'notes' } },
                {
                    method: 'PATCH',
                    path: '/v1/spaces/s1/folders/f_notes',
                    body: { name: 'notes', gitUrl: NOTES },
                },
            ])
        );
        const added = paths(SERVER);
        expect(added?.at(-1)).toBe(PICKED);
        expect(added).toHaveLength(own);
        expect(attach.mock.calls.at(-1)?.[0].folders).toEqual([
            { id: 'f_notes', name: 'notes', git: null, path: PICKED },
        ]);
        expect(localPicker).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(container.querySelectorAll('[data-folder-path]')).toHaveLength(own));
    });

    it('lets a member add a folder on the device alone, as on this computer, and nothing before the Space is there', async () => {
        const { attach, paths } = await open({ web, folders: [FIRST], role: 'member' });
        await vi.waitFor(() => expect(container.querySelectorAll('[data-folder-path]')).toHaveLength(1));
        attach.mockClear();

        await pick();

        await vi.waitFor(() => expect(paths(SERVER)).toContain(PICKED));
        expect(attach).not.toHaveBeenCalled();
    });

    it('offers nothing to add to a member while the device has no project of the Space', async () => {
        await open({ web, folders: [], role: 'member' });
        if (web) {
            await press(container.querySelector(`button[aria-label*="${m.desktop_settings_target_device()}"]`));
            await press([...document.querySelectorAll('[role="option"]')].find(el => el.textContent === 'Server'));
        }
        await vi.waitFor(() => expect(container.textContent).toContain(m.desktop_space_folders_empty_member()));
        expect(addFolders()).toBeUndefined();
    });

    it('removes a folder on that device', async () => {
        const { device, localPicker, paths } = await open({ web, folders: [FIRST] });
        await vi.waitFor(() => expect(container.querySelectorAll('[data-folder-path]')).toHaveLength(1));
        await pick();
        await vi.waitFor(() => expect(paths(SERVER)).toHaveLength(2));
        const command = vi.spyOn(device, 'command');

        await press(
            container.querySelectorAll('[data-folder-path]')[1]!.querySelector<HTMLElement>('[data-folder-menu]')
        );
        await press(
            [...document.querySelectorAll('[role="menuitem"]')].find(
                el => el.textContent === m.desktop_workspace_remove()
            )
        );
        await vi.waitFor(() => expect(Modal.opened).toHaveLength(1));
        await press(buttonNamed(Modal.opened[0]!.windowEl!, m.desktop_remove_folder()));

        await vi.waitFor(() => expect(paths(SERVER)).toHaveLength(1));
        expect(command).toHaveBeenCalledWith(expect.objectContaining({ type: 'project.update' }));
        expect(localPicker).not.toHaveBeenCalled();
    });
});

it('says in the web version that no device is there for the folders', async () => {
    await open({ web: true, folders: [FIRST], offline: true });
    expect(container.textContent).toContain(m.desktop_workspace_no_machine_is_available_for_this_space_yet());
    expect(addFolders()).toBeUndefined();
});

describe('a folder added on another device', () => {
    const entry = { method: 'POST', path: '/v1/spaces/s1/folders', body: { name: 'notes' } };
    const removal = { method: 'DELETE', path: '/v1/spaces/s1/folders/f_notes', body: undefined };
    const ready = () => vi.waitFor(() => expect(addFolders()).toBeTruthy());

    it('takes the place of the folder that waits for the same repository', async () => {
        const { attach, writes } = await open({
            web: false,
            folders: [FIRST],
            repositories: { [PICKED]: FIRST.git!.url },
        });
        await ready();
        attach.mockClear();
        await pick();
        await vi.waitFor(() => expect(attach).toHaveBeenCalledTimes(1));
        expect(attach.mock.calls[0]![0].folders[0]).toMatchObject({ id: 'f_app', path: PICKED });
        await vi.waitFor(() => expect(addFolders()).toBeTruthy());
        expect(writes()).toEqual([]);
    });

    it('gets a name of its own when the Space has one like it', async () => {
        const { writes } = await open({ web: false, folders: [{ ...FIRST, name: 'notes' }] });
        await ready();
        await pick();
        await vi.waitFor(() => expect(writes()[0]?.body).toEqual({ name: 'notes-2' }));
    });

    it('is asked for again when the answer of the device got lost', async () => {
        const { attach, attachOriginal, paths, writes } = await open({ web: false, folders: [] });
        await ready();
        attach.mockClear();
        attach.mockImplementationOnce(async request => {
            await attachOriginal(request);
            throw new TransportError('The workspace is currently unavailable', 503);
        });
        await pick();
        await vi.waitFor(() => expect(attach).toHaveBeenCalledTimes(2));
        await vi.waitFor(() => expect(paths(SERVER)).toEqual([PICKED]));
        expect(writes()).toEqual([entry]);
    });

    it.each([
        { answer: 'refuses it', status: 409, left: [entry, removal] },
        { answer: 'never answers', status: 503, left: [entry] },
    ])('leaves the list as it was only when the device $answer', async ({ status, left }) => {
        const { attach, writes } = await open({ web: false, folders: [] });
        await ready();
        attach.mockRejectedValue(new TransportError('No', status));
        await pick();
        await vi.waitFor(() => expect(writes()).toEqual(left));
    });

    it('joins the Space when its clone ends after the window was closed', async () => {
        const { device, paths, writes } = await open({ web: false, folders: [] });
        await ready();
        const clone = Promise.withResolvers<string>();
        const cloneGit = vi.spyOn(device, 'cloneGit').mockReturnValue(clone.promise);
        await press(addFromGit());
        const form = Modal.opened.at(-1)!.windowEl!;
        const [address] = form.querySelectorAll<HTMLInputElement>('input');
        await type(address!, NOTES);
        await vi.waitFor(() => expect(buttonNamed(form, m.desktop_settings_clone_submit())?.disabled).toBe(false));
        await press(buttonNamed(form, m.desktop_settings_clone_submit()));
        await vi.waitFor(() =>
            expect(cloneGit).toHaveBeenCalledWith(
                { url: NOTES, path: '/Users/dev/Clowdy/Projects/opened-space/notes' },
                expect.any(Function),
                expect.any(AbortSignal)
            )
        );
        await act(async () => reactRoot.render(null));

        await act(async () => clone.resolve(PICKED));
        await vi.waitFor(() => expect(writes()[0]).toEqual(entry));
        await vi.waitFor(() => expect(paths(SERVER)).toEqual([PICKED]));
    });
});
