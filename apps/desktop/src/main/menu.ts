import { BrowserWindow, Menu, type MenuItemConstructorOptions } from 'electron';

import { type FindCommand, IPC_CHANNELS } from '../shared/bridge';
import { askOverlayOwner } from './askOverlay';

export interface AppMenuOptions {
    /** The check survives menu rebuilds while focus moves between app windows. */
    updateCheck?: UpdateMenuState;
    /** App window to use while its native Ask child has focus. */
    viewOwner?: BrowserWindow;
}

export interface UpdateMenuState {
    readonly pending: boolean;
    start: () => void;
}

/** A single check shared by every menu created while it runs. */
export function createUpdateMenuState(check: () => Promise<void>, refresh: () => void): UpdateMenuState {
    let pending = false;
    return {
        get pending() {
            return pending;
        },
        start: () => {
            if (pending) return;
            pending = true;
            refresh();
            void Promise.resolve()
                .then(check)
                .catch((error: unknown) =>
                    console.warn(
                        'Update check failed:',
                        (error instanceof Error ? error.message : String(error)).split('\n')[0]
                    )
                )
                .finally(() => {
                    pending = false;
                    refresh();
                });
        },
    };
}

/** Find, Find Next or Find Previous, for the window that has the keyboard, else the one window there is. */
function sendFind(command: FindCommand): void {
    const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];

    if (window) askOverlayOwner(window).webContents.send(IPC_CHANNELS.findCommand, command);
}

/** Find sits with the edit commands. The shortcuts are the window's: Chromium searches the text it has drawn. */
function findItems(): MenuItemConstructorOptions[] {
    return [
        { type: 'separator' },
        { id: 'find', label: 'Find', accelerator: 'CmdOrCtrl+F', click: () => sendFind('open') },
        { id: 'find-next', label: 'Find Next', accelerator: 'CmdOrCtrl+G', click: () => sendFind('next') },
        {
            id: 'find-previous',
            label: 'Find Previous',
            accelerator: 'CmdOrCtrl+Shift+G',
            click: () => sendFind('previous'),
        },
    ];
}

/**
 * Electron's default menu without its Help entry (it links to Electron's own site), and with "Check for Updates…" in
 * the app menu (the File menu off macOS) when the build updates itself. Windows hides the menu bar behind the custom
 * title bar, so only the shortcuts matter there; it checks for updates on its own. Find is in the Edit menu on both.
 */
export function createAppMenu({ updateCheck, viewOwner }: AppMenuOptions = {}): Menu {
    const mac = process.platform === 'darwin';
    const updates: MenuItemConstructorOptions[] = updateCheck
        ? [
              {
                  id: 'check-for-updates',
                  label: 'Check for Updates…',
                  enabled: !updateCheck.pending,
                  click: updateCheck.start,
              },
          ]
        : [];
    const speech: MenuItemConstructorOptions = {
        label: 'Speech',
        submenu: [{ role: 'startSpeaking' }, { role: 'stopSpeaking' }],
    };
    const editSubmenu: MenuItemConstructorOptions[] = [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        ...(mac
            ? [
                  { role: 'pasteAndMatchStyle' } as const,
                  { role: 'delete' } as const,
                  { role: 'selectAll' } as const,
                  ...findItems(),
                  { type: 'separator' } as const,
                  speech,
              ]
            : [
                  { role: 'delete' } as const,
                  { type: 'separator' } as const,
                  { role: 'selectAll' } as const,
                  ...findItems(),
              ]),
    ];
    const template: MenuItemConstructorOptions[] = [
        mac
            ? {
                  role: 'appMenu',
                  submenu: [
                      { role: 'about' },
                      ...updates,
                      { type: 'separator' },
                      { role: 'services' },
                      { type: 'separator' },
                      { role: 'hide' },
                      { role: 'hideOthers' },
                      { role: 'unhide' },
                      { type: 'separator' },
                      { role: 'quit' },
                  ],
              }
            : {
                  role: 'fileMenu',
                  submenu: [
                      ...updates,
                      ...(updates.length > 0 ? [{ type: 'separator' } as const] : []),
                      { role: 'quit' },
                  ],
              },
        { label: 'Edit', submenu: editSubmenu },
        {
            role: 'viewMenu',
            submenu: viewOwner
                ? askViewItems(viewOwner, mac)
                : [
                      { role: 'reload' },
                      { role: 'forceReload' },
                      { role: 'toggleDevTools' },
                      { type: 'separator' },
                      // Cmd+0 (Ctrl+0) as in a browser: Cmd+Option+0 (Ctrl+Alt+0) is the personal space's key (`projectSwitch`), and a menu key reaches the page first.
                      { role: 'resetZoom', accelerator: 'CmdOrCtrl+0' },
                      { role: 'zoomIn' },
                      { role: 'zoomOut' },
                      { type: 'separator' },
                      { role: 'togglefullscreen' },
                  ],
        },
        viewOwner ? { label: 'Window', submenu: askWindowItems(viewOwner) } : { role: 'windowMenu' },
    ];

    return Menu.buildFromTemplate(template);
}

