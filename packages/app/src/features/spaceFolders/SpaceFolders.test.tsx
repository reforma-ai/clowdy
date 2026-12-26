// @vitest-environment happy-dom
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { Window as HappyWindow } from 'happy-dom';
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
import { press } from '../remote/testing';
import { spaceFolderSetupAccount } from './SpaceFolderSetup';
import { SpaceFolders } from './SpaceFolders';

import type { BackendFolder, WorkerSpaceFolderDiscoveryResult } from '@clowdy/protocol';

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
        failed?: boolean;
        discovery?: () => Promise<WorkerSpaceFolderDiscoveryResult>;
        shell?: boolean;
        transport?: import('../../daemon/transport').Transport;
        connectionUrl?: string;
        expectSetup?: boolean;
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
        'GET /v1/spaces/s2/folders': ok([]),
        'GET /v1/spaces/s1/tasks': ok({ revision: 1, statuses: [], tasks: [], labels: [] }),
        'GET /v1/spaces/s1/revision': ok({ revision: 1 }),
        'GET /v1/spaces/s1/assignees': ok([]),
        'GET /v1/teams': ok([{ id: 'team', name: 'Team', role: 'admin' }]),
        'GET /v1/machines': ok([]),
    });
    const started = backends.start(bridge, transport);
    stop = started.stop;
    await started.loaded;
    await backends.refreshWorker();
    const discover = vi.spyOn(transport, 'discoverSpaceFolders');
    if (options.discovery) discover.mockImplementation(options.discovery);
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
    const space = root.spaceForUiProject(selected.id);
    const scope = space && { ...space, account: spaceFolderSetupAccount(connection) };
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                {options.shell ? (
                    <>
                        <Shell />
                        <SpaceSwitcher />
                    </>
                ) : (
                    <SpaceFolders scope={scope} projectName={selected.name} />
                )}
            </RootStoreProvider>
        )
    );
    if (!options.shell && options.expectSetup !== false) {
        const toggle = container.querySelector('[data-testid="space-folder-toggle"]');
        if (!toggle)
            throw new Error(
                `Setup entry unavailable: ${root.phase}, ${root.loadError}, ${root.selectedProjectId}, ${root.transport.isLocal}`
            );
        if (toggle.getAttribute('aria-expanded') !== 'true') await press(toggle);
    }
    return { transport, bridge, backends, connection, clone, attach, discover };
}
const button = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
const row = (id: string) => container.querySelector<HTMLElement>(`[role="row"][data-key="${id}"]`)!;
const check = (name: string) => container.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!;
async function select(name: string) {
    await act(async () => check(name).click());
}
const byLabel = (name: string, within: ParentNode = container) =>
    [...within.querySelectorAll<HTMLButtonElement>('button')].find(el => el.textContent === name)!;

