import { join } from 'node:path';
import * as m from '@clowdy/i18n/messages';
import { app, BrowserWindow } from 'electron';

import { SPACE_FOLDER_REMOVAL_DIALOG as channels } from '../shared/spaceFolders';
import { localeSnapshot } from './locale';

import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import type {
    AppliedSpaceFolderEdit,
    SpaceFolderRemovalDialog,
    SpaceFolderRemovalResult,
} from '../shared/spaceFolders';
import type { prepareSpaceFolderRemoval } from './trashSpaceFolders';

type PreparedRemoval = Awaited<ReturnType<typeof prepareSpaceFolderRemoval>>;

interface Dialog {
    window: BrowserWindow;
    model: SpaceFolderRemovalDialog;
    apply: PreparedRemoval['apply'];
    working?: Promise<AppliedSpaceFolderEdit>;
    result?: AppliedSpaceFolderEdit;
}

/** Only the isolated window can confirm. The app renderer can request a dialog but cannot act through it. */
export function registerSpaceFolderRemovalDialogs(ipc: Pick<IpcMain, 'handle'>, origin: string) {
    const url = `${origin}/space-folder-removal.html`;
    const dialogs = new Map<number, Dialog>();
    const requireDialog = (event: IpcMainInvokeEvent) => {
        const dialog = dialogs.get(event.sender.id);
        if (
            !dialog ||
            event.sender !== dialog.window.webContents ||
            event.senderFrame !== event.sender.mainFrame ||
            event.senderFrame?.url !== url
        ) {
            throw new Error('Untrusted space folder confirmation');
        }
        return dialog;
    };

    ipc.handle(channels.load, event => ({ ...requireDialog(event).model, locale: localeSnapshot().locale }));
    ipc.handle(channels.resize, (event, height: unknown) => {
        const { window } = requireDialog(event);
        if (typeof height !== 'number' || !Number.isFinite(height)) return;
        const [width, currentHeight] = window.getContentSize();
        const next = Math.min(600, Math.max(160, Math.ceil(height)));
        if (next !== currentHeight) window.setContentSize(width, next);
        if (!window.isVisible()) window.show();
    });
    ipc.handle(channels.apply, async (event, trash: unknown) => {
        const dialog = requireDialog(event);
        if (!dialog.window.isFocused() || dialog.working || dialog.result || typeof trash !== 'boolean') {
            throw new Error(m.desktop_settings_trash_verify_failed());
        }

        const operation = dialog.apply(trash);
        dialog.working = operation;
        try {
            const applied = await operation;
            if (applied.result.ok) dialog.result = applied;
            return applied.result;
        } finally {
            dialog.working = undefined;
        }
    });
    ipc.handle(channels.close, event => {
        const dialog = requireDialog(event);
        if (!dialog.working) dialog.window.close();
    });

    return {
        open(parent: BrowserWindow, { apply, ...model }: PreparedRemoval): Promise<SpaceFolderRemovalResult> {
            return new Promise((resolve, reject) => {
                const window = new BrowserWindow({
                    parent,
                    modal: true,
                    frame: false,
                    show: false,
                    resizable: false,
                    width: 420,
                    height: 280,
                    title: model.title,
                    webPreferences: {
                        preload: join(app.getAppPath(), 'dist/preload/spaceFolderRemoval.cjs'),
                        sandbox: true,
                        contextIsolation: true,
                        nodeIntegration: false,
                        navigateOnDragDrop: false,
                    },
                });
                const contents = window.webContents;
                const id = contents.id;
                const dialog: Dialog = { window, model, apply };
                dialogs.set(id, dialog);
                contents.setWindowOpenHandler(() => ({ action: 'deny' }));
                contents.on('will-navigate', event => event.preventDefault());
                contents.on('will-redirect', event => event.preventDefault());
                const fail = () => {
                    if (!window.isDestroyed()) window.destroy();
                };
                const timeout = setTimeout(() => {
                    if (!window.isVisible()) fail();
                }, 10_000);
                window.on('close', event => {
                    if (dialog.working) event.preventDefault();
                });
                window.once('closed', () => {
                    clearTimeout(timeout);
                    dialogs.delete(id);
                    if (dialog.working) {
                        // A renderer crash after confirmation cannot turn an in-flight edit into a cancellation.
                        void dialog.working.then(resolve, reject);
                    } else {
                        resolve(dialog.result ?? { canceled: true });
                    }
                });
                contents.once('render-process-gone', fail);
                void window.loadURL(url).catch(fail);
            });
        },
    };
}
