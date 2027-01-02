import { toast } from '@clowdy/components/Toast';
import { automationRunOfPush } from '@clowdy/protocol';
import { reaction, when } from 'mobx';

import { type BackendsBridge, CLOUD_BACKEND_CONNECTION_ID } from './bridge/backends';
import { TEST_NOTIFICATION_ID } from './bridge/bridge';
import { LOCAL_DAEMON_ID } from './bridge/daemons';
import { createTransport, resolveDaemonConfig } from './daemon/config';
import { enrolledTransport } from './daemon/registry';
import { openNotification } from './features/automations/openNotification';
import { backends, desktopBackends } from './features/backends';
import { showOutboxFailures } from './features/backends/outboxNotices';
import { followWorkPlace, keepRemoteAccessOff } from './features/backends/workPlace';
import { dictation } from './features/chats/dictation/dictationStore';
import { watchNativeActivity } from './features/native-activity/nativeActivity';
import { reportNotificationFailure, reportTestNotificationFailure } from './features/notifications/notificationErrors';
import { showNotificationToast } from './features/notifications/notificationToast';
import { notifyActivity } from './features/notifications/notifyActivity';
import { remoteEnvironments } from './features/remote/remoteStore';
import { sshKeySharing } from './features/sshKeys/sshKeySharing';
import { accountPreferences } from './stores/accountPreferences';
import { devicePreferences } from './stores/devicePreferences';
import { type Notice, RootStore, type RootStoreOptions, type WakeReason } from './stores/RootStore';
import { type InitialProjectUi, initialUiFromSearch } from './stores/UiStore';
import { watchUpdates } from './updateOffer';

import type { NotificationTarget } from './bridge/bridge';
import type { RemoteBridge } from './bridge/remote';
import type { SshKeysBridge } from './bridge/sshKeys';
import type { WebAuthBridge } from './bridge/webAuth';
import type { KeyValueStorage } from './stores/storage';

const TOAST_KIND = { info: 'info', warn: 'warning', error: 'error' } as const;

export function showNotice({ level, text }: Notice): void {
    toast[TOAST_KIND[level]]({ message: text });
}

/**
 * Follows the browser's wake signals: the network coming back, and in a browser tab (`visible`) the tab showing again, which may be the
 * only sign of a wake from sleep there. Electron has its own resume signal, so its window passes `visible: false`.
 */
function attachRootWakeListeners(onWake: (reason: WakeReason) => void, { visible }: { visible: boolean }): () => void {
    const onVisibility = () => {
        if (!visible) return;
        if (typeof document === 'undefined' || document.visibilityState === 'visible') onWake('visible');
    };
    const onOnline = () => onWake('online');
    window.addEventListener('online', onOnline);
    const doc = typeof document === 'undefined' ? undefined : document;
    doc?.addEventListener('visibilitychange', onVisibility);
    return () => {
        window.removeEventListener('online', onOnline);
        doc?.removeEventListener('visibilitychange', onVisibility);
    };
}

