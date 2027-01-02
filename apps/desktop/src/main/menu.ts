import * as m from '@clowdy/i18n/messages';
import { BrowserWindow, Menu, type MenuItemConstructorOptions } from 'electron';

import { type AppCommand, type FindCommand, IPC_CHANNELS } from '../shared/bridge';
import { askOverlayOwner } from './askOverlay';

export interface AppMenuOptions {
    /** The check survives menu rebuilds while focus moves between app windows. */
    updateCheck?: UpdateMenuState;
    /** App window to use while its native Ask child has focus. */
    viewOwner?: BrowserWindow;
}

export interface UpdateMenuState {
    readonly pending: boolean;
    start: () => Promise<void>;
}

/** A single check shared by the app menu and the Settings action. */
export function createUpdateMenuState(check: () => Promise<void>, refresh: () => void): UpdateMenuState {
    let pending: Promise<void> | undefined;
    return {
        get pending() {
            return pending !== undefined;
        },
        start: () => {
            if (pending) return pending;
            pending = Promise.resolve()
                .then(check)
                .catch((error: unknown) =>
                    console.warn(
                        'Update check failed:',
                        (error instanceof Error ? error.message : String(error)).split('\n')[0]
                    )
                )
                .finally(() => {
                    pending = undefined;
                    refresh();
                });
            refresh();
            return pending;
        },
    };
}

/** Find, Find Next or Find Previous, for the window that has the keyboard, else the one window there is. */
function sendFind(command: FindCommand): void {
    const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];

    if (window) askOverlayOwner(window).webContents.send(IPC_CHANNELS.findCommand, command);
}

/** An app menu action routed to the owning app window (while Ask or the activity popover has focus), else the focused or only window. */
function sendAppCommand(command: AppCommand, viewOwner?: BrowserWindow): void {
    const window =
        viewOwner && !viewOwner.isDestroyed()
            ? viewOwner
            : (() => {
                  const active = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];

                  return active ? askOverlayOwner(active) : undefined;
              })();

    if (window && !window.isDestroyed()) window.webContents.send(IPC_CHANNELS.appCommand, command);
}

/** Find sits with the edit commands. The shortcuts are the window's: Chromium searches the text it has drawn. */
function findItems(): MenuItemConstructorOptions[] {
    return [
        { type: 'separator' },
        { id: 'find', label: m.main_find(), accelerator: 'CmdOrCtrl+F', click: () => sendFind('open') },
        { id: 'find-next', label: m.main_find_next(), accelerator: 'CmdOrCtrl+G', click: () => sendFind('next') },
        {
            id: 'find-previous',
            label: m.main_find_previous(),
            accelerator: 'CmdOrCtrl+Shift+G',
            click: () => sendFind('previous'),
        },
    ];
}

/**
 * Electron's default menu without its Help entry (it links to Electron's own site), and with m.main_check_for_updates() in
 * the app menu (the File menu off macOS) when the build updates itself. Windows hides the menu bar behind the custom
 * title bar, so only the shortcuts matter there; it checks for updates on its own. Find is in the Edit menu on both.
 */
