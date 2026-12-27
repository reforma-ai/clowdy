// @vitest-environment happy-dom

import { Menu } from '@clowdy/components/List';
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FIXTURE_EMPTY_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { openCloneRepository } from '../../shell/CloneRepositoryForm';
import { FolderList } from '../../shell/FolderList';
import { folderChooser } from '../../shell/folderChooser';
import { RootStore } from '../../stores';
import { pasteFiles } from '../chats/pastedFiles';
import { clipboardOf } from '../files/systemClipboard';
import { OpenInSubmenu, useOpenApps } from '../openWith';
import { openDeviceSettings } from '../settings/openDeviceSettings';
import { locateFolderByDialog } from '../settings/projects/projectActions';
import { openSpaceFoldersDialog } from '../settings/projects/SpaceFoldersDialog';
import { localOnlyHint } from './remoteView';
import { buttonNamed, press, type, watching } from './testing';
import { nativeFolderDialog, remoteMode, useRemoteMode } from './useRemoteMode';

import type { Project, ProjectFolder } from '@clowdy/protocol';
import type { DesktopBridge, OpenApps } from '../../bridge/bridge';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const remoteTransport = Object.assign(new FixtureTransport(), { isLocal: false });
const localTransport = new FixtureTransport();
const settle = () => act(async () => void (await new Promise(resolve => setTimeout(resolve, 60))));

const APPS: OpenApps = {
    editors: [{ id: 'cursor', name: 'Cursor' }],
    terminals: [{ id: 'ghostty', name: 'Ghostty' }],
    fileManagers: [{ id: 'finder', name: 'Finder' }],
};

function desktop(overrides: Partial<DesktopBridge> = {}) {
    const bridge = {
        platform: 'darwin',
        chooseDirectories: vi.fn(async () => ['/Users/dev/code']),
        getOpenApps: vi.fn(async () => APPS),
        openPath: vi.fn(async () => undefined),
        readClipboardFiles: vi.fn(async () => []),
        writeClipboardFiles: vi.fn(async () => undefined),
        pasteClipboardFiles: vi.fn(async () => undefined),
    };

    Object.assign(bridge, overrides);
    (window as { desktop?: unknown }).desktop = bridge;

    return bridge;
}

afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    vi.restoreAllMocks();
    delete (window as { desktop?: unknown }).desktop;
    document.body.innerHTML = '';
});

describe('useRemoteMode', () => {
    it('reads locality strictly from the given transport', () => {
        expect(remoteMode()).toEqual({ remote: false });
        expect(remoteMode(localTransport)).toEqual({ remote: false });
        expect(remoteMode(remoteTransport)).toEqual({ remote: true });
    });

    it('reflects the bound place transport', () => {
        const Probe = watching(({ transport }: { transport?: typeof remoteTransport }) => (
            <span>{useRemoteMode(transport).remote ? 'remote' : 'local'}</span>
        ));
        const container = document.body.appendChild(document.createElement('div'));
        const root = createRoot(container);

        act(() => root.render(<Probe transport={localTransport} />));
        expect(container.textContent).toBe('local');

        act(() => root.render(<Probe transport={remoteTransport} />));
        expect(container.textContent).toBe('remote');

        act(() => root.unmount());
    });
});

describe('folderChooser', () => {
    it('takes a dialog that failed to open for a closed one', async () => {
        desktop({ chooseDirectories: vi.fn(async () => Promise.reject(new Error('no window'))) });
        expect(await folderChooser(localTransport)!()).toEqual([]);
    });

    it('asks nothing where no list or dialog can be shown', () => {
        expect(folderChooser(localTransport)).toBeUndefined();
        desktop();
        const old = Object.assign(new FixtureTransport(), { isLocal: false, listDirectories: undefined });
        expect(folderChooser(old)).toBeUndefined();
    });
});

