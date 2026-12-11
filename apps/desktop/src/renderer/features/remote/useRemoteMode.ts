import { remoteEnvironments } from './remoteStore';

export interface RemoteMode {
    /** The window works on a remote environment: the daemon, and every path it names, are on another machine. */
    remote: boolean;
    /** The remote environment's name, for a hint that says where a path is. */
    environmentName: string | undefined;
}

/** Where the daemon is, read from the window's remote environments, which a component and a modal outside the React tree read alike. */
export function remoteMode(): RemoteMode {
    return { remote: remoteEnvironments.remote, environmentName: remoteEnvironments.environmentName };
}

/**
 * Whether the daemon is remote. The one question every guard of a local-only action asks (the system's folder dialog, Open with, the file clipboard): a path
 * this computer resolves is not the path the daemon would. A component that calls it draws again when the environment changes.
 */
export function useRemoteMode(): RemoteMode {
    return remoteMode();
}

/**
 * The system's dialog for folders, or nothing where it would pick a folder of this computer for a daemon that runs elsewhere (and in a page that is not the desktop
 * app). Where there is none, the path is typed, a new project is made on the server, or a repository is cloned there: all three go through the daemon.
 */
export function nativeFolderDialog(): (() => Promise<string[]>) | undefined {
    return remoteEnvironments.remote ? undefined : window.desktop?.chooseDirectories;
}
