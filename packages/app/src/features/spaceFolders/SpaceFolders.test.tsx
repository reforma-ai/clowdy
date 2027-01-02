// @vitest-environment happy-dom
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { DIFFERENT_REPOSITORY } from '@clowdy/protocol';
import { Window as HappyWindow } from 'happy-dom';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createFixtureData } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { HttpTransport } from '../../daemon/httpTransport';
import { socketOverFetch } from '../../daemon/testing';
import { TransportError } from '../../daemon/transport';
import { Shell } from '../../shell/Shell';
import { RootStore, RootStoreProvider } from '../../stores';
import { SpaceSwitcher } from '../agents/SpaceSwitcher';
import { Backends } from '../backends/backendsStore';
import { CLOUD_IN, mockBackends, ok, refused } from '../backends/testing';
import { projectsInfoOf } from '../openWith/projectsInfoStore';
import { press } from '../remote/testing';
import { SpaceFoldersEditor } from '../settings/projects/SpaceFoldersEditor';
import { SpaceFolderSetup } from './SpaceFolderSetup';
import { placementFailure } from './SpaceFolders';

import type {
    BackendFolder,
    BackendFolderGitHub,
    BackendGitHubOperation,
    FolderId,
    ProjectId,
    WorkerSpaceFolderPlace,
    WorkerSpaceFolderPlaceRequest,
} from '@clowdy/protocol';
import type { Editor } from '@tiptap/core';

