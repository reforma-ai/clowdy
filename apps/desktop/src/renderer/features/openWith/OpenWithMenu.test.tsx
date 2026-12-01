// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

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
