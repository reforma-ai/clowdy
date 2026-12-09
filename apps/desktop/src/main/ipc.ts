import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { THEMES, type Theme } from '@clowdy/constants';
import { MAX_ATTACHMENT_BYTES, ROUTES } from '@clowdy/protocol';
import { BrowserWindow, dialog, Notification, screen, shell, systemPreferences } from 'electron';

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
import { REMOTE_CHANNELS } from '../shared/remote';
import { registerBackendsIpc } from './backends/ipc';
import { computerIssue } from './computer/diagnostics';
import { LegacyReads, LegacyWatches } from './legacyWatch';
import { nativeScrollAvailable, nativeScrollSnapshot } from './nativeScroll';
import { isTrustedUrl } from './security';
import { registerSpeechIpc, type SpeechIpcService } from './speech/ipc';

import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import type { BackendsBridge } from '../shared/backends';
import type { MicrophoneAccess } from '../shared/speech';
import type { RemoteActions } from './remote';

type Sender = Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>;

/** Keep notifications alive until the system dismisses them or the user selects them. */
const activeNotifications = new Set<Notification>();

function parseNotification(value: unknown): DesktopNotification {
    if (typeof value !== 'object' || value === null) throw new Error('Invalid notification');
    const { title, body, projectId, chatId, kind } = value as Record<string, unknown>;
    if (
        (kind !== undefined && kind !== 'completion' && kind !== 'attention' && kind !== 'failure') ||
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

    return { title, body, projectId, chatId, ...(kind === undefined ? {} : { kind }) };
}

function isTrustedSender({ sender, senderFrame }: Sender, trustedOrigin: string): boolean {
    return senderFrame !== null && senderFrame === sender.mainFrame && isTrustedUrl(senderFrame.url, trustedOrigin);
}

/** Every call is checked against the frame it came from: only the app's own top-level page may use the bridge. */
function assertTrustedSender(event: Sender, trustedOrigin: string): void {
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
        !['headers', 'body', 'bridge'].includes(phase) ||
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
    setThemeSource: (theme: Theme) => void;
    /** Where the daemon is, or `undefined` when none answers. */
    getDaemon: () => Promise<DesktopBridge['daemon']>;
    localDirectStatus?: NonNullable<DesktopBridge['localDirectStatus']>;
    localDirectInterfaces?: NonNullable<DesktopBridge['localDirectInterfaces']>;
    enableLocalDirectAccess?: NonNullable<DesktopBridge['enableLocalDirectAccess']>;
    rotateLocalDirectKey?: NonNullable<DesktopBridge['rotateLocalDirectKey']>;
    localDirectAddress?: NonNullable<DesktopBridge['localDirectAddress']>;
    revokeLocalDirectAccess?: NonNullable<DesktopBridge['revokeLocalDirectAccess']>;
    /** The page rendered: an OTA bundle on its first launch stays. */
    ready: () => Promise<void>;
    /** Restarts into the OTA bundle installed during this run; without one, nothing happens. */
    restartToUpdate: () => void;
    /** What is known about updates now. */
    getUpdateStatus: () => UpdateStatus;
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
    /** Dictation on this computer; each call checks what the page sent. Absent: the bridge's `speech` calls fail. */
    speech?: { service: SpeechIpcService; requestMicrophone: () => Promise<MicrophoneAccess> };
}

export function registerIpc(
    ipcMain: Pick<IpcMain, 'handle' | 'on'>,
    trustedOrigin: string,
    {
        setThemeSource,
        getDaemon,
        localDirectStatus,
        localDirectInterfaces,
        enableLocalDirectAccess,
        rotateLocalDirectKey,
        localDirectAddress,
        revokeLocalDirectAccess,
        ready,
        restartToUpdate,
        getUpdateStatus,
        replaceDaemon,
        listOpenApps,
        openPath,
        readClipboardFiles,
        writeClipboardFiles,
        pasteClipboardFiles,
        remote,
        backends,
        speech,
    }: IpcActions
): void {
    ipcMain.handle(IPC_CHANNELS.taskAttachment, async (event, input: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        if (!input || typeof input !== 'object') throw new Error('Invalid attachment');
        const { taskId, attachmentId, name, action } = input as Record<string, unknown>;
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
            (action !== 'open' && action !== 'download')
        )
            throw new Error('Invalid attachment');
        const daemon = await getDaemon();
        if (!daemon) throw new Error('No daemon is configured');
        const response = await fetch(new URL(ROUTES.taskAttachment(taskId, attachmentId), daemon.url), {
            headers: { authorization: `Bearer ${daemon.token}` },
            redirect: 'error',
        });
        if (!response.ok) throw new Error(await response.text());
        const bytes = await response.arrayBuffer();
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

    ipcMain.handle(IPC_CHANNELS.localDirectStatus, event => {
        assertTrustedSender(event, trustedOrigin);
        if (!localDirectStatus) throw new Error('Incoming access settings are unavailable');
        return localDirectStatus();
    });
    ipcMain.handle(IPC_CHANNELS.localDirectInterfaces, event => {
        assertTrustedSender(event, trustedOrigin);
        return localDirectInterfaces?.() ?? [];
    });
    ipcMain.handle(IPC_CHANNELS.enableLocalDirectAccess, (event, input: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        if (!enableLocalDirectAccess) throw new Error('Incoming access settings are unavailable');
        if (
            !input ||
            typeof input !== 'object' ||
            !('host' in input) ||
            !('port' in input) ||
            typeof input.host !== 'string' ||
            typeof input.port !== 'number'
        )
            throw new Error('Invalid address or port');
        return enableLocalDirectAccess({ host: input.host, port: input.port });
    });
    ipcMain.handle(IPC_CHANNELS.rotateLocalDirectKey, event => {
        assertTrustedSender(event, trustedOrigin);
        if (!rotateLocalDirectKey) throw new Error('Incoming access settings are unavailable');
        return rotateLocalDirectKey();
    });
    ipcMain.handle(IPC_CHANNELS.localDirectAddress, event => {
        assertTrustedSender(event, trustedOrigin);
        return localDirectAddress?.();
    });
    ipcMain.handle(IPC_CHANNELS.revokeLocalDirectAccess, event => {
        assertTrustedSender(event, trustedOrigin);
        if (!revokeLocalDirectAccess) throw new Error('Remote access settings are unavailable');
        return revokeLocalDirectAccess();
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
    const legacyWatches = new LegacyWatches(getDaemon);
    const legacyReads = new LegacyReads(getDaemon);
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
                `[clowdy] Daemon communication delayed: ${added.map(([, description]) => description).join('; ')}. Operations may still complete; check results before retrying`
            );
        }
        previous.categories = new Set(categories.keys());
        previous.watches = watches;
        reportedCommunication.set(event.sender, previous);
    });
    ipcMain.handle(IPC_CHANNELS.legacyWatchRequest, (event, input: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        return legacyReads.request(event.sender, input, id => {
            if (!event.sender.isDestroyed()) event.sender.send(IPC_CHANNELS.legacyWatchProgress, id);
        });
    });
    ipcMain.handle(IPC_CHANNELS.legacyWatchOpen, (event, input: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        return legacyWatches.open(event.sender, input);
    });
    ipcMain.handle(IPC_CHANNELS.legacyWatchRead, (event, id: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        return legacyWatches.read(event.sender, id);
    });
    ipcMain.handle(IPC_CHANNELS.legacyWatchClose, (event, id: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        legacyWatches.close(event.sender, id);
        legacyReads.close(event.sender, id);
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
        const { title, body, projectId, chatId } = details;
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
                event.sender.send(IPC_CHANNELS.notificationClicked, { projectId, chatId });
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
        await ready();
    });

    ipcMain.handle(IPC_CHANNELS.restartToUpdate, event => {
        assertTrustedSender(event, trustedOrigin);
        restartToUpdate();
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

    if (remote) registerRemoteIpc(ipcMain, trustedOrigin, remote);

    if (backends) registerBackendsIpc(ipcMain, event => assertTrustedSender(event, trustedOrigin), backends);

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

    ipcMain.handle(REMOTE_CHANNELS.disconnect, event => {
        assertTrustedSender(event, trustedOrigin);

        return remote.disconnect();
    });

    ipcMain.handle(REMOTE_CHANNELS.trust, (event, id: unknown, fingerprint: unknown) => {
        assertTrustedSender(event, trustedOrigin);

        return remote.trust(id, fingerprint);
    });

    ipcMain.handle(REMOTE_CHANNELS.checkInstall, (event, id: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        return remote.checkInstall(id);
    });

    ipcMain.handle(REMOTE_CHANNELS.checkUpdate, (event, id: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        return remote.checkUpdate(id);
    });

    ipcMain.handle(REMOTE_CHANNELS.update, (event, id: unknown, operationId: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        return remote.update(id, operationId);
    });

    ipcMain.handle(REMOTE_CHANNELS.install, (event, id: unknown, operationId: unknown) => {
        assertTrustedSender(event, trustedOrigin);
        return remote.install(id, operationId);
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
