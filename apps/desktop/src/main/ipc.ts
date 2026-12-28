import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { THEMES, type Theme } from '@clowdy/constants';
import * as m from '@clowdy/i18n/messages';
import { MAX_ATTACHMENT_BYTES, ROUTES } from '@clowdy/protocol';
import { app, BrowserWindow, dialog, Notification, screen, shell, systemPreferences } from 'electron';

import { BACKEND_CHANNELS, type BackendsBridge } from '../shared/backends';
import {
    type ClipboardFile,
    type DesktopBridge,
    type DesktopNotification,
    type FindOptions,
    type FindRect,
    type FindResult,
    IPC_CHANNELS,
    type OpenApps,
    TEST_NOTIFICATION_ID,
    type UpdateStatus,
} from '../shared/bridge';
import { COMPUTER_ACCESS_CHANNELS } from '../shared/computerAccess';
import { isValidDaemonId } from '../shared/daemons';
import { isLocaleChoice, type LocaleSnapshot } from '../shared/locale';
import { REMOTE_CHANNELS } from '../shared/remote';
import { registerBackendsIpc } from './backends/ipc';
import { computerIssue } from './computer/diagnostics';
import { readComputerInfo as defaultReadComputerInfo } from './computerInfo';
import { changeLocale, localeSnapshot } from './locale';
import { nativeScrollAvailable, nativeScrollSnapshot } from './nativeScroll';
import { isTrustedUrl } from './security';
import { prepareSpaceDeletion } from './spaceDeletion';
import {
    folderRemovalDialog,
    type PreparedRemoval,
    registerSpaceFolderRemovalDialogs,
} from './spaceFolderRemovalDialog';
import { registerSpeechIpc, type SpeechIpcService } from './speech/ipc';
import { prepareSpaceFolderRemoval } from './trashSpaceFolders';

import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import type { MicrophoneAccess } from '../shared/speech';
import type { McpOAuthBroker } from './mcpOAuth';
import type { RemoteActions } from './remote';

type Sender = Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>;

/** Keep notifications alive until the system dismisses them or the user selects them. */
const activeNotifications = new Set<Notification>();

function parseNotification(value: unknown): DesktopNotification {
    if (typeof value !== 'object' || value === null) throw new Error('Invalid notification');
    const { title, body, projectId, chatId, kind, daemonId } = value as Record<string, unknown>;
    if (
        (kind !== undefined && kind !== 'completion' && kind !== 'attention' && kind !== 'failure') ||
        (daemonId !== undefined && !isValidDaemonId(daemonId)) ||
        typeof title !== 'string' ||
        title.length === 0 ||
        title.length > 512 ||
        typeof body !== 'string' ||
        body.length > 2048 ||
        typeof projectId !== 'string' ||
        projectId.length === 0 ||
        projectId.length > 256 ||
        typeof chatId !== 'string' ||
        chatId.length === 0 ||
        chatId.length > 256
    )
        throw new Error('Invalid notification');

    return {
        title,
        body,
        projectId,
        chatId,
        ...(kind === undefined ? {} : { kind }),
        ...(daemonId === undefined ? {} : { daemonId }),
    };
}

function isTrustedSender({ sender, senderFrame }: Sender, trustedOrigin: string): boolean {
    return senderFrame !== null && senderFrame === sender.mainFrame && isTrustedUrl(senderFrame.url, trustedOrigin);
}

/** Every call is checked against the frame it came from: only the app's own top-level page may use the bridge. */
export function assertTrustedSender(event: Sender, trustedOrigin: string): void {
    if (!isTrustedSender(event, trustedOrigin)) {
        throw new Error('Untrusted sender');
    }
}