vi.mock('../agents/AgentList', async importOriginal => ({
    AgentList: observer((await importOriginal<typeof import('../agents/AgentList')>()).AgentList),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let reactRoot: Root;
let root: RootStore;
let stop: (() => void) | undefined;
let choose: ReturnType<typeof vi.fn<() => Promise<string[]>>>;
const folders: BackendFolder[] = [
    { id: 'f_app', spaceId: 's1', name: 'App', git: { url: 'https://example.com/org/app.git' } },
    { id: 'f_docs', spaceId: 's1', name: 'Docs', git: { url: 'https://example.com/org/docs.git' } },
    { id: 'f_plain', spaceId: 's1', name: 'Notes', git: null },
];
beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    choose = vi.fn(async () => ['/existing/notes']);
    vi.stubGlobal('desktop', { platform: 'darwin', chooseDirectories: choose, onFindCommand: () => () => undefined });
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
async function open(
    options: {
        folders?: BackendFolder[];
        /** The folders of the other Space of the organization. */
        otherFolders?: BackendFolder[];
        /** More answers of the account, by method and path. */
        answers?: Parameters<typeof mockBackends>[1];
        failed?: boolean;
        /** Checkouts the device has, by the id of the folder: placing links them instead of making an empty folder. */
        found?: Record<string, string>;
        /** What else the device says of a place. */
        places?: Record<string, Partial<WorkerSpaceFolderPlace>>;
        /** Refuses to place the folders this many times. */
        refusals?: number;
        /** What this computer is connected to cannot be read. */
        failedWorker?: boolean;
        shell?: boolean;
        transport?: import('../../daemon/transport').Transport;
        connectionUrl?: string;
    } = {}
) {
    const data = createFixtureData();
    data.projects = [];
    const transport = options.transport ?? new FixtureTransport({ data });
    const paired = options.transport
        ? (await transport.getBackendWorker()).memberships[0]!
        : await transport.pairBackendWorker({ url: CLOUD_IN.url, code: 'fixture' });
    const connection = { ...CLOUD_IN, backendId: paired.backendId, url: options.connectionUrl ?? CLOUD_IN.url };
    const backends = new Backends();
    const bridge = mockBackends([connection], {
        'GET /v1/spaces': ok([
            { id: 's1', teamId: 'team', name: 'Opened Space' },
            { id: 's2', teamId: 'team', name: 'Other Space' },
        ]),
        'GET /v1/spaces/s1/folders': options.failed ? refused('unavailable') : ok(options.folders ?? folders),
        'POST /v1/spaces/s1/folders': ok({ id: 'f_new', spaceId: 's1', name: 'notes', git: null }),
        'GET /v1/spaces/s2/folders': ok(options.otherFolders ?? []),
        'GET /v1/spaces/s1/tasks': ok({ revision: 1, statuses: [], tasks: [], labels: [] }),
        'GET /v1/spaces/s1/revision': ok({ revision: 1 }),
        'GET /v1/spaces/s1/assignees': ok([]),
        'GET /v1/teams': ok([{ id: 'team', name: 'Team', role: 'admin' }]),
        'GET /v1/machines': ok([]),
        ...options.answers,
    });
    if (options.failedWorker) vi.spyOn(transport, 'getBackendWorker').mockRejectedValue(new Error('No answer'));
    const started = backends.start(bridge, transport);
    stop = started.stop;
    await started.loaded;
    await backends.refreshWorker();
    const { found = {}, places = {} } = options;
    let refusals = options.refusals ?? 0;
    const placeOriginal = transport.placeSpaceFolders.bind(transport);
    const attachOriginal = transport.attachSpaceFolders.bind(transport);
    const place = vi.spyOn(transport, 'placeSpaceFolders');
    if (options.found || options.places || refusals)
        place.mockImplementation(async (request: WorkerSpaceFolderPlaceRequest) => {
            if (refusals-- > 0) throw new TransportError('The disk is full', 500);
            const links = request.folders.flatMap(folder =>
                found[folder.id] ? [{ ...folder, path: found[folder.id]! }] : []
            );
            if (links.length) await attachOriginal({ ...request, folders: links });
            const result = await placeOriginal(request);
            return {
                ...result,
                folders: result.folders.map(item => ({
                    ...item,
                    ...(item.path === found[item.folderId] && item.path && { origin: 'found' as const }),
                    ...places[item.folderId],
                })),
            };
        });
    const clone = vi.spyOn(transport, 'cloneGit');
    const attach = vi.spyOn(transport, 'attachSpaceFolders');
    root = new RootStore(transport, { backends });
    await root.load();
    await root.refreshSharedSpaces();
    const stopLinks = root.watchLinks();
    const stopRefresh = root.startSharedRefresh();
    const stopBackend = stop;
    stop = () => {
        stopLinks();
        stopRefresh();
        stopBackend?.();
    };
    const selected = root.navigationProjects.find(project => root.spaceForUiProject(project.id)?.spaceId === 's1')!;
    root.selectProject(selected.id, { instant: true });
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                {options.shell ? (
                    <>
                        <Shell />
                        <SpaceSwitcher />
                    </>
                ) : (
                    <SpaceFoldersEditor root={root} project={selected} />
                )}
            </RootStoreProvider>
        )
    );
    return { transport, bridge, backends, connection, clone, attach, place };
}
const row = (id: string, within: ParentNode = container) =>
    within.querySelector<HTMLElement>(`[data-space-folder-id="${id}"]`)!;
const byLabel = (name: string, within: ParentNode) =>
    [...(within?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
        el => (el.getAttribute('aria-label') ?? el.textContent) === name
    ) ?? null;
const locate = (name: string, within: ParentNode) =>
    byLabel(m.desktop_settings_project_locate_folder({ name }), within);
/** The words of a menu that a button of a row opens. */
const menu = async (label: string, name: string, within: ParentNode) => {
    await press(byLabel(`${label}: ${name}`, within));
    return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
};
/** Puts other files in every folder that waits for its repository. */
const fillFolders = (transport: import('../../daemon/transport').Transport) => {
    const info = transport.getProjectsInfo.bind(transport);
    vi.spyOn(transport, 'getProjectsInfo').mockImplementation(async id =>
        (await info(id)).map(project => ({
            ...project,
            folders: project.folders.map(folder => ({
                ...folder,
                ...(folder.setup && { setup: { ...folder.setup, hasFiles: true as const } }),
            })),
        }))
    );
};
const addFolders = () => byLabel(m.desktop_settings_folder_add_folders(), container);
const cloneIn = (id: string) => byLabel(m.desktop_settings_clone_submit(), row(id));
const listRow = (name: string) => container.querySelector<HTMLElement>(`[role="row"][aria-label="${name}"]`);
const needsSetup = (name: string) => m.desktop_space_folders_open_setup({ name });
/** Clones that end when the test says so, by the path they go to. */
function heldClones(clone: { mockImplementation: (run: FixtureTransport['cloneGit']) => unknown }) {
    const ends = new Map<string, { resolve: () => void; reject: (error: unknown) => void }>();
    const original = FixtureTransport.prototype.cloneGit;
    clone.mockImplementation(function (this: FixtureTransport, request, report, signal) {
        return new Promise<void>((resolve, reject) => {
            ends.set(request.path, { resolve, reject });
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        }).then(() => original.call(this, request, report));
    });
    return {
        finish: (path: string) => act(async () => ends.get(path)!.resolve()),
        fail: (path: string, error: unknown) => act(async () => ends.get(path)!.reject(error)),
    };
}
const APP = '/Users/dev/Clowdy/Projects/App';
const DOCS = '/Users/dev/Clowdy/Projects/Docs';

it('gives the folders of an opened Space their places and shows the ones with nothing in them in the list', async () => {
    const { clone, bridge } = await open({ shell: true, found: { f_docs: '/existing/docs' } });
    await vi.waitFor(() => expect(root.selectedProject?.backendOnly).toBe(false));
    await vi.waitFor(() => expect(listRow(needsSetup('App'))).not.toBeNull());
    expect({
        paths: root.selectedProject!.project.folders.map(folder => folder.path),
        docsWaits: listRow(needsSetup('docs')),
        clone: clone.mock.calls,
        catalogWrites: bridge.request.mock.calls.filter(
            ([request]) => request.path.endsWith('/folders') && request.method !== 'GET'
        ),
    }).toEqual({
        paths: expect.arrayContaining(['/existing/docs', APP, '/Users/dev/Clowdy/Projects/Notes']),
        docsWaits: null,
        clone: [],
        catalogWrites: [],
    });

    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    await press(listRow(needsSetup('App')));
    await vi.waitFor(() =>
        expect(Modal.opened.at(-1)?.windowEl?.querySelectorAll('[data-space-folder-id]')).toHaveLength(3)
    );
});
it('treats a folder that disappears from the disk as one that is not cloned yet', async () => {
    const { transport, place } = await open({
        shell: true,
        folders: [folders[0]!],
        found: { f_app: '/existing/app' },
    });
    await vi.waitFor(() => expect(root.selectedProject?.backendOnly).toBe(false));
    const { id } = root.selectedProject!;
    const before = place.mock.calls.length;
    const info = transport.getProjectsInfo.bind(transport);
    // The device knows what to clone only once it has looked for the folder.
    vi.spyOn(transport, 'getProjectsInfo').mockImplementation(async projectId =>
        (await info(projectId)).map(project => ({
            ...project,
            folders: project.folders.map(folder => ({
                ...folder,
                exists: false,
                ...(place.mock.calls.length > before && { setup: { cloneUrl: folders[0]!.git!.url } }),
            })),
        }))
    );
    await act(async () => void (await projectsInfoOf(transport).refreshProject(id, { coalesce: false })));

    await vi.waitFor(() => expect(listRow(needsSetup('app'))).not.toBeNull());
    await vi.waitFor(() =>
        expect(projectsInfoOf(transport).get(id)?.folders[0]?.setup).toEqual({ cloneUrl: folders[0]!.git!.url })
    );
    expect(place).toHaveBeenCalledTimes(before + 1);
});
it('looks once for a folder without a repository that disappears, and opens the window for it', async () => {
    const { transport, place } = await open({
        shell: true,
        folders: [folders[2]!],
        found: { f_plain: '/existing/plain' },
    });
    await vi.waitFor(() => expect(root.selectedProject?.backendOnly).toBe(false));
    const { id } = root.selectedProject!;
    const before = place.mock.calls.length;
    const info = transport.getProjectsInfo.bind(transport);
    vi.spyOn(transport, 'getProjectsInfo').mockImplementation(async projectId =>
        (await info(projectId)).map(project => ({
            ...project,
            folders: project.folders.map(folder => ({ ...folder, exists: false })),
        }))
    );
    const read = () => act(async () => void (await projectsInfoOf(transport).refreshProject(id, { coalesce: false })));
    await read();
    await vi.waitFor(() => expect(place).toHaveBeenCalledTimes(before + 1));
    await read();
    expect(place).toHaveBeenCalledTimes(before + 1);

    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    await press(listRow(needsSetup('plain')));
    await vi.waitFor(() =>
        expect(Modal.opened.at(-1)?.windowEl?.querySelectorAll('[data-space-folder-id]')).toHaveLength(1)
    );
});
it('places the folders again when the Space is opened after it was removed from this computer', async () => {
    const { place } = await open({ shell: true });
    await vi.waitFor(() => expect(root.selectedProject?.backendOnly).toBe(false));
    const spaceOf = (spaceId: string) =>
        root.navigationProjects.find(project => root.spaceForUiProject(project.id)?.spaceId === spaceId)!;
    const local = root.selectedProject!.project;
    const before = place.mock.calls.length;

    await act(async () => root.selectProject(spaceOf('s2').id, { instant: true }));
    await act(async () => void (await root.command({ type: 'project.delete', projectId: local.id })));
    await act(async () => {
        await root.backends!.refreshWorker();
        await root.refreshSharedSpaces(true);
    });
    await vi.waitFor(() => expect(spaceOf('s1').id).not.toBe(local.id));
    expect(place).toHaveBeenCalledTimes(before);

    await act(async () => root.selectProject(spaceOf('s1').id, { instant: true }));
    await vi.waitFor(() => expect(root.selectedProject?.backendOnly).toBe(false));
    expect(root.selectedProject!.project.folders).toHaveLength(3);
    expect(place).toHaveBeenCalledTimes(before + 1);
});
it('clones the folder of a new chat before the first message, and keeps the words when the clone fails', async () => {
    const { clone, transport } = await open({ shell: true, folders: [folders[0]!] });
    await vi.waitFor(() => expect(byLabel(m.desktop_settings_copy_clone_repository(), container)).not.toBeNull());
    const ui = root.ui.forProject(root.selectedProjectId!);
    const command = vi.spyOn(transport, 'command');
    const created = () => command.mock.calls.filter(([sent]) => sent.type === 'chat.create').length;
    const field = () => container.querySelector<HTMLElement & { editor: Editor }>('[contenteditable="true"]')!;
    const send = () =>
        act(async () => {
            field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        });
    clone.mockRejectedValueOnce(new TransportError('No access to the repository', 409));
    await act(async () => void field().editor.commands.insertContent('Fix the header'));
    await send();
    await vi.waitFor(() => expect(clone).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(field().getAttribute('contenteditable')).toBe('true'));
    await vi.waitFor(() => expect(field().textContent).toContain('Fix the header'));
    expect({ created: created(), draft: ui.draft }).toEqual({ created: 0, draft: true });

    const held = heldClones(clone);
    await send();
    await vi.waitFor(() => expect(clone).toHaveBeenCalledTimes(2));
    expect(created()).toBe(0);
    await held.finish(APP);
    await vi.waitFor(() => expect(created()).toBe(1), 5000);
    await vi.waitFor(() => expect(ui.draft).toBe(false));
});
it('clones the repository of a new chat from the button under the message, without sending anything', async () => {
    const { clone } = await open({ shell: true, folders: [folders[0]!] });
    const held = heldClones(clone);
    const main = () => container.querySelector('main')!;
    // The header has one too, which names itself for screen readers.
    const button = () =>
        [...main().querySelectorAll<HTMLButtonElement>('button:not([aria-label])')].find(
            el => el.textContent === m.desktop_settings_copy_clone_repository()
        ) ?? null;
    await vi.waitFor(() => expect(button()).not.toBeNull());
    await press(button());
    await vi.waitFor(() => expect(clone).toHaveBeenCalledTimes(1));
    expect(button()).toBeNull();
    expect(main().textContent).toContain(m.desktop_settings_clone_pending());
    await held.finish(APP);
    await vi.waitFor(() => expect(main().textContent).not.toContain(m.desktop_settings_clone_pending()), 5000);
    expect({ button: button(), chats: root.selectedProject!.chats.size }).toEqual({ button: null, chats: 0 });
}, 10_000);
it('offers to clone the repository in Info, where a folder with none has Create repository', async () => {
    const { clone } = await open({ shell: true, folders: [folders[0]!] });
    const held = heldClones(clone);
    await vi.waitFor(() => expect(root.selectedProject?.backendOnly).toBe(false));
    await act(async () => root.ui.forProject(root.selectedProjectId!).openSidePanelTab('info'));
    const sync = () => byLabel(m.desktop_settings_copy_clone_repository(), container);
    await vi.waitFor(() => expect(sync()).not.toBeNull());
    await press(sync());
    await vi.waitFor(() => expect(clone.mock.calls[0]?.[0]).toMatchObject({ path: APP }));
    await held.finish(APP);
    await vi.waitFor(() => expect(sync()).toBeNull(), 4000);
}, 10_000);
it('says why the folders of a Space got no places, and tries again when asked', async () => {
    await open({ shell: true, refusals: 1 });
    await vi.waitFor(() => expect(container.textContent).toContain('The disk is full'));
    expect(root.selectedProject?.backendOnly).toBe(true);
    await press(byLabel(m.common_retry(), container));
    await vi.waitFor(() => expect(root.selectedProject?.backendOnly).toBe(false));
});
it('renders an empty folder load error inside the card with Retry below it', async () => {
    await open({ refusals: 1 });
    await vi.waitFor(() =>
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('The disk is full')
    );
    const alert = container.querySelector('[role="alert"]')!;
    const retry = byLabel(m.common_retry(), container)!;
    expect(retry).not.toBeNull();
    expect(alert.parentElement).toBe(retry.parentElement);
    const card = alert.parentElement?.parentElement;
    expect(card?.children).toHaveLength(1);
    expect(card?.parentElement?.children).toHaveLength(1);
    await press(retry);
    await vi.waitFor(() => expect(row('f_app')).not.toBeNull());
});
it('shows the path of a found folder, says what the others need and offers to clone what is not here', async () => {
    await open({ found: { f_docs: '/existing/docs' } });
    await vi.waitFor(() => expect(cloneIn('f_app')).not.toBeNull());
    expect({
        docs: row('f_docs').textContent,
        docsClone: cloneIn('f_docs'),
        app: row('f_app').textContent?.includes(`~/Clowdy/Projects/App ${m.desktop_space_folders_not_cloned_tag()}`),
        notes: row('f_plain').textContent?.includes(m.desktop_space_folders_needs_files()),
        notesClone: cloneIn('f_plain'),
    }).toEqual({ docs: 'docs/existing/docs', docsClone: null, app: true, notes: true, notesClone: null });
});
it('clones folders side by side, goes on after the window is closed and keeps the reason of a failure', async () => {
    const { clone, attach } = await open();
    const held = heldClones(clone);
    await vi.waitFor(() => expect(cloneIn('f_docs')?.disabled).toBe(false));
    attach.mockClear();
    await press(cloneIn('f_app'));
    await press(cloneIn('f_docs'));
    await vi.waitFor(() => expect(clone).toHaveBeenCalledTimes(2));
    const project = root.selectedProject!.project;

    await act(async () => reactRoot.render(null));
    await held.finish(APP);
    expect(clone.mock.calls.map(call => call[2]!.aborted)).toEqual([false, false]);
    await held.fail(DOCS, new TransportError('No access to the repository', 409));

    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <SpaceFoldersEditor root={root} project={project} />
            </RootStoreProvider>
        )
    );
    await vi.waitFor(() =>
        expect(row('f_docs')?.querySelector('[role="alert"]')?.textContent).toContain('No access to the repository')
    );
    await vi.waitFor(() => expect(row('f_app').textContent).not.toContain(m.common_cancel()), 5000);
    expect({
        app: cloneIn('f_app'),
        retry: byLabel(m.common_retry(), row('f_docs'))?.disabled,
        requests: clone.mock.calls.map(([request]) => request),
        attached: attach.mock.calls,
    }).toEqual({
        app: null,
        retry: false,
        requests: [
            { url: 'https://example.com/org/app.git', path: APP },
            { url: 'https://example.com/org/docs.git', path: DOCS },
        ],
        attached: [],
    });
    await press(byLabel(m.common_retry(), row('f_docs')));
    await vi.waitFor(() => expect(clone).toHaveBeenCalledTimes(3));
    await held.finish(DOCS);
    await vi.waitFor(() => expect(byLabel(m.common_cancel(), row('f_docs'))).toBeNull(), 5000);
    expect({ clone: cloneIn('f_docs'), retry: byLabel(m.common_retry(), row('f_docs')) }).toEqual({
        clone: null,
        retry: null,
    });
}, 20_000);
it('cancels one clone from its row and leaves the other running', async () => {
    const { clone } = await open();
    const held = heldClones(clone);
    await vi.waitFor(() => expect(cloneIn('f_docs')?.disabled).toBe(false));
    await press(cloneIn('f_app'));
    await press(cloneIn('f_docs'));
    await vi.waitFor(() => expect(clone).toHaveBeenCalledTimes(2));
    // Git writes to the place of a folder being cloned, so it stays there.
    await press(byLabel(m.desktop_space_folders_more({ name: 'Docs' }), row('f_docs')));
    await press(document.querySelector('[role="menuitem"][data-key="edit"]'));
    const editor = Modal.opened.at(-1)!.windowEl!;
    expect(byLabel(m.desktop_settings_clone_browse(), editor)).toBeNull();
    await press(byLabel(m.common_cancel(), editor));
    await press(byLabel(m.common_cancel(), row('f_app')));
    await vi.waitFor(() => expect(cloneIn('f_app')).not.toBeNull());
    expect({
        aborted: clone.mock.calls.map(call => call[2]!.aborted),
        alert: row('f_app').querySelector('[role="alert"]'),
        docs: byLabel(m.common_cancel(), row('f_docs')) !== null,
    }).toEqual({ aborted: [true, false], alert: null, docs: true });
    await held.finish(DOCS);
    await vi.waitFor(() => expect(byLabel(m.common_cancel(), row('f_docs'))).toBeNull(), 5000);
});
it('leaves a folder alone that something else on the device clones', async () => {
    const { transport } = await open({ folders: [folders[0]!] });
    const info = transport.getProjectsInfo.bind(transport);
    vi.spyOn(transport, 'getProjectsInfo').mockImplementation(async id =>
        (await info(id)).map(project => ({
            ...project,
            folders: project.folders.map(folder => ({
                ...folder,
                ...(folder.setup && { setup: { ...folder.setup, cloning: true as const } }),
            })),
        }))
    );
    await act(async () => window.dispatchEvent(new Event('focus')));
    await vi.waitFor(() => expect(row('f_app').textContent).toContain(m.desktop_settings_clone_pending()));
    expect(cloneIn('f_app')?.disabled).toBe(true);
});
it('offers the copy another Space works in, and a clone beside it', async () => {
    await open({ places: { f_docs: { candidates: ['/one/docs'] } } });
    await vi.waitFor(() =>
        expect(row('f_docs')?.textContent).toContain(m.desktop_space_folders_copies_found({ count: 1 }))
    );
    const items = await menu(m.desktop_space_folders_choose(), 'Docs', row('f_docs'));
    expect({
        items: items.map(item => item.textContent),
        path: row('f_docs').textContent?.includes(DOCS),
        clone: cloneIn('f_docs'),
    }).toEqual({
        items: [
            `/one/docs${m.desktop_space_folders_used_by_other()}`,
            m.desktop_space_folders_clone_new(),
            m.desktop_space_folders_other(),
        ],
        path: false,
        clone: null,
    });
});
it('offers to move other files aside when another Space also has a copy', async () => {
    const { transport } = await open({ places: { f_app: { candidates: ['/one/app'] } } });
    fillFolders(transport);
    await act(async () => window.dispatchEvent(new Event('focus')));
    await vi.waitFor(async () => {
        const items = await menu(m.desktop_space_folders_choose(), 'App', row('f_app'));
        expect(items.map(item => item.dataset.key)).toEqual(['/one/app', 'aside', 'other']);
    });
});
it.each([
    ['This daemon request is not supported', true],
    ['This machine does not support this daemon request', true],
    ['The disk is full', false],
])('asks to update a device that is too old to place folders: %s', async (message, isOld) => {
    await open({ folders: [] });
    const failure = placementFailure(root, new TransportError(message, 400), 'other-device');
    const update = m.desktop_space_folders_update_device({ device: root.daemonLabel('other-device') });
    expect(failure).toBe(isOld ? update : message);
});
it('says that the state of this computer could not be read, and reads it again when asked', async () => {
    const { backends, place } = await open({ shell: true, failedWorker: true });
    await vi.waitFor(() => expect(container.textContent).toContain(m.desktop_space_folders_read_failed()));
    expect({ status: backends.workerStatus, place: place.mock.calls.length }).toEqual({ status: 'failed', place: 0 });
    vi.mocked(root.transport.getBackendWorker).mockRestore();
    await press(byLabel(m.common_retry(), container));
    await vi.waitFor(() => expect(root.selectedProject?.backendOnly).toBe(false));
});
it('says that other files are in the way and moves them aside only when asked', async () => {
    const { transport, clone } = await open({ folders: [folders[0]!] });
    fillFolders(transport);
    await act(async () => window.dispatchEvent(new Event('focus')));
    await vi.waitFor(() => expect(row('f_app').textContent).toContain(m.desktop_space_folders_has_files()));
    expect(cloneIn('f_app')).toBeNull();
    const [aside] = await menu(m.desktop_space_folders_fix(), 'App', row('f_app'));
    expect(aside!.textContent).toBe(m.desktop_space_folders_move_aside());
    await press(aside!);
    await vi.waitFor(() =>
        expect(clone.mock.calls[0]?.[0]).toEqual({
            url: 'https://example.com/org/app.git',
            path: APP,
            moveAside: true,
        })
    );
    await vi.waitFor(() => expect(byLabel(m.common_cancel(), row('f_app'))).toBeNull(), 5000);
});
it('locates a missing folder and validates a replacement checkout on Save', async () => {
    const { attach } = await open({ found: { f_docs: '/existing/docs' } });
    await vi.waitFor(() => expect(locate('Notes', row('f_plain'))?.disabled).toBe(false));
    attach.mockClear();
    await press(locate('Notes', row('f_plain')));
    await vi.waitFor(() => expect(row('f_plain')?.getAttribute('data-folder-path')).toBe('/existing/notes'));

    choose.mockResolvedValueOnce(['/another/docs']);
    attach.mockRejectedValueOnce(
        new TransportError('The selected folder does not match this repository', 409, undefined, {
            reason: DIFFERENT_REPOSITORY,
        })
    );
    await press(byLabel(m.desktop_space_folders_more({ name: 'docs' }), row('f_docs')));
    await press(document.querySelector('[role="menuitem"][data-key="edit"]'));
    const editor = Modal.opened.at(-1)!.windowEl!;
    await press(byLabel(m.desktop_settings_clone_browse(), editor));
    expect(attach).toHaveBeenCalledTimes(1);
    await press(byLabel(m.common_save(), editor));
    await vi.waitFor(() => expect(editor.querySelector('[role="alert"]')?.textContent).toContain('does not match'));
    expect({
        path: row('f_docs').getAttribute('data-folder-path'),
        attached: attach.mock.calls.map(([request]) => request.folders),
    }).toEqual({
        path: '/existing/docs',
        attached: [
            [
                {
                    id: 'f_plain',
                    name: 'Notes',
                    git: null,
                    path: '/existing/notes',
                    previousPath: '/Users/dev/Clowdy/Projects/Notes',
                    create: true,
                },
            ],
            [
                {
                    id: 'f_docs',
                    name: 'Docs',
                    git: { url: 'https://example.com/org/docs.git' },
                    path: '/another/docs',
                    previousPath: '/existing/docs',
                },
            ],
        ],
    });
});
it('says that it looks for a folder with nothing in it, until the device has answered', async () => {
    const { place } = await open({ folders: [folders[1]!], shell: true });
    await vi.waitFor(() => expect(listRow(needsSetup('Docs'))).not.toBeNull());
    let answer = () => {};
    const held = new Promise<void>(resolve => {
        answer = resolve;
    });
    const original = place.getMockImplementation() ?? FixtureTransport.prototype.placeSpaceFolders;
    place.mockImplementation(async function (this: FixtureTransport, request) {
        await held;
        return original.call(this, request);
    });

    const project = root.navigationProjects.find(item => root.spaceForUiProject(item.id)?.spaceId === 's1')!;
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <SpaceFoldersEditor root={root} project={project} />
            </RootStoreProvider>
        )
    );
    await vi.waitFor(() => expect(container.textContent).toContain(m.desktop_space_folders_looking()));
    await act(async () => answer());
    await vi.waitFor(() => expect(container.textContent).toContain(m.desktop_space_folders_not_cloned_tag()));
    expect(container.textContent).not.toContain(m.desktop_space_folders_looking());

    // Opened again, it says what it knows at once, while the device answers anew.
    place.mockImplementation(() => new Promise(() => {}));
    await act(async () => reactRoot.render(null));
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <SpaceFoldersEditor root={root} project={project} />
            </RootStoreProvider>
        )
    );
    expect(container.textContent).toContain(m.desktop_space_folders_not_cloned_tag());
    expect(cloneIn('f_docs')?.disabled).toBe(false);
});
it('asks which copy to use when the device has several', async () => {
    const { attach } = await open({
        folders: [folders[1]!],
        places: { f_docs: { candidates: ['/one/docs', '/two/docs'] } },
    });
    await vi.waitFor(() => expect(row('f_docs')?.querySelector('[aria-haspopup]')).not.toBeNull());
    attach.mockClear();
    const [, second] = await menu(m.desktop_space_folders_choose(), 'Docs', row('f_docs'));
    await press(second!);
    await vi.waitFor(() =>
        expect(attach.mock.calls.map(([request]) => request.folders)).toEqual([
            [
                {
                    id: 'f_docs',
                    name: 'Docs',
                    git: { url: 'https://example.com/org/docs.git' },
                    path: '/two/docs',
                    previousPath: DOCS,
                },
            ],
        ])
    );
});
it('keeps a folder the user took out of the Space here in the list, to locate it again', async () => {
    await open({ places: { f_docs: { path: undefined, origin: undefined } } });
    await vi.waitFor(() => expect(row('f_docs')).not.toBeNull());
    expect({
        note: row('f_docs').textContent?.includes(m.desktop_space_folders_not_on_device()),
        clone: cloneIn('f_docs'),
        locate: locate('Docs', row('f_docs'))?.disabled,
    }).toEqual({ note: true, clone: null, locate: false });
});
it.each([true, false])('distinguishes a failed catalog read from zero folders: %s', async failed => {
    await open({ folders: [], failed });
    await vi.waitFor(() => expect(container.textContent).not.toContain(m.desktop_space_folders_loading()));
    await vi.waitFor(() => expect(Boolean(container.querySelector('[role="alert"]'))).toBe(failed));
    expect(container.textContent?.includes(m.desktop_space_folders_empty())).toBe(!failed);
});
it('says the same everywhere in the window of a Space with no folders, and offers to add one', async () => {
    await open({ folders: [], shell: true });
    await vi.waitFor(() => expect(container.textContent).toContain(m.desktop_space_folders_empty()));

    expect(container.textContent).toContain(m.desktop_space_folders_empty_hint());
    expect(container.textContent).toContain(m.desktop_workspace_no_chats_yet());
    expect(container.textContent).not.toContain(m.desktop_space_not_here());
    expect(byLabel(m.desktop_conversation_new_chat(), container)?.disabled).toBe(true);
    await press(addFolders());
    expect(Modal.opened).toHaveLength(1);

    // A member cannot add one.
    await act(async () => {
        for (const modal of [...Modal.opened]) modal.close(false);
        root.organizations = [{ id: 'team', shortId: 'team', name: 'Team', role: 'member' }];
    });
    expect(container.textContent).toContain(m.desktop_space_folders_empty_member_hint());
    expect(addFolders()).toBeNull();
});
it('adds a folder to a Space that has none, as a new folder of the Space', async () => {
    const { attach } = await open({ folders: [] });
    await vi.waitFor(() => expect(container.textContent).toContain(m.desktop_space_folders_empty()));
    await vi.waitFor(() => expect(addFolders()?.disabled).toBe(false));
    await press(addFolders());
    await vi.waitFor(() => expect(root.selectedProject?.backendOnly).toBe(false));
    expect(attach.mock.calls.map(([input]) => input.folders)).toEqual([
        [{ id: 'f_new', name: 'notes', git: null, path: '/existing/notes' }],
    ]);
});

