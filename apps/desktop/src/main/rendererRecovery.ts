import * as m from '@clowdy/i18n/messages';
import { type BrowserWindow, dialog, webContents } from 'electron';

/** Native recovery still works when the window cannot run its own JavaScript. */
export function attachRendererRecovery(window: BrowserWindow): void {
    const contents = window.webContents;
    let pending: AbortController | undefined;

    const cancel = () => pending?.abort();
    contents.on('responsive', cancel);
    contents.on('did-start-loading', cancel);
    contents.on('render-process-gone', cancel);
    contents.once('destroyed', cancel);

    contents.on('unresponsive', () => {
        if (pending || !window.isVisible()) return;
        const pid = contents.getOSProcessId();
        const controller = new AbortController();
        pending = controller;

        void dialog
            .showMessageBox(window, {
                type: 'warning',
                title: 'Clowdy',
                message: m.main_window_not_responding(),
                detail: m.main_changes_you_made_may_not_be_saved(),
                buttons: [m.main_cancel(), m.main_reload()],
                defaultId: 0,
                cancelId: 0,
                signal: controller.signal,
            })
            .then(({ response }) => {
                if (response !== 1 || controller.signal.aborted || contents.isDestroyed()) return;
                if (contents.getOSProcessId() !== pid) return;

                // Killing a shared renderer would also take down the other pages in that process.
                const shared = webContents
                    .getAllWebContents()
                    .some(other => other !== contents && other.getOSProcessId() === pid);
                if (pid <= 0 || shared) {
                    contents.reload();
                    return;
                }

                // Let Chromium handle the exit first. A reload queued while the old process is still dying can be lost.
                const reload = () =>
                    setImmediate(() => {
                        if (!contents.isDestroyed()) contents.reload();
                    });
                contents.once('render-process-gone', reload);
                try {
                    contents.forcefullyCrashRenderer();
                } catch (error) {
                    contents.off('render-process-gone', reload);
                    throw error;
                }
            })
            .catch((error: unknown) => {
                if (!controller.signal.aborted) console.warn('Could not reload the unresponsive window:', error);
            })
            .finally(() => {
                pending = undefined;
            });
    });
}