/** Native roles act on the focused child. Keep the same actions on its owning app window. */
function askViewItems(owner: BrowserWindow, mac: boolean): MenuItemConstructorOptions[] {
    const run = (action: () => void) => () => {
        if (!owner.isDestroyed()) action();
    };
    return [
        { id: 'ask-reload', label: 'Reload', accelerator: 'CmdOrCtrl+R', click: run(() => owner.webContents.reload()) },
        {
            id: 'ask-force-reload',
            label: 'Force Reload',
            accelerator: 'Shift+CmdOrCtrl+R',
            click: run(() => owner.webContents.reloadIgnoringCache()),
        },
        {
            id: 'ask-devtools',
            label: 'Toggle Developer Tools',
            accelerator: mac ? 'Alt+Command+I' : 'Ctrl+Shift+I',
            click: run(() => owner.webContents.toggleDevTools()),
        },
        { type: 'separator' },
        {
            id: 'ask-reset-zoom',
            label: 'Actual Size',
            accelerator: 'CmdOrCtrl+0',
            click: run(() => owner.webContents.setZoomLevel(0)),
        },
        {
            id: 'ask-zoom-in',
            label: 'Zoom In',
            accelerator: 'CommandOrControl+Plus',
            click: run(() => owner.webContents.setZoomLevel(owner.webContents.getZoomLevel() + 0.5)),
        },
        {
            id: 'ask-zoom-out',
            label: 'Zoom Out',
            accelerator: 'CommandOrControl+-',
            click: run(() => owner.webContents.setZoomLevel(owner.webContents.getZoomLevel() - 0.5)),
        },
        { type: 'separator' },
        {
            id: 'ask-fullscreen',
            label: 'Toggle Full Screen',
            accelerator: mac ? 'Control+Command+F' : 'F11',
            click: run(() => owner.setFullScreen(!owner.isFullScreen())),
        },
    ];
}

/** The Ask child is not an independent app window. */
function askWindowItems(owner: BrowserWindow): MenuItemConstructorOptions[] {
    const run = (action: () => void) => () => {
        if (!owner.isDestroyed()) action();
    };
    return [
        {
            id: 'ask-close',
            label: 'Close Ask',
            accelerator: 'CmdOrCtrl+W',
            click: run(() => owner.webContents.send(IPC_CHANNELS.browserPagePointer)),
        },
        { id: 'ask-minimize', label: 'Minimize', accelerator: 'CmdOrCtrl+M', click: run(() => owner.minimize()) },
        {
            id: 'ask-window-zoom',
            label: 'Zoom',
            click: run(() => (owner.isMaximized() ? owner.unmaximize() : owner.maximize())),
        },
        { type: 'separator' },
        { role: 'front' },
    ];
}
