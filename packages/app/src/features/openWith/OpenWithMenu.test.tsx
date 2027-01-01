// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { press, settle } from '../remote/testing';
import { OpenWithMenu } from './OpenWithMenu';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('opens the hosted repository only after choosing its menu item', async () => {
    const store = new RootStore(new FixtureTransport(), { storage: undefined });
    await store.load();
    const project = store.selectedProject!;
    const folder = project.project.folders[0]!;
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);

    act(() =>
        root.render(
            <RootStoreProvider value={store}>
                <OpenWithMenu
                    target={{ projectId: project.id, folder, path: folder.path, relative: '', kind: 'directory' }}
                    git={{ remoteUrl: 'https://user:secret@git.example.com/team/sub/app.git' }}
                    aria-label="Folder actions"
                />
            </RootStoreProvider>
        )
    );
    await settle();
    expect(open).not.toHaveBeenCalled();
    const item = (name: string) =>
        [...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.trim() === name);
    await press(item('Open in…'));
    await settle();
    await press(item('Open repository in browser'));
    expect(open).toHaveBeenCalledExactlyOnceWith('https://git.example.com/team/sub/app', '_blank', 'noopener');

    act(() => root.unmount());
    container.remove();
    open.mockRestore();
});

afterEach(() => {
    delete (window as { desktop?: unknown }).desktop;
    document.body.innerHTML = '';
});

/** The menu of one file of the project's folder, drawn in the window of the desktop app. */
async function menuOf(file: string, isLocal = true, filePreview = true) {
    const transport = Object.assign(new FixtureTransport(), {
        isLocal,
        ...(!isLocal && {
            capabilities: {
                localFilesystem: false,
                localClientTrust: false,
                healthRequiresAuth: true,
                protocolHeader: 'x-clowdy-protocol',
                protocolVersion: 1,
                filePreview,
            },
        }),
    });
    const store = new RootStore(transport, { storage: undefined });
    await store.load();
    const project = store.selectedProject!;
    const folder = project.project.folders[0]!;
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);

    act(() =>
        root.render(
            <RootStoreProvider value={store}>
                <OpenWithMenu
                    target={{
                        projectId: project.id,
                        folder,
                        path: `${folder.path}/${file}`,
                        relative: file,
                        kind: 'file',
                    }}
                    git={undefined}
                    aria-label="File actions"
                />
            </RootStoreProvider>
        )
    );
    await settle();

    return {
        folder,
        project,
        store,
        transport,
        ui: store.ui.forProject(project.id),
        labels: () => [...document.querySelectorAll('[role="menuitem"]')].map(el => el.textContent?.trim()),
        item: (name: string) =>
            [...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.trim() === name),
        unmount: () => {
            act(() => root.unmount());
            store.dispose();
        },
    };
}

it('shows a web page of this computer in the Browser tab from Open in Browser, as its file address', async () => {
    const command = vi.fn(async () => undefined);

    (window as { desktop?: unknown }).desktop = { browser: { command } };
    const menu = await menuOf('lab/my page.html');

    expect(menu.labels()).toContain('Open in Browser');
    await press(menu.item('Open in Browser'));

    expect(command).toHaveBeenCalledExactlyOnceWith({
        type: 'new',
        url: `file://${menu.folder.path.split('/').map(encodeURIComponent).join('/')}/lab/my%20page.html`,
    });
    expect(menu.ui.sidePanelTab).toBe('browser');
    menu.unmount();
});

it('shows Open in Browser on a remote daemon that advertises filePreview and hides it when unsupported', async () => {
    const remote = await menuOf('lab/page.html', false, true);
    const preview = vi
        .spyOn(remote.transport, 'createFilePreview')
        .mockResolvedValue({ url: 'http://127.0.0.1:41234/p/token/lab/page.html' });

    expect(remote.labels()).toContain('Open in Browser');
    expect(remote.labels()).toContain('Download');
    await press(remote.item('Open in Browser'));
    await vi.waitFor(() =>
        expect(preview).toHaveBeenCalledExactlyOnceWith(
            remote.project.id,
            { folderId: remote.folder.id },
            'lab/page.html'
        )
    );
    expect(remote.ui.sidePanelTab).toBe('browser');
    remote.unmount();

    const legacyRemote = await menuOf('lab/page.html', false, false);
    expect(legacyRemote.labels()).not.toContain('Open in Browser');
    expect(legacyRemote.labels()).toContain('Download');
    legacyRemote.unmount();
});

it('has no Open in Browser for a file the browser would only save or on a local daemon outside the desktop app', async () => {
    (window as { desktop?: unknown }).desktop = { browser: { command: vi.fn() } };
    const source = await menuOf('src/index.ts');

    expect(source.labels()).not.toContain('Open in Browser');
    source.unmount();

    const local = await menuOf('src/index.ts', true);
    expect(local.labels()).not.toContain('Download');
    local.unmount();

    delete (window as { desktop?: unknown }).desktop;
    const page = await menuOf('lab/page.html');

    expect(page.labels()).not.toContain('Open in Browser');
    page.unmount();
});
