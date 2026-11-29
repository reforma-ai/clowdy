// @vitest-environment happy-dom

import { Menu } from '@clowdy/components/List';
import { Modal } from '@clowdy/components/Modal';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { openAddFolderDialog } from '../../shell/AddFolderDialog';
import { openCloneRepository } from '../../shell/CloneRepositoryForm';
import { FolderList } from '../../shell/FolderList';
import { Unreachable } from '../../shell/Unreachable';
import { RootStore, RootStoreProvider } from '../../stores';
import { pasteFiles } from '../chats/pastedFiles';
import { clipboardOf } from '../files/systemClipboard';
import { LocalProgramsItem, OpenInSubmenu, useOpenApps } from '../openWith';
import { FilesPage } from '../settings/FilesPage';
import { locateFolderByDialog } from '../settings/projects/projectActions';
import { remoteEnvironments } from './remoteStore';
import { localOnlyHint } from './remoteView';
import { buttonNamed, mockBridge, press, settle, stateOf, type, watching } from './testing';
import { nativeFolderDialog, remoteMode, useRemoteMode } from './useRemoteMode';

import type { Project, ProjectFolder } from '@clowdy/protocol';
import type { DesktopBridge, OpenApps } from '../../../shared/bridge';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const connected = stateOf('env_build', { state: 'connected', serverVersion: '0.1.0', protocol: 4 });

const APPS: OpenApps = {
    editors: [{ id: 'cursor', name: 'Cursor' }],
    terminals: [{ id: 'ghostty', name: 'Ghostty' }],
    fileManagers: [{ id: 'finder', name: 'Finder' }],
};

/** The window of the desktop app on this Mac: every call that touches this computer is a spy. */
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

const onRemote = () => act(() => remoteEnvironments.apply(connected));
const onThisComputer = () => act(() => remoteEnvironments.apply(stateOf(null)));

beforeEach(() => {
    onThisComputer();
});

afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    vi.restoreAllMocks();
    delete (window as { desktop?: unknown }).desktop;
    document.body.innerHTML = '';
});

describe('useRemoteMode', () => {
    it('says where the daemon is, and names the environment', () => {
        expect(remoteMode()).toEqual({ remote: false, environmentName: undefined });

        onRemote();

        expect(remoteMode()).toEqual({ remote: true, environmentName: 'Build server' });
    });

    it('draws a component again when the environment changes', async () => {
        const Probe = watching(() => <span>{useRemoteMode().remote ? 'remote' : 'local'}</span>);
        const container = document.body.appendChild(document.createElement('div'));
        const root = createRoot(container);

        act(() => root.render(<Probe />));
        expect(container.textContent).toBe('local');

        onRemote();
        expect(container.textContent).toBe('remote');

        act(() => root.unmount());
    });
});

describe('the system folder dialog', () => {
    it('is the bridge dialog on this computer, and none on a remote environment or outside the desktop app', () => {
        expect(nativeFolderDialog()).toBeUndefined();

        const bridge = desktop();

        expect(nativeFolderDialog()).toBe(bridge.chooseDirectories);

        onRemote();

        expect(nativeFolderDialog()).toBeUndefined();
    });

    it('is not asked to locate a folder of the server', async () => {
        const bridge = desktop();

        onRemote();

        const done = await locateFolderByDialog(
            {} as RootStore,
            { id: 'p1' } as Project,
            { id: 'f1', path: '/srv/app' } as ProjectFolder
        );

        expect(done).toBe(false);
        expect(bridge.chooseDirectories).not.toHaveBeenCalled();
    });
});