export function createAppMenu({ updateCheck, viewOwner }: AppMenuOptions = {}): Menu {
    const mac = process.platform === 'darwin';
    const updates: MenuItemConstructorOptions[] = updateCheck
        ? [
              {
                  id: 'check-for-updates',
                  label: m.main_check_for_updates(),
                  enabled: !updateCheck.pending,
                  click: () => void updateCheck.start(),
              },
          ]
        : [];
    const speech: MenuItemConstructorOptions = {
        label: m.main_speech(),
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
    const addSpace: MenuItemConstructorOptions = {
        id: 'add-space',
        label: m.main_add_space(),
        accelerator: 'CmdOrCtrl+Shift+N',
        click: () => sendAppCommand('addSpace', viewOwner),
    };
    const template: MenuItemConstructorOptions[] = [
        ...(mac
            ? [
                  {
                      role: 'appMenu' as const,
                      submenu: [
                          { role: 'about' as const },
                          ...updates,
                          { type: 'separator' as const },
                          { role: 'services' as const },
                          { type: 'separator' as const },
                          { role: 'hide' as const },
                          { role: 'hideOthers' as const },
                          { role: 'unhide' as const },
                          { type: 'separator' as const },
                          { role: 'quit' as const },
                      ],
                  },
                  {
                      role: 'fileMenu' as const,
                      submenu: [addSpace],
                  },
              ]
            : [
                  {
                      role: 'fileMenu' as const,
                      submenu: [
                          addSpace,
                          { type: 'separator' as const },
                          ...updates,
                          ...(updates.length > 0 ? [{ type: 'separator' as const }] : []),
                          { role: 'quit' as const },
                      ],
                  },
              ]),
        { label: m.main_edit(), submenu: editSubmenu },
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
        viewOwner
            ? { label: m.main_window(), submenu: askWindowItems(viewOwner) }
            : {
                  role: 'windowMenu',
                  submenu: [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' }],
              },
    ];

    const localizeRoles = (items: MenuItemConstructorOptions[]): void => {
        for (const item of items) {
            if (item.role && roleLabels[item.role]) item.label = roleLabels[item.role]!();
            if (Array.isArray(item.submenu)) localizeRoles(item.submenu);
        }
    };
    localizeRoles(template);
    return Menu.buildFromTemplate(template);
}

/** Native roles act on the focused child. Keep the same actions on its owning app window. */
function askViewItems(owner: BrowserWindow, mac: boolean): MenuItemConstructorOptions[] {
    const run = (action: () => void) => () => {
        if (!owner.isDestroyed()) action();
    };
    return [
        {
            id: 'ask-reload',
            label: m.main_reload(),
            accelerator: 'CmdOrCtrl+R',
            click: run(() => owner.webContents.reload()),
        },
        {
            id: 'ask-force-reload',
            label: m.main_force_reload(),
            accelerator: 'Shift+CmdOrCtrl+R',
            click: run(() => owner.webContents.reloadIgnoringCache()),
        },
        {
            id: 'ask-devtools',
            label: m.main_toggle_developer_tools(),
            accelerator: mac ? 'Alt+Command+I' : 'Ctrl+Shift+I',
            click: run(() => owner.webContents.toggleDevTools()),
        },
        { type: 'separator' },
        {
            id: 'ask-reset-zoom',
            label: m.main_actual_size(),
            accelerator: 'CmdOrCtrl+0',
            click: run(() => owner.webContents.setZoomLevel(0)),
        },
        {
            id: 'ask-zoom-in',
            label: m.main_zoom_in(),
            accelerator: 'CommandOrControl+Plus',
            click: run(() => owner.webContents.setZoomLevel(owner.webContents.getZoomLevel() + 0.5)),
        },
        {
            id: 'ask-zoom-out',
            label: m.main_zoom_out(),
            accelerator: 'CommandOrControl+-',
            click: run(() => owner.webContents.setZoomLevel(owner.webContents.getZoomLevel() - 0.5)),
        },
        { type: 'separator' },
        {
            id: 'ask-fullscreen',
            label: m.main_toggle_full_screen(),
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
            label: m.main_close_ask(),
            accelerator: 'CmdOrCtrl+W',
            click: run(() => owner.webContents.send(IPC_CHANNELS.browserPagePointer)),
        },
        {
            id: 'ask-minimize',
            label: m.main_minimize(),
            accelerator: 'CmdOrCtrl+M',
            click: run(() => owner.minimize()),
        },
        {
            id: 'ask-window-zoom',
            label: m.main_zoom(),
            click: run(() => (owner.isMaximized() ? owner.unmaximize() : owner.maximize())),
        },
        { type: 'separator' },
        { role: 'front' },
    ];
}

const roleLabels: Record<string, (() => string) | undefined> = {
    front: () => m.main_role_front(),
    undo: () => m.main_role_undo(),
    redo: () => m.main_role_redo(),
    cut: () => m.main_role_cut(),
    copy: () => m.main_role_copy(),
    paste: () => m.main_role_paste(),
    pasteAndMatchStyle: () => m.main_role_pasteandmatchstyle(),
    delete: () => m.main_role_delete(),
    selectAll: () => m.main_role_selectall(),
    quit: () => m.main_role_quit(),
    fileMenu: () => m.main_role_filemenu(),
    viewMenu: () => m.main_role_viewmenu(),
    windowMenu: () => m.main_role_windowmenu(),
    about: () => m.main_role_about(),
    services: () => m.main_role_services(),
    hide: () => m.main_role_hide(),
    hideOthers: () => m.main_role_hideothers(),
    unhide: () => m.main_role_unhide(),
    reload: () => m.main_role_reload(),
    forceReload: () => m.main_role_forcereload(),
    toggleDevTools: () => m.main_role_toggledevtools(),
    resetZoom: () => m.main_role_resetzoom(),
    zoomIn: () => m.main_role_zoomin(),
    zoomOut: () => m.main_role_zoomout(),
    togglefullscreen: () => m.main_role_togglefullscreen(),
    minimize: () => m.main_role_minimize(),
    zoom: () => m.main_role_zoom(),
    startSpeaking: () => m.main_role_startspeaking(),
    stopSpeaking: () => m.main_role_stopspeaking(),
};
