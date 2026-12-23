import { FileSystemError } from '@clowdy/file-manager/provider';

import { HttpTransport } from './httpTransport';
import { type ProjectFileSystem, type Transport, TransportError } from './transport';

import type { DesktopBridge } from '../bridge/bridge';

export type DaemonConfig =
    | ({ kind: 'daemon'; isLocal?: boolean } & NonNullable<DesktopBridge['daemon']>)
    /** The page's address, whose switches `fixtureOptions` (`./fixtures`) reads. */
    | { kind: 'fixtures'; search: string }
    | { kind: 'none' };

/**
 * Where the UI gets its data, in order of precedence:
 * 1. `window.desktop.daemon`, which the desktop shell fills in;
 * 2. `?daemon=<url>&token=<token>` in the page URL;
 * 3. in development only, `?fixtures`: scripted data in memory, with the switches `fixtureOptions` (`./fixtures`) reads;
 * 4. nothing: the UI shows that it cannot reach a daemon.
 */
export function resolveDaemonConfig(search: string, bridge?: NonNullable<DesktopBridge['daemon']>): DaemonConfig {
    if (bridge) return { kind: 'daemon', ...bridge };

    const params = new URLSearchParams(search);
    const url = params.get('daemon');

    if (url) return { kind: 'daemon', url, token: params.get('token') ?? '' };

    if (import.meta.env.DEV && params.has('fixtures')) return { kind: 'fixtures', search };

    return { kind: 'none' };
}

/** Creates a fail-closed Transport whose every request rejects with `message` (never falls back to another daemon). */
export function createUnavailableTransport(message = 'No daemon is configured', isLocal = true): Transport {
    const fail = () => Promise.reject(new TransportError(message));
    const failFiles = (): ProjectFileSystem => {
        const rejectFile = () => Promise.reject(new FileSystemError('Unavailable', message));

        return {
            list: rejectFile,
            read: rejectFile,
            write: rejectFile,
            createDirectory: rejectFile,
            move: rejectFile,
            copy: rejectFile,
            delete: rejectFile,
        };
    };

    return {
        isLocal,
        getRootSnapshot: fail,
        getProjectSnapshot: fail,
        getProjectsInfo: fail,
        getFolderRemovalPreview: fail,
        getFolderGit: fail,
        getGitHead: fail,
        getGitStatus: fail,
        getGitHistory: fail,
        getGitAvatar: fail,
        getGitChanges: fail,
        getGitFile: fail,
        getGitViewed: fail,
        setGitViewed: fail,
        clearGitViewed: fail,
        commitGit: fail,
        discardGit: fail,
        initGit: fail,
        getGitHubAccount: fail,
        getGitHubAppStatus: fail,
        startGitHubAppAuthorization: fail,
        cancelGitHubAppAuthorization: fail,
        disconnectGitHubApp: fail,
        getGitHubRepositoryAccess: fail,
        setGitHubRepositoryAccessMode: fail,
        getGitHubSetup: fail,
        installGitHubTool: fail,
        startGitHubSignIn: fail,
        cancelGitHubSignIn: fail,
        getGitLabSetup: fail,
        installGitLab: fail,
        startGitLabSignIn: fail,
        cancelGitLabSignIn: fail,
        addGitLabHost: fail,
        removeGitLabHost: fail,
        getGitLabAccount: fail,
        publishGit: fail,
        generateGitMessage: fail,
        createGitPullRequest: fail,
        fetchGit: fail,
        pullGit: fail,
        pushGit: fail,
        syncGit: fail,
        getGitCloneTarget: fail,
        cloneGit: fail,
        updateGit: fail,
        abortGit: fail,
        getGitBranches: fail,
        deleteGitBranch: fail,
        switchGitBranch: fail,
        listGitStashes: fail,
        getGitStashFile: fail,
        getGitStashDiff: fail,
        restoreGitStash: fail,
        deleteGitStash: fail,
        createGitBranch: fail,
        branchMergeGit: fail,
        getProjectWorktrees: fail,
        getGitPullRequest: fail,
        getGitBranchPullRequests: fail,
        setGitPullRequestArchived: fail,
        getChatPullRequests: fail,
        linkChatPullRequest: fail,
        unlinkChatPullRequest: fail,
        getChatWorkspaceRemoval: fail,
        subscribe: () => () => undefined,
        command: fail,
        getPromptSuggestion: fail,
        getItems: fail,
        uploadTaskAttachment: fail,
        getTaskAttachment: fail,
        getTaskDetail: fail,
        getTaskDetailByKey: fail,
        getTaskComments: fail,
        getArchivedTasks: fail,
        getDocsTree: fail,
        getProjectFiles: fail,
        resolvePath: fail,
        fileSystem: failFiles,
        uploadAttachment: fail,
        getAttachment: fail,
        getToolImage: fail,
        deleteAttachment: fail,
        getAnnotationDraftState: fail,
        replaceAnnotationDraftState: fail,
        deleteAnnotationDraft: fail,
        getAnnotationDraft: fail,
        acquireAnnotationCapture: fail,
        getAnnotationCaptureStatus: fail,
        getAnnotationCapture: fail,
        releaseAnnotationCapture: fail,
        cancelAnnotationCapture: fail,
        uploadAnnotationImage: fail,
        getAnnotationImage: fail,
        updateChatReadState: fail,
        upsertComposerDraft: fail,
        deleteComposerDraft: fail,
        upsertNewChatDraft: fail,
        deleteNewChatDraft: fail,
        saveProjectUiOrder: fail,
        getProjectIcon: fail,
        getSkills: fail,
        getMcp: fail,
        createMcpProviderConfig: fail,
        probeMcp: fail,
        startMcpOAuth: fail,
        finishMcpOAuth: fail,
        signOutMcp: fail,
        getBriefbackStatus: fail,
        checkBriefbackUpdate: fail,
        installBriefback: fail,
        getHealth: fail,
        getArchiveRetention: fail,
        getDatabaseInfo: fail,
        getBackendWorker: fail,
        listPhysicalClientTrustRequests: fail,
        showPhysicalClientTrustCode: fail,
        pairBackendWorker: fail,
        leaveBackendWorker: fail,
        linkProjectToBackend: fail,
        compactDatabase: fail,
        getPowerSettings: fail,
        getBrowserSettings: fail,
        setBrowserSiteAccess: fail,
        setBrowserEnabled: fail,
        getGitAutoSync: fail,
        setGitAutoSync: fail,
        getPullRequestAttribution: fail,
        previewArchiveRetention: fail,
        setArchiveRetention: fail,
        setPullRequestAttribution: fail,
        setSleepMode: fail,
        getAgents: fail,
        getAgentModels: fail,
        listTerminals: fail,
        createTerminal: fail,
        createSignInTerminal: fail,
        closeTerminal: fail,
        listServers: fail,
        startServer: fail,
        stopServer: fail,
        openTerminal: (_id, handlers) => {
            handlers.onGone();

            return { write: () => false, resize: () => undefined, close: () => undefined };
        },
    };
}

const unconfigured: Transport = createUnavailableTransport('No daemon is configured', true);

export async function createTransport(config: DaemonConfig): Promise<Transport> {
    if (config.kind === 'daemon') return new HttpTransport(config);

    // `import.meta.env.DEV` is `false` in the packaged app's build, which drops this branch and the fixture modules with it.
    if (import.meta.env.DEV && config.kind === 'fixtures') {
        const { createFixtureTransport, fixtureOptions } = await import('./fixtures');

        return createFixtureTransport(fixtureOptions(config.search));
    }

    return unconfigured;
}
