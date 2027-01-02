import { contextBridge, ipcRenderer } from 'electron';

import { ANNOTATION_SURFACE } from '../shared/annotationSurface';
import {
    BACKEND_CHANNELS,
    type BackendConnection,
    type BackendSignInPending,
    type BackendsBridge,
    type BackendWorkspaceStatus,
} from '../shared/backends';
import {
    type AppCommand,
    type DesktopBridge,
    type FindCommand,
    IPC_CHANNELS,
    type NativeScrollRecord,
    parseUpdateStatus,
    WINDOW_MATERIAL_ARGUMENT,
} from '../shared/bridge';
import { type DownloadNotice } from '../shared/browserDownloads';
import { COMPUTER_ACCESS_CHANNELS, type ComputerAccessSettings } from '../shared/computerAccess';
import { parseNativeActivityTarget } from '../shared/nativeActivity';
import { REMOTE_CHANNELS, type RemoteBridge } from '../shared/remote';
import { parseRemoteState } from '../shared/remoteState';
import { parseSpeechState, SPEECH_CHANNELS, type SpeechBridge } from '../shared/speech';
import {
    SSH_KEYS_CHANNELS,
    type SshApprovalRequest,
    type SshKeysBridge,
    type SshSharingState,
} from '../shared/sshKeys';

// Synchronous, so the field exists before the page's first script runs. The main process answers only the app's own top frame.
const daemon = ipcRenderer.sendSync(IPC_CHANNELS.getDaemon) as DesktopBridge['daemon'] | null;

const remote: RemoteBridge = {
    state: async () => {
        const state = parseRemoteState(await ipcRenderer.invoke(REMOTE_CHANNELS.state));

        if (!state) throw new Error('The main process sent no environments');

        return state;
    },
    save: input => ipcRenderer.invoke(REMOTE_CHANNELS.save, input),
    remove: id => ipcRenderer.invoke(REMOTE_CHANNELS.remove, id),
    connect: id => ipcRenderer.invoke(REMOTE_CHANNELS.connect, id),
    ensureDaemon: id => invokePlain(REMOTE_CHANNELS.ensureDaemon, id),
    disconnect: id => ipcRenderer.invoke(REMOTE_CHANNELS.disconnect, id),
    trust: (id, fingerprint) => ipcRenderer.invoke(REMOTE_CHANNELS.trust, id, fingerprint),
    install: (id, operationId) => ipcRenderer.invoke(REMOTE_CHANNELS.install, id, operationId),
    checkServerUpdate: (id, statusOnly) => ipcRenderer.invoke(REMOTE_CHANNELS.checkServerUpdate, id, statusOnly),
    applyServerUpdate: (id, version) => ipcRenderer.invoke(REMOTE_CHANNELS.applyServerUpdate, id, version),
    checkUpdate: id => ipcRenderer.invoke(REMOTE_CHANNELS.checkUpdate, id),
    serverAutoUpdate: (id, enabled) => ipcRenderer.invoke(REMOTE_CHANNELS.serverAutoUpdate, id, enabled),
    update: (id, operationId) => ipcRenderer.invoke(REMOTE_CHANNELS.update, id, operationId),
    uninstall: (id, purge) => ipcRenderer.invoke(REMOTE_CHANNELS.uninstall, id, purge),
    checkInstall: id => ipcRenderer.invoke(REMOTE_CHANNELS.checkInstall, id),
    onChange: listener => {
        const handler = (_event: unknown, value: unknown) => {
            const state = parseRemoteState(value);

            if (state) listener(state);
        };

        ipcRenderer.on(REMOTE_CHANNELS.changed, handler);

        return () => void ipcRenderer.removeListener(REMOTE_CHANNELS.changed, handler);
    },
};