describe('Add to space on a remote environment', () => {
    const open = async (onAdd = vi.fn()) => {
        const create = Modal.create.bind(Modal);

        vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
        act(() => openAddFolderDialog(new FixtureTransport(), onAdd));
        await settle();

        return onAdd;
    };

    it('starts with the path of a folder on the server, and never opens the system dialog', async () => {
        const bridge = desktop();

        onRemote();

        const onAdd = await open();
        const field = document.body.querySelector<HTMLInputElement>('input[aria-label="Folder path on Build server"]')!;

        expect(field).not.toBeNull();
        expect(buttonNamed(document.body, 'Choose folder on computer')).toBeUndefined();
        expect(document.body.textContent).toContain('The folder is on Build server');
        // The other two ways of making a project there stay.
        expect(buttonNamed(document.body, 'Clone Git repository')).toBeDefined();

        await type(field, '/home/deploy/app/');
        await press(buttonNamed(document.body, 'Add folder'));

        expect(onAdd).toHaveBeenCalledExactlyOnceWith(['/home/deploy/app']);
        expect(bridge.chooseDirectories).not.toHaveBeenCalled();
    });

    it('keeps the system dialog on this computer', async () => {
        desktop();
        await open();

        expect(buttonNamed(document.body, 'Choose folder on computer')).toBeDefined();
        expect(document.body.querySelector('input[aria-label^="Folder path"]')).toBeNull();
    });
});

describe('the folder list on a remote environment', () => {
    const list = () => (
        <FolderList
            items={[]}
            getKey={item => String(item)}
            getPath={item => String(item)}
            getName={item => String(item)}
            onAdd={() => undefined}
            transport={new FixtureTransport()}
        />
    );

    it('asks for a typed path and clones, with no Add folders button that would pick a folder of this computer', async () => {
        desktop();
        onRemote();

        const container = document.body.appendChild(document.createElement('div'));
        const root = createRoot(container);

        act(() => root.render(list()));

        expect(container.querySelector('input[aria-label="Folder path on Build server"]')).not.toBeNull();
        expect(container.textContent).not.toContain('Add folders…');
        expect(container.textContent).toContain('Clone repository…');

        act(() => root.unmount());
    });

    it('offers the system dialog on this computer', () => {
        desktop();

        const container = document.body.appendChild(document.createElement('div'));
        const root = createRoot(container);

        act(() => root.render(list()));

        expect(container.textContent).toContain('Add folders…');

        act(() => root.unmount());
    });
});

describe('Clone repository on a remote environment', () => {
    it('has no Choose folder button, so the folder is typed and stays on the server', async () => {
        const create = Modal.create.bind(Modal);

        vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
        desktop();

        onThisComputer();
        act(() => openCloneRepository({ transport: new FixtureTransport(), onAdd: vi.fn() }));
        await settle();
        expect(buttonNamed(document.body, 'Choose folder…')).toBeDefined();

        for (const modal of [...Modal.opened]) await act(async () => modal.close(false));

        onRemote();
        act(() => openCloneRepository({ transport: new FixtureTransport(), onAdd: vi.fn() }));
        await settle();

        expect(buttonNamed(document.body, 'Choose folder…')).toBeUndefined();
        expect(document.body.querySelector('input[aria-label="Folder"]')).not.toBeNull();
    });
});