/** Boots the desktop app's single `RootStore` against `window.desktop` or `?fixtures`. */
export async function createDesktopRoot(): Promise<{ root: RootStore; dispose: () => void }> {
    const config = resolveDaemonConfig(location.search, window.desktop?.daemon);

    let fixtureBridge: RemoteBridge | undefined;

    if (import.meta.env.DEV && config.kind === 'fixtures') {
        const { fixtureRemote } = await import('./features/remote/fixtureRemote');
        const fixture = fixtureRemote(location.search);

        fixtureBridge = fixture?.bridge;

        if (fixture) (window as Window & { __clowdyRemote?: unknown }).__clowdyRemote = fixture;
    }

    const remote = remoteEnvironments.start(window.desktop?.remote ?? fixtureBridge);

    await remote.loaded;

    let windowRoot: RootStore | undefined;
    // A move announced while the window still boots (the awaits below) is kept, per daemon, and applied once the store exists.
    const earlyMoves = new Map<string, Parameters<RootStore['applyDaemonChange']>[0]>();
    const transport = await createTransport(config.kind === 'daemon' ? { ...config, isLocal: true } : config);

    const stopFollowing = window.desktop?.onDaemonChange(address => {
        if (config.kind === 'none' && (!address.daemonId || address.daemonId === LOCAL_DAEMON_ID)) location.reload();
        else if (windowRoot) windowRoot.applyDaemonChange(address);
        else earlyMoves.set(address.daemonId ?? '', address);
    });
    const stopResume = window.desktop?.onResume?.(() => {
        windowRoot?.wake('resume');
    });
    const stopBrowserWake = attachRootWakeListeners(
        reason => {
            windowRoot?.wake(reason);
        },
        { visible: !window.desktop }
    );

    const stopUpdates = window.desktop && watchUpdates(window.desktop, transport);

    const bridge = desktopBackends();
    let remoteDevicesPaused: boolean | undefined;
    const stopRemoteDevicesPaused = bridge?.onRemoteDevicesPausedChange?.(paused => {
        remoteDevicesPaused = paused;
        windowRoot?.applyRemoteDevicesPaused(paused);
    });
    const initialRemoteDevicesPaused = await bridge?.remoteDevicesPaused?.().catch(() => undefined);
    // Work on this computer is off: it is no device of the window, and its daemon answers only for the app.
    const isLocalWorkOff =
        config.kind === 'fixtures'
            ? import.meta.env.DEV && new URLSearchParams(location.search).get('localWork') === 'off'
            : (await bridge?.workPlace?.().catch(() => undefined)) === 'remote';
    const root = new RootStore(isLocalWorkOff ? undefined : transport, {
        ...(isLocalWorkOff && { cloudOnly: true, computer: transport }),
        notify: showNotice,
        activityEvent: notifyActivity,
        initialUi: config.kind === 'fixtures' ? initialUiFromSearch(location.search) : undefined,
        backends,
        primaryDaemonId: config.kind === 'daemon' ? config.daemonId : undefined,
        ensureWorkspace: bridge?.ensureWorkspace,
        ensureSshDaemon: (window.desktop?.remote ?? fixtureBridge)?.ensureDaemon,
        remoteDevicesPaused: remoteDevicesPaused ?? initialRemoteDevicesPaused,
    });
    const stopWorkspaceStatus = bridge?.onWorkspaceStatus?.(status => root.applyWorkspaceStatus(status));
    const stopSshSync = root.watchDirectSshDaemons();
    const stopWatchingLinks = root.watchLinks();
    const stopSharedRefresh = root.startSharedRefresh();
    const stopOutboxes = root.watchOutboxes();
    const stopOutboxFailures = showOutboxFailures();
    const stopPreferences = accountPreferences.start(backends);
    const stopDevicePreferences = devicePreferences.start(root);
    const stopChannel = isLocalWorkOff && window.desktop ? devicePreferences.followChannel(window.desktop) : undefined;
    const stopPersonalSpace = config.kind === 'fixtures' ? undefined : root.watchPersonalSpace();
    windowRoot = root;
    // Nothing has been read yet: the store's first load reads from the new address, so only the address changes here.
    for (const move of earlyMoves.values()) {
        if (isLocalWorkOff) root.applyDaemonChange(move);
        else root.daemons.applyDaemonChange(move);
    }
    earlyMoves.clear();

    let fixtureBackendsBridge: BackendsBridge | undefined;

    if (import.meta.env.DEV && config.kind === 'fixtures') {
        fixtureBackendsBridge = (await import('./features/backends/fixtureBackends')).fixtureBackends(location.search);
    }

    let sshKeysBridge = window.desktop?.sshKeys;
    if (import.meta.env.DEV && config.kind === 'fixtures')
        sshKeysBridge = (await import('./features/sshKeys/fixtureSshKeys')).fixtureSshKeys(location.search);
    const stopSshKeys = sshKeySharing.start(sshKeysBridge);

    // `?automations`: the first Space is one of Cloud, as the section shows only there.
    if (import.meta.env.DEV && config.kind === 'fixtures' && new URLSearchParams(location.search).has('automations')) {
        const project = (await transport.getRootSnapshot()).projects.find(({ personal }) => !personal);
        if (project)
            await transport.linkProjectToBackend?.(project.id, { backendId: 'backend_team', spaceId: 'space_site' });
    }

    const backendsStarted = backends.start(
        bridge ?? fixtureBackendsBridge,
        isLocalWorkOff ? undefined : transport,
        isLocalWorkOff ? transport : undefined
    );
    let disposed = false;

    void backendsStarted.loaded.then(() => {
        if (!disposed) root.scheduleSharedRefresh({ directory: true });
    });
    const stopWorkPlace = window.desktop && config.kind === 'daemon' ? followWorkPlace(root) : undefined;
    const stopRemoteAccess = isLocalWorkOff ? keepRemoteAccessOff(backends) : undefined;
    const stopRemoteRefresh = reaction(
        () =>
            Object.entries(remoteEnvironments.state?.statuses ?? {})
                .filter(([, status]) => status.state === 'connected')
                .map(([id]) => id)
                .sort()
                .join(','),
        () => {
            root.scheduleSharedRefresh({ directory: true });
        }
    );

    let fixtureSpeechParts: import('./features/chats/dictation/fixtureSpeech').FixtureSpeech | undefined;

    if (import.meta.env.DEV && config.kind === 'fixtures') {
        fixtureSpeechParts = (await import('./features/chats/dictation/fixtureSpeech')).fixtureSpeech(location.search);
    }

    const stopDictation = dictation.start(window.desktop?.speech ?? fixtureSpeechParts?.bridge, {
        ...(fixtureSpeechParts && { recorder: fixtureSpeechParts.recorder }),
        notify: ({ tone, message }) => toast[tone]({ message }),
    });

    const stopNotificationFailures = window.desktop?.onNotificationFailure?.(notification => {
        if (notification?.projectId === TEST_NOTIFICATION_ID && notification.chatId === TEST_NOTIFICATION_ID) {
            reportTestNotificationFailure();
        } else if (notification) showNotificationToast(notification, root);
        else reportNotificationFailure();
    });
    const stopNotificationClicks = window.desktop?.onNotificationClick?.(({ projectId, chatId }) => {
        if (projectId === TEST_NOTIFICATION_ID && chatId === TEST_NOTIFICATION_ID) return;
        openNotification(root, { projectId, chatId });
    });

    const stopNativeActivity = watchNativeActivity(root);

    void root.load();

    if (import.meta.env.DEV) {
        (window as Window & { __clowdy?: unknown }).__clowdy = { root, dictation };
    }

    const dispose = () => {
        disposed = true;
        stopNativeActivity();
        stopFollowing?.();
        stopResume?.();
        stopBrowserWake();
        stopWorkspaceStatus?.();
        stopRemoteDevicesPaused?.();
        stopNotificationClicks?.();
        stopNotificationFailures?.();
        stopUpdates?.();
        stopDictation();
        stopSshSync();
        remote.stop();
        stopSshKeys();
        backendsStarted.stop();
        stopWorkPlace?.();
        stopRemoteAccess?.();
        stopRemoteRefresh();
        stopWatchingLinks();
        stopSharedRefresh();
        stopOutboxes();
        stopOutboxFailures();
        stopDevicePreferences();
        stopChannel?.();
        stopPreferences();
        stopPersonalSpace?.();
        root.dispose();
    };

    return { root, dispose };
}

