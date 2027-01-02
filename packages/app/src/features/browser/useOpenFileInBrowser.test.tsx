// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { ProjectProvider, RootStore, RootStoreProvider } from '../../stores';
import { onHostedBrowserLink } from './hostedBrowserLinks';
import { canPreviewFileInRemoteBrowser, useOpenFileInBrowser } from './useOpenFileInBrowser';

import type { OpenFileInBrowserOptions } from './useOpenFileInBrowser';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const memory = () => {
    const data = new Map<string, string>();

    return {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => void data.set(key, value),
    };
};

let container: HTMLDivElement;
let tree: Root;
let store: RootStore;
let seen: ReturnType<typeof useOpenFileInBrowser>;
const command = vi.fn();

/** A menu of a file as far as it asks: it draws whether it can open the file in the Browser. */
function Probe({ options }: { options?: OpenFileInBrowserOptions }) {
    seen = useOpenFileInBrowser(options);

    return <p>{seen ? 'Open in Browser' : 'No browser'}</p>;
}

function mount(targetStore: RootStore, options?: OpenFileInBrowserOptions) {
    act(() =>
        tree.render(
            <RootStoreProvider value={targetStore}>
                <ProjectProvider value={targetStore.selectedProject!}>
                    <Probe options={options} />
                </ProjectProvider>
            </RootStoreProvider>
        )
    );
}

beforeEach(async () => {
    command.mockReset().mockResolvedValue({});
    window.desktop = { browser: { command } } as unknown as typeof window.desktop;
    store = new RootStore(new FixtureTransport(), { storage: memory() });
    await store.load();
    container = document.createElement('div');
    document.body.append(container);
    tree = createRoot(container);
    mount(store);
});

afterEach(() => {
    act(() => tree.unmount());
    container.remove();
    store.dispose();
    window.desktop = undefined;
});

describe('opening a file in the browser', () => {
    it('is offered while the built-in browser is on, and opens a tab of the Browser with the file', async () => {
        expect(container.textContent).toBe('Open in Browser');
        seen!('/Users/me/index.html');
        expect(command).toHaveBeenCalledExactlyOnceWith({ type: 'new', url: 'file:///Users/me/index.html' });
    });

    it('is not offered once the browser is turned off, in a menu that was drawn before, and is again when it is on', async () => {
        await act(async () => void (await store.browserSettings.setEnabled(false)));
        expect(container.textContent).toBe('No browser');
        expect(seen).toBeUndefined();
        await act(async () => void (await store.browserSettings.setEnabled(true)));
        expect(container.textContent).toBe('Open in Browser');
    });

    it('opens a remote project file through createFilePreview and the bound device Browser tab', async () => {
        const transport = Object.assign(new FixtureTransport(), {
            isLocal: false,
            capabilities: {
                localFilesystem: false,
                localClientTrust: false,
                healthRequiresAuth: true,
                protocolHeader: 'x-clowdy-protocol',
                protocolVersion: 1,
                filePreview: true,
            },
        });
        const preview = vi
            .spyOn(transport, 'createFilePreview')
            .mockResolvedValue({ url: 'http://127.0.0.1:41234/p/token/research/layout.html' });
        const remoteStore = new RootStore(transport, { storage: memory() });
        await remoteStore.load();
        const project = remoteStore.selectedProject!;
        const folder = project.project.folders[0]!;
        const binding = remoteStore.panelPlaceBinding(project.id)!;
        const opened = vi.fn();
        const stop = onHostedBrowserLink(
            { uiProjectId: project.id, daemonId: binding.daemonId, nativeProjectId: binding.project.id },
            opened
        );

        try {
            mount(remoteStore);
            expect(container.textContent).toBe('Open in Browser');
            seen!({
                path: `${folder.path}/research/layout.html`,
                projectId: project.id,
                place: { folder },
                relative: 'research/layout.html',
            });
            await vi.waitFor(() =>
                expect(opened).toHaveBeenCalledExactlyOnceWith('http://127.0.0.1:41234/p/token/research/layout.html')
            );
            expect(preview).toHaveBeenCalledExactlyOnceWith(
                project.id,
                { folderId: folder.id },
                'research/layout.html'
            );
            expect(remoteStore.ui.forProject(project.id).sidePanelTab).toBe('browser');
            expect(remoteStore.ui.forProject(project.id).sidePanelPlace?.folder.id).toBe(folder.id);
            expect(command).not.toHaveBeenCalled();

            // Switching to a different worktree on the same daemon aligns the side panel place too.
            const worktree = {
                id: 'wsp_other',
                folderId: folder.id,
                path: `${folder.path}-wt`,
                branch: 'feat/other',
                managed: true,
                ready: true,
            };
            preview.mockResolvedValueOnce({ url: 'http://127.0.0.1:41234/p/wt/research/layout.html' });
            seen!({
                path: `${worktree.path}/research/layout.html`,
                projectId: project.id,
                place: { folder, workspace: worktree },
                relative: 'research/layout.html',
            });
            await vi.waitFor(() =>
                expect(opened).toHaveBeenLastCalledWith('http://127.0.0.1:41234/p/wt/research/layout.html')
            );
            expect(remoteStore.ui.forProject(project.id).sidePanelPlace?.workspace?.id).toBe('wsp_other');

            // Remote outside-project paths stay unavailable.
            mount(remoteStore, { outside: true });
            expect(container.textContent).toBe('No browser');
            expect(seen).toBeUndefined();
        } finally {
            stop();
            remoteStore.dispose();
        }
    });

    it('hides Open in Browser on remote daemons without the filePreview capability', async () => {
        const transport = Object.assign(new FixtureTransport(), {
            isLocal: false,
            capabilities: {
                localFilesystem: false,
                localClientTrust: false,
                healthRequiresAuth: true,
                protocolHeader: 'x-clowdy-protocol',
                protocolVersion: 1,
                filePreview: false,
            },
        });
        expect(canPreviewFileInRemoteBrowser(transport)).toBe(false);
        const remoteStore = new RootStore(transport, { storage: memory() });
        await remoteStore.load();
        try {
            mount(remoteStore);
            expect(container.textContent).toBe('No browser');
            expect(seen).toBeUndefined();
        } finally {
            remoteStore.dispose();
        }
    });
});