describe('openDeviceSettings', () => {
    it('selects the device behind the transport, and opens nothing for one it does not know', () => {
        const ui = { setSettingsDaemonId: vi.fn(), openSettings: vi.fn() };
        const root = {
            ui,
            daemonIdForTransport: (transport: unknown) => (transport === remoteTransport ? 'enrolled:c:m' : undefined),
        } as unknown as RootStore;

        openDeviceSettings(root, 'providers', localTransport);
        expect(ui.openSettings).not.toHaveBeenCalled();

        openDeviceSettings(root, 'providers', remoteTransport);
        expect(ui.setSettingsDaemonId).toHaveBeenCalledWith('enrolled:c:m');
        expect(ui.openSettings).toHaveBeenCalledWith('providers');
    });
});

describe('the system folder dialog', () => {
    it('is the bridge dialog on this computer, and none on a remote transport or outside the desktop app', () => {
        expect(nativeFolderDialog()).toBeUndefined();

        const bridge = desktop();

        expect(nativeFolderDialog(localTransport)).toBe(bridge.chooseDirectories);
        expect(nativeFolderDialog(remoteTransport)).toBeUndefined();
    });

    it("locates a folder of another device in that device's own folders", async () => {
        const bridge = desktop();
        const root = {
            workspaceBindingFor: () => ({ transport: remoteTransport, daemonId: 'enrolled:c:m' }),
            daemonLabel: () => 'Build box',
        } as unknown as RootStore;

        const located = locateFolderByDialog(
            root,
            { id: 'p1' } as Project,
            { id: 'f1', path: '/srv/app' } as ProjectFolder
        );
        await settle();

        expect(document.body.textContent).toContain('Choose a folder on Build box');
        await act(async () => Modal.opened.at(-1)!.close(false));
        expect(await located).toBe(false);
        expect(bridge.chooseDirectories).not.toHaveBeenCalled();
    });
});

describe('Space folders on a remote transport', () => {
    const stubLayout = () => {
        const box = { x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 400, width: 400, height: 400 };
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ ...box, toJSON: () => box });
        vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([box] as unknown as DOMRectList);
    };

    let root: RootStore;
    afterEach(() => root?.dispose());
    const open = async (transport = localTransport) => {
        const create = Modal.create.bind(Modal);
        stubLayout();
        vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
        root = new RootStore(transport);
        await root.load();
        const project = root.projectById(FIXTURE_EMPTY_PROJECT_ID)!;
        act(() => openSpaceFoldersDialog({ project, root }));
        await settle();
    };

    it('opens the remote folder browser on a browsable remote transport, and never opens the system dialog', async () => {
        const bridge = desktop();
        await open(remoteTransport);

        expect(document.body.querySelector('input[aria-label="Remote folder path"]')).toBeNull();
        expect(buttonNamed(document.body, 'Add folders…')).toBeDefined();
        expect(buttonNamed(document.body, 'Add from Git…')).toBeDefined();

        await press(buttonNamed(document.body, 'Add folders…'));
        await settle();

        expect(bridge.chooseDirectories).not.toHaveBeenCalled();
        expect(document.body.textContent).toContain('Choose a folder');
    });

    it('falls back to a typed remote path when the remote transport cannot list directories', async () => {
        const bridge = desktop();
        const withoutBrowse = Object.assign(new FixtureTransport(), { isLocal: false, listDirectories: undefined });
        await open(withoutBrowse);
        const field = document.body.querySelector<HTMLInputElement>('input[aria-label="Remote folder path"]')!;

        expect(field).not.toBeNull();
        expect(buttonNamed(document.body, 'Add folders…')).toBeUndefined();
        expect(buttonNamed(document.body, 'Add from Git…')).toBeDefined();

        await type(field, '/home/deploy/app/');
        await press(buttonNamed(document.body, 'Add folder'));
        await settle();

        expect(root.projectById(FIXTURE_EMPTY_PROJECT_ID)?.folders.map(folder => folder.path)).toEqual([
            '/Users/dev/clowdy',
            '/home/deploy/app',
        ]);
        expect(bridge.chooseDirectories).not.toHaveBeenCalled();
    });

    it('keeps the system dialog on this computer', async () => {
        desktop();
        await open(localTransport);

        expect(buttonNamed(document.body, 'Add folders…')).toBeDefined();
        expect(document.body.querySelector('input[aria-label^="Folder path"]')).toBeNull();
    });
});

