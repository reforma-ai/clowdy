import type { Theme } from '@clowdy/constants';
import type { AnnotationSurfaceBridge } from './annotationSurface';
import type { BackendsBridge } from './backends';
import type {
    BrowserCommand,
    BrowserImportProfile,
    BrowserImportResult,
    BrowserState,
    DeviceBrowserBridge,
} from './browser';
import type { BrowserAnnotationCommand, BrowserAnnotationEvent, BrowserAnnotationResult } from './browserAnnotation';
import type { DownloadNotice, DownloadPreferences } from './browserDownloads';
import type { BrowsingDataChoice } from './browsingData';
import type { LinkDestinations } from './linkDestinations';
import type { LocaleChoice, LocaleSnapshot } from './locale';
import type { RemoteBridge } from './remote';
import type { SpaceDeletion, SpaceDeletionResult, SpaceFolderEdit, SpaceFolderRemovalResult } from './spaceFolders';
import type { SpeechBridge } from './speech';

/** Passed to the preload when the window draws a system material behind transparent pixels. */
export const WINDOW_MATERIAL_ARGUMENT = '--clowdy-window-material';

export const IPC_CHANNELS = {
    nativeActivity: 'desktop:native-activity',
    nativeActivityOpen: 'desktop:native-activity-open',
    nativeActivityOpenSettings: 'desktop:native-activity-open-settings',
    nativeActivityCapabilities: 'desktop:native-activity-capabilities',
    nativeActivityCapabilitiesChanged: 'desktop:native-activity-capabilities-changed',
    nativeActivityNotify: 'desktop:native-activity-notify',
    activityPopoverSize: 'desktop:activity-popover-size',
    activityPopoverHide: 'desktop:activity-popover-hide',
    activityPopoverOpenApp: 'desktop:activity-popover-open-app',
    taskAttachment: 'desktop:task-attachment',
    communicationStatus: 'desktop:communication-status',
    systemAccessStatus: 'desktop:system-access-status',
    systemAccessOpen: 'desktop:system-access-open',
    askOverlayBounds: 'desktop:ask-overlay-bounds',
    askOverlayCursor: 'desktop:ask-overlay-cursor',
    surfaceOverlayBounds: 'desktop:surface-overlay-bounds',
    browserCommand: 'desktop:browser-command',
    browserState: 'desktop:browser-state',
    browserFocusAddress: 'desktop:browser-focus-address',
    browserNewTab: 'desktop:browser-new-tab',
    browserPageShortcut: 'desktop:browser-page-shortcut',
    browserPagePointer: 'desktop:browser-page-pointer',
    browserOpenLink: 'desktop:browser-open-link',
    browserControlRequested: 'desktop:browser-control-requested',
    browserActiveChat: 'desktop:browser-active-chat',
    browserPanelContext: 'desktop:browser-panel-context',
    browserFreeze: 'desktop:browser-freeze',
    browserAnnotation: 'desktop:browser-annotation',
    browserAnnotationResult: 'desktop:browser-annotation-result',
    browserLinkPreference: 'desktop:browser-link-preference',
    browserDownloads: 'desktop:browser-downloads',
    browserDownloaded: 'desktop:browser-downloaded',
    browserShowDownload: 'desktop:browser-show-download',
    browserClearData: 'desktop:browser-clear-data',
    browserImportSources: 'desktop:browser-import-sources',
    browserImport: 'desktop:browser-import',
    deviceBrowserOpen: 'desktop:device-browser-open',
    deviceBrowserCommand: 'desktop:device-browser-command',
    deviceBrowserAnnotation: 'desktop:device-browser-annotation',
    deviceBrowserAnnotationResult: 'desktop:device-browser-annotation-result',
    deviceBrowserFreeze: 'desktop:device-browser-freeze',
    deviceBrowserState: 'desktop:device-browser-state',
    deviceBrowserRouteChanged: 'desktop:device-browser-route-changed',
    titlePointer: 'desktop:title-pointer',
    getLocale: 'desktop:get-locale',
    setLocale: 'desktop:set-locale',
    localeChanged: 'desktop:locale-changed',
    setThemeSource: 'desktop:set-theme-source',
    showNotification: 'desktop:show-notification',
    notificationClicked: 'desktop:notification-clicked',
    notificationFailed: 'desktop:notification-failed',
    nativeScrollAvailable: 'desktop:native-scroll-available',
    nativeScroll: 'desktop:native-scroll',
    nativeScrollSnapshot: 'desktop:native-scroll-snapshot',
    chooseDirectories: 'desktop:choose-directories',
    saveMarkdown: 'desktop:save-markdown',
    /** Synchronous (`sendSync`): the preload needs the answer before the page's scripts run. */
    getDaemon: 'desktop:get-daemon',
    /** Renderer to main: look up a currently known daemon endpoint by id without exposing backend credentials. */
    resolveDaemon: 'desktop:resolve-daemon',
    /** Main to renderer: a daemon's loopback address or token changed (local restart or tunnel reconnect). */
    daemonChanged: 'desktop:daemon-changed',
    /** Main to renderer: the computer resumed from sleep. */
    resume: 'desktop:resume',
    ready: 'desktop:ready',
    restartToUpdate: 'desktop:restart-to-update',
    checkForUpdates: 'desktop:check-for-updates',
    /** Renderer to main: what is known about updates right now. */
    getUpdateStatus: 'desktop:get-update-status',
    setReleaseChannel: 'desktop:set-release-channel',
    /** Main to renderer: that status changed. */
    updateStatus: 'desktop:update-status',
    /** Renderer to main: replace an old daemon now, though agent runs are in progress. */
    replaceDaemon: 'desktop:replace-daemon',
    /** Renderer to main: search the text Chromium has drawn in this window. */
    findInPage: 'desktop:find-in-page',
    /** Renderer to main: drop the highlights of that search. */
    stopFind: 'desktop:stop-find',
    /** Main to renderer: the Edit menu's Find, Find Next or Find Previous. */
    findCommand: 'desktop:find-command',
    /** Renderer to main: which editors and file managers this computer has. */
    openApps: 'desktop:open-apps',
    /** Renderer to main: open a folder or a file in one of them. */
    openPath: 'desktop:open-path',
    confirmSpaceFolderRemoval: 'desktop:confirm-space-folder-removal',
    confirmSpaceDeletion: 'desktop:confirm-space-deletion',
    /** Renderer to main: the files and folders on the system clipboard. */
    clipboardFiles: 'desktop:clipboard-files',
    /** Renderer to main: put files and folders on the system clipboard. */
    copyFiles: 'desktop:copy-files',
    /** Renderer to main: copy files and folders of the system clipboard into a folder. */
    pasteFiles: 'desktop:paste-files',
    /** Renderer to main: local computer hardware and OS specs. */
    computerInfo: 'desktop:computer-info',
    mcpOAuthBegin: 'desktop:mcp-oauth-begin',
    mcpOAuthComplete: 'desktop:mcp-oauth-complete',
    mcpOAuthCancel: 'desktop:mcp-oauth-cancel',
} as const;