/** Only predefined metadata crosses into terminal output, never raw request information. */
function diagnostic(value: unknown): { key: string; description: string } | undefined {
    if (typeof value !== 'object' || value === null) return undefined;
    const { kind, method, operation, phase, elapsedMs, background } = value as Record<string, unknown>;
    if (
        typeof kind !== 'string' ||
        !['message', 'attachment', 'git', 'files', 'other'].includes(kind) ||
        typeof method !== 'string' ||
        !['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(method) ||
        typeof operation !== 'string' ||
        !['command', 'upload', 'download', 'git-status', 'git-operation', 'file-read', 'file-write', 'other'].includes(
            operation
        ) ||
        typeof phase !== 'string' ||
        !['headers', 'body', 'bridge', 'admission', 'server-queue', 'client-queue'].includes(phase) ||
        typeof elapsedMs !== 'number' ||
        !Number.isSafeInteger(elapsedMs) ||
        elapsedMs < 0 ||
        elapsedMs > 604_800_000 ||
        typeof background !== 'boolean'
    )
        return undefined;
    const key = `${method} ${operation} ${phase} ${background ? 'background' : 'foreground'}`;
    return {
        key,
        description: `${method} ${operation} (${kind}, ${background ? 'background' : 'foreground'}, ${phase}, ${(elapsedMs / 1000).toFixed(1)}s)`,
    };
}

export interface IpcActions {
    computerAccess?: Pick<import('./computer/nativeComputer').NativeComputer, 'settings' | 'update'>;
    localeChanged?: (snapshot: LocaleSnapshot) => void;
    setThemeSource: (theme: Theme) => void;
    /** Where the named (or default) daemon listens, or `undefined` when unavailable. */
    getDaemon: (daemonId?: string) => Promise<DesktopBridge['daemon']>;
    /** Confirms the rendered bundle and reports whether to announce the applied update. */
    ready: () => Promise<boolean | undefined>;
    /** Restarts into the OTA bundle installed during this run; without one, nothing happens. */
    restartToUpdate: () => void;
    /** Runs the same manual check as the app menu, when this shell has an update source. */
    checkForUpdates?: () => Promise<void> | undefined;
    /** What is known about updates now. */
    getUpdateStatus: () => UpdateStatus;
    setReleaseChannel?: (channel: 'stable' | 'dev') => Promise<void>;
    /** Replaces an old daemon now, though it has agent runs in progress; without an old one, nothing happens. */
    replaceDaemon: () => Promise<void>;
    /** The editors and file managers this computer has. */
    listOpenApps: () => Promise<OpenApps>;
    /** Opens a folder or a file in one of them; it checks what the page sent. */
    openPath: (path: unknown, app: unknown) => Promise<void>;
    /** The files and folders on the system clipboard. */
    readClipboardFiles: () => Promise<ClipboardFile[]>;
    /** Puts files and folders on the system clipboard; it checks what the page sent. */
    writeClipboardFiles: (paths: unknown) => Promise<void>;
    /** Copies files and folders of the system clipboard into a folder; it checks what the page sent. */
    pasteClipboardFiles: (folder: unknown, items: unknown) => Promise<void>;
    /** Remote environments; each action checks what the page sent. Absent: the bridge has no `remote`. */
    remote?: RemoteActions;
    /** The collaboration backends; each call checks what the page sent. Absent: the bridge has no `backends`. */
    backends?: BackendsBridge;
    remoteDeviceConnections?: { paused: () => boolean; setPaused: (paused: boolean) => void };
    /** Dictation on this computer; each call checks what the page sent. Absent: the bridge's `speech` calls fail. */
    speech?: { service: SpeechIpcService; requestMicrophone: () => Promise<MicrophoneAccess> };
    /** Optional override for local hardware/OS specs (used in tests). */
    readComputerInfo?: () => Promise<import('../shared/bridge').ComputerInfo>;
    /** Optional loopback OAuth broker for MCP servers. */
    mcpOAuth?: McpOAuthBroker;
}

export function registerIpc(
    ipcMain: Pick<IpcMain, 'handle' | 'on'>,
    trustedOrigin: string,
    {
        computerAccess,
        localeChanged,
        setThemeSource,
        getDaemon,
        ready,
        restartToUpdate,
        checkForUpdates,
        getUpdateStatus,
        setReleaseChannel,
        replaceDaemon,
        listOpenApps,
        openPath,
        readClipboardFiles,
        writeClipboardFiles,
        pasteClipboardFiles,
        remote,
        backends,
        remoteDeviceConnections,
        speech,
        readComputerInfo = defaultReadComputerInfo,
        mcpOAuth,
    }: IpcActions
): void {
    ipcMain.handle(IPC_CHANNELS.getLocale, event => {
        assertTrustedSender(event, trustedOrigin);
        return localeSnapshot();
    });
    ipcMain.handle(IPC_CHANNELS.setLocale, (event, choice: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        if (!isLocaleChoice(choice)) throw new Error('Invalid locale choice');
        const snapshot = changeLocale(choice);
        localeChanged?.(snapshot);
        for (const window of BrowserWindow.getAllWindows()) {
            window.webContents.send(IPC_CHANNELS.localeChanged, snapshot);
        }
        return snapshot;
    });
    ipcMain.handle(IPC_CHANNELS.taskAttachment, async (event, input: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        if (!input || typeof input !== 'object') throw new Error('Invalid attachment');
        const { taskId, attachmentId, name, action, daemonId, connectionId, spaceId } = input as Record<
            string,
            unknown
        >;
        if (
            typeof taskId !== 'string' ||
            typeof attachmentId !== 'string' ||
            typeof name !== 'string' ||
            !name ||
            name === '.' ||
            name === '..' ||
            name.includes('\0') ||
            basename(name) !== name ||
            name.includes('\\') ||
            (action !== 'open' && action !== 'download') ||
            (daemonId !== undefined && !isValidDaemonId(daemonId)) ||
            (connectionId !== undefined && typeof connectionId !== 'string') ||
            (spaceId !== undefined && typeof spaceId !== 'string')
        )
            throw new Error('Invalid attachment');
        let bytes: ArrayBuffer;
        if (
            typeof connectionId === 'string' &&
            connectionId &&
            typeof spaceId === 'string' &&
            spaceId &&
            backends?.readBinary
        ) {
            const response = await backends.readBinary({
                connectionId,
                method: 'GET',
                path: `/v1/spaces/${encodeURIComponent(spaceId)}/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attachmentId)}`,
            });
            if (!response.ok) throw new Error(response.message ?? response.error);
            bytes = response.bytes;
        } else {
            const daemon = await getDaemon(daemonId);
            if (!daemon) throw new Error('No daemon is configured');
            const response = await fetch(new URL(ROUTES.taskAttachment(taskId, attachmentId), daemon.url), {
                headers: { authorization: `Bearer ${daemon.token}` },
                redirect: 'error',
            });
            if (!response.ok) throw new Error(await response.text());
            bytes = await response.arrayBuffer();
        }
        if (bytes.byteLength > MAX_ATTACHMENT_BYTES) throw new Error('Attachment is too large');
        if (action === 'download') {
            const chosen = await dialog.showSaveDialog({ defaultPath: name });
            if (!chosen.canceled && chosen.filePath)
                await writeFile(chosen.filePath, new Uint8Array(bytes), { mode: 0o600 });
            return;
        }
        const folder = await mkdtemp(join(tmpdir(), 'clowdy-attachment-'));
        const path = join(folder, name);
        await writeFile(path, new Uint8Array(bytes), { mode: 0o600 });
        const error = await shell.openPath(path);
        if (error) throw new Error(error);
    });

    ipcMain.handle(COMPUTER_ACCESS_CHANNELS.settings, event => {
        assertTrustedSender(event, trustedOrigin);
        if (!computerAccess || process.platform !== 'darwin')
            throw new Error('Computer Use is available on macOS only');
        return computerAccess.settings;
    });
    ipcMain.handle(COMPUTER_ACCESS_CHANNELS.update, (event, input: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        if (!computerAccess || process.platform !== 'darwin')
            throw new Error('Computer Use is available on macOS only');
        if (input && typeof input === 'object' && Object.keys(input).length === 1) {
            const { enabled, revoke } = input as Record<string, unknown>;
            if (typeof enabled === 'boolean') return computerAccess.update({ enabled });
            if (typeof revoke === 'string' && /^[a-z0-9][a-z0-9._-]{0,249}$/.test(revoke))
                return computerAccess.update({ revoke });
        }
        throw new Error('Invalid Computer Use setting');
    });
    ipcMain.handle(IPC_CHANNELS.systemAccessStatus, event => {
        assertTrustedSender(event, trustedOrigin);
        if (process.platform !== 'darwin') throw new Error('System access is available on macOS only');
        const screenStatus = systemPreferences.getMediaAccessStatus('screen');
        const microphoneStatus = systemPreferences.getMediaAccessStatus('microphone');
        const issue = computerIssue();
        return {
            accessibility: systemPreferences.isTrustedAccessibilityClient(false) ? 'allowed' : 'unknown',
            // macOS can report an ungranted screen preflight before the first request.
            screen: screenStatus === 'granted' ? 'allowed' : 'unknown',
            microphone: microphoneStatus === 'granted' ? 'allowed' : microphoneStatus,
            ...(issue && { computerIssue: issue }),
        };
    });
    ipcMain.handle(IPC_CHANNELS.systemAccessOpen, async (event, kind: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        if (process.platform !== 'darwin') throw new Error('System access is available on macOS only');
        const panes: Record<string, string> = {
            accessibility: 'Privacy_Accessibility',
            screen: 'Privacy_ScreenCapture',
            microphone: 'Privacy_Microphone',
            notifications: 'Notifications',
            disk: 'Privacy_AllFiles',
        };
        if (typeof kind !== 'string' || !Object.hasOwn(panes, kind)) throw new Error('Invalid system access');
        const url =
            kind === 'notifications'
                ? 'x-apple.systempreferences:com.apple.Notifications-Settings.extension'
                : `x-apple.systempreferences:com.apple.preference.security?${panes[kind]}`;
        await shell.openExternal(url);
    });
    // Keep only categories we have already reported during this window's current outage.
    const reportedCommunication = new WeakMap<object, { categories: Set<string>; watches: boolean }>();
    ipcMain.on(IPC_CHANNELS.communicationStatus, (event, value: unknown) => {
        if (!isTrustedSender(event, trustedOrigin) || typeof value !== 'object' || value === null) return;
        const { requests, unavailableWatches, resolved } = value as Record<string, unknown>;
        if (
            !Array.isArray(requests) ||
            requests.length > 256 ||
            !Number.isSafeInteger(unavailableWatches) ||
            (unavailableWatches as number) < 0 ||
            (unavailableWatches as number) > 100_000 ||
            (resolved !== undefined && (!Array.isArray(resolved) || resolved.length > 256))
        )
            return;
        const categories = new Map<string, string>();
        for (const item of requests) {
            const parsed = diagnostic(item);
            if (!parsed) continue;
            categories.set(parsed.key, parsed.description);
        }
        const ended: string[] = [];
        for (const item of (resolved ?? []) as unknown[]) {
            const parsed = diagnostic(item);
            const outcome = (item as Record<string, unknown>)?.outcome;
            if (
                !parsed ||
                typeof outcome !== 'string' ||
                !['progress', 'completed', 'failed', 'cancelled'].includes(outcome)
            )
                continue;
            ended.push(`${parsed.description}: ${outcome === 'progress' ? 'progress resumed' : outcome}`);
        }
        const previous = reportedCommunication.get(event.sender) ?? { categories: new Set<string>(), watches: false };
        if (ended.length) console.info(`[clowdy] Daemon communication update: ${ended.join('; ')}`);
        const watches = (unavailableWatches as number) > 0;
        if (watches && !previous.watches)
            console.warn(`[clowdy] File watches unavailable for at least 10 seconds (${unavailableWatches})`);
        if (!watches && previous.watches) console.info('[clowdy] File watch communication recovered');
        if (categories.size === 0 && !watches) {
            if (previous.categories.size > 0 && ended.length === 0)
                console.info('[clowdy] No delayed daemon requests remain');
            reportedCommunication.delete(event.sender);
            return;
        }
        const added = [...categories.entries()].filter(([key]) => !previous.categories.has(key));
        if (added.length > 0) {
            console.warn(
                `[clowdy] Daemon request delayed: ${added.map(([, description]) => description).join('; ')}. Headers can include server execution; server-queue means admitted but waiting to start. Operations may still complete; check results before retrying`
            );
        }
        previous.categories = new Set(categories.keys());
        previous.watches = watches;
        reportedCommunication.set(event.sender, previous);
    });
    ipcMain.on(IPC_CHANNELS.nativeScrollAvailable, event => {
        event.returnValue = isTrustedSender(event, trustedOrigin) && nativeScrollAvailable(event.sender.id);
    });

    ipcMain.on(IPC_CHANNELS.nativeScrollSnapshot, event => {
        event.returnValue = isTrustedSender(event, trustedOrigin) ? nativeScrollSnapshot(event.sender.id) : null;
    });

    // The preload asks while the page loads and cannot wait for a promise, so this one is synchronous for it.
    // The reply may come later: the renderer blocks until `returnValue` is set. Anyone else gets `null`.
    ipcMain.on(IPC_CHANNELS.getDaemon, event => {
        if (!isTrustedSender(event, trustedOrigin)) {
            event.returnValue = null;

            return;
        }

        void getDaemon()
            .catch(() => undefined)
            .then(daemon => {
                event.returnValue = daemon ?? null;
            });
    });

    ipcMain.handle(IPC_CHANNELS.resolveDaemon, async (event, daemonId: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        if (daemonId !== undefined && !isValidDaemonId(daemonId)) throw new Error('Invalid daemon identifier');
        const resolved = await getDaemon(daemonId);
        return resolved
            ? { daemonId: resolved.daemonId ?? 'local', url: resolved.url, token: resolved.token }
            : undefined;
    });

    ipcMain.handle(IPC_CHANNELS.titlePointer, event => {
        assertTrustedSender(event, trustedOrigin);
        const window = BrowserWindow.fromWebContents(event.sender);
        if (!window || !window.isFocused() || !window.isVisible()) return null;
        const point = screen.getCursorScreenPoint();
        const bounds = window.getContentBounds();
        const x = point.x - bounds.x;
        const y = point.y - bounds.y;
        return x >= 0 && x < bounds.width && y >= 0 && y < 44 ? { x, y } : null;
    });

    ipcMain.handle(IPC_CHANNELS.setThemeSource, (event, theme: unknown) => {
        assertTrustedSender(event, trustedOrigin);

        if (typeof theme !== 'string' || !THEMES.includes(theme as Theme)) {
            throw new Error('Unknown theme');
        }

        setThemeSource(theme as Theme);
    });

    ipcMain.handle(IPC_CHANNELS.showNotification, (event, input: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        const details = parseNotification(input);
        const { title, body, projectId, chatId, daemonId } = details;
        if (!Notification.isSupported()) throw new Error('Notifications unavailable');

        const notification = new Notification({ title, body, silent: true });
        activeNotifications.add(notification);
        const forget = () => activeNotifications.delete(notification);
        notification.once('close', forget);
        let failureReported = false;
        notification.once('failed', () => {
            forget();
            if (!event.sender.isDestroyed() && isTrustedUrl(event.sender.getURL(), trustedOrigin)) {
                event.sender.send(IPC_CHANNELS.notificationFailed, details);
                failureReported = true;
            }
        });
        notification.once('click', () => {
            forget();
            if (event.sender.isDestroyed() || !isTrustedUrl(event.sender.getURL(), trustedOrigin)) return;
            const window = BrowserWindow.fromWebContents(event.sender);
            if (!window || window.isDestroyed()) return;
            if (window.isMinimized()) window.restore();
            window.show();
            window.focus();
            if (projectId !== TEST_NOTIFICATION_ID || chatId !== TEST_NOTIFICATION_ID) {
                event.sender.send(IPC_CHANNELS.notificationClicked, {
                    projectId,
                    chatId,
                    ...(daemonId !== undefined && { daemonId }),
                });
            }
        });
        try {
            notification.show();
        } catch (error) {
            forget();
            if (!failureReported) throw error;
        }
    });

    ipcMain.handle(IPC_CHANNELS.ready, async event => {
        assertTrustedSender(event, trustedOrigin);
        return ready();
    });

    ipcMain.handle(IPC_CHANNELS.restartToUpdate, event => {
        assertTrustedSender(event, trustedOrigin);
        restartToUpdate();
    });

    ipcMain.handle(IPC_CHANNELS.checkForUpdates, event => {
        assertTrustedSender(event, trustedOrigin);
        return checkForUpdates?.();
    });

    ipcMain.handle(IPC_CHANNELS.setReleaseChannel, (event, channel: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        if (channel !== 'stable' && channel !== 'dev') throw new Error('Invalid release channel');
        return setReleaseChannel?.(channel);
    });

    ipcMain.handle(IPC_CHANNELS.getUpdateStatus, event => {
        assertTrustedSender(event, trustedOrigin);

        return getUpdateStatus();
    });

    ipcMain.handle(IPC_CHANNELS.replaceDaemon, async event => {
        assertTrustedSender(event, trustedOrigin);
        await replaceDaemon();
    });

    ipcMain.handle(IPC_CHANNELS.chooseDirectories, async (event): Promise<string[]> => {
        assertTrustedSender(event, trustedOrigin);

        // The dialog belongs to the window that asked, so it opens as a sheet over it.
        const window = BrowserWindow.fromWebContents(event.sender);
        const options = {
            properties: ['openDirectory' as const, 'createDirectory' as const, 'multiSelections' as const],
        };
        const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);

        return result.canceled ? [] : result.filePaths;
    });

    ipcMain.handle(IPC_CHANNELS.saveMarkdown, async (event, filename: unknown, content: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        if (
            typeof filename !== 'string' ||
            basename(filename) !== filename ||
            !filename.endsWith('.md') ||
            typeof content !== 'string'
        )
            throw new Error('Invalid Markdown file');
        const window = BrowserWindow.fromWebContents(event.sender);
        const options = { defaultPath: filename, filters: [{ name: 'Markdown', extensions: ['md'] }] };
        const result = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
        if (result.canceled || !result.filePath) return false;
        await writeFile(result.filePath, content, 'utf8');
        return true;
    });

    ipcMain.handle(IPC_CHANNELS.openApps, event => {
        assertTrustedSender(event, trustedOrigin);

        return listOpenApps();
    });

    ipcMain.handle(IPC_CHANNELS.openPath, (event, path: unknown, app: unknown) => {
        assertTrustedSender(event, trustedOrigin);

        return openPath(path, app);
    });

    const folderRemovalDialogs = registerSpaceFolderRemovalDialogs(ipcMain, trustedOrigin);
    const confirmRemoval = async <T>(
        event: IpcMainInvokeEvent,
        prepare: (daemon: NonNullable<DesktopBridge['daemon']>) => Promise<PreparedRemoval<T>>
    ) => {
        assertTrustedSender(event, trustedOrigin);
        const window = BrowserWindow.fromWebContents(event.sender);
        if (!window?.isFocused()) throw new Error(m.desktop_settings_trash_verify_failed());
        const daemon = await getDaemon();
        if (!daemon) throw new Error(m.desktop_settings_trash_verify_failed());
        const prepared = await prepare(daemon);
        if (window.isDestroyed() || !window.isFocused()) return { canceled: true };
        return folderRemovalDialogs.open(window, prepared);
    };
    const moveToTrash = (path: string) => shell.trashItem(path);
    ipcMain.handle(IPC_CHANNELS.confirmSpaceFolderRemoval, (event, edit: unknown) =>
        confirmRemoval(event, async daemon =>
            folderRemovalDialog(
                await prepareSpaceFolderRemoval(
                    { ...(edit as object), type: 'edit' },
                    daemon,
                    moveToTrash,
                    app.getPath('userData')
                )
            )
        )
    );
    ipcMain.handle(IPC_CHANNELS.confirmSpaceDeletion, (event, space: unknown) =>
        confirmRemoval(event, daemon =>
            prepareSpaceDeletion(space, daemon, moveToTrash, app.getPath('userData'), backends)
        )
    );

    ipcMain.handle(IPC_CHANNELS.clipboardFiles, event => {
        assertTrustedSender(event, trustedOrigin);

        return readClipboardFiles();
    });

    ipcMain.handle(IPC_CHANNELS.copyFiles, (event, paths: unknown) => {
        assertTrustedSender(event, trustedOrigin);

        return writeClipboardFiles(paths);
    });

    ipcMain.handle(IPC_CHANNELS.pasteFiles, (event, folder: unknown, items: unknown) => {
        assertTrustedSender(event, trustedOrigin);

        return pasteClipboardFiles(folder, items);
    });

    ipcMain.handle(IPC_CHANNELS.computerInfo, event => {
        assertTrustedSender(event, trustedOrigin);

        return readComputerInfo();
    });

    if (mcpOAuth) {
        ipcMain.handle(IPC_CHANNELS.mcpOAuthBegin, event => {
            assertTrustedSender(event, trustedOrigin);
            return mcpOAuth.begin();
        });

        ipcMain.handle(IPC_CHANNELS.mcpOAuthComplete, (event, input: unknown) => {
            assertTrustedSender(event, trustedOrigin);
            if (
                typeof input !== 'object' ||
                input === null ||
                typeof (input as { sessionId?: unknown }).sessionId !== 'string' ||
                typeof (input as { authorizeUrl?: unknown }).authorizeUrl !== 'string' ||
                typeof (input as { state?: unknown }).state !== 'string'
            ) {
                throw new Error('Invalid MCP OAuth completion input');
            }
            const { sessionId, authorizeUrl, state } = input as {
                sessionId: string;
                authorizeUrl: string;
                state: string;
            };
            return mcpOAuth.complete({ sessionId, authorizeUrl, state });
        });

        ipcMain.handle(IPC_CHANNELS.mcpOAuthCancel, (event, sessionId: unknown) => {
            assertTrustedSender(event, trustedOrigin);
            if (typeof sessionId !== 'string') return;
            return mcpOAuth.cancel(sessionId);
        });
    }

    if (remote) registerRemoteIpc(ipcMain, trustedOrigin, remote);

    if (backends) registerBackendsIpc(ipcMain, event => assertTrustedSender(event, trustedOrigin), backends);

    if (remoteDeviceConnections) {
        ipcMain.handle(BACKEND_CHANNELS.remoteDevicesPaused, event => {
            assertTrustedSender(event, trustedOrigin);
            return remoteDeviceConnections.paused();
        });
        ipcMain.handle(BACKEND_CHANNELS.setRemoteDevicesPaused, (event, paused: unknown) => {
            assertTrustedSender(event, trustedOrigin);
            if (typeof paused !== 'boolean') throw new Error('Invalid remote device setting');
            remoteDeviceConnections.setPaused(paused);
        });
    }

    if (speech)
        registerSpeechIpc(
            ipcMain,
            event => assertTrustedSender(event, trustedOrigin),
            speech.service,
            speech.requestMicrophone
        );

    ipcMain.handle(IPC_CHANNELS.findInPage, (event, text: unknown, options: unknown) => {
        assertTrustedSender(event, trustedOrigin);

        return findInPage(event.sender, text, options);
    });

    ipcMain.handle(IPC_CHANNELS.stopFind, event => {
        assertTrustedSender(event, trustedOrigin);
        event.sender.stopFindInPage('clearSelection');
    });
}

