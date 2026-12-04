// @vitest-environment happy-dom
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_WORKSPACE_CHAT_ID, withFixtureWorkspace } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { SideChatsView } from './SideChatsView';
import { sideChatsOf } from './sideChatsStore';

vi.mock('../chats/ChatView', () => ({ ChatView: ({ chat }: { chat: { title: string } }) => <p>{chat.title}</p> }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const View = observer(SideChatsView);
let container: HTMLDivElement;
let reactRoot: Root;
let root: RootStore;

async function press(element: HTMLElement) {
    await act(async () => {
        element.dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        element.dispatchEvent(
            new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        element.click();
    });
}

beforeEach(async () => {
    root = new RootStore(new FixtureTransport());
    await root.load();
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    root.dispose();
});

it('reopens a closed conversation and omits one that no longer exists', async () => {
    const side = sideChatsOf(root.selectedProjectId!);
    act(() => {
        side.chats = [];
        side.tabs = [];
        side.selected = undefined;
        side.add('c-1');
        side.close('c-1');
        side.add('missing');
    });
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <View docked={false} onDock={() => {}} onClose={() => {}} />
            </RootStoreProvider>
        )
    );
    expect(container.textContent).toContain('Chat unavailable');

    await press(container.querySelector<HTMLElement>('[aria-label="New or reopen side chat"]')!);
    const menu = document.querySelector('[aria-label="Closed side chats"]')!;
    const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.map(item => item.textContent)).toEqual(['New side chat', 'Simplify booking']);
    await press(items[1]);
    act(() => side.close('missing'));

    expect(side.tabs).toEqual(['c-1']);
    expect(side.selected).toBe('c-1');
    expect(container.textContent).toContain('Simplify booking');
});

it('shows a pending creation while retaining the current conversation', async () => {
    const side = sideChatsOf(root.selectedProjectId!);
    act(() => {
        side.tabs = [];
        side.chats = [];
        side.selected = undefined;
        side.pending = 0;
        side.add('c-1');
        side.start();
    });
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <View docked={false} onDock={() => {}} onClose={() => {}} />
            </RootStoreProvider>
        )
    );

    expect(container.querySelector('[role="status"][aria-label="Opening side chat"]')).not.toBeNull();
    expect(container.textContent).toContain('Simplify booking');
    act(() => side.finish());
});

it('opens a blank conversation when there are no tabs', async () => {
    const side = sideChatsOf(root.selectedProjectId!);
    act(() => {
        side.tabs = [];
        side.chats = [];
        side.selected = undefined;
        side.pending = 0;
        side.setDocked(false);
    });
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <View docked={false} onDock={() => {}} onClose={() => {}} />
            </RootStoreProvider>
        )
    );
    await act(async () => {
        await vi.waitFor(() => expect(side.selected).toBeDefined());
    });
    expect(side.tabs).toEqual([side.selected]);
    expect(root.selectedProject?.chats.get(side.selected!)?.parentChatId).toBeUndefined();
});

it('waits for the current worktree before creating the first side chat', async () => {
    const project = root.selectedProject!;
    const source = project.chats.get('c-1')!;
    const workspace = withFixtureWorkspace(createFixtureData()).chats.find(
        chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID
    )!.workspace!;
    const side = sideChatsOf(project.id);
    act(() => {
        side.tabs = [];
        side.chats = [];
        side.selected = undefined;
        side.pending = 0;
        side.setDocked(false);
        root.ui.forProject(project.id).openChat(source.id);
        project.chats.set(source.id, { ...source, workspace: { ...workspace, ready: false } });
    });
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <View docked={false} onDock={() => {}} onClose={() => {}} />
            </RootStoreProvider>
        )
    );
    expect(side.selected).toBeUndefined();
    expect(container.querySelector('[role="status"]')).not.toBeNull();
    await act(async () => {
        project.chats.set(source.id, { ...source, workspace: { ...workspace, ready: true } });
    });
    await act(async () => {
        await vi.waitFor(() => expect(side.selected).toBeDefined());
    });
    expect(project.chats.get(side.selected!)?.workspace?.path).toBe(workspace.path);
});
