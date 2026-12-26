import { join } from 'node:path';
import * as m from '@clowdy/i18n/messages';
import { app, BrowserWindow } from 'electron';

import { SPACE_FOLDER_REMOVAL_DIALOG as channels } from '../shared/spaceFolders';
import { localeSnapshot } from './locale';

import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import type {
    AppliedSpaceFolderEdit,
    SpaceDeletionChoice,
    SpaceFolderRemovalDialog,
    SpaceFolderRemovalReply,
} from '../shared/spaceFolders';
import type { PreparedFolderRemoval } from './trashSpaceFolders';

interface Applied<T> {
    reply: SpaceFolderRemovalReply;
    /** What is done so far, for whoever asked for the dialog. A deletion can be done in part. */
    result?: T;
}

export interface PreparedRemoval<T> {
    model: SpaceFolderRemovalDialog;
    apply: (choice: SpaceDeletionChoice) => Promise<Applied<T>>;
}

interface Dialog extends PreparedRemoval<unknown> {
    window: BrowserWindow;
    working?: Promise<Applied<unknown>>;
    applied?: Applied<unknown>;
}

function parseChoice(value: unknown): SpaceDeletionChoice {
    const { local, trash } = (value ?? {}) as Record<string, unknown>;
    if (typeof local !== 'boolean' || typeof trash !== 'boolean') {
        throw new Error(m.desktop_settings_trash_verify_failed());
    }
    return { local, trash };
}

/** The dialog that takes one folder out of its Space. */
export function folderRemovalDialog(removal: PreparedFolderRemoval): PreparedRemoval<AppliedSpaceFolderEdit> {
    const { name, message, home, folders } = removal;
    const { path, worktrees, canTrash } = folders[0]!;
    return {
        model: {
            type: 'edit',
            title: m.desktop_remove_name({ name }),
            message,
            folderPath: path,
            home,
            paths: canTrash ? [path, ...worktrees] : [],
        },
        apply: async ({ trash }) => {
            const applied = await removal.apply(trash);
            return applied.result.ok
                ? { reply: { ok: true }, result: applied }
                : { reply: { ok: false, error: applied.result.error } };
        },
    };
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
        const next = Math.min(720, Math.max(160, Math.ceil(height)));
        if (next !== currentHeight) window.setContentSize(width, next);
        if (!window.isVisible()) window.show();
    });
    ipc.handle(channels.apply, async (event, value: unknown) => {
        const dialog = requireDialog(event);
        const choice = parseChoice(value);
        if (!dialog.window.isFocused() || dialog.working || dialog.applied?.reply.ok) {
            throw new Error(m.desktop_settings_trash_verify_failed());
        }

        const operation = dialog.apply(choice);
        dialog.working = operation;
        try {
            const applied = await operation;
            // A failed try must not take back what an earlier one did.
            dialog.applied = applied.result ? applied : { ...dialog.applied, reply: applied.reply };
            return applied.reply;
        } finally {
            dialog.working = undefined;
        }
    });
    ipc.handle(channels.close, event => {
        const dialog = requireDialog(event);
        if (!dialog.working) dialog.window.close();
    });

    return {
        open<T>(parent: BrowserWindow, { model, apply }: PreparedRemoval<T>): Promise<T | { canceled: true }> {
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
                    const settle = (applied?: Applied<unknown>) =>
                        resolve((applied?.result as T | undefined) ?? { canceled: true });
                    if (dialog.working) {
                        // A renderer crash after confirmation cannot turn an in-flight edit into a cancellation.
                        void dialog.working.then(applied => settle(applied.result ? applied : dialog.applied), reject);
                    } else {
                        settle(dialog.applied);
                    }
                });
                contents.once('render-process-gone', fail);
                void window.loadURL(url).catch(fail);
            });
        },
    };
}