describe('the folder list on a remote transport', () => {
    const list = (transport = localTransport) => (
        <FolderList
            items={[]}
            getKey={item => String(item)}
            getPath={item => String(item)}
            getName={item => String(item)}
            onAdd={() => undefined}
            transport={transport}
        />
    );

    it('keeps the identical Add folders button on a browsable remote transport and opens the remote folder browser instead of the native dialog', async () => {
        const create = Modal.create.bind(Modal);
        vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
        const bridge = desktop();

        const container = document.body.appendChild(document.createElement('div'));
        const root = createRoot(container);

        act(() => root.render(list(remoteTransport)));

        expect(container.querySelector('input[aria-label="Remote folder path"]')).toBeNull();
        expect(container.textContent).toContain('Add folders…');
        expect(container.textContent).toContain('Add from Git…');

        await press(buttonNamed(container, 'Add folders…'));
        expect(bridge.chooseDirectories).not.toHaveBeenCalled();
        expect(document.body.textContent).toContain('Choose a folder');

        act(() => root.unmount());
    });

    it('falls back to a typed remote path when the remote transport cannot list directories', () => {
        desktop();

        const withoutBrowse = Object.assign(new FixtureTransport(), { isLocal: false, listDirectories: undefined });
        const container = document.body.appendChild(document.createElement('div'));
        const root = createRoot(container);

        act(() => root.render(list(withoutBrowse)));

        expect(container.querySelector('input[aria-label="Remote folder path"]')).not.toBeNull();
        expect(container.textContent).not.toContain('Add folders…');
        expect(container.textContent).toContain('Add from Git…');

        act(() => root.unmount());
    });

    it('offers the system dialog on this computer', () => {
        desktop();

        const container = document.body.appendChild(document.createElement('div'));
        const root = createRoot(container);

        act(() => root.render(list(localTransport)));

        expect(container.textContent).toContain('Add folders…');

        act(() => root.unmount());
    });
});

describe('Clone repository on a remote transport', () => {
    it('opens the remote folder browser when available and falls back to a typed path otherwise', async () => {
        const create = Modal.create.bind(Modal);
        const box = { x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 400, width: 400, height: 400 };
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ ...box, toJSON: () => box });
        vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([box] as unknown as DOMRectList);

        vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
        const bridge = desktop();

        act(() => openCloneRepository({ transport: localTransport, onClone: vi.fn() }));
        await settle();
        expect(buttonNamed(document.body, m.desktop_settings_clone_browse())).toBeDefined();

        for (const modal of [...Modal.opened]) await act(async () => modal.close(false));

        act(() => openCloneRepository({ transport: remoteTransport, onClone: vi.fn() }));
        await settle();

        expect(buttonNamed(document.body, m.desktop_settings_clone_browse())).toBeDefined();
        await press(buttonNamed(document.body, m.desktop_settings_clone_browse()));
        await settle();
        expect(bridge.chooseDirectories).not.toHaveBeenCalled();
        expect(document.body.textContent).toContain('Choose a folder');

        for (const modal of [...Modal.opened]) await act(async () => modal.close(false));

        const withoutBrowse = Object.assign(new FixtureTransport(), { isLocal: false, listDirectories: undefined });
        act(() => openCloneRepository({ transport: withoutBrowse, onClone: vi.fn() }));
        await settle();

        expect(buttonNamed(document.body, m.desktop_settings_clone_browse())).toBeUndefined();
        expect(document.body.querySelector(`input[aria-label="${m.desktop_settings_clone_to()}"]`)).not.toBeNull();
    });
});