/**
 * The remote environments: what the Environments page asks. Each call is from the app's own page only, and its payload is
 * checked by the action (`remote/validate.ts`): an environment is made of the fields the contract names, and `connect`
 * and `trust` name a saved environment by its id, never an address.
 */
function registerRemoteIpc(ipcMain: Pick<IpcMain, 'handle'>, trustedOrigin: string, remote: RemoteActions): void {
    ipcMain.handle(REMOTE_CHANNELS.state, event => {
        assertTrustedSender(event, trustedOrigin);

        return remote.state();
    });

    ipcMain.handle(REMOTE_CHANNELS.save, (event, input: unknown) => {
        assertTrustedSender(event, trustedOrigin);

        return remote.save(input);
    });

    ipcMain.handle(REMOTE_CHANNELS.remove, (event, id: unknown) => {
        assertTrustedSender(event, trustedOrigin);

        return remote.remove(id);
    });

    ipcMain.handle(REMOTE_CHANNELS.connect, (event, id: unknown) => {
        assertTrustedSender(event, trustedOrigin);

        return remote.connect(id);
    });

    ipcMain.handle(REMOTE_CHANNELS.disconnect, (event, id: unknown) => {
        assertTrustedSender(event, trustedOrigin);

        return remote.disconnect(id);
    });

    ipcMain.handle(REMOTE_CHANNELS.trust, (event, id: unknown, fingerprint: unknown) => {
        assertTrustedSender(event, trustedOrigin);

        return remote.trust(id, fingerprint);
    });

    ipcMain.handle(REMOTE_CHANNELS.checkInstall, (event, id: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        return remote.checkInstall(id);
    });

    ipcMain.handle(REMOTE_CHANNELS.checkServerUpdate, (event, id: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        return remote.checkServerUpdate(id);
    });
    ipcMain.handle(REMOTE_CHANNELS.applyServerUpdate, (event, id: unknown, version: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        return remote.applyServerUpdate(id, version);
    });

    ipcMain.handle(REMOTE_CHANNELS.checkUpdate, (event, id: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        return remote.checkUpdate(id);
    });

    ipcMain.handle(REMOTE_CHANNELS.serverAutoUpdate, (event, id: unknown, enabled: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        return remote.serverAutoUpdate(id, enabled);
    });

    ipcMain.handle(REMOTE_CHANNELS.update, (event, id: unknown, operationId: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        return remote.update(id, operationId);
    });

    ipcMain.handle(REMOTE_CHANNELS.install, (event, id: unknown, operationId: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        return remote.install(id, operationId);
    });

    ipcMain.handle(REMOTE_CHANNELS.uninstall, (event, id: unknown, purge: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        return remote.uninstall(id, purge);
    });
}