it('moves a folder to an alias through the real daemon and shows one canonical path', async () => {
    const helpers = resolve('../../apps/daemon/test/helpers.ts');
    const client = resolve('../../apps/daemon/src/backend/client.ts');
    const launcher = `
        const { startHarness, tempDir, cleanTempDirs } = await import(${JSON.stringify(helpers)});
        const { workerStoreFor } = await import(${JSON.stringify(client)});
        const h = await startHarness();
        workerStoreFor(h.config.dataDir).saveMembership({ backendId: 'setup-backend', machineId: 'setup-machine', url: 'http://127.0.0.1:1', token: 'fixture', ca: null, createdAt: 1 });
        const { realpathSync, symlinkSync } = await import('node:fs');
        const { join } = await import('node:path');
        const folder = realpathSync(tempDir('setup-existing'));
        const alias = join(tempDir('setup-alias'), 'folder');
        symlinkSync(folder, alias, process.platform === 'win32' ? 'junction' : 'dir');
        console.log(JSON.stringify({ url: h.url, token: h.config.token, folder, alias }));
        process.stdin.resume();
        process.stdin.on('end', async () => { await h.stop(); cleanTempDirs(); process.exit(0); });
    `;
    const child = spawn('bun', ['-e', launcher], { stdio: ['pipe', 'pipe', 'pipe'] });
    child.stderr.on('data', () => undefined);
    let transport: HttpTransport | undefined;
    let daemonWindow: HappyWindow | undefined;
    try {
        const address = await new Promise<{ url: string; token: string; folder: string; alias: string }>(
            (resolve, reject) => {
                child.once('error', reject);
                child.once('exit', code => reject(new Error(`Harness exited ${code}`)));
                createInterface({ input: child.stdout }).on('line', line => {
                    try {
                        const value = JSON.parse(line);
                        if (value.url) resolve(value);
                    } catch {}
                });
            }
        );
        daemonWindow = new HappyWindow({ url: address.url });
        const fetchDaemon = daemonWindow.fetch.bind(daemonWindow) as unknown as typeof fetch;
        // happy-dom cannot run the real interactive socket; route its frames to the real daemon's HTTP endpoints.
        transport = new HttpTransport({ ...address, fetch: fetchDaemon, openSocket: socketOverFetch(fetchDaemon) });
        choose.mockResolvedValue([address.alias]);
        const { clone, attach, bridge } = await open({
            transport,
            connectionUrl: 'http://127.0.0.1:1',
            folders: [folders[2]!],
        });
        await vi.waitFor(() => expect(locate('Notes', row('f_plain'))?.disabled).toBe(false));
        await press(locate('Notes', row('f_plain')));
        await vi.waitFor(() => expect(row('f_plain')?.getAttribute('data-folder-path')).toBe(address.folder));
        expect(container.querySelectorAll('[data-folder-path]')).toHaveLength(1);
        const worker = await transport.getBackendWorker();
        expect({
            path: root.selectedProject?.project.folders[0]?.path,
            linkedSpace: worker.links.find(link => link.projectId === root.selectedProjectId)?.spaceId,
            clone: clone.mock.calls,
            attached: attach.mock.calls.length,
            catalogWrites: bridge.request.mock.calls.filter(
                ([req]) => req.path.includes('/folders') && req.method !== 'GET'
            ),
        }).toEqual({ path: address.folder, linkedSpace: 's1', clone: [], attached: 1, catalogWrites: [] });
    } finally {
        act(() => reactRoot.render(null));
        root?.dispose();
        transport?.close();
        await daemonWindow?.happyDOM.close();
        if (child.exitCode === null && child.signalCode === null) {
            const exited = new Promise(resolve => child.once('exit', resolve));
            const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
            child.stdin.end();
            await exited;
            clearTimeout(timer);
        }
    }
}, 30_000);