it('keeps the Shell clear and offers local folder setup inside Edit folders', async () => {
    const { clone, attach } = await open({ shell: true });
    expect(container.querySelector('[data-testid="space-folder-setup"]')).toBeNull();

    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    const space = [...container.querySelectorAll('button')].find(button =>
        button.getAttribute('aria-label')?.startsWith('Opened Space')
    )!;
    await act(async () => {
        space.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    const edit = [...document.querySelectorAll('[role="menuitem"]')].find(
        item => item.textContent === m.desktop_settings_edit_space_folders_action()
    );
    await press(edit ?? null);
    const dialog = Modal.opened.at(-1)?.windowEl;
    await vi.waitFor(() => expect(dialog?.querySelectorAll('[role="row"][data-key^="f_"]')).toHaveLength(3));
    expect({
        tasks: root.selectedProject?.source?.loaded,
        localFolders: root.selectedProject?.project.folders,
        clone: clone.mock.calls,
        attach: attach.mock.calls,
        connectDisabled: dialog?.querySelector<HTMLButtonElement>('[data-testid="space-folders-connect"]')?.disabled,
        cloneDisabled: dialog?.querySelector<HTMLButtonElement>('[data-testid="space-folders-clone"]')?.disabled,
    }).toEqual({ tasks: true, localFolders: [], clone: [], attach: [], connectDisabled: true, cloneDisabled: true });

    await press(byLabel(m.desktop_connections_locate(), dialog!.querySelector('[role="row"][data-key="f_plain"]')!));
    await press(dialog!.querySelector('[data-testid="space-folders-connect"]'));
    await vi.waitFor(() => {
        expect(dialog?.querySelector('[data-folder-path="/existing/notes"]')).not.toBeNull();
        expect(dialog?.querySelector('[role="row"][data-key="f_app"]')).not.toBeNull();
    });
});
it.each([
    { failed: true, empty: false },
    { failed: false, empty: true },
])('distinguishes a failed catalog read from zero folders: $failed', async ({ failed, empty }) => {
    await open({ folders: [], failed });
    await vi.waitFor(() => expect(Boolean(container.querySelector('[role="alert"]'))).toBe(failed));
    await vi.waitFor(() => expect(Boolean(container.querySelector('[data-testid="space-folders-empty"]'))).toBe(empty));
});
it('connects a manually located non-Git folder and preserves the selected Space without publishing the catalog', async () => {
    const { clone, attach, bridge, connection } = await open();
    await vi.waitFor(() => expect(row('f_plain')).not.toBeNull());
    await press(byLabel(m.desktop_connections_locate(), row('f_plain')));
    await press(button('space-folders-connect'));
    await vi.waitFor(() => expect(root.selectedProject?.backendOnly).toBe(false));
    expect({
        space: root.spaceForUiProject(root.selectedProjectId!),
        folders: attach.mock.calls[0]?.[0].folders,
        clone: clone.mock.calls,
        catalogWrites: bridge.request.mock.calls.filter(
            ([req]) => req.path.endsWith('/folders') && req.method !== 'GET'
        ),
    }).toEqual({
        space: { backendId: connection.backendId, spaceId: 's1' },
        folders: [{ id: 'f_plain', name: 'Notes', git: null, path: '/existing/notes' }],
        clone: [],
        catalogWrites: [],
    });
});
it('preserves a saved path and connects only the chosen ambiguous checkout', async () => {
    const { attach } = await open({
        discovery: async () => ({
            folders: [
                { folderId: 'f_app', linkedPath: '/kept/app', candidates: [] },
                { folderId: 'f_docs', candidates: ['/one/docs', '/two/docs'] },
                { folderId: 'f_plain', candidates: [] },
            ],
        }),
    });
    await vi.waitFor(() => expect(check('App').disabled).toBe(true));
    expect({
        connectDisabled: button('space-folders-connect').disabled,
        selected: check('Docs').checked,
        saved: row('f_app').textContent?.includes('/kept/app'),
        choices: row('f_docs').querySelectorAll('[aria-haspopup="listbox"]').length,
    }).toEqual({ connectDisabled: true, selected: false, saved: true, choices: 1 });
    await press(row('f_docs').querySelector('[aria-haspopup="listbox"]'));
    await press(document.querySelector('[role="option"][data-key="/two/docs"]'));
    await press(button('space-folders-connect'));
    await vi.waitFor(() =>
        expect(attach.mock.calls[0]?.[0].folders).toEqual([
            { id: 'f_docs', name: 'Docs', git: { url: 'https://example.com/org/docs.git' }, path: '/two/docs' },
        ])
    );
});
it('clones only selected rows into approved destinations and retains successful rows after failure and retry', async () => {
    const { transport, clone, attach } = await open();
    clone.mockImplementation(async input => {
        if (input.url.endsWith('/docs.git')) throw new TransportError('denied', 409);
        return input.path;
    });
    await vi.waitFor(() => expect(row('f_docs')?.textContent).toContain('/docs'));
    choose.mockResolvedValueOnce(['/chosen']);
    await press(byLabel(m.desktop_space_folders_change_destination(), row('f_app')));
    const target = await transport.getGitCloneTarget(folders[0]!.git!.url, '/chosen');
    await vi.waitFor(() => expect(row('f_app')?.textContent).toContain(target.path));
    await select('App');
    await select('Docs');
    await press(button('space-folders-clone'));
    await vi.waitFor(() => expect(clone.mock.calls).toHaveLength(2));
    await vi.waitFor(() => expect(check('App').disabled).toBe(true));
    expect({
        clones: clone.mock.calls.map(([input]) => input),
        attached: attach.mock.calls.map(([input]) => input.folders.map(f => f.id)),
        selectedFailed: check('Docs').checked,
    }).toEqual({
        clones: [
            { url: 'https://example.com/org/app.git', path: '/chosen' },
            { url: 'https://example.com/org/docs.git', path: '/Users/dev/Clowdy/Projects/docs' },
        ],
        attached: [['f_app']],
        selectedFailed: true,
    });
    clone.mockResolvedValue('/retry/docs');
    await vi.waitFor(() => expect(button('space-folders-clone').disabled).toBe(false));
    await press(button('space-folders-clone'));
    await vi.waitFor(() =>
        expect(attach.mock.calls.map(([input]) => input.folders.map(f => f.id))).toEqual([['f_app'], ['f_docs']])
    );
    expect(clone.mock.calls).toHaveLength(3);
});
it('cancels discovery when the selected Space changes and ignores a late result', async () => {
    let finish!: (value: WorkerSpaceFolderDiscoveryResult) => void;
    const { discover } = await open({
        discovery: () =>
            new Promise(resolve => {
                finish = resolve;
            }),
    });
    await vi.waitFor(() => expect(discover).toHaveBeenCalled());
    const signal = discover.mock.calls[0]![1]!;
    await act(async () =>
        root.selectProject(
            root.navigationProjects.find(project => root.spaceForUiProject(project.id)?.spaceId === 's2')!.id,
            { instant: true }
        )
    );
    await act(async () => finish({ folders: [{ folderId: 'f_app', candidates: ['/late/app'] }] }));
    expect({
        aborted: signal.aborted,
        latePath: container.textContent?.includes('/late/app'),
        space: root.spaceForUiProject(root.selectedProjectId!)?.spaceId,
    }).toEqual({ aborted: true, latePath: false, space: 's2' });
});
it('does not attach a completed clone after its row is deselected', async () => {
    let finish!: (path: string) => void;
    const { clone, attach } = await open();
    clone.mockImplementation(
        () =>
            new Promise(resolve => {
                finish = resolve;
            })
    );
    await vi.waitFor(() => expect(row('f_app')?.textContent).toContain('/app'));
    await select('App');
    await press(button('space-folders-clone'));
    await vi.waitFor(() => expect(clone).toHaveBeenCalled());
    await select('App');
    await act(async () => finish('/completed/app'));
    expect({
        attach: attach.mock.calls,
        selected: check('App').checked,
        path: row('f_app').textContent?.includes('/completed/app'),
    }).toEqual({ attach: [], selected: false, path: true });
});
it('cancels a clone on account replacement and never attaches its late result', async () => {
    let finish!: (path: string) => void;
    const { clone, attach, bridge, connection } = await open();
    clone.mockImplementation(
        () =>
            new Promise(resolve => {
                finish = resolve;
            })
    );
    await vi.waitFor(() => expect(row('f_app')?.textContent).toContain('/app'));
    await select('App');
    await press(button('space-folders-clone'));
    await vi.waitFor(() => expect(clone).toHaveBeenCalled());
    const signal = clone.mock.calls[0]![2]!;
    await act(async () => bridge.send([{ ...connection, user: { id: 'other', name: 'Other' } }]));
    await act(async () => finish('/late/app'));
    expect({
        attach: attach.mock.calls,
        aborted: signal.aborted,
        setup: container.querySelector('[data-testid="space-folder-setup"]'),
    }).toEqual({ attach: [], aborted: true, setup: null });
});

it('requires fresh approval when the exact clone destination changes before starting', async () => {
    const { transport, clone, attach } = await open();
    await vi.waitFor(() => expect(row('f_app')?.textContent).toContain('/app'));
    await select('App');
    vi.spyOn(transport, 'getGitCloneTarget').mockResolvedValue({ folder: '/changed', path: '/changed/app' });
    await press(button('space-folders-clone'));
    await vi.waitFor(() => expect(row('f_app').querySelector('[role="alert"]')).not.toBeNull());
    expect({
        clone: clone.mock.calls,
        attach: attach.mock.calls,
        disabled: button('space-folders-clone').disabled,
    }).toEqual({ clone: [], attach: [], disabled: true });
    await press(byLabel(m.common_retry(), row('f_app')));
    await vi.waitFor(() => expect(button('space-folders-clone').disabled).toBe(false));
    expect(clone.mock.calls).toEqual([]);
});
it('refreshes previews after Settings closes and keeps clone approval explicit', async () => {
    const { transport, clone, attach } = await open();
    await vi.waitFor(() => expect(row('f_app')?.textContent).toContain('/app'));
    await select('App');
    await act(async () => root.ui.openSettings('source-control'));
    vi.spyOn(transport, 'getGitCloneTarget').mockResolvedValue({
        folder: '/from-settings',
        path: '/from-settings/app',
    });
    await act(async () => root.ui.closeSettings());
    await vi.waitFor(() => expect(row('f_app').textContent).toContain('/from-settings/app'));
    expect({ selected: check('App').checked, clone: clone.mock.calls, attach: attach.mock.calls }).toEqual({
        selected: true,
        clone: [],
        attach: [],
    });
});

it('connects a non-Git folder by its alias through the real daemon and hides setup', async () => {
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
        const { clone, attach, bridge, discover, connection } = await open({
            transport,
            connectionUrl: 'http://127.0.0.1:1',
            folders: [folders[2]!],
        });
        await vi.waitFor(() => expect(row('f_plain')).not.toBeNull());
        await press(byLabel(m.desktop_connections_locate(), row('f_plain')));
        await press(button('space-folders-connect'));
        await vi.waitFor(() => expect(root.selectedProject?.backendOnly).toBe(false));
        await vi.waitFor(() => expect(button('space-folder-toggle')).toBeNull());
        expect(discover).toHaveBeenLastCalledWith({
            backendId: connection.backendId,
            spaceId: 's1',
            folders: [{ id: 'f_plain', git: null }],
        });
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

it.each([{ git: null }, { git: { url: 'https://example.com/shared/original.git' } }])(
    'keeps persisted cloud identity after reload despite different local name or origin: $git',
    async ({ git }) => {
        const catalog = [{ ...folders[2]!, git }];
        const first = await open({ folders: catalog });
        await vi.waitFor(() => expect(row('f_plain')).not.toBeNull());
        await press(byLabel(m.desktop_connections_locate(), row('f_plain')));
        await press(button('space-folders-connect'));
        await vi.waitFor(() => expect(root.selectedProject?.backendOnly).toBe(false));
        await act(async () => reactRoot.render(null));
        root.dispose();
        stop?.();
        const reloaded = await open({ transport: first.transport, folders: catalog, expectSetup: false });
        await vi.waitFor(() => expect(reloaded.discover).toHaveBeenCalled());
        await vi.waitFor(() => expect(button('space-folder-toggle')).toBeNull());
        await root.syncProjectFolders(root.selectedProject!.project);
        expect({
            paths: root.selectedProject!.project.folders.map(folder => folder.path),
            writes: reloaded.bridge.request.mock.calls.filter(
                ([request]) => request.path.includes('/folders') && request.method !== 'GET'
            ),
        }).toEqual({ paths: ['/existing/notes'], writes: [] });

        reloaded.discover.mockResolvedValue({ folders: [{ folderId: 'f_plain', candidates: [] }] });
        await act(async () => window.dispatchEvent(new Event('focus')));
        await vi.waitFor(() => expect(button('space-folder-toggle')).not.toBeNull());
    }
);

it('disables Cancel while an attachment mutation is pending', async () => {
    const { attach, transport } = await open({ folders: [folders[2]!] });

    let finish!: () => void;
    attach.mockImplementation(async request => {
        await new Promise<void>(resolve => {
            finish = resolve;
        });
        return FixtureTransport.prototype.attachSpaceFolders.call(transport as FixtureTransport, request);
    });
    await vi.waitFor(() => expect(row('f_plain')).not.toBeNull());
    await press(byLabel(m.desktop_connections_locate(), row('f_plain')));
    await press(button('space-folders-connect'));
    await vi.waitFor(() => expect(attach).toHaveBeenCalled());
    expect(button('space-folders-cancel').disabled).toBe(true);
    await act(async () => finish());
    await vi.waitFor(() => expect(root.selectedProject?.backendOnly).toBe(false));
});
