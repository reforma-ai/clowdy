import { Menu } from 'electron';

import type { BrowserWindow } from 'electron';

/** Native editing and image actions for the app's own renderer. */
export function attachContextMenu(window: BrowserWindow): void {
    const contents = window.webContents;
    contents.on('context-menu', (_event, params) => {
        const items: Electron.MenuItemConstructorOptions[] = [];
        if (params.mediaType === 'image') {
            items.push({ label: 'Copy image', click: () => contents.copyImageAt(params.x, params.y) });
        }
        if (params.isEditable || params.selectionText) {
            if (items.length) items.push({ type: 'separator' });
            if (params.isEditable) items.push({ role: 'cut', enabled: params.editFlags.canCut });
            items.push({ role: 'copy', enabled: params.editFlags.canCopy });
            if (params.isEditable) {
                items.push({ role: 'paste', enabled: params.editFlags.canPaste });
                items.push({ type: 'separator' }, { role: 'selectAll', enabled: params.editFlags.canSelectAll });
            }
        }
        if (items.length) Menu.buildFromTemplate(items).popup({ window, frame: params.frame ?? undefined });
    });
}