const backends: BackendsBridge = {
    readCache: key => ipcRenderer.invoke(BACKEND_CHANNELS.readCache, key),
    writeCache: (key, value) => ipcRenderer.invoke(BACKEND_CHANNELS.writeCache, key, value),
    list: () => ipcRenderer.invoke(BACKEND_CHANNELS.list),
    openAdministration: (id, scope) => ipcRenderer.invoke(BACKEND_CHANNELS.openAdministration, id, scope),
    addRemote: input => ipcRenderer.invoke(BACKEND_CHANNELS.addRemote, input),
    rename: (id, name) => ipcRenderer.invoke(BACKEND_CHANNELS.rename, id, name),
    leave: id => ipcRenderer.invoke(BACKEND_CHANNELS.leave, id),
    remove: id => ipcRenderer.invoke(BACKEND_CHANNELS.remove, id),
    retry: id => ipcRenderer.invoke(BACKEND_CHANNELS.retry, id),
    request: request => ipcRenderer.invoke(BACKEND_CHANNELS.request, request),
    readBinary: request => ipcRenderer.invoke(BACKEND_CHANNELS.readBinary, request),
    signIn: input => ipcRenderer.invoke(BACKEND_CHANNELS.signIn, input),
    cancelSignIn: () => ipcRenderer.invoke(BACKEND_CHANNELS.cancelSignIn),
    signOut: id => ipcRenderer.invoke(BACKEND_CHANNELS.signOut, id),
    pendingSignIn: () => ipcRenderer.invoke(BACKEND_CHANNELS.pendingSignIn),
    onSignInChange: listener => {
        const handler = (_event: unknown, value: unknown) => {
            if (value === null || (typeof value === 'object' && value !== null))
                listener(value as BackendSignInPending | null);
        };

        ipcRenderer.on(BACKEND_CHANNELS.signInChanged, handler);

        return () => void ipcRenderer.removeListener(BACKEND_CHANNELS.signInChanged, handler);
    },
    ensureWorkspace: input => invokePlain(BACKEND_CHANNELS.ensureWorkspace, input),
    remoteDevicesPaused: () => invokePlain(BACKEND_CHANNELS.remoteDevicesPaused),
    setRemoteDevicesPaused: paused => invokePlain(BACKEND_CHANNELS.setRemoteDevicesPaused, paused),
    onRemoteDevicesPausedChange: listener => {
        const handler = (_event: unknown, paused: unknown) => {
            if (typeof paused === 'boolean') listener(paused);
        };
        ipcRenderer.on(BACKEND_CHANNELS.remoteDevicesPausedChanged, handler);
        return () => void ipcRenderer.removeListener(BACKEND_CHANNELS.remoteDevicesPausedChanged, handler);
    },
    workPlace: () => invokePlain(BACKEND_CHANNELS.workPlace),
    setWorkPlace: place => invokePlain(BACKEND_CHANNELS.setWorkPlace, place),
    onWorkspaceStatus: listener => {
        const handler = (_event: unknown, value: unknown) => {
            if (
                typeof value === 'object' &&
                value !== null &&
                typeof (value as { daemonId?: unknown }).daemonId === 'string' &&
                typeof (value as { status?: unknown }).status === 'string'
            ) {
                listener(value as { daemonId: string; status: BackendWorkspaceStatus });
            }
        };
        ipcRenderer.on(BACKEND_CHANNELS.workspaceStatus, handler);
        return () => void ipcRenderer.removeListener(BACKEND_CHANNELS.workspaceStatus, handler);
    },
    onChange: listener => {
        const handler = (_event: unknown, value: unknown) => {
            if (Array.isArray(value)) listener(value as BackendConnection[]);
        };

        ipcRenderer.on(BACKEND_CHANNELS.changed, handler);

        return () => void ipcRenderer.removeListener(BACKEND_CHANNELS.changed, handler);
    },
};

/** Calls main, rejecting with main's own message, without the wrapper Electron puts around an error that crossed the bridge. */
async function invokePlain<T>(channel: string, ...args: unknown[]): Promise<T> {
    try {
        return (await ipcRenderer.invoke(channel, ...args)) as T;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);

        throw new Error(message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, ''));
    }
}