/** Boots the cloud-only web app's `RootStore` against a browser `BackendsBridge`. */
export function createWebRoot({
    backendsBridge,
    webAuth,
    storage,
    initialUi,
    onTokenChange,
    connectionId = CLOUD_BACKEND_CONNECTION_ID,
    ownsSignIn,
    canContinueLocally,
    createEnrolledTransport = enrolledTransport,
    onNotificationClick,
    sshKeysBridge,
}: {
    backendsBridge: BackendsBridge;
    webAuth?: WebAuthBridge;
    storage?: KeyValueStorage;
    initialUi?: InitialProjectUi;
    onTokenChange?: (listener: (token: string) => void) => () => void;
    connectionId?: string;
    ownsSignIn?: RootStoreOptions['ownsSignIn'];
    canContinueLocally?: RootStoreOptions['canContinueLocally'];
    /** Reaches a device by other means than the browser's `fetch` and `WebSocket`. */
    createEnrolledTransport?: RootStoreOptions['createEnrolledTransport'];
    /** Follows clicks on the notifications of a native shell. Returns what stops it. */
    onNotificationClick?: (listener: (target: NotificationTarget) => void) => () => void;
    /** Lends the SSH keys of a phone to the user's devices. Absent in a browser. */
    sshKeysBridge?: SshKeysBridge;
}): { root: RootStore; dispose: () => void } {
    const root = new RootStore(undefined, {
        storage,
        notify: showNotice,
        activityEvent: notifyActivity,
        initialUi,
        backends,
        ensureWorkspace: backendsBridge.ensureWorkspace,
        createEnrolledTransport,
        cloudOnly: true,
        ownsSignIn,
        canContinueLocally,
        webAuth,
    });
    const stopWorkspaceStatus = backendsBridge.onWorkspaceStatus?.(status => root.applyWorkspaceStatus(status));
    let stopPendingNotification: (() => void) | undefined;
    const stopNotificationClicks = onNotificationClick?.(({ projectId, chatId }) => {
        stopPendingNotification?.();
        if (automationRunOfPush({ projectId, chatId })) {
            stopPendingNotification = openNotification(root, { projectId, chatId });
            return;
        }
        // A native tap can launch the app before account spaces and connected devices are ready.
        stopPendingNotification = when(
            () =>
                root.phase === 'ready' &&
                !!root.projectById(projectId) &&
                !!root.projectById(root.uiProjectIdFor(projectId)),
            () => root.activity.open(projectId, chatId),
            { timeout: 30_000, onError: () => undefined }
        );
    });
    const stopTokenWatch = onTokenChange?.(token => root.daemons.applyEnrolledToken(connectionId, token));
    const stopWatchingLinks = root.watchLinks();
    const stopSharedRefresh = root.startSharedRefresh();
    const stopOutboxes = root.watchOutboxes();
    const stopOutboxFailures = showOutboxFailures();
    const stopPreferences = accountPreferences.start(backends);
    const stopDevicePreferences = devicePreferences.start(root);
    const stopSshKeys = sshKeySharing.start(sshKeysBridge);
    const backendsStarted = backends.start(backendsBridge, undefined);
    let disposed = false;
    const stopBrowserWake = attachRootWakeListeners(
        reason => {
            if (!disposed) root.wake(reason);
        },
        { visible: true }
    );

    void backendsStarted.loaded.then(() => {
        if (!disposed) root.scheduleSharedRefresh({ directory: true });
    });

    void root.load();

    if (import.meta.env.DEV) {
        (window as Window & { __clowdy?: unknown }).__clowdy = { root };
    }

    const dispose = () => {
        disposed = true;
        stopBrowserWake();
        stopWorkspaceStatus?.();
        stopNotificationClicks?.();
        stopPendingNotification?.();
        stopTokenWatch?.();
        stopSshKeys();
        backendsStarted.stop();
        stopWatchingLinks();
        stopSharedRefresh();
        stopOutboxes();
        stopOutboxFailures();
        stopDevicePreferences();
        stopPreferences();
        root.dispose();
    };

    return { root, dispose };
}
