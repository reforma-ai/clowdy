import { toast } from '@clowdy/components/Toast';
import { useEffect, useMemo } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useOptionalRootStore } from '../../stores/hooks';
import { isPlaceReady, type Place } from '../sidePanel/currentPlace';
import { type AddServerResult, addServer } from './addServer';
import {
    type OpenMode,
    openServer,
    type ServerContext,
    type ServerResult,
    type StartOptions,
    showServerOutput,
    startServer,
    stopServer,
    whyNotOpen,
} from './serverActions';
import {
    type PlaceServers,
    SERVERS_REMOTE_NOTE,
    type ServerPlaceKey,
    serversAreRemote,
    serversOf,
} from './serversStore';

import type { ProjectId, ServerInfo } from '@clowdy/protocol';

/** What a surface does with its servers, each bound to the project and place the surface shows. They never throw: a refusal is a result, and a toast where the person needs to know. */
export interface ServerActions {
    canEdit?: boolean;
    /** Play: starts the server and waits, in a toast with a bar, until it answers. A command with no address is not waited for: its terminal is shown. */
    start: (server: ServerInfo, options?: StartOptions) => Promise<ServerResult>;
    /** Stop. */
    stop: (server: ServerInfo) => Promise<ServerResult>;
    /** Opens the server's own address: in the selected tab of the Browser panel (`navigate`, from the panel's empty tab) or in a new tab of it (`browser-new-tab` from a browser draft, or `new-tab` from elsewhere respecting preferences). */
    open: (server: ServerInfo, mode: OpenMode) => Promise<ServerResult>;
    /** Why `open` would do nothing, as a phrase for a tooltip, or `undefined` when it would open. */
    whyNotOpen: (server: ServerInfo) => string | undefined;
    /** Show output: the server's terminal, chosen in the Terminal tab, which is shown. */
    showOutput: (server: ServerInfo) => Promise<ServerResult>;
    /**
     * Add server: opens the launch file of the place in the Files tab, making `.clowdy/launch.json` with one example when there is none. A list that has servers opens its file the same
     * way from its settings button, with a `failure` that names that instead.
     */
    addServer: (failure?: string) => Promise<AddServerResult>;
}

/** What a surface draws of the servers of a place. */
export interface ServersView {
    /**
     * Why there is nothing to show instead of rows and buttons: the daemon is on a remote host, where preview servers are not available (`SERVERS_REMOTE_NOTE`). The surface says it and draws no row, no
     * button and no hint. `undefined` otherwise.
     */
    explanation: string | undefined;
    /**
     * The place's servers: its rows, its file problems and whether the last read failed (`stale`). Not there while there is nothing to read: on a
     * remote host, with no project, and for a worktree that is not made yet.
     */
    servers: PlaceServers | undefined;
    actions: ServerActions;
}

const NO_PROJECT = 'No project is open';

/**
 * The servers of a place of a project, read for as long as the component is drawn (the store counts the readers, so the empty browser tab, its popover and the Info tab are one reader of one
 * list, polled every couple of seconds while the window is visible), and the actions on them. Nothing is read or asked of the daemon on a remote host, and the view then carries the
 * explanation to show in place of the rows.
 *
 * `place` is the folder and the worktree of the chat the surface belongs to (`chatPlace`, `currentPlace`), so every chat of a worktree shows the same servers. Read it from inside an observer.
 */
export function useServers(projectId: ProjectId | undefined, place: Place | undefined): ServersView {
    const root = useOptionalRootStore();
    const transport = usePlaceTransport();
    const remote = serversAreRemote(transport);
    const store = serversOf(transport);
    const key: ServerPlaceKey | undefined =
        !remote && projectId && place && isPlaceReady(place)
            ? { projectId, folderId: place.folder.id, ...(place.workspace && { workspaceId: place.workspace.id }) }
            : undefined;
    const servers = key && store.of(key);

    useEffect(() => (servers ? store.observe(servers.key) : undefined), [store, servers]);

    // A place is made again for every render (`chatPlace`), but its folder and its worktree are the store's own objects, so these change only when the data does.
    const folder = place?.folder;
    const workspace = place?.workspace;
    const actions = useMemo<ServerActions>(() => {
        const context: ServerContext | undefined =
            root && projectId && folder
                ? { root, projectId, place: workspace ? { folder, workspace } : { folder }, transport }
                : undefined;
        const without = (message: string): Promise<{ ok: false; message: string }> =>
            Promise.resolve({ ok: false, message });

        return {
            start: (server, options) => (context ? startServer(context, server, options) : without(NO_PROJECT)),
            stop: server => (context ? stopServer(context, server) : without(NO_PROJECT)),
            open: (server, mode) => (root ? openServer(root, projectId, server, mode, transport) : without(NO_PROJECT)),
            whyNotOpen: server => whyNotOpen(projectId, server, root?.browserSettings.enabled ?? false, transport),
            showOutput: server => (context ? showServerOutput(context, server) : without(NO_PROJECT)),
            addServer: failure => (context ? addServer(context, failure) : without(NO_PROJECT)),
        };
    }, [root, projectId, folder, workspace, transport]);

    return {
        explanation: remote ? SERVERS_REMOTE_NOTE : undefined,
        servers,
        actions,
    };
}