const speech: SpeechBridge = {
    voiceActivity: (id, samples) => invokePlain(SPEECH_CHANNELS.voiceActivity, id, samples),
    closeVoiceActivity: id => invokePlain(SPEECH_CHANNELS.closeVoiceActivity, id),
    state: async () => {
        const state = parseSpeechState(await invokePlain(SPEECH_CHANNELS.state));

        if (!state) throw new Error('The main process sent no dictation state');

        return state;
    },
    onChange: listener => {
        const handler = (_event: unknown, value: unknown) => {
            const state = parseSpeechState(value);

            if (state) listener(state);
        };

        ipcRenderer.on(SPEECH_CHANNELS.changed, handler);

        return () => void ipcRenderer.removeListener(SPEECH_CHANNELS.changed, handler);
    },
    install: () => invokePlain(SPEECH_CHANNELS.install),
    cancelInstall: () => invokePlain(SPEECH_CHANNELS.cancelInstall),
    remove: () => invokePlain(SPEECH_CHANNELS.remove),
    requestMicrophone: () => invokePlain(SPEECH_CHANNELS.microphone),
    transcribe: (id, samples) => invokePlain(SPEECH_CHANNELS.transcribe, id, samples),
    cancelTranscription: id => invokePlain(SPEECH_CHANNELS.cancelTranscription, id),
};

