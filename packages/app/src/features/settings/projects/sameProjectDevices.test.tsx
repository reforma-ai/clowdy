// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_EMPTY_PROJECT_ID as PROJECT } from '../../../daemon/fixtureData';
import { FixtureTransport } from '../../../daemon/fixtureTransport';
import { RootStore } from '../../../stores';
import { Backends } from '../../backends/backendsStore';
import { CLOUD_IN, machine, mockBackends, ok } from '../../backends/testing';
import { addServer } from '../../servers/addServer';
import { deleteSpace } from './deleteSpace';
import {
    addFolders,
    locateFolder,
    renameProject,
    reorderSpaceFolders,
    restoreFolderIcon,
    setFolderSettings,
} from './projectActions';
import { openSpaceFoldersDialog } from './SpaceFoldersDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SERVER = 'enrolled:cloud:m_server';
const LOCAL = 'local';
let mac: FixtureTransport;
let server: FixtureTransport;
let root: RootStore;
let stop: () => void;

/** The data folder of the one was copied to the other: the same Space, folders and paths. */
const copyOfData = () => {
    const data = createFixtureData();
    data.projects.find(project => project.id === PROJECT)!.folders.push({ id: 'fld_extra', path: '/work/extra' });
    return data;
};
const settle = (ms = 60) => act(async () => void (await new Promise(resolve => setTimeout(resolve, ms))));
const commandsOf = (transport: FixtureTransport) =>
    vi
        .mocked(transport.command)
        .mock.calls.map(([command]) => command.type)
        .filter(type => type.startsWith('project.'));
const folderButton = (name: string) =>
    document.body.querySelector<HTMLButtonElement>(`button[aria-label="More actions for ${name}"]`)!;

beforeEach(async () => {
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    const box = { x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 400, width: 400, height: 400 };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ ...box, toJSON: () => box });
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([box] as unknown as DOMRectList);
    mac = new FixtureTransport({ data: copyOfData() });
    server = Object.assign(new FixtureTransport({ data: copyOfData() }), { isLocal: false });
    const backends = new Backends();
    const started = backends.start(
        mockBackends([CLOUD_IN], {
            'GET /v1/machines': () => ok([machine({ id: 'm_server', name: 'Server', workspace: { access: 'owner' } })]),
            'GET /v1/spaces': ok([]),
            'GET /v1/teams': ok([]),
        }),
        mac
    );
    stop = started.stop;
    await started.loaded;
    root = new RootStore(mac, {
        backends,
        ensureWorkspace: async () => ({
            daemonId: SERVER,
            url: 'http://127.0.0.1:49999',
            token: 'tok',
            status: 'connected',
        }),
        createEnrolledTransport: () => server,
    });
    await root.load();
    await backends.refresh();
    await root.openEnrolledDaemon({ connectionId: 'cloud', machineId: 'm_server' });
    vi.spyOn(mac, 'command');
    vi.spyOn(server, 'command');
});

afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    root.dispose();
    stop();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
});