/** Active routed-device Browser panel presentation selector for one window (never grants authority). */
export interface BrowserPanelContext {
    daemonId: string;
    projectId: string;
    place: { folderId: string; workspaceId?: string };
    chatId?: string;
}

/** Local hardware and OS specs shown in Settings > Connections. */
export interface ComputerInfo {
    model?: string;
    chip?: string;
    memory?: string;
    osVersion?: string;
    distro?: string;
}

/** What the app knows about its updates: the versions running, and what waits to be applied. Settings > About shows it. */
export type ReleaseChannel = 'stable' | 'dev';

export interface UpdateStatus {
    channel?: ReleaseChannel;
    /** The shell's version. */
    shell: string;
    /** The running bundle's number; 0 when the app runs without one. */
    bundle: number;
    /** The source revision of a development shell, or null if it was built without a Git checkout. */
    devRevision?: string | null;
    /** A shell release or OTA feed can be checked from this build. */
    canCheck?: boolean;
    /** An OTA bundle installed during this run, which starts at the next launch. */
    ready: number | null;
    /** The daemon is from an older bundle and waits for its agent runs to end before it is replaced. */
    daemonWaiting: boolean;
}

/** The status from what the main process sent, or `undefined` when it is not one. */
export function parseUpdateStatus(value: unknown): UpdateStatus | undefined {
    if (typeof value !== 'object' || value === null) return undefined;

    const { shell, bundle, ready, daemonWaiting, devRevision, canCheck, channel } = value as Record<string, unknown>;

    if (typeof shell !== 'string' || !Number.isSafeInteger(bundle) || typeof daemonWaiting !== 'boolean') {
        return undefined;
    }

    if (ready !== null && !Number.isSafeInteger(ready)) return undefined;

    return {
        shell,
        ...(channel === 'stable' || channel === 'dev' ? { channel } : {}),
        bundle: bundle as number,
        ready: ready as number | null,
        daemonWaiting,
        ...(typeof devRevision === 'string' || devRevision === null ? { devRevision } : {}),
        ...(typeof canCheck === 'boolean' ? { canCheck } : {}),
    };
}