it('stops setup when this computer is no longer connected in the registry', async () => {
    const { transport, connection } = await open();
    const setup = new SpaceFolderSetup(
        root,
        connection,
        connection.backendId!,
        's1',
        'Opened Space',
        undefined,
        root.daemons.primaryId,
        transport
    );
    expect(setup.isCurrent()).toBe(true);
    root.daemons.entryOf(root.daemons.primaryId)!.status = 'offline';
    expect(setup.isCurrent()).toBe(false);
    setup.dispose();
});

/** Opens the window that changes the repository of the folder `App`. */
async function openChange() {
    await vi.waitFor(() => expect(byLabel(m.desktop_space_folders_more({ name: 'App' }), container)).not.toBeNull());
    await press(byLabel(m.desktop_space_folders_more({ name: 'App' }), container));
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(el =>
        el.textContent?.includes(m.desktop_settings_copy_edit())
    )!;
    await press(item);
    const field = () =>
        document.querySelector<HTMLInputElement>(
            `input[aria-label="${m.desktop_settings_copy_repository_address()}"]`
        )!;
    await vi.waitFor(() => expect(field()).not.toBeNull());
    const submit = () => byLabel(m.common_save(), document.body) as HTMLButtonElement;
    const type = (value: string) =>
        act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), value);
            field().dispatchEvent(new Event('input', { bubbles: true }));
        });
    return { field, submit, type };
}