describe('the programs that open a folder', () => {
    function Programs() {
        const apps = useOpenApps();

        return <span>{[...apps.editors, ...apps.terminals, ...apps.fileManagers].map(app => app.name).join(',')}</span>;
    }

    it('are the ones this computer has, and none (not even asked for) on a remote environment', async () => {
        const bridge = desktop();
        const container = document.body.appendChild(document.createElement('div'));
        const root = createRoot(container);
        const Watched = watching(Programs);

        act(() => root.render(<Watched />));
        await settle();
        expect(container.textContent).toBe('Cursor,Ghostty,Finder');

        bridge.getOpenApps.mockClear();
        onRemote();
        await settle();

        expect(container.textContent).toBe('');

        act(() => root.unmount());
    });

    it('are not asked for at all when the window starts on a remote environment', async () => {
        const bridge = desktop();

        onRemote();

        const container = document.body.appendChild(document.createElement('div'));
        const root = createRoot(container);
        const Watched = watching(Programs);

        act(() => root.render(<Watched />));
        await settle();

        expect(bridge.getOpenApps).not.toHaveBeenCalled();

        act(() => root.unmount());
    });

    it('are replaced in the menus by one item that is off and says why', async () => {
        const Submenu = () => (
            <Menu aria-label="File actions">
                <OpenInSubmenu actions={[]} onAction={() => undefined} />
            </Menu>
        );
        const container = document.body.appendChild(document.createElement('div'));
        const root = createRoot(container);

        act(() => root.render(<Submenu />));
        await settle();
        expect(container.querySelector('[role="menuitem"]')).toBeNull();

        act(() => root.unmount());
        onRemote();

        const remote = createRoot(container);

        act(() => remote.render(<Submenu />));
        await settle();

        const item = container.querySelector('[role="menuitem"]') as HTMLElement;

        expect(item.textContent).toContain('Open in editor or file manager');
        expect(item.textContent).toContain('Available on this Mac only');
        expect(item.getAttribute('aria-disabled')).toBe('true');
        expect(LocalProgramsItem).toBeDefined();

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

describe('the file clipboard on a remote environment', () => {
    it('is the system one on this computer and none on a remote environment, where the tree copies through the daemon', () => {
        desktop();

        expect(clipboardOf('/Users/dev/web')).toBeDefined();

        onRemote();

        expect(clipboardOf('/srv/web')).toBeUndefined();
    });

    it('is not read when files are pasted into the message: every file is attached', async () => {
        const inside = new File(['x'], 'a.ts');
        const bridge = desktop({
            readClipboardFiles: vi.fn(async () => [{ path: '/srv/web/a.ts', name: 'a.ts', kind: 'file' as const }]),
        });
        const mention = vi.fn();
        const attach = vi.fn();
        const folders = [{ id: 'f1', path: '/srv/web' }] as ProjectFolder[];

        onRemote();
        await pasteFiles([inside], { folders, mention, attach });

        expect(bridge.readClipboardFiles).not.toHaveBeenCalled();
        expect(mention).not.toHaveBeenCalled();
        expect(attach).toHaveBeenCalledExactlyOnceWith([inside]);

        onThisComputer();
        await pasteFiles([inside], { folders, mention, attach });

        expect(bridge.readClipboardFiles).toHaveBeenCalledOnce();
        expect(mention).toHaveBeenCalledOnce();
    });
});

describe('Settings > Files on a remote environment', () => {
    it('says the programs are off while the window works on the server', async () => {
        desktop();
        onRemote();

        const container = document.body.appendChild(document.createElement('div'));
        const root = createRoot(container);
        const Page = watching(FilesPage);

        act(() => root.render(<Page />));
        await settle();

        expect(container.textContent).toContain('Off while you work on Build server');
        expect(container.textContent).toContain('Not available');
        expect(container.textContent).not.toContain('None found');

        act(() => root.unmount());
    });
});

describe('the page that cannot reach the daemon', () => {
    const draw = async () => {
        const store = new RootStore(new FixtureTransport(), { storage: undefined });
        const container = document.body.appendChild(document.createElement('div'));
        const root = createRoot(container);
        const Page = watching(Unreachable);

        act(() =>
            root.render(
                <RootStoreProvider value={store}>
                    <Page message="connect ECONNREFUSED" onRetry={() => undefined} />
                </RootStoreProvider>
            )
        );
        await settle();

        return { container, store, root };
    };

    it('is the local one on this computer', async () => {
        const { container, root } = await draw();

        expect(container.textContent).toContain('Cannot reach the daemon');
        expect(buttonNamed(container, 'Use This Mac')).toBeUndefined();

        act(() => root.unmount());
    });

    it('names the server on a remote environment and offers the way back to this computer', async () => {
        const bridge = mockBridge(connected);

        remoteEnvironments.start(bridge);
        await settle();

        const { container, store, root } = await draw();

        expect(container.textContent).toContain('Cannot reach Build server');
        expect(container.textContent).toContain('go back to this Mac');

        await press(buttonNamed(container, 'Use This Mac'));

        expect(bridge.disconnect).toHaveBeenCalledOnce();

        await press(buttonNamed(container, 'Open environments'));

        expect(store.ui.settingsPage).toBe('environments');

        act(() => root.unmount());
        remoteEnvironments.start(undefined);
    });
});
