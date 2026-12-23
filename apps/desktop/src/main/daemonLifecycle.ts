import path from 'node:path';
import { PROTOCOL_VERSION } from '@clowdy/protocol';
import { app, BrowserWindow } from 'electron';

import { IPC_CHANNELS } from '../shared/bridge';
import { LOCAL_DAEMON_ID } from '../shared/daemons';
import { bundleRuntime, installBun, installedRipgrep, installedRtk } from './bundle';
import { daemonAddress, ensureDaemon, environmentRuntime, findRunning } from './daemon';
import { fromOlderBundle, keepDaemonFresh, newestSourceTime, sourcesChangedSince } from './daemonKeeper';
import { isTrustedUrl } from './security';

import type { DaemonContext, DaemonRuntime } from './daemon';
import type { DaemonKeeper, KeeperOptions } from './daemonKeeper';
import type { RunningBundle } from './ota';

/**
 * What runs the daemon of the chosen bundle. A packaged app copies the Bun it ships, and the ripgrep beside it, out of its
 * install folder, and runs an installed OTA bundle's daemon from its folder.
 * A development run takes the Bun and the checkout `./clowdy dev` names, or that Bun and a bundle from the test feed; it
 * has no ripgrep of its own, so the daemon uses the one on the PATH.
 */
export async function daemonRuntime(bundle: RunningBundle, updates: string): Promise<DaemonRuntime | undefined> {
    if (!app.isPackaged) {
        const checkout = environmentRuntime(process.env);

        return checkout && bundle.dir ? bundleRuntime(checkout.bun, bundle.dir) : checkout;
    }

    const resources = process.resourcesPath;
    const bun = await installBun({ resources, updates });
    const rg = await installedRipgrep(bun);
    const rtk = await installedRtk(bun);

    if (bundle.dir) return bundleRuntime(bun, bundle.dir, rg, rtk);

    throw new Error('No bundle is installed');
}

/**
 * Finds the daemon or starts one before the window opens, so the page loads with its address. Resolves with the
 * reason when there is none (the window opens anyway), and whether the daemon is one this app started. Quitting never
 * stops the daemon: it outlives the app, and only the keeper replaces a stale one (see `startKeeper`).
 */
export async function connectDaemon(
    context: DaemonContext,
    keeper: DaemonKeeper | undefined
): Promise<{ error?: unknown; ours: boolean }> {
    try {
        // A stale daemon (another bundle's, or one older than its sources) is replaced now, while no window depends on it.
        const outcome = await keeper?.checkNow();

        // The new daemon did not start: starting it again would fail again, after another wait.
        if (outcome?.kind === 'failed' && !(await findRunning(context))) return { error: outcome.error, ours: false };

        // A busy one this app cannot talk to stays until the keeper swaps it; the window shows that it cannot reach a daemon
        // and reloads on the swap.
        if ((outcome?.kind === 'busy' || outcome?.kind === 'git-busy') && outcome.protocol !== PROTOCOL_VERSION)
            return { ours: false };

        const { pid, port } = await ensureDaemon(context);

        console.info(`Using the daemon with pid ${pid} on port ${port}.`);

        // With none running, `ensureDaemon` started this one.
        return { ours: outcome?.kind === 'restarted' || outcome?.kind === 'none' };
    } catch (error) {
        console.error('No daemon:', error);

        return { error, ours: false };
    }
}

/**
 * Keeps the daemon the one this app wants, replacing a stale one once it has no runs in progress. The windows are told
 * where the new one is, and their event feed resumes from its cursor.
 *
 * - An app that runs a bundle (a packaged app, or a development run on the test feed) wants that bundle's daemon: one
 *   from an older bundle (left by the previous version) is replaced, and when it is busy it waits for its runs quietly,
 *   with Settings > About saying so and offering to interrupt them (`replaceDaemon`).
 * - A development run on its checkout (`CLOWDY_DAEMON_WATCH` names the daemon's source folders, `scripts/dev.ts` sets
 *   it) replaces the daemon when its sources change, or when it runs a bundle.
 */
export function startKeeper(
    context: DaemonContext,
    bundle: RunningBundle,
    {
        onReplaced,
        onFailed,
        onWaitingChange,
    }: {
        onReplaced: () => void;
        onFailed: () => void;
        onWaitingChange: (waiting: boolean) => void;
    }
): DaemonKeeper | undefined {
    const common: Pick<KeeperOptions, 'context' | 'log' | 'onRestarted' | 'onFailed'> = {
        context,
        onFailed,
        log: message => console.info(message),
        onRestarted: info => {
            const address = daemonAddress(info);

            onWaitingChange(false);

            const windows = BrowserWindow.getAllWindows();

            console.info(`Telling ${windows.length} window(s) that the daemon moved to port ${info.port}.`);
            windows.forEach(window =>
                window.webContents.send(IPC_CHANNELS.daemonChanged, { ...address, daemonId: LOCAL_DAEMON_ID })
            );

            onReplaced();
        },
    };

    // A bundle: a packaged app's, or one a development run took from the test feed.
    if (bundle.version > 0) {
        return keepDaemonFresh({
            ...common,
            isStale: fromOlderBundle(bundle.version),
            onBusy: () => onWaitingChange(true),
        });
    }

    // A packaged app whose own bundle is unreadable cannot tell which daemon it wants.
    if (app.isPackaged) return undefined;

    const dirs = (process.env.CLOWDY_DAEMON_WATCH ?? '').split(path.delimiter).filter(Boolean);

    if (dirs.length === 0) return undefined;

    return keepDaemonFresh({ ...common, dirs, isStale: sourcesChangedSince(() => newestSourceTime(dirs)) });
}

/**
 * Copies the windows' `[connection]` console lines (the link to the daemon: moves, resyncs, the feed's state) into this process's output, which a
 * development run keeps in its log, so a window that stayed disconnected leaves a trace beside the daemon's own.
 */
export function forwardConnectionLogs(trustedOrigin: string): void {
    app.on('web-contents-created', (_event, contents) => {
        // Only the app's own windows: a browser tab or a webview could write anything with the same prefix.
        if (contents.getType() !== 'window') return;
        contents.on('console-message', ({ message, frame }) => {
            if (!message.startsWith('[connection]') || !isTrustedUrl(frame?.url, trustedOrigin)) return;
            console.info(`[window ${contents.id}] ${message.slice(0, CONNECTION_LOG_MAX)}`);
        });
    });
}

const CONNECTION_LOG_MAX = 500;