it.each([false, true])('updates matching repositories in other Spaces only when selected (%s)', async optIn => {
    const url = 'https://example.com/org/app.git';
    const next = 'https://git.example.com/org/app.git';
    const app: BackendFolder = { id: 'f_app', spaceId: 's1', name: 'App', git: { url, previous: [] } };
    const twin: BackendFolder = {
        id: 'f_twin',
        spaceId: 's2',
        name: 'Same app',
        git: { url: 'git@example.com:org/app.git', previous: [] },
    };
    const patched = vi.fn();
    const patch = (folder: BackendFolder) => (request: { body?: unknown }) => {
        patched(folder.id, request.body);
        return ok({ ...folder, git: { url: next, previous: [folder.git!.url] } });
    };
    await open({
        folders: [app],
        otherFolders: [twin],
        answers: {
            'PATCH /v1/spaces/s1/folders/f_app': patch(app),
            'PATCH /v1/spaces/s2/folders/f_twin': patch(twin),
        },
    });
    const { field, submit, type } = await openChange();
    expect(field().value).toBe(url);
    await type(next);
    await vi.waitFor(() => expect(document.body.textContent).toContain('Other Space'));
    const also = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(also.checked).toBe(false);
    if (optIn) await press(also);
    await press(submit());
    await vi.waitFor(() => expect(field()).toBeNull());
    await vi.waitFor(() =>
        expect(patched.mock.calls).toEqual([
            ['f_app', { gitUrl: next, replacesGitUrl: url }],
            ...(optIn ? [['f_twin', { gitUrl: next, replacesGitUrl: 'git@example.com:org/app.git' }]] : []),
        ])
    );
});

