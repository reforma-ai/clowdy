import { app, BrowserWindow, dialog, shell, autoUpdater as squirrel } from 'electron';
import { autoUpdater } from 'electron-updater';

import { askOverlayOwner } from './askOverlay';
import { createUpdater } from './updater';

import type { MessageBoxOptions } from 'electron';
import type { Ota, RunningBundle } from './ota';
import type { ReleaseConfig } from './releaseConfig';

const OTA_CHECK_INTERVAL_MS = 60 * 60_000;

/**
 * A message box as a sheet over a visible window. Over a hidden window Electron shows it app-modal, which blocks the main
 * process's event loop on macOS, as does the unparented fallback when no window is open (macOS keeps the app without one).
 */
async function showSheet(options: MessageBoxOptions): Promise<number> {
    const window =
        BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find(candidate => candidate.isVisible());
    const { response } = window
        ? await dialog.showMessageBox(askOverlayOwner(window), options)
        : await dialog.showMessageBox(options);

    return response;
}

/**
 * Updates: shell releases from the GitHub releases a release build names (`releaseConfig.ts`), and OTA bundles from its
 * `ota` release (or a development run's test feed), both checked at launch and hourly, and from "Check for Updates…".
 * A development run and a local build have neither, unless a development run names a test feed.
 */
export function startUpdates(
    release: ReleaseConfig,
    ota: Ota,
    bundle: RunningBundle,
    onReady: (version: number) => void,
    installMenu: (check: () => Promise<void>) => void
): void {
    const updates = release.repo
        ? createUpdater({
              updater: autoUpdater,
              squirrel,
              platform: process.platform,
              // Squirrel.Mac installs only an update signed by the same Developer ID, so an ad-hoc build points to the download.
              selfUpdates: process.platform !== 'darwin' || release.signed,
              app,
              ask: async ({ message, detail, accept, decline }) =>
                  (await showSheet({
                      type: 'info',
                      message,
                      detail,
                      buttons: [accept, decline],
                      defaultId: 0,
                      cancelId: 1,
                  })) === 0,
              openReleasePage: () => void shell.openExternal(`https://github.com/${release.repo}/releases/latest`),
          })
        : undefined;

    if (!updates && !ota.enabled) return;

    const tell = (message: string, detail: string) => showSheet({ type: 'info', message, detail });
    const checkBundles = () =>
        ota
            .check()
            .catch((error: unknown) =>
                console.warn('OTA update check failed:', error instanceof Error ? error.message : error)
            );

    /** A newer shell wins; otherwise a newly installed or waiting bundle gets a restart offer, as this was asked for. */
    // electron-updater's messages go on with a stack and the response headers; it logs them whole.
    const reason = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0]!.trim();

    async function checkForUpdates(): Promise<void> {
        // A shell that cannot update (outside Applications, say) still takes bundles.
        let shellProblem: string | undefined;

        try {
            if (
                await updates?.checkNow(
                    version =>
                        void tell(
                            `Downloading Clowdy ${version}…`,
                            'Clowdy asks you to restart once the download is done'
                        )
                )
            )
                return;
        } catch (error) {
            shellProblem = reason(error);
        }

        try {
            await ota.check();
        } catch (error) {
            await tell("Couldn't update Clowdy", shellProblem ?? reason(error));

            return;
        }

        const pending = ota.pending();

        if (pending !== null) {
            onReady(pending);

            const restart = await showSheet({
                type: 'question',
                message: 'Clowdy is ready to update',
                detail: 'Restart to use the new version',
                buttons: ['Restart', 'Later'],
                defaultId: 0,
                cancelId: 1,
            });

            if (restart === 0) ota.restart();
        } else if (shellProblem) await tell("Couldn't update Clowdy", shellProblem);
        else
            await tell(
                'Clowdy is up to date',
                `Version ${app.getVersion()}${bundle.version ? ` (bundle ${bundle.version})` : ''}`
            );
    }

    installMenu(checkForUpdates);
    void updates?.start();
    void checkBundles();
    setInterval(() => void checkBundles(), OTA_CHECK_INTERVAL_MS);
}