/** A program that can open a folder or a file: an editor or a file manager, found on this computer. `id` is the catalog's, `name` is what the person reads, and `icon` is its own icon as a `data:` image, none when it could not be read. */
export interface OpenApp {
    id: string;
    name: string;
    icon?: string;
}

/** What this computer has, in the order the choices go in: the first program of a kind is the one that opens a folder until another is picked, and the system's file manager is the first of its list. */
export interface OpenApps {
    editors: OpenApp[];
    terminals: OpenApp[];
    fileManagers: OpenApp[];
}

/** Which program opens a folder or a file. */
export interface OpenPathApp {
    kind: 'editor' | 'terminal' | 'fileManager';
    id: string;
}

/** A file or a folder on the system clipboard: copied in the app, or in Finder or Explorer. */
export interface ClipboardFile {
    /** Where it is, absolute, as the system writes a path. */
    path: string;
    /** The last part of the path. */
    name: string;
    kind: 'file' | 'directory';
}

/** One entry of a paste: which of the files on the clipboard (by its path), and the name its copy gets in the folder. */
export interface PasteItem {
    path: string;
    name: string;
}

/** What the Edit menu asked the page to do. */
export type FindCommand = 'open' | 'next' | 'previous';

/** Viewport pixels of the active match, the same space as `getBoundingClientRect`. */
export interface FindRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** How many matches Chromium found, and which one is current. `activeMatchOrdinal` counts from 1. */
export interface FindResult {
    matches: number;
    activeMatchOrdinal: number;
    /** Where the active match is drawn, when Chromium reported it. */
    selectionArea?: FindRect;
}

/** `findNext` starts a session (a new query). A follow-up moves through it, `forward` saying which way. */
export interface FindOptions {
    forward: boolean;
    findNext: boolean;
}

/** AppKit phase bit flags: began 1, stationary 2, changed 4, ended 8, cancelled 16, mayBegin 32. Zero means no phase. */
export interface NativeScrollEvent {
    kind: 'scroll';
    /** Increasing within one window, including cancellation records. */
    sequence: number;
    phase: number;
    momentumPhase: number;
    /** AppKit scrolling deltas with the sign reversed to match DOM wheel direction. Precise deltas are in points. */
    deltaX: number;
    deltaY: number;
    /** Position in the native window view, in points from its top left. */
    x: number;
    y: number;
    /** Milliseconds since system startup, not DOM event.timeStamp. */
    timestamp: number;
    /** AppKit inversion of device movement, absent on older shells. */
    directionInverted?: boolean;
    /** False for coarse wheels, whose deltas are not pixel units. This is not a device identifier. */
    precise: boolean;
}

/** Focus loss interrupts any outstanding gesture. */
export type NativeScrollRecord = NativeScrollEvent | { kind: 'cancel'; sequence: number };

export interface NativeScrollSnapshot {
    sequence: number;
    gesture: number;
    active: boolean;
    origin: { x: number; y: number } | null;
    last: NativeScrollRecord | null;
}

/** A test notification has no chat to open. */
export const TEST_NOTIFICATION_ID = '__clowdy_notification_test__';

/** A notification and the chat to open when it is selected. */
export interface DesktopNotification {
    kind?: 'completion' | 'attention' | 'failure';
    title: string;
    body: string;
    projectId: string;
    chatId: string;
    daemonId?: string;
}

export interface NotificationTarget {
    projectId: string;
    chatId: string;
    daemonId?: string;
}