it('waits for the other Spaces before a repository can be changed, and names the ones it could not read', async () => {
    const app: BackendFolder = {
        id: 'f_app',
        spaceId: 's1',
        name: 'App',
        git: { url: 'https://example.com/org/app.git', previous: [] },
    };
    let answer!: () => void;
    const held = new Promise<void>(resolve => {
        answer = resolve;
    });
    await open({ folders: [app] });
    const real = root.backends!.request.bind(root.backends!);
    vi.spyOn(root.backends!, 'request').mockImplementation((async (...args: Parameters<typeof real>) => {
        if (!args[2].includes('/spaces/s2/folders')) return real(...args);
        await held;
        throw new Error('No answer');
    }) as typeof real);
    const { submit, type } = await openChange();
    await type('https://git.example.com/org/app.git');
    expect(submit().disabled).toBe(true);
    await act(async () => answer());
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    expect(document.body.textContent).toContain(m.desktop_space_folders_repository_unread({ names: 'Other Space' }));
});

it('starts from the present address when somebody else changed the repository meanwhile', async () => {
    const git = (url: string, ...previous: string[]) => ({ url, previous });
    const [old, theirs, mine] = ['old', 'theirs', 'mine'].map(name => `https://${name}.example.com/org/app.git`);
    const app: BackendFolder = { id: 'f_app', spaceId: 's1', name: 'App', git: git(old!) };
    const patched = vi.fn();
    await open({
        folders: [app],
        answers: {
            'PATCH /v1/spaces/s1/folders/f_app': (request: { body?: unknown }) => {
                patched(request.body);
                return patched.mock.calls.length === 1
                    ? refused('conflict')
                    : ok({ ...app, git: git(mine!, theirs!, old!) });
            },
        },
    });
    const { submit, type } = await openChange();
    const real = root.backends!.request.bind(root.backends!);
    vi.spyOn(root.backends!, 'request').mockImplementation((async (...args: Parameters<typeof real>) =>
        args[1] === 'GET' && args[2] === '/v1/spaces/s1/folders'
            ? [{ ...app, git: git(theirs!, old!) }]
            : real(...args)) as typeof real);
    await type(mine!);
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    await press(submit());
    await vi.waitFor(() =>
        expect(document.body.textContent).toContain(
            m.desktop_space_folders_repository_changed_meanwhile({ url: theirs! })
        )
    );
    await vi.waitFor(() => expect(submit().disabled).toBe(false));
    await press(submit());
    await vi.waitFor(() =>
        expect(patched.mock.calls.map(([body]) => body)).toEqual([
            { gitUrl: mine, replacesGitUrl: old },
            { gitUrl: mine, replacesGitUrl: theirs },
        ])
    );
});

