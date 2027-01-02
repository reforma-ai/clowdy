import { EventEmitter } from 'node:events';
import { BrowserWindow } from 'electron';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { IPC_CHANNELS } from '../shared/bridge';
import { ASK_OVERLAY_NAME, ASK_OVERLAY_URL, allowAskOverlay, attachAskOverlay } from './askOverlay';
import { createAppMenu, createUpdateMenuState } from './menu';

const { send, getFocusedWindow, getAllWindows } = vi.hoisted(() => ({
    send: vi.fn(),
    getFocusedWindow: vi.fn(),
    getAllWindows: vi.fn(),
}));

vi.mock('electron', () => ({
    Menu: { buildFromTemplate: (template: unknown) => template },
    BrowserWindow: { getFocusedWindow, getAllWindows },
}));

interface Item {
    id?: string;
    label?: string;
    accelerator?: string;
    role?: string;
    enabled?: boolean;
    click?: () => void;
    submenu?: Item[];
}

const items = () => createAppMenu() as unknown as Item[];

function findItem(id: string, list: Item[] = items()): Item | undefined {
    for (const item of list) {
        if (item.id === id) return item;

        const nested = item.submenu && findItem(id, item.submenu);

        if (nested) return nested;
    }

    return undefined;
}

describe('the View menu', () => {
    test('resets the zoom on Cmd+0, which leaves Cmd+Option+0 to the personal space', () => {
        const view = items().find(item => item.role === 'viewMenu')?.submenu ?? [];

        expect(view.find(item => item.role === 'resetZoom')?.accelerator).toBe('CmdOrCtrl+0');
        expect(view.some(item => item.accelerator === 'CmdOrCtrl+Alt+0')).toBe(false);
    });

    test('routes View actions to the owning window while Ask has focus', () => {
        const contents = {
            reload: vi.fn(),
            reloadIgnoringCache: vi.fn(),
            toggleDevTools: vi.fn(),
            getZoomLevel: vi.fn(() => 1),
            setZoomLevel: vi.fn(),
        };
        const owner = {
            isDestroyed: () => false,
            webContents: contents,
            isFullScreen: () => false,
            setFullScreen: vi.fn(),
        };
        const menu = createAppMenu({ viewOwner: owner as never }) as unknown as Item[];
        for (const id of [
            'ask-reload',
            'ask-force-reload',
            'ask-devtools',
            'ask-reset-zoom',
            'ask-zoom-in',
            'ask-zoom-out',
            'ask-fullscreen',
        ])
            findItem(id, menu)!.click!();
        expect(contents.reload).toHaveBeenCalledOnce();
        expect(contents.reloadIgnoringCache).toHaveBeenCalledOnce();
        expect(contents.toggleDevTools).toHaveBeenCalledOnce();
        expect(contents.setZoomLevel.mock.calls).toEqual([[0], [1.5], [0.5]]);
        expect(owner.setFullScreen).toHaveBeenCalledExactlyOnceWith(true);
    });

    test('does not bind a window-level close role on the main window menu', () => {
        const windowMenu = items().find(item => item.role === 'windowMenu')?.submenu ?? [];

        expect(windowMenu.some(item => item.role === 'close')).toBe(false);
    });

    test('routes the Window menu and Close Ask shortcut to the owning window', () => {
        const owner = {
            isDestroyed: () => false,
            webContents: { send: vi.fn() },
            minimize: vi.fn(),
            isMaximized: () => false,
            maximize: vi.fn(),
            unmaximize: vi.fn(),
        };
        const menu = createAppMenu({ viewOwner: owner as never }) as unknown as Item[];
        expect(findItem('ask-close', menu)?.accelerator).toBe('CmdOrCtrl+W');
        findItem('ask-close', menu)!.click!();
        findItem('ask-minimize', menu)!.click!();
        findItem('ask-window-zoom', menu)!.click!();
        expect(owner.webContents.send).toHaveBeenCalledExactlyOnceWith(IPC_CHANNELS.browserPagePointer);
        expect(owner.minimize).toHaveBeenCalledOnce();
        expect(owner.maximize).toHaveBeenCalledOnce();
        expect(owner.unmaximize).not.toHaveBeenCalled();
        expect(items().some(item => item.role === 'windowMenu')).toBe(true);
    });

    test('does not run a View action after the owning window closes', () => {
        const reload = vi.fn();
        const owner = { isDestroyed: () => true, webContents: { reload } };
        const menu = createAppMenu({ viewOwner: owner as never }) as unknown as Item[];
        findItem('ask-reload', menu)!.click!();
        expect(reload).not.toHaveBeenCalled();
    });
});