const desktop: DesktopBridge = {
    taskAttachment: input => ipcRenderer.invoke(IPC_CHANNELS.taskAttachment, input),
    systemAccess: {
        status: () => ipcRenderer.invoke(IPC_CHANNELS.systemAccessStatus),
        open: kind => ipcRenderer.invoke(IPC_CHANNELS.systemAccessOpen, kind),
    },
    computerAccess: {
        settings: () => ipcRenderer.invoke(COMPUTER_ACCESS_CHANNELS.settings),
        update: update => ipcRenderer.invoke(COMPUTER_ACCESS_CHANNELS.update, update),
        onChanged: listener => {
            const handler = (_event: unknown, value: ComputerAccessSettings) => listener(value);
            ipcRenderer.on(COMPUTER_ACCESS_CHANNELS.changed, handler);
            return () => void ipcRenderer.removeListener(COMPUTER_ACCESS_CHANNELS.changed, handler);
        },
    },
    ...(process.platform === 'darwin' && {
        sshKeys: {
            state: () => ipcRenderer.invoke(SSH_KEYS_CHANNELS.state),
            update: update => ipcRenderer.invoke(SSH_KEYS_CHANNELS.update, update),
            onChanged: listener => {
                const handler = (_event: unknown, value: SshSharingState) => listener(value);
                ipcRenderer.on(SSH_KEYS_CHANNELS.changed, handler);
                return () => void ipcRenderer.removeListener(SSH_KEYS_CHANNELS.changed, handler);
            },
            requests: () => ipcRenderer.invoke(SSH_KEYS_CHANNELS.requests),
            onRequests: listener => {
                const handler = (_event: unknown, value: SshApprovalRequest[]) => listener(value);
                ipcRenderer.on(SSH_KEYS_CHANNELS.requestsChanged, handler);
                return () => void ipcRenderer.removeListener(SSH_KEYS_CHANNELS.requestsChanged, handler);
            },
            answer: (id, answer) => ipcRenderer.invoke(SSH_KEYS_CHANNELS.answer, id, answer),
        } satisfies SshKeysBridge,
    }),
    reportCommunication: status => ipcRenderer.send(IPC_CHANNELS.communicationStatus, status),
    askOverlay: {
        setBounds: bounds => ipcRenderer.invoke(IPC_CHANNELS.askOverlayBounds, bounds),
        cursorPosition: () => ipcRenderer.sendSync(IPC_CHANNELS.askOverlayCursor),
    },
    annotationSurface: {
        set: (id, model, bounds) => ipcRenderer.invoke(ANNOTATION_SURFACE.set, id, model, bounds),
        onAction: listener => {
            const handler = (
                _event: unknown,
                id: Parameters<typeof listener>[0],
                action: Parameters<typeof listener>[1]
            ) => listener(id, action);
            ipcRenderer.on(ANNOTATION_SURFACE.action, handler);
            return () => void ipcRenderer.removeListener(ANNOTATION_SURFACE.action, handler);
        },
    },
    surfaceOverlay: {
        setBounds: (id, bounds, options) => ipcRenderer.invoke(IPC_CHANNELS.surfaceOverlayBounds, id, bounds, options),
    },
    browser: {
        command: command => ipcRenderer.invoke(IPC_CHANNELS.browserCommand, command),
        annotation: command => ipcRenderer.invoke(IPC_CHANNELS.browserAnnotation, command),
        onAnnotationResult: listener => {
            const handler = (_event: unknown, result: Parameters<typeof listener>[0]) => listener(result);
            ipcRenderer.on(IPC_CHANNELS.browserAnnotationResult, handler);
            return () => void ipcRenderer.removeListener(IPC_CHANNELS.browserAnnotationResult, handler);
        },
        importSources: () => ipcRenderer.invoke(IPC_CHANNELS.browserImportSources),
        importData: id => ipcRenderer.invoke(IPC_CHANNELS.browserImport, id),
        onState: listener => {
            const handler = (_event: unknown, state: Parameters<typeof listener>[0]) => listener(state);
            ipcRenderer.on(IPC_CHANNELS.browserState, handler);
            return () => void ipcRenderer.removeListener(IPC_CHANNELS.browserState, handler);
        },
        onPagePointer: listener => {
            const handler = () => listener();
            ipcRenderer.on(IPC_CHANNELS.browserPagePointer, handler);
            return () => void ipcRenderer.removeListener(IPC_CHANNELS.browserPagePointer, handler);
        },
        onFocusAddress: listener => {
            const handler = () => listener();
            ipcRenderer.on(IPC_CHANNELS.browserFocusAddress, handler);
            return () => void ipcRenderer.removeListener(IPC_CHANNELS.browserFocusAddress, handler);
        },
        onPageShortcut: listener => {
            const handler = (_event: unknown, request: Parameters<typeof listener>[0]) => listener(request);
            ipcRenderer.on(IPC_CHANNELS.browserPageShortcut, handler);
            return () => void ipcRenderer.removeListener(IPC_CHANNELS.browserPageShortcut, handler);
        },
        onNewTab: listener => {
            const handler = () => listener();
            ipcRenderer.on(IPC_CHANNELS.browserNewTab, handler);
            return () => void ipcRenderer.removeListener(IPC_CHANNELS.browserNewTab, handler);
        },
        onOpenLink: listener => {
            const handler = (_event: unknown, url: string) => listener(url);
            ipcRenderer.on(IPC_CHANNELS.browserOpenLink, handler);
            return () => void ipcRenderer.removeListener(IPC_CHANNELS.browserOpenLink, handler);
        },
        onControlRequested: listener => {
            const handler = (_event: unknown, chatId: string) => listener(chatId);
            ipcRenderer.on(IPC_CHANNELS.browserControlRequested, handler);
            return () => void ipcRenderer.removeListener(IPC_CHANNELS.browserControlRequested, handler);
        },
        setActiveChat: chatId => ipcRenderer.invoke(IPC_CHANNELS.browserActiveChat, chatId),
        setPanelContext: context => ipcRenderer.invoke(IPC_CHANNELS.browserPanelContext, context),
        freeze: () => ipcRenderer.invoke(IPC_CHANNELS.browserFreeze),
        compactPreview: true,
        independentPreview: true,
        setLinkDestinations: destinations => ipcRenderer.invoke(IPC_CHANNELS.browserLinkPreference, destinations),
        setDownloads: preferences => ipcRenderer.invoke(IPC_CHANNELS.browserDownloads, preferences),
        onDownload: listener => {
            const handler = (_event: unknown, notice: DownloadNotice) => listener(notice);
            ipcRenderer.on(IPC_CHANNELS.browserDownloaded, handler);
            return () => void ipcRenderer.removeListener(IPC_CHANNELS.browserDownloaded, handler);
        },
        showDownload: id => ipcRenderer.invoke(IPC_CHANNELS.browserShowDownload, id),
        clearBrowsingData: choice => ipcRenderer.invoke(IPC_CHANNELS.browserClearData, choice),
        device: {
            open: target => ipcRenderer.invoke(IPC_CHANNELS.deviceBrowserOpen, target),
            command: (target, command) => ipcRenderer.invoke(IPC_CHANNELS.deviceBrowserCommand, target, command),
            annotation: (target, command) => ipcRenderer.invoke(IPC_CHANNELS.deviceBrowserAnnotation, target, command),
            onAnnotationResult: listener => {
                const handler = (_event: unknown, ...values: Parameters<typeof listener>) => listener(...values);
                ipcRenderer.on(IPC_CHANNELS.deviceBrowserAnnotationResult, handler);
                return () => void ipcRenderer.removeListener(IPC_CHANNELS.deviceBrowserAnnotationResult, handler);
            },
            freeze: target => ipcRenderer.invoke(IPC_CHANNELS.deviceBrowserFreeze, target),
            onState: listener => {
                const handler = (_event: unknown, ...values: Parameters<typeof listener>) => listener(...values);
                ipcRenderer.on(IPC_CHANNELS.deviceBrowserState, handler);
                return () => void ipcRenderer.removeListener(IPC_CHANNELS.deviceBrowserState, handler);
            },
            onRouteChanged: listener => {
                const handler = (_event: unknown, target: Parameters<typeof listener>[0]) => listener(target);
                ipcRenderer.on(IPC_CHANNELS.deviceBrowserRouteChanged, handler);
                return () => void ipcRenderer.removeListener(IPC_CHANNELS.deviceBrowserRouteChanged, handler);
            },
        },
    },
    titlePointer: () => ipcRenderer.invoke(IPC_CHANNELS.titlePointer),
    platform: process.platform as DesktopBridge['platform'],
    ...(ipcRenderer.sendSync(IPC_CHANNELS.cliInstallAvailable) === true && {
        cliInstaller: {
            installed: () => ipcRenderer.invoke(IPC_CHANNELS.cliInstalled),
            install: () => ipcRenderer.invoke(IPC_CHANNELS.installCli),
        },
    }),
    material: process.argv.includes(WINDOW_MATERIAL_ARGUMENT),
    nativeScroll: {
        available: ipcRenderer.sendSync(IPC_CHANNELS.nativeScrollAvailable) === true,
        snapshot: () => ipcRenderer.sendSync(IPC_CHANNELS.nativeScrollSnapshot),
        subscribe: listener => {
            const handler = (_event: unknown, record: NativeScrollRecord) => listener(record);

            ipcRenderer.on(IPC_CHANNELS.nativeScroll, handler);

            return () => void ipcRenderer.removeListener(IPC_CHANNELS.nativeScroll, handler);
        },
    },
    getLocale: () => ipcRenderer.invoke(IPC_CHANNELS.getLocale),
    setLocale: choice => ipcRenderer.invoke(IPC_CHANNELS.setLocale, choice),
    onLocaleChange: listener => {
        const handler = (_event: unknown, snapshot: import('../shared/locale').LocaleSnapshot) => listener(snapshot);
        ipcRenderer.on(IPC_CHANNELS.localeChanged, handler);
        return () => void ipcRenderer.removeListener(IPC_CHANNELS.localeChanged, handler);
    },
    setThemeSource: theme => ipcRenderer.invoke(IPC_CHANNELS.setThemeSource, theme),
    ...((process.platform === 'darwin' || process.platform === 'win32') &&
        ({
            nativeActivity: {
                update: snapshot => ipcRenderer.invoke(IPC_CHANNELS.nativeActivity, snapshot),
                notify: notification => ipcRenderer.invoke(IPC_CHANNELS.nativeActivityNotify, notification),
                onOpen: listener => {
                    const handler = (_event: Electron.IpcRendererEvent, value: unknown) => {
                        const target = parseNativeActivityTarget(value);
                        if (target) listener(target);
                    };
                    ipcRenderer.on(IPC_CHANNELS.nativeActivityOpen, handler);
                    return () => void ipcRenderer.removeListener(IPC_CHANNELS.nativeActivityOpen, handler);
                },
                onOpenSettings: listener => {
                    const handler = () => listener();
                    ipcRenderer.on(IPC_CHANNELS.nativeActivityOpenSettings, handler);
                    return () => void ipcRenderer.removeListener(IPC_CHANNELS.nativeActivityOpenSettings, handler);
                },
                capabilities: () => ipcRenderer.invoke(IPC_CHANNELS.nativeActivityCapabilities),
                onCapabilitiesChange: listener => {
                    const handler = (
                        _event: Electron.IpcRendererEvent,
                        value: import('../shared/nativeActivity').NativeActivityCapabilities
                    ) => {
                        if (
                            typeof value === 'object' &&
                            value !== null &&
                            typeof value.tray === 'boolean' &&
                            typeof value.notch === 'boolean' &&
                            typeof value.dynamicIsland === 'boolean'
                        )
                            listener(value);
                    };
                    ipcRenderer.on(IPC_CHANNELS.nativeActivityCapabilitiesChanged, handler);
                    return () =>
                        void ipcRenderer.removeListener(IPC_CHANNELS.nativeActivityCapabilitiesChanged, handler);
                },
                setPopoverSize: size => ipcRenderer.invoke(IPC_CHANNELS.activityPopoverSize, size),
                hidePopover: () => ipcRenderer.invoke(IPC_CHANNELS.activityPopoverHide),
                openApp: options => ipcRenderer.invoke(IPC_CHANNELS.activityPopoverOpenApp, options),
            },
        } satisfies Pick<DesktopBridge, 'nativeActivity'>)),
    showNotification: notification => ipcRenderer.invoke(IPC_CHANNELS.showNotification, notification),
    onNotificationClick: listener => {
        const handler = (_event: unknown, value: unknown) => {
            if (typeof value !== 'object' || value === null) return;
            const { projectId, chatId, daemonId } = value as Record<string, unknown>;
            if (typeof projectId === 'string' && typeof chatId === 'string') {
                listener({
                    projectId,
                    chatId,
                    ...(typeof daemonId === 'string' && { daemonId }),
                });
            }
        };

        ipcRenderer.on(IPC_CHANNELS.notificationClicked, handler);
        return () => void ipcRenderer.removeListener(IPC_CHANNELS.notificationClicked, handler);
    },
    notificationFailureDetails: true,
    onNotificationFailure: listener => {
        const handler = (_event: unknown, value: unknown) => {
            if (typeof value !== 'object' || value === null) return listener();
            const { title, body, projectId, chatId, kind } = value as Record<string, unknown>;
            if (
                typeof title === 'string' &&
                typeof body === 'string' &&
                typeof projectId === 'string' &&
                typeof chatId === 'string'
            ) {
                listener({
                    title,
                    body,
                    projectId,
                    chatId,
                    ...(kind === 'completion' || kind === 'attention' || kind === 'failure' ? { kind } : {}),
                });
            } else listener();
        };
        ipcRenderer.on(IPC_CHANNELS.notificationFailed, handler);
        return () => void ipcRenderer.removeListener(IPC_CHANNELS.notificationFailed, handler);
    },
    chooseDirectories: () => ipcRenderer.invoke(IPC_CHANNELS.chooseDirectories),
    saveMarkdown: (filename, content) => ipcRenderer.invoke(IPC_CHANNELS.saveMarkdown, filename, content),
    remote,
    backends,
    speech,
    onDaemonChange: listener => {
        const handler = (_event: unknown, address: unknown) => {
            if (
                typeof address === 'object' &&
                address !== null &&
                typeof (address as { url?: unknown }).url === 'string' &&
                typeof (address as { token?: unknown }).token === 'string'
            ) {
                const value = address as { url: string; token: string; daemonId?: unknown };
                listener({
                    url: value.url,
                    token: value.token,
                    ...(typeof value.daemonId === 'string' && { daemonId: value.daemonId }),
                });
            }
        };

        ipcRenderer.on(IPC_CHANNELS.daemonChanged, handler);

        return () => void ipcRenderer.removeListener(IPC_CHANNELS.daemonChanged, handler);
    },
    onResume: listener => {
        const handler = () => listener();
        ipcRenderer.on(IPC_CHANNELS.resume, handler);
        return () => void ipcRenderer.removeListener(IPC_CHANNELS.resume, handler);
    },
    ready: () => ipcRenderer.invoke(IPC_CHANNELS.ready),
    restartToUpdate: () => ipcRenderer.invoke(IPC_CHANNELS.restartToUpdate),
    checkForUpdates: () => ipcRenderer.invoke(IPC_CHANNELS.checkForUpdates),
    replaceDaemon: () => ipcRenderer.invoke(IPC_CHANNELS.replaceDaemon),
    setReleaseChannel: channel => ipcRenderer.invoke(IPC_CHANNELS.setReleaseChannel, channel),
    getUpdateStatus: async () => {
        const status = parseUpdateStatus(await ipcRenderer.invoke(IPC_CHANNELS.getUpdateStatus));

        if (!status) throw new Error('The main process sent no update status');

        return status;
    },
    onUpdateStatus: listener => {
        const handler = (_event: unknown, value: unknown) => {
            const status = parseUpdateStatus(value);

            if (status) listener(status);
        };

        ipcRenderer.on(IPC_CHANNELS.updateStatus, handler);

        return () => void ipcRenderer.removeListener(IPC_CHANNELS.updateStatus, handler);
    },
    onFindCommand: listener => {
        const handler = (_event: unknown, command: unknown) => {
            if (command === 'open' || command === 'next' || command === 'previous') listener(command as FindCommand);
        };

        ipcRenderer.on(IPC_CHANNELS.findCommand, handler);

        return () => void ipcRenderer.removeListener(IPC_CHANNELS.findCommand, handler);
    },
    onAppCommand: listener => {
        const handler = (_event: unknown, command: unknown) => {
            if (command === 'addSpace') listener(command as AppCommand);
        };

        ipcRenderer.on(IPC_CHANNELS.appCommand, handler);

        return () => void ipcRenderer.removeListener(IPC_CHANNELS.appCommand, handler);
    },
    getOpenApps: () => ipcRenderer.invoke(IPC_CHANNELS.openApps),
    openPath: (path, app) => ipcRenderer.invoke(IPC_CHANNELS.openPath, path, app),
    confirmSpaceFolderRemoval: edit => invokePlain(IPC_CHANNELS.confirmSpaceFolderRemoval, edit),
    confirmSpaceDeletion: space => invokePlain(IPC_CHANNELS.confirmSpaceDeletion, space),
    readClipboardFiles: () => ipcRenderer.invoke(IPC_CHANNELS.clipboardFiles),
    writeClipboardFiles: paths => ipcRenderer.invoke(IPC_CHANNELS.copyFiles, paths),
    pasteClipboardFiles: (folder, items) => ipcRenderer.invoke(IPC_CHANNELS.pasteFiles, folder, items),
    computerInfo: () => ipcRenderer.invoke(IPC_CHANNELS.computerInfo),
    mcpOAuth: {
        begin: () => invokePlain(IPC_CHANNELS.mcpOAuthBegin),
        complete: input => invokePlain(IPC_CHANNELS.mcpOAuthComplete, input),
        cancel: sessionId => invokePlain(IPC_CHANNELS.mcpOAuthCancel, sessionId),
    },
    ...(daemon && { daemon }),
};

contextBridge.exposeInMainWorld('desktop', desktop);