const GITHUB_URL = 'https://github.com/acme/app.git';
const IDS = { repository: 'acme/app', installationId: 11, repositoryId: 22 };
const PUSH: BackendGitHubOperation[] = ['clone', 'fetch', 'push', 'create_pull_request'];

/** Opens the folder `App` on GitHub. `found` and `operations`: what Cloud says of it and what is allowed now. */
async function openAccess({
    found = { ...IDS, operations: [...PUSH, 'merge_pull_request'] },
    operations,
    url = GITHUB_URL,
    answers = {},
}: {
    found?: BackendFolderGitHub | null;
    operations?: BackendGitHubOperation[];
    url?: string;
    answers?: Parameters<typeof mockBackends>[1];
} = {}) {
    const put = vi.fn();
    const asked = vi.fn();
    await open({
        folders: [{ id: 'f_app', spaceId: 's1', name: 'App', git: { url, previous: [] } }],
        answers: {
            'GET /v1/spaces/s1/folders/f_app/github': () => {
                asked();
                return found ? ok(found) : { ok: false, status: 404, error: 'not_found' };
            },
            'GET /v1/spaces/s1/github': ok(operations ? [{ spaceId: 's1', ...IDS, operations, revision: 3 }] : []),
            'PUT /v1/spaces/s1/github': ({ body }) => {
                put(body);
                return ok(body);
            },
            ...answers,
        },
    });
    // The role of the account in the Organization comes with its Spaces.
    await vi.waitFor(() => expect(root.organizations.length).toBeGreaterThan(0));
    const { submit } = await openChange();
    const trigger = () =>
        [...document.querySelectorAll<HTMLButtonElement>('button')].find(
            el => el.getAttribute('aria-haspopup') === 'listbox' && el.closest('form')
        );
    const choose = async (label: string) => {
        await press(trigger()!);
        const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(el =>
            el.textContent?.startsWith(label)
        )!;
        await press(option);
    };
    return { put, asked, submit, trigger, choose };
}