describe('Find in the Edit menu', () => {
    beforeEach(() => {
        send.mockReset();
        getFocusedWindow.mockReset();
        getAllWindows.mockReset();
    });

    test('has Find, Find Next and Find Previous on the usual shortcuts', () => {
        expect(findItem('find')).toMatchObject({ label: 'Find', accelerator: 'CmdOrCtrl+F' });
        expect(findItem('find-next')).toMatchObject({ label: 'Find Next', accelerator: 'CmdOrCtrl+G' });
        expect(findItem('find-previous')).toMatchObject({ label: 'Find Previous', accelerator: 'CmdOrCtrl+Shift+G' });
        expect(items().some(item => item.role === 'editMenu')).toBe(false);
    });

    test('routes Find from the Ask child to its app window', () => {
        const contents = Object.assign(new EventEmitter(), { id: 701, send });
        const parent = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false });
        const child = Object.assign(new EventEmitter(), {
            webContents: new EventEmitter(),
            isDestroyed: () => false,
            hide: vi.fn(),
        });
        attachAskOverlay(parent as never);
        expect(allowAskOverlay(contents as never, ASK_OVERLAY_URL, ASK_OVERLAY_NAME)?.action).toBe('allow');
        contents.emit('did-create-window', child, { frameName: ASK_OVERLAY_NAME });
        getFocusedWindow.mockReturnValue(child);
        findItem('find')!.click!();
        expect(send).toHaveBeenCalledExactlyOnceWith(IPC_CHANNELS.findCommand, 'open');
        parent.emit('closed');
    });

    test('tells the focused window, or the only window, to find', () => {
        const focused = { webContents: { send } };
        const other = { webContents: { send: vi.fn() } };

        getFocusedWindow.mockReturnValue(focused);

        findItem('find')!.click!();

        expect(send).toHaveBeenCalledWith(IPC_CHANNELS.findCommand, 'open');

        getFocusedWindow.mockReturnValue(null);
        getAllWindows.mockReturnValue([other]);

        findItem('find-next')!.click!();
        findItem('find-previous')!.click!();

        expect(other.webContents.send).toHaveBeenNthCalledWith(1, IPC_CHANNELS.findCommand, 'next');
        expect(other.webContents.send).toHaveBeenNthCalledWith(2, IPC_CHANNELS.findCommand, 'previous');
        expect(BrowserWindow.getAllWindows).toHaveBeenCalled();
    });
});

describe('Add Space in the File menu', () => {
    beforeEach(() => {
        send.mockReset();
        getFocusedWindow.mockReset();
        getAllWindows.mockReset();
    });

    test('exposes Add Space… on CmdOrCtrl+Shift+N in the File menu', () => {
        const file = items().find(item => item.role === 'fileMenu')?.submenu ?? [];

        expect(file.find(item => item.id === 'add-space')).toMatchObject({
            label: 'Add Space…',
            accelerator: 'CmdOrCtrl+Shift+N',
        });
    });

    test('routes Add Space… to the focused window, the owning window while Ask has focus, or viewOwner when provided', () => {
        const focused = { webContents: { send }, isDestroyed: () => false };
        getFocusedWindow.mockReturnValue(focused);
        findItem('add-space')!.click!();
        expect(send).toHaveBeenCalledExactlyOnceWith(IPC_CHANNELS.appCommand, 'addSpace');

        send.mockReset();
        const ownerSend = vi.fn();
        const viewOwner = { webContents: { send: ownerSend }, isDestroyed: () => false };
        const ownerMenu = createAppMenu({ viewOwner: viewOwner as never }) as unknown as Item[];
        findItem('add-space', ownerMenu)!.click!();
        expect(ownerSend).toHaveBeenCalledExactlyOnceWith(IPC_CHANNELS.appCommand, 'addSpace');
        expect(send).not.toHaveBeenCalled();

        send.mockReset();
        const contents = Object.assign(new EventEmitter(), { id: 702, send });
        const parent = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false });
        const child = Object.assign(new EventEmitter(), {
            webContents: new EventEmitter(),
            isDestroyed: () => false,
            hide: vi.fn(),
        });
        attachAskOverlay(parent as never);
        expect(allowAskOverlay(contents as never, ASK_OVERLAY_URL, ASK_OVERLAY_NAME)?.action).toBe('allow');
        contents.emit('did-create-window', child, { frameName: ASK_OVERLAY_NAME });
        getFocusedWindow.mockReturnValue(child);
        findItem('add-space')!.click!();
        expect(send).toHaveBeenCalledExactlyOnceWith(IPC_CHANNELS.appCommand, 'addSpace');
        parent.emit('closed');
    });
});

describe('Check for Updates', () => {
    test('stays disabled across focus-driven menu rebuilds until its check finishes', async () => {
        let finish!: () => void;
        const checking = new Promise<void>(resolve => {
            finish = resolve;
        });
        const check = vi.fn(() => checking);
        let menu: Item[] = [];
        const owner = { isDestroyed: () => false };
        let focusAsk = false;
        const refresh = () => {
            menu = createAppMenu({
                updateCheck: state,
                viewOwner: focusAsk ? (owner as never) : undefined,
            }) as unknown as Item[];
        };
        const state = createUpdateMenuState(check, refresh);
        refresh();
        const original = findItem('check-for-updates', menu)!;
        expect(original.enabled).toBe(true);
        original.click!();
        expect(findItem('check-for-updates', menu)?.enabled).toBe(false);
        focusAsk = true;
        refresh();
        expect(findItem('check-for-updates', menu)?.enabled).toBe(false);
        const settingsCheck = state.start();
        await Promise.resolve();
        expect(check).toHaveBeenCalledOnce();
        finish();
        await settingsCheck;
        await vi.waitFor(() => expect(findItem('check-for-updates', menu)?.enabled).toBe(true));
    });
});