/** How long a search may run before the page gives up on a result that never arrives. */
const FIND_TIMEOUT_MS = 5000;

interface FoundInPage {
    requestId: number;
    matches: number;
    activeMatchOrdinal: number;
    selectionArea?: Partial<FindRect>;
    finalUpdate: boolean;
}

/** The slice of `WebContents` the search uses. */
interface FindTarget {
    findInPage: (text: string, options: FindOptions) => number;
    stopFindInPage: (action: 'clearSelection' | 'keepSelection' | 'activateSelection') => void;
    on: (event: 'found-in-page', listener: (event: unknown, result: FoundInPage) => void) => void;
    removeListener: (event: 'found-in-page', listener: (event: unknown, result: FoundInPage) => void) => void;
}

function selectionArea(value: Partial<FindRect> | undefined): FindRect | undefined {
    if (!value) return undefined;

    const { x, y, width, height } = value;

    if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number')
        return undefined;

    if (![x, y, width, height].every(Number.isFinite)) return undefined;

    return { x, y, width, height };
}

function findOptions(value: unknown): FindOptions {
    if (typeof value !== 'object' || value === null) throw new Error('Bad find options');

    const { forward, findNext } = value as { forward?: unknown; findNext?: unknown };

    if (typeof forward !== 'boolean' || typeof findNext !== 'boolean') throw new Error('Bad find options');

    return { forward, findNext };
}