it('an administrator allows a repository with one choice, which becomes its operations', async () => {
    const { put, submit, trigger, choose } = await openAccess();
    await vi.waitFor(() => expect(trigger()?.textContent).toContain(m.desktop_folder_github_off()));
    expect(document.body.textContent).toContain(m.desktop_folder_github_devices());
    expect(submit().disabled).toBe(true);
    await choose(m.desktop_folder_github_push());
    await press(submit());
    await vi.waitFor(() => expect(put.mock.calls).toEqual([[{ ...IDS, operations: PUSH, revision: 0 }]]));
});

it('an access that fits no level is shown as custom and stays until another is chosen', async () => {
    const { put, submit, trigger, choose } = await openAccess({ operations: ['clone', 'push'] });
    await vi.waitFor(() => expect(trigger()?.textContent).toContain(m.desktop_folder_github_custom()));
    expect(submit().disabled).toBe(true);
    await choose(m.desktop_folder_github_off());
    await press(submit());
    await vi.waitFor(() => expect(put.mock.calls).toEqual([[{ ...IDS, operations: [], revision: 3 }]]));
});

it('says who connects GitHub when the Organization has no installation', async () => {
    const { trigger } = await openAccess({ found: { repository: 'acme/app', reason: 'not_bound' } });
    await vi.waitFor(() => expect(document.body.textContent).toContain(m.desktop_folder_github_not_bound()));
    expect(trigger()!.disabled).toBe(true);
});

it('leads to the page that connects GitHub where Cloud has one, and looks again when the person is back', async () => {
    let found: BackendFolderGitHub = { repository: 'acme/app', reason: 'not_bound' };
    const page = 'https://cloud.test/connect/github?organization=team';
    const { trigger } = await openAccess({
        answers: {
            'GET /v1/spaces/s1/folders/f_app/github': () => ok(found),
            'GET /v1/organizations/team/integrations': ok({
                services: [],
                connections: [],
                connectAt: { github: page },
            }),
        },
    });
    const link = () => document.querySelector<HTMLAnchorElement>(`a[href="${page}"]`);
    await vi.waitFor(() => expect(link()).not.toBeNull());
    expect(document.body.textContent).toContain(m.desktop_folder_github_not_connected());
    expect(document.body.textContent).not.toContain(m.desktop_folder_github_not_bound());
    found = { ...IDS, operations: PUSH };
    await act(async () => void window.dispatchEvent(new Event('focus')));
    await vi.waitFor(() => expect(link()).toBeNull());
    expect(trigger()!.disabled).toBe(false);
});

it('shows what is allowed now when somebody else changed it meanwhile', async () => {
    const { submit, trigger, choose } = await openAccess({
        operations: ['clone', 'fetch'],
        answers: { 'PUT /v1/spaces/s1/github': { ok: false, status: 409, error: 'conflict' } },
    });
    await vi.waitFor(() => expect(trigger()?.textContent).toContain(m.desktop_folder_github_read()));
    await choose(m.desktop_folder_github_off());
    await press(submit());
    await vi.waitFor(() => expect(document.body.textContent).toContain(m.desktop_folder_github_changed()));
    expect(trigger()!.textContent).toContain(m.desktop_folder_github_read());
});

it('offers no access with an older Cloud', async () => {
    const older = await openAccess({ found: null });
    await vi.waitFor(() => expect(older.asked).toHaveBeenCalled());
    await vi.waitFor(() => expect(older.trigger()).toBeUndefined());
});

it.each([
    ['a member', { answers: { 'GET /v1/teams': ok([{ id: 'team', name: 'Team', role: 'member' }]) } }],
    ['a repository elsewhere', { url: 'https://gitlab.com/acme/app.git' }],
])('offers no access to %s', async (_, options) => {
    const { asked, trigger } = await openAccess(options);
    expect(trigger()).toBeUndefined();
    expect(asked).not.toHaveBeenCalled();
});