describe('the programs that open a folder', () => {
    function Programs() {
        const apps = useOpenApps();

        return <span>{[...apps.editors, ...apps.terminals, ...apps.fileManagers].map(app => app.name).join(',')}</span>;
    }

    it('are read on local transports and omitted on remote transports', async () => {
        const bridge = desktop();
        const container = document.body.appendChild(document.createElement('div'));
        const root = createRoot(container);
        const Watched = watching(Programs);

        act(() =>
            root.render(
                <PlaceTransportProvider value={localTransport}>
                    <Watched />
                </PlaceTransportProvider>
            )
        );
        await settle();
        expect(container.textContent).toBe('Cursor,Ghostty,Finder');

        bridge.getOpenApps.mockClear();
        const remoteRoot = createRoot(container);
        act(() =>
            remoteRoot.render(
                <PlaceTransportProvider value={remoteTransport}>
                    <Watched />
                </PlaceTransportProvider>
            )
        );
        await settle();

        expect(container.textContent).toBe('');
        expect(bridge.getOpenApps).not.toHaveBeenCalled();

        act(() => remoteRoot.unmount());
    });

    it('omits unsupported local program items from menus on remote transports', async () => {
        const Submenu = () => (
            <Menu aria-label="File actions">
                <OpenInSubmenu actions={[]} onAction={() => undefined} />
            </Menu>
        );
        const container = document.body.appendChild(document.createElement('div'));
        const root = createRoot(container);

        act(() =>
            root.render(
                <PlaceTransportProvider value={localTransport}>
                    <Submenu />
                </PlaceTransportProvider>
            )
        );
        await settle();
        expect(container.querySelector('[role="menuitem"]')).toBeNull();

        act(() => root.unmount());

        const remote = createRoot(container);
        act(() =>
            remote.render(
                <PlaceTransportProvider value={remoteTransport}>
                    <Submenu />
                </PlaceTransportProvider>
            )
        );
        await settle();

        expect(container.querySelector('[role="menuitem"]')).toBeNull();
        expect(container.textContent).not.toContain('Open in editor or file manager');
        expect(container.textContent).not.toContain('Available on this Mac only');

        act(() => remote.unmount());
    });
});

describe('the hint of an action that is for this computer', () => {
    it('names this computer by its system, in the words of the interface', () => {
        expect(localOnlyHint()).toBe('Available on this Mac only');

        desktop({ platform: 'win32' });

        expect(localOnlyHint()).toBe('Available on this computer only');
    });
});

describe('the file clipboard on a remote transport', () => {
    it('is the system one on this computer and none on a remote transport', () => {
        desktop();

        expect(clipboardOf('/Users/dev/web', localTransport)).toBeDefined();
        expect(clipboardOf('/srv/web', remoteTransport)).toBeUndefined();
    });

    it('is not read when files are pasted into the message on a remote transport', async () => {
        const inside = new File(['x'], 'a.ts');
        const bridge = desktop({
            readClipboardFiles: vi.fn(async () => [{ path: '/srv/web/a.ts', name: 'a.ts', kind: 'file' as const }]),
        });
        const mention = vi.fn();
        const attach = vi.fn();
        const folders = [{ id: 'f1', path: '/srv/web' }] as ProjectFolder[];

        await pasteFiles([inside], { folders, transport: remoteTransport, mention, attach });

        expect(bridge.readClipboardFiles).not.toHaveBeenCalled();
        expect(mention).not.toHaveBeenCalled();
        expect(attach).toHaveBeenCalledExactlyOnceWith([inside]);

        await pasteFiles([inside], { folders, transport: localTransport, mention, attach });

        expect(bridge.readClipboardFiles).toHaveBeenCalledOnce();
        expect(mention).toHaveBeenCalledOnce();
    });
});