/** Allowlisted operation details only; never include URLs, names or request contents. */
export interface CommunicationDiagnostic {
    kind: 'message' | 'attachment' | 'git' | 'files' | 'other';
    method: string;
    operation?:
        | 'command'
        | 'upload'
        | 'download'
        | 'git-status'
        | 'git-operation'
        | 'file-read'
        | 'file-write'
        | 'other';
    phase?: 'headers' | 'body' | 'bridge' | 'admission' | 'server-queue' | 'client-queue';
    elapsedMs?: number;
    background?: boolean;
}

/**
 * What the preload exposes as `window.desktop`. Keep it minimal: the renderer is untrusted and
 * business logic lives behind the daemon's contract, not behind Electron IPC.
 */
export type SystemAccessKind = 'accessibility' | 'screen' | 'microphone' | 'notifications' | 'disk';
export interface SystemAccessStatus {
    accessibility: 'allowed' | 'unknown';
    screen: 'allowed' | 'unknown';
    microphone?: 'allowed' | 'denied' | 'restricted' | 'not-determined' | 'unknown';
    computerIssue?: 'accessibility' | 'screen' | 'window' | 'helper' | 'other';
}

export interface DesktopBridge {
    nativeActivity?: {
        update: (snapshot: import('./nativeActivity').NativeActivitySnapshot) => Promise<void>;
        notify?: (notification: import('./nativeActivity').NativeActivityNotification) => Promise<boolean>;
        onOpen: (listener: (target: import('./nativeActivity').NativeActivityTarget) => void) => () => void;
        onOpenSettings?: (listener: () => void) => () => void;
        capabilities?: () => Promise<import('./nativeActivity').NativeActivityCapabilities>;
        onCapabilitiesChange?: (
            listener: (capabilities: import('./nativeActivity').NativeActivityCapabilities) => void
        ) => () => void;
        setPopoverSize?: (size: import('./nativeActivity').NativeActivityPopoverSize | null) => Promise<void>;
        hidePopover?: () => Promise<void>;
        openApp?: (options?: { settings?: 'notifications' }) => Promise<void>;
    };
    taskAttachment?: (input: {
        taskId: string;
        attachmentId: string;
        name: string;
        action: 'open' | 'download';
        daemonId?: string;
        connectionId?: string;
        spaceId?: string;
    }) => Promise<void>;
    systemAccess?: {
        status: () => Promise<SystemAccessStatus>;
        open: (kind: SystemAccessKind) => Promise<void>;
    };
    computerAccess?: {
        settings: () => Promise<import('./computerAccess').ComputerAccessSettings>;
        update: (
            update: import('./computerAccess').ComputerAccessUpdate
        ) => Promise<import('./computerAccess').ComputerAccessSettings>;
        onChanged: (listener: (settings: import('./computerAccess').ComputerAccessSettings) => void) => () => void;
    };
    /** Lends the SSH keys of this Mac to the user's devices. Absent where the app cannot. */
    sshKeys?: import('./sshKeys').SshKeysBridge;
    /** Reports sanitized daemon communication state to the process that launched the app. */
    reportCommunication?: (status: {
        requests: readonly CommunicationDiagnostic[];
        unavailableWatches: number;
        resolved?: readonly (CommunicationDiagnostic & {
            outcome: 'progress' | 'completed' | 'failed' | 'cancelled';
        })[];
    }) => void;
    askOverlay?: {
        setBounds: (bounds: import('./browser').BrowserBounds | null) => Promise<void>;
        cursorPosition?: () => { x: number; y: number; zoom: number } | null;
    };
    annotationSurface?: AnnotationSurfaceBridge;
    surfaceOverlay?: {
        setBounds: (
            id: string,
            bounds: import('./browser').BrowserBounds | null,
            options?: { ignoreMouseEvents?: boolean; focusOnShow?: boolean }
        ) => Promise<void>;
    };
    browser?: {
        command: (command: BrowserCommand) => Promise<BrowserState>;
        annotation?: (command: BrowserAnnotationCommand) => Promise<BrowserAnnotationResult>;
        onAnnotationResult?: (listener: (event: BrowserAnnotationEvent) => void) => () => void;
        importSources: () => Promise<BrowserImportProfile[]>;
        importData: (id: string) => Promise<BrowserImportResult>;
        onState: (listener: (state: BrowserState) => void) => () => void;
        onFocusAddress: (listener: () => void) => () => void;
        /** A focused page got Cmd or Ctrl+N (new chat) or Shift+T (reopen a closed tab): the window's own handler decides. */
        onPageShortcut?: (
            listener: (request: {
                space: string;
                tabId: string;
                /** The device whose tab it is; absent for a tab of this computer. */
                daemonId?: string;
                action: 'newChat' | 'reopen';
                time: number;
            }) => void
        ) => () => void;
        /** A page asked for a new tab (Cmd or Ctrl+T): the panel shows its new tab page and focuses the address. */
        onNewTab?: (listener: () => void) => () => void;
        onPagePointer?: (listener: () => void) => () => void;
        onOpenLink: (listener: (url: string) => void) => () => void;
        onControlRequested?: (listener: (chatId: string) => void) => () => void;
        setActiveChat?: (chatId: string | null) => Promise<void>;
        /** Active routed-device Browser panel presentation selector for this window (never grants authority). Optional for compatibility with older shells. */
        setPanelContext?: (context: BrowserPanelContext | null) => Promise<void>;
        /** A picture of the page on screen, to hold its place while a menu, a tooltip or a dialog covers the native view; nothing when no page is shown. Optional for compatibility with older shells: the page is hidden then. */
        freeze?: () => Promise<string | null>;
        /** The shell draws a page as the compact preview (`bounds` with `preview`), scaled down at the panel's size. An older shell lays the page out again at the preview's size, so the window shows no preview there. */
        compactPreview?: true;
        /** The shell can render the preview alongside a different tab in the full browser panel. */
        independentPreview?: true;
        /** Where the app's links open: the main process sends a link to the browser panel or to the system browser by its address. */
        setLinkDestinations: (destinations: LinkDestinations) => Promise<void>;
        /** Where the browser saves downloads. Answers with the folder files go to when the person is not asked. Optional for compatibility with older shells. */
        setDownloads?: (preferences: DownloadPreferences) => Promise<{ directory: string }>;
        /** A download saved without asking has ended. */
        onDownload?: (listener: (notice: DownloadNotice) => void) => () => void;
        /** Shows a file of such a download in its folder. */
        showDownload?: (id: string) => Promise<void>;
        /** Deletes the cookies and site data, or the cached files, the browser stored. Optional for compatibility with older shells. */
        clearBrowsingData?: (choice: BrowsingDataChoice) => Promise<void>;
        /** Tabs that browse through another device. Absent in older shells, where the device's own browser is shown. */
        device?: DeviceBrowserBridge;
    };
    titlePointer?: () => Promise<{ x: number; y: number } | null>;
    platform: 'darwin' | 'win32' | 'linux';
    /** Optional for compatibility with older shells. Availability does not guarantee this device reports phases. */
    nativeScroll?: {
        available: boolean;
        subscribe: (listener: (record: NativeScrollRecord) => void) => () => void;
        snapshot?: () => NativeScrollSnapshot | null;
    };
    /** True when the window draws vibrancy or Mica behind transparent page pixels. */
    material: boolean;
    /** Makes the window's native material follow the chosen appearance. */
    getLocale?: () => Promise<LocaleSnapshot>;
    setLocale?: (choice: LocaleChoice) => Promise<LocaleSnapshot>;
    onLocaleChange?: (listener: (snapshot: LocaleSnapshot) => void) => () => void;
    setThemeSource: (theme: Theme) => Promise<void>;
    /** Optional when the renderer is running in an older shell. The system notification is silent. */
    showNotification?: (notification: DesktopNotification) => Promise<void>;
    /** Opens the chat selected from a system notification. */
    onNotificationClick?: (listener: (target: NotificationTarget) => void) => () => void;
    /** Whether notification failures include the event to show as a fallback. */
    notificationFailureDetails?: boolean;
    /** Reports when the operating system refuses a notification. */
    onNotificationFailure?: (listener: (notification?: DesktopNotification) => void) => () => void;
    /** Initial local (or active SSH) daemon loopback endpoint supplied synchronously at boot. */
    daemon?: {
        url: string;
        token: string;
        daemonId?: string;
    };
    /** Resolves the current loopback endpoint of a local, SSH, or open enrolled daemon. */
    resolveDaemon?: (daemonId?: string) => Promise<{ daemonId: string; url: string; token: string } | undefined>;
    /** Called when a daemon's loopback address or token changes (dev/OTA restart or tunnel reconnect). Returns unsubscribe. */
    onDaemonChange: (listener: (daemon: { daemonId?: string; url: string; token: string }) => void) => () => void;
    /** Called when the operating system wakes from sleep. Returns unsubscribe. */
    onResume?: (listener: () => void) => () => void;
    /** Remote environments: a Clowdy daemon on a Linux host, reached through SSH. Absent where the app cannot connect to one. */
    remote?: RemoteBridge;
    /** The collaboration backends this app is connected to, the one on this computer included. Main keeps every credential. */
    backends?: BackendsBridge;
    /** Voice dictation on this computer: the model, the microphone permission and the recognizer, all local. Absent in a shell that predates it. */
    speech?: SpeechBridge;
    /** Local hardware and OS specs (model, chip, memory, OS version). */
    computerInfo?: () => Promise<ComputerInfo>;
    /** Loopback OAuth callback helper for HTTP MCP servers (opens system browser and awaits `127.0.0.1` callback). */
    mcpOAuth?: {
        begin: () => Promise<{ sessionId: string; redirectUri: string }>;
        complete: (input: {
            sessionId: string;
            authorizeUrl: string;
            state: string;
        }) => Promise<{ state: string; code?: string; error?: string; errorDescription?: string }>;
        cancel: (sessionId: string) => Promise<void>;
    };
    /** Asks the person for one or more folders with the system dialog. Resolves an empty list when they cancel. */
    chooseDirectories: () => Promise<string[]>;
    saveMarkdown?: (filename: string, content: string) => Promise<boolean>;
    /** Says the page has rendered. True when this page should announce a background update that just took effect. */
    ready: () => Promise<boolean | undefined>;
    /** What the app knows about its updates now. */
    getUpdateStatus: () => Promise<UpdateStatus>;
    setReleaseChannel?: (channel: ReleaseChannel) => Promise<void>;
    /** Runs the native manual update check, shared with the app menu. Older shells omit it. */
    checkForUpdates?: () => Promise<void>;
    /** Called with the status each time it changes. Returns a function that stops listening. */
    onUpdateStatus: (listener: (status: UpdateStatus) => void) => () => void;
    /** Restarts the app into the installed update. */
    restartToUpdate: () => Promise<void>;
    /** Replaces an old daemon now: the agent runs in progress stop, and continue when they are sent a message. */
    replaceDaemon: () => Promise<void>;
    /** Searches the text drawn in this window. Rejects an empty query: clear the highlights with `stopFind` instead. */
    findInPage: (text: string, options: FindOptions) => Promise<FindResult>;
    /** Clears the highlights of `findInPage`. */
    stopFind: () => Promise<void>;
    /** The Edit menu's Find commands. Returns a function that stops listening. */
    onFindCommand: (listener: (command: FindCommand) => void) => () => void;
    /** The editors and file managers this computer has, read each time it is asked: a program may be installed while the app runs. */
    getOpenApps: () => Promise<OpenApps>;
    /** Opens a folder or a file in one of them: a file is opened by an editor and shown by a file manager, and a terminal takes folders only. Rejects when the path is gone or the program cannot be started. */
    openPath: (path: string, app: OpenPathApp) => Promise<void>;
    confirmSpaceFolderRemoval?: (edit: SpaceFolderEdit) => Promise<SpaceFolderRemovalResult>;
    /** Asks before deleting a Space from this computer and from its account, and does it. */
    confirmSpaceDeletion?: (space: SpaceDeletion) => Promise<SpaceDeletionResult | { canceled: true }>;
    /** The files and folders the system clipboard holds that are still on the disk, in the order they were copied. */
    readClipboardFiles: () => Promise<ClipboardFile[]>;
    /** Replaces the clipboard with these files and folders (absolute paths): they paste as files into the system's file manager and other programs, and as their paths into a text field. */
    writeClipboardFiles: (paths: readonly string[]) => Promise<void>;
    /**
     * Copies files and folders of the clipboard into `folder`, each under the name it is given. The entries only say which of the files on the clipboard now go where: a path
     * that is not on it is refused, and so is a name that is taken. Rejects with what went wrong.
     */
    pasteClipboardFiles: (folder: string, items: readonly PasteItem[]) => Promise<void>;
}

declare global {
    interface Window {
        /** Exposed by the preload; absent when the page runs outside the desktop shell. */
        desktop?: DesktopBridge;
    }
}