/**
 * Chromium's own search of the text drawn in the window. The count arrives on `found-in-page` once the pass is done.
 * An empty query is refused: `findInPage` cannot take one, and clearing is `stopFindInPage`.
 */
function findInPage(contents: FindTarget, text: unknown, options: unknown): Promise<FindResult> {
    if (typeof text !== 'string' || text.length === 0) throw new Error('Empty find');

    const parsed = findOptions(options);
    const requestId = contents.findInPage(text, parsed);

    return new Promise(resolve => {
        let settled = false;
        const finish = (result: FindResult) => {
            if (settled) return;

            settled = true;
            clearTimeout(timer);
            contents.removeListener('found-in-page', onFound);
            resolve(result);
        };
        const onFound = (_event: unknown, result: FoundInPage) => {
            if (result.requestId !== requestId || !result.finalUpdate) return;

            const area = selectionArea(result.selectionArea);

            finish({
                matches: Number.isInteger(result.matches) ? result.matches : 0,
                activeMatchOrdinal: Number.isInteger(result.activeMatchOrdinal) ? result.activeMatchOrdinal : 0,
                ...(area ? { selectionArea: area } : {}),
            });
        };
        const timer = setTimeout(() => finish({ matches: 0, activeMatchOrdinal: 0 }), FIND_TIMEOUT_MS);

        contents.on('found-in-page', onFound);
    });
}