describe.each([
    { name: 'this computer', daemonId: LOCAL, chosen: () => mac, other: () => server },
    { name: 'the other device', daemonId: SERVER, chosen: () => server, other: () => mac },
])('the folder list of $name', ({ daemonId, chosen, other }) => {
    it('takes a folder out on the device it shows, whichever loaded last', async () => {
        await root
            .sessionForTransport(root.daemons.transportOf(daemonId === LOCAL ? SERVER : LOCAL))!
            .refreshProjects(() => true);
        const project = root.projectsFor(root.daemons.transportOf(daemonId)).find(({ id }) => id === PROJECT)!;
        const preview = vi.spyOn(chosen(), 'getFolderRemovalPreview');
        const wrongPreview = vi.spyOn(other(), 'getFolderRemovalPreview');
        act(() => openSpaceFoldersDialog({ root, project, initialDaemonId: daemonId }));
        await settle();
        await act(async () => folderButton('extra').click());
        await settle();
        await act(async () =>
            [...document.body.querySelectorAll<HTMLElement>('[role^="menuitem"]')]
                .find(item => item.textContent === 'Remove…')!
                .click()
        );
        await settle();
        await act(async () =>
            [...document.body.querySelectorAll('button')]
                .find(button => button.textContent?.trim() === 'Remove folder')!
                .click()
        );
        await settle();

        expect(preview).toHaveBeenCalled();
        expect(wrongPreview).not.toHaveBeenCalled();
        expect(commandsOf(chosen())).toEqual(['project.update']);
        expect(commandsOf(other())).toEqual([]);
    });

    it('sends every other action to that device alone', async () => {
        const transport = root.daemons.transportOf(daemonId);
        const project = () => root.projectsFor(transport).find(({ id }) => id === PROJECT)!;
        const before = JSON.stringify(
            await other()
                .getRootSnapshot()
                .then(({ projects }) => projects)
        );
        const [main, extra] = project().folders;

        expect(await renameProject(root, transport, project(), 'Renamed')).toBe(true);
        expect(await setFolderSettings(root, transport, project(), extra!, { name: 'Extra' })).toBe(true);
        expect(await restoreFolderIcon(root, transport, project())).toBe(true);
        await vi.waitFor(() => expect(project().folders[1]!.settings?.name).toBe('Extra'));
        expect(await locateFolder(root, transport, project(), project().folders[1]!, '/work/moved')).toBe(true);
        await addFolders(root, transport, project(), ['/work/added']);
        await vi.waitFor(() => expect(project().folders).toHaveLength(3));
        const [, moved, added] = project().folders;
        expect(await reorderSpaceFolders(root, transport, project(), [main!, added!, moved!])).toBe(true);

        expect(commandsOf(chosen())).toEqual([
            'project.update',
            'project.updateFolder',
            'project.update',
            'project.update',
            'project.update',
            'project.update',
        ]);
        expect(commandsOf(other())).toEqual([]);
        expect(
            JSON.stringify(
                await other()
                    .getRootSnapshot()
                    .then(({ projects }) => projects)
            )
        ).toBe(before);
    });

    it('deletes the Space from that device alone', async () => {
        const transport = root.daemons.transportOf(daemonId);
        const project = root.projectsFor(transport).find(({ id }) => id === PROJECT)!;
        const done = deleteSpace(root, transport, project, {});
        await settle();
        await act(async () =>
            [...document.body.querySelectorAll('button')]
                .filter(button => button.textContent?.trim() === 'Delete Space')
                .at(-1)!
                .click()
        );
        await done;

        expect(commandsOf(chosen())).toEqual(['project.delete']);
        expect(commandsOf(other())).toEqual([]);
        await vi.waitFor(() => expect(root.projectsFor(transport).some(({ id }) => id === PROJECT)).toBe(false));
        expect(
            root
                .projectsFor(root.daemons.transportOf(daemonId === LOCAL ? SERVER : LOCAL))
                .some(({ id }) => id === PROJECT)
        ).toBe(true);
    });
});

describe('a caller that has no device', () => {
    const load = (daemonId: string) =>
        root.sessionForTransport(root.daemons.transportOf(daemonId))!.refreshProjects(() => true);

    it('gets the device whose place is open, not the one loaded last', async () => {
        root.selectProject(PROJECT);
        const ui = root.projectUi(PROJECT);
        ui.openDraft([], null, undefined, null, SERVER);
        await load(LOCAL);
        expect(root.resolveDaemonId({ projectId: PROJECT })).toBe(SERVER);

        ui.openDraft([], null, undefined, null, LOCAL);
        await load(SERVER);
        expect(root.resolveDaemonId({ projectId: PROJECT })).toBe(LOCAL);
        expect(root.projectById(PROJECT)).toBe(root.projects.find(({ id }) => id === PROJECT));
        await root.command({ type: 'project.update', projectId: PROJECT, name: 'Here' });
        expect([commandsOf(mac), commandsOf(server)]).toEqual([['project.update'], []]);
    });

    it('gets the device that is left when the other goes away', async () => {
        const chat = [...root.activity.chats.values()][0]!;
        await load(SERVER);
        root.selectProject(chat.projectId);
        root.rememberChatDaemon(chat.id, SERVER);
        root.projectUi(chat.projectId).openChat(chat.id);
        expect(root.resolveDaemonId({ chatId: chat.id })).toBe(SERVER);
        expect(root.resolveDaemonId({ projectId: chat.projectId })).toBe(SERVER);

        root.applyRemoteDevicesPaused(true);
        expect(root.resolveDaemonId({ projectId: PROJECT })).toBe(LOCAL);
        expect(root.resolveDaemonId({ chatId: chat.id })).toBe(LOCAL);
    });
});

it('opens the launch file and Files panel on the caller’s device when both devices have the same folder', async () => {
    root.selectProject(PROJECT);
    root.projectUi(PROJECT).openDraft([], null, undefined, null, LOCAL);
    const transport = root.daemons.transportOf(SERVER);
    const project = root.projectsFor(transport).find(({ id }) => id === PROJECT)!;
    const place = { folder: project.folders[0]! };
    const localFiles = vi.spyOn(mac, 'fileSystem');
    const remoteFiles = vi.spyOn(server, 'fileSystem');

    expect(await addServer({ root, projectId: PROJECT, place, transport })).toMatchObject({ ok: true });

    expect(remoteFiles).toHaveBeenCalledWith(PROJECT, place.folder.id, undefined);
    expect(localFiles).not.toHaveBeenCalled();
    expect(root.projectUi(PROJECT).sidePanelTab).toBe('files');
    expect(root.panelPlaceBinding(PROJECT)?.daemonId).toBe(SERVER);
});
