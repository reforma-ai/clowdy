import { toast } from '@clowdy/components/Toast';
import { reaction } from 'mobx';

import { TEST_NOTIFICATION_ID } from '../shared/bridge';
import { createTransport, resolveDaemonConfig } from './daemon/config';
import { backends, desktopBackends } from './features/backends';
import { gitFactsOf } from './features/changes/gitFacts';
import { configureGitHubPolicy, guardGitHubIdentity } from './features/changes/gitHubIdentityGate';
import { WindowGitHubPolicy } from './features/changes/gitHubPolicy';
import { dictation } from './features/chats/dictation/dictationStore';
import { watchNativeActivity } from './features/native-activity/nativeActivity';
import { reportNotificationFailure, reportTestNotificationFailure } from './features/notifications/notificationErrors';
import { showNotificationToast } from './features/notifications/notificationToast';
import { notifyActivity } from './features/notifications/notifyActivity';
import { remoteEnvironments } from './features/remote/remoteStore';
import { installationReopen, takeReopen, watchInstallationReopen } from './features/remote/reopenSettings';
import { type Notice, RootStore } from './stores/RootStore';
import { initialUiFromSearch } from './stores/UiStore';
import { watchUpdates } from './updateOffer';

import type { BackendsBridge } from '../shared/backends';
import type { RemoteBridge } from '../shared/remote';

const TOAST_KIND = { info: 'info', warn: 'warning', error: 'error' } as const;

function showNotice({ level, text }: Notice): void {
    toast[TOAST_KIND[level]]({ message: text });
}

const config = resolveDaemonConfig(location.search, window.desktop?.daemon);

// The remote environments are read before anything draws, so what depends on where the daemon is (the folder dialog, the programs that open a folder) is right from the first frame.
// A development page with `?fixtures&remote=<scenario>` has a bridge in memory (`features/remote/fixtureRemote.ts`); one outside the desktop app has none.
let fixtureBridge: RemoteBridge | undefined;

if (import.meta.env.DEV && config.kind === 'fixtures') {
    const { fixtureRemote } = await import('./features/remote/fixtureRemote');
    const fixture = fixtureRemote(location.search);

    fixtureBridge = fixture?.bridge;

    if (fixture) (window as Window & { __clowdyRemote?: unknown }).__clowdyRemote = fixture;
}

const remote = remoteEnvironments.start(window.desktop?.remote ?? fixtureBridge);

await remote.loaded;

// Every move to GitHub follows the GitHub identity of the chat that asks for it, or of every chat of its place (`gitHubIdentityGate.ts`): until this computer's
// routed chats are read, nothing runs with the person's account; a chat known to be local passes straight through.
let windowRoot: RootStore | undefined;
const gitHubPolicy = new WindowGitHubPolicy(backends, {
    projectIds: () => windowRoot?.allProjectIds() ?? [],
    project: projectId => {
        const state = windowRoot?.projectState(projectId);
        return (
            state && {
                folders: state.project.folders,
                chats: state.chats,
                space: windowRoot?.spaceTargetFor({ projectId }),
                transport: windowRoot?.transportFor({ projectId }),
                spaceForChat: chatId => windowRoot?.spaceTargetFor({ projectId, chatId }),
            }
        );
    },
});
configureGitHubPolicy(gitHubPolicy);
const transport = guardGitHubIdentity(
    await createTransport(config.kind === 'daemon' ? { ...config, isLocal: !remoteEnvironments.remote } : config)
);

// Update bound daemon endpoints in place without reloading the window; only an unconfigured window that gains a daemon reloads.
const stopFollowing = window.desktop?.onDaemonChange(address => {
    if (windowRoot) {
        if (config.kind === 'none') location.reload();
        else windowRoot.applyDaemonChange(address);
    }
});

// An OTA update starts at the next launch, and the app may stay open for weeks: a toast offers the restart once nothing runs.
const stopUpdates = window.desktop && watchUpdates(window.desktop, transport);

/** The app's one store. It starts loading when the module is first imported. */
const bridge = desktopBackends();
export const root = new RootStore(transport, {
    notify: showNotice,
    activityEvent: notifyActivity,
    initialUi: config.kind === 'fixtures' ? initialUiFromSearch(location.search) : undefined,
    backends,
    canonicalLocalSpaces: config.kind !== 'fixtures' && !remoteEnvironments.remote,
    primaryDaemonId: config.kind === 'daemon' ? config.daemonId : undefined,
    ensureWorkspace: bridge?.ensureWorkspace,
    wrapEnrolledTransport: guardGitHubIdentity,
});
const stopWorkspaceStatus = bridge?.onWorkspaceStatus?.(status => root.applyWorkspaceStatus(status));
const stopWatchingLinks = root.watchLinks();
windowRoot = root;
// What may be read of GitHub changes when the worker links or status become known: the places read again across all daemons.
const stopGitHubPolicy = reaction(
    () => [
        backends.workerStatus,
        backends.worker,
        ...[...root.enrolled.values()].map(peer => [peer.daemonId, peer.phase, peer.spaceLinks]),
    ],
    () => {
        const seen = new Set<object>();
        const refresh = (t: typeof transport) => {
            if (seen.has(t)) return;
            seen.add(t);
            gitFactsOf(t).refreshAll();
        };
        refresh(transport);
        for (const entry of root.daemons.entries.values()) {
            if (entry.status === 'connected') refresh(entry.transport);
        }
    }
);

// The collaboration backends, from the desktop's bridge (or in memory on a development page with fixtures). Their lists are read in the background.
let fixtureBackendsBridge: BackendsBridge | undefined;

if (import.meta.env.DEV && config.kind === 'fixtures') {
    fixtureBackendsBridge = (await import('./features/backends/fixtureBackends')).fixtureBackends();
}

const backendsStarted = backends.start(bridge ?? fixtureBackendsBridge, transport);

void backendsStarted.loaded.then(() => backends.refresh());

// Dictation on this computer, from the desktop's bridge (or in memory on a development page with `?fixtures&speech=<scenario>`). A shell without it shows no microphone.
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
    root.activity.open(projectId, chatId);
});

// A change of environment from Settings > Machines reloaded the window, which shut Settings: it comes back once, so the person sees what became of the change.
const outcome = installationReopen(remoteEnvironments.state);
const stopWatchingInstallation = remoteEnvironments.bridge
    ? watchInstallationReopen(remoteEnvironments.bridge, remoteEnvironments.state, pending => {
          if (takeReopen(undefined, Date.now(), pending) === 'environments') root.ui.openSettings('machines');
      })
    : undefined;
if (outcome !== 'unknown' && takeReopen(undefined, Date.now(), outcome === 'pending') === 'environments') {
    root.ui.openSettings('machines');
}

const stopNativeActivity = watchNativeActivity(root);

void root.load();

if (import.meta.env.DEV) {
    // For the console and for scripted checks: `__clowdy.root.projects`, `__clowdy.root.handleFeedStatus('reconnecting')`.
    (window as Window & { __clowdy?: unknown }).__clowdy = { root, dictation };
}

// A replaced module must not leave its event feed open next to the new one.
import.meta.hot?.dispose(() => {
    stopNativeActivity();
    stopFollowing?.();
    stopWorkspaceStatus?.();
    stopNotificationClicks?.();
    stopNotificationFailures?.();
    stopUpdates?.();
    stopWatchingInstallation?.();
    stopDictation();
    remote.stop();
    backendsStarted.stop();
    stopWatchingLinks();
    stopGitHubPolicy();
    root.dispose();
});
