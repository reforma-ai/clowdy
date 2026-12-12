import { FileSystemError } from '@clowdy/file-manager/provider';

import { HttpTransport } from './httpTransport';
import { type ProjectFileSystem, type Transport, TransportError } from './transport';

import type { DesktopBridge } from '../../shared/bridge';

export type DaemonConfig =
    | ({ kind: 'daemon' } & NonNullable<DesktopBridge['daemon']>)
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

const noDaemon = () => Promise.reject(new TransportError('No daemon is configured'));

/** A file system whose every request fails, as the daemon's would while it is out of reach. */
const noFiles = (): ProjectFileSystem => {
    const fail = () => Promise.reject(new FileSystemError('Unavailable', 'No daemon is configured'));

    return { list: fail, read: fail, write: fail, createDirectory: fail, move: fail, copy: fail, delete: fail };
};

/** Answers every request with a failure, so the UI shows its "cannot reach" screen like for any unreachable daemon. */
const unconfigured: Transport = {
    getRootSnapshot: noDaemon,
    getProjectSnapshot: noDaemon,
    getProjectsInfo: noDaemon,
    getFolderGit: noDaemon,
    getGitHead: noDaemon,
    getGitStatus: noDaemon,
    getGitChanges: noDaemon,
    getGitFile: noDaemon,
    getGitViewed: noDaemon,
    setGitViewed: noDaemon,
    clearGitViewed: noDaemon,
    commitGit: noDaemon,
    discardGit: noDaemon,
    initGit: noDaemon,
    getGitHubAccount: noDaemon,
    getGitHubAppStatus: noDaemon,
    startGitHubAppAuthorization: noDaemon,
    cancelGitHubAppAuthorization: noDaemon,
    disconnectGitHubApp: noDaemon,
    getGitHubRepositoryAccess: noDaemon,
    setGitHubRepositoryAccessMode: noDaemon,
    getGitHubSetup: noDaemon,
    installGitHubTool: noDaemon,
    startGitHubSignIn: noDaemon,
    cancelGitHubSignIn: noDaemon,
    getGitLabSetup: noDaemon,
    installGitLab: noDaemon,
    startGitLabSignIn: noDaemon,
    cancelGitLabSignIn: noDaemon,
    addGitLabHost: noDaemon,
    removeGitLabHost: noDaemon,
    getGitLabAccount: noDaemon,

    publishGit: noDaemon,
    generateGitMessage: noDaemon,
    createGitPullRequest: noDaemon,
    fetchGit: noDaemon,
    pullGit: noDaemon,
    pushGit: noDaemon,
    syncGit: noDaemon,
    getGitCloneTarget: noDaemon,
    cloneGit: noDaemon,
    updateGit: noDaemon,
    abortGit: noDaemon,
    getGitBranches: noDaemon,
    deleteGitBranch: noDaemon,
    switchGitBranch: noDaemon,
    listGitStashes: noDaemon,
    getGitStashFile: noDaemon,
    getGitStashDiff: noDaemon,
    restoreGitStash: noDaemon,
    deleteGitStash: noDaemon,
    createGitBranch: noDaemon,
    branchMergeGit: noDaemon,
    getProjectWorktrees: noDaemon,
    getGitPullRequest: noDaemon,
    getGitBranchPullRequests: noDaemon,
    setGitPullRequestArchived: noDaemon,
    getChatWorkspaceRemoval: noDaemon,
    subscribe: () => () => undefined,
    command: noDaemon,
    getPromptSuggestion: noDaemon,
    getItems: noDaemon,
    uploadTaskAttachment: noDaemon,
    getTaskAttachment: noDaemon,
    getTaskDetail: noDaemon,
    getTaskDetailByKey: noDaemon,
    getTaskComments: noDaemon,
    getArchivedTasks: noDaemon,
    getDocsTree: noDaemon,
    getProjectFiles: noDaemon,
    resolvePath: noDaemon,
    fileSystem: noFiles,
    uploadAttachment: noDaemon,
    getAttachment: noDaemon,
    getToolImage: noDaemon,
    deleteAttachment: noDaemon,
    getAnnotationDraftState: noDaemon,
    replaceAnnotationDraftState: noDaemon,
    deleteAnnotationDraft: noDaemon,
    getAnnotationDraft: noDaemon,
    acquireAnnotationCapture: noDaemon,
    getAnnotationCaptureStatus: noDaemon,
    getAnnotationCapture: noDaemon,
    releaseAnnotationCapture: noDaemon,
    cancelAnnotationCapture: noDaemon,
    uploadAnnotationImage: noDaemon,
    getAnnotationImage: noDaemon,
    getProjectIcon: noDaemon,
    getSkills: noDaemon,
    getMcp: noDaemon,
    createMcpProviderConfig: noDaemon,
    getBriefbackStatus: noDaemon,
    checkBriefbackUpdate: noDaemon,
    installBriefback: noDaemon,
    getHealth: noDaemon,
    getArchiveRetention: noDaemon,
    getDatabaseInfo: noDaemon,
    getBackendWorker: noDaemon,
    pairBackendWorker: noDaemon,
    leaveBackendWorker: noDaemon,
    linkProjectToBackend: noDaemon,
    unlinkProjectFromBackend: noDaemon,
    compactDatabase: noDaemon,
    getPowerSettings: noDaemon,
    getBrowserSettings: noDaemon,
    setBrowserSiteAccess: noDaemon,
    setBrowserEnabled: noDaemon,
    getPullRequestAttribution: noDaemon,
    previewArchiveRetention: noDaemon,
    setArchiveRetention: noDaemon,
    setPullRequestAttribution: noDaemon,
    setSleepMode: noDaemon,
    getAgents: noDaemon,
    getAgentModels: noDaemon,
    listTerminals: noDaemon,
    createTerminal: noDaemon,
    createSignInTerminal: noDaemon,
    closeTerminal: noDaemon,
    listServers: noDaemon,
    startServer: noDaemon,
    stopServer: noDaemon,
    openTerminal: (_id, handlers) => {
        handlers.onGone();

        return { write: () => false, resize: () => undefined, close: () => undefined };
    },
};

export async function createTransport(config: DaemonConfig): Promise<Transport> {
    if (config.kind === 'daemon') return new HttpTransport(config);

    // `import.meta.env.DEV` is `false` in the packaged app's build, which drops this branch and the fixture modules with it.
    if (import.meta.env.DEV && config.kind === 'fixtures') {
        const { createFixtureTransport, fixtureOptions } = await import('./fixtures');

        return createFixtureTransport(fixtureOptions(config.search));
    }

    return unconfigured;
}
