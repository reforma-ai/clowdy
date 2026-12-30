import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Play } from '@clowdy/icons/12';
import { openExternalUrl } from '@clowdy/lib/externalLink';
import { when } from 'mobx';

import { isLocalAddress } from '../../bridge/linkDestinations';
import { TransportError } from '../../daemon/transport';
import { displayError } from '../../shared/i18nDaemon';
import { browserPreference } from '../browser/browserPreference';
import { openOnBoundDevice } from '../browser/deviceBrowser';
import { isPlaceReady, type Place } from '../sidePanel/currentPlace';
import { terminalsStoreOf } from '../terminal/useTerminalsStore';
import { askServerInputs } from './ServerInputDialog';
import { type ServerPlaceKey, serversOf } from './serversStore';

import type { ProjectId, ServerInfo } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { RootStore } from '../../stores';

/** Where the actions of a surface act: the window's store, and the project and place whose servers the surface shows. */
export interface ServerContext {
    root: RootStore;
    projectId: ProjectId;
    place: Place;
    transport?: Transport;
}

/** How an action ended: `message` is one phrase with no period, for a place on the surface that has none of its own (a title, a tooltip). A refusal that was already told in a toast is told again here. */
export type ServerResult = { ok: true } | { ok: false; message: string; cancelled?: true };

const done: ServerResult = { ok: true };
const refused = (message: string): ServerResult => ({ ok: false, message });

/** How long a start waits for the server to answer on its port before it lets go of the toast; the row goes on saying `starting`. */
export const START_WAIT_MS = 60_000;

/** What a start does besides starting. */
export interface StartOptions {
    /** Show the server's terminal as soon as it is made, whether or not the server has an address to wait for. */
    showOutput?: boolean;
}

/** The place of a context as the store keys it. */
export const serverKeyOf = ({ projectId, place }: ServerContext): ServerPlaceKey => ({
    projectId,
    folderId: place.folder.id,
    ...(place.workspace && { workspaceId: place.workspace.id }),
});

/** Why a start or a stop was refused, as one phrase: what the daemon's refusal means to a person, not its own sentence, which names the daemon's terms. */
export function serverFailure(error: unknown, action: 'start' | 'stop'): string {
    if (!(error instanceof TransportError)) return displayError(error);

    const { reason, port } = (typeof error.details === 'object' && error.details !== null ? error.details : {}) as {
        reason?: unknown;
        port?: unknown;
    };
    const named = typeof port === 'number' ? m.desktop_workspace_server_port({ port }) : m.desktop_server_the_port();

    if (reason === 'external')
        return action === 'start'
            ? m.desktop_workspace_server_port_used({ named })
            : m.desktop_workspace_server_port_other({ named });

    if (reason === 'limit') return m.desktop_workspace_too_many_terminals_are_running_text();

    // A 404 is the entry that no file lists, which the daemon marks (`unlisted`), or the place of the server: a worktree that was removed, a folder or a project that is gone. The daemon names
    // its ids in that sentence, so the place has a phrase of its own.
    if (error.status === 404)
        return reason === 'unlisted'
            ? m.desktop_workspace_this_server_is_no_longer_in_the_launch_files_text()
            : m.desktop_workspace_the_place_of_this_server_is_gone_text();

    // The entry's own problem, as the daemon words it, is what to show for an entry that cannot run.
    return displayError(error);
}

/**
 * Collects declared inputs before starting. A toast with a bar shows the wait until the server answers on its port (or, with no port, as soon as it lives), and ends in a note that it
 * runs or in the reason it did not. An entry with no address at all is a command: its terminal is shown, and nothing is waited for. While the toast is up the place is read as if a surface drew it, so the wait sees the server come up even when the surface that pressed Play has gone.
 * Resolves when the toast has ended; a server that is still starting after `START_WAIT_MS` leaves the toast, and its row goes on saying so.
 */
export async function startServer(
    context: ServerContext,
    server: ServerInfo,
    options: StartOptions = {}
): Promise<ServerResult> {
    const transport =
        context.transport ??
        context.root.transportFor({ projectId: context.projectId, workspaceId: context.place.workspace?.id });

    if (!isPlaceReady(context.place)) return refused('The worktree is not made yet');

    const { name } = server;
    const input = server.inputPrompt && (await askServerInputs(name, server.inputPrompt));
    if (server.inputPrompt && !input) return { ok: false, cancelled: true, message: m.common_cancel() };

    const store = serversOf(transport);
    const key = serverKeyOf(context);
    const servers = store.of(key);
    const release = store.observe(key);
    const title = m.desktop_workspace_server_start_named({ name });
    const progress = toast.progress({ title, icon: Play, initialValue: null });

    try {
        let started: ServerInfo;

        try {
            started = await store.start(key, name, input);
        } catch (error) {
            const message = serverFailure(error, 'start');

            toast.error({ title: m.desktop_workspace_server_start_failed_named({ name }), message });

            return refused(message);
        }

        // A command that names no address (`bun install`) has nothing to wait for and nothing to open in the browser: what the person is waiting to see is its output, in the terminal it runs in.
        // A surface that is the terminals' own (`showOutput`) wants it for a server with an address too, at once, while the wait for the address goes on.
        if (started.url === null || options.showOutput) await showServerOutput(context, started);
        else void terminalsStoreOf(transport).reload(context.projectId);

        if (started.url === null) return done;

        // A server with no port is alive as soon as it is started, and a daemon that says so has nothing more to wait for.
        if (started.status === 'running') {
            toast.success({ message: `${name} is running` });

            return done;
        }

        // The list was read again after the start, so what it says now is the daemon's, unless that read failed: then the wait goes on until one succeeds.
        // An entry that cannot run may repeat the name of the one that runs; it is never the one that was started.
        const current = () =>
            servers.rows.find(candidate => candidate.server.name === name && candidate.server.status !== 'invalid')
                ?.server;
        const answered = () => !servers.stale && servers.settled && current()?.status !== 'starting';
        const waited = await when(answered, { timeout: START_WAIT_MS }).then(
            () => true,
            () => false
        );

        if (!waited) return refused(m.desktop_server_still_starting());

        const row = current();

        if (row?.status === 'running') {
            toast.success({ message: `${name} is running` });

            return done;
        }

        // It ran to its end before its address answered (a launcher that starts the real thing in the background): its output says what happened, and there is nothing to open.
        if (row?.status === 'finished') {
            await showServerOutput(context, row);

            return refused(`${name} finished before it answered`);
        }

        if (row?.status === 'failed' || row?.status === 'external') {
            const message = row.problem ?? m.desktop_workspace_the_server_did_not_start_text();

            toast.error({
                title: `${name} did not start`,
                message,
                ...(row.terminalId !== null &&
                    context.root.ui.hasPanelTab('terminal') && {
                        action: {
                            get label() {
                                return m.desktop_workspace_show_output();
                            },
                            onPress: () => void showServerOutput(context, row),
                        },
                    }),
            });

            return refused(message);
        }

        return refused(m.desktop_server_stopped());
    } finally {
        progress.close();
        release();
    }
}

/** Ends a server and its process tree. A refusal is a toast and a result; a server that is not running is answered as it is. */
export async function stopServer(context: ServerContext, server: ServerInfo): Promise<ServerResult> {
    const transport =
        context.transport ??
        context.root.transportFor({ projectId: context.projectId, workspaceId: context.place.workspace?.id });

    if (!isPlaceReady(context.place)) return refused('The worktree is not made yet');

    try {
        await serversOf(transport).stop(serverKeyOf(context), server.name);
        void terminalsStoreOf(transport).reload(context.projectId);

        return done;
    } catch (error) {
        const message = serverFailure(error, 'stop');

        toast.error({ title: m.desktop_stop_failed_named({ name: server.name }), message });

        return refused(message);
    }
}

/** Where an opened server goes: into the selected tab of the Browser panel (the surface is the panel's empty tab, which the address replaces), or into a new tab. Only 'new-tab' from outside the browser follows the link destination preference. */
export type OpenMode = 'navigate' | 'browser-new-tab' | 'new-tab';

/**
 * Why a server cannot be opened now, as one phrase for a tooltip, or nothing when it can: the window has no browser (the app's shell has one, a page in a plain browser does not), no project is
 * open, the daemon is remote (its `localhost` is not this computer's), the entry names no address, or nothing answers on it yet. With the built-in browser turned off the server opens in the
 * system browser, which every window has.
 */
export function whyNotOpen(
    projectId: ProjectId | undefined,
    server: ServerInfo,
    browserEnabled = true,
    transport?: Pick<Transport, 'isLocal'>
): string | undefined {
    if (browserEnabled && !window.desktop?.browser)
        return m.desktop_workspace_the_browser_is_available_in_the_desktop_app_text();

    if (projectId === undefined) return m.desktop_workspace_no_project_is_open_text();

    if (transport?.isLocal === false) return whyNotOpenRemoteServer(server);

    if (server.url === null) return m.desktop_workspace_this_server_has_no_address_text();

    // A link opens whether or not its port answers: the page it leads to says so.
    if (server.kind === 'link')
        return server.status === 'invalid' ? m.desktop_workspace_this_link_can_t_be_used_text() : undefined;

    if (server.status !== 'running' && server.status !== 'external')
        return m.desktop_workspace_this_server_is_not_answering_yet_text();

    return undefined;
}

export function whyNotOpenRemoteServer(
    server: ServerInfo,
    destination: 'desktop' | 'device' = 'desktop'
): string | undefined {
    if (!server.url) return m.desktop_workspace_this_server_has_no_address_text();
    const url = URL.parse(server.url);
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password)
        return m.desktop_workspace_this_link_can_t_be_used_text();
    if (destination === 'desktop' && isLocalAddress(url.href))
        return m.desktop_workspace_use_an_address_reachable_from_this_computer_text();
    if (server.kind === 'link')
        return server.status === 'invalid' ? m.desktop_workspace_this_link_can_t_be_used_text() : undefined;
    return server.status === 'running' || server.status === 'external'
        ? undefined
        : m.desktop_workspace_this_server_is_not_answering_yet_text();
}

/**
 * The Space and device a server belongs to. A project ID can also be that of an unrelated project on another device, so the transport names the device; without one, the place the window
 * shows does. Nothing when the device cannot be told.
 */
function serverBinding(root: RootStore, projectId: ProjectId, transport: Transport | undefined) {
    if (transport) {
        const session = root.sessionForTransport(transport);
        if (!session) return undefined;
        const uiProjectId = root.uiProjectIdFor(projectId, [session]);
        const binding = root.projectBindings(uiProjectId).find(({ daemonId }) => daemonId === session.daemonId);
        return binding && { uiProjectId, binding };
    }
    const shown = root.panelPlaceBinding();
    if (shown && root.selectedProjectId && [shown.project.id, root.selectedProjectId].includes(projectId))
        return { uiProjectId: root.selectedProjectId, binding: shown };
    const uiProjectId = root.uiProjectIdFor(projectId);
    const binding = root.panelPlaceBinding(uiProjectId);
    return binding && { uiProjectId, binding };
}

function couldNotOpenLink(): ServerResult {
    toast.error({
        get message() {
            return m.desktop_conversation_couldn_t_open_the_link();
        },
    });
    return refused('Couldn’t open the link');
}

/**
 * Opens the server's own address, as the daemon gives it in `url`, in the Browser panel: the selected tab loads it (`navigate`, from inside the panel on an empty tab), or a new tab does after
 * the panel is shown (`browser-new-tab` from a draft, or `new-tab` from outside the browser, respecting preferences). The window never builds a `localhost:port` address of its own. A no-op with the reason when `whyNotOpen` says so.
 * With the built-in browser turned off in Settings the address opens in the system browser, the way the window opens any link (main sends it there while the browser is off).
 */
export async function openServer(
    root: RootStore,
    projectId: ProjectId | undefined,
    server: ServerInfo,
    mode: OpenMode,
    transport?: Transport
): Promise<ServerResult> {
    const enabled = root.ui.hasPanelTab('browser');
    const target = projectId !== undefined ? serverBinding(root, projectId, transport) : undefined;
    // `localhost` is this computer's only for a server known to run here. This is settled before any preference can send the address to the system browser.
    const why = whyNotOpen(projectId, server, enabled, {
        isLocal: target?.binding.isLocal === true && transport?.isLocal !== false,
    });
    const browser = window.desktop?.browser;

    if (why !== undefined || projectId === undefined || server.url === null)
        return refused(why ?? m.desktop_workspace_this_server_has_no_address_text());

    // The address goes to the system browser when the built-in browser is off, and, from outside the panel, where the person sends such links (Settings → Browser). The window's own `open` is a link like any other: the main process takes it there.
    if (!enabled || (mode === 'new-tab' && browserPreference.destinationOf(server.url) === 'system')) {
        openExternalUrl(server.url, { features: 'noopener' });

        return done;
    }

    if (!browser) return refused('The browser is available in the desktop app');

    // The panel shows the tabs of one device. An address of any other would open out of sight, or on the wrong network.
    if (!target || root.panelPlaceBinding(target.uiProjectId)?.daemonId !== target.binding.daemonId)
        return couldNotOpenLink();

    if (openOnBoundDevice(root, target.uiProjectId, server.url)) return done;

    if (mode !== 'navigate') root.ui.forProject(target.uiProjectId).openSidePanelTab('browser');

    try {
        await browser.command(
            mode === 'navigate' ? { type: 'navigate', url: server.url } : { type: 'new', url: server.url }
        );

        return done;
    } catch {
        return couldNotOpenLink();
    }
}

/**
 * Shows the output of a server: its terminal, chosen in the Terminal tab of the place, which is shown. The terminal belongs to the daemon and may be younger than the window's last read of
 * the shells, so a terminal that is not known yet is looked for once more. A toast says so when it is gone. A call that another move of the side panel overtook ends quietly.
 */
export async function showServerOutput(context: ServerContext, server: ServerInfo): Promise<ServerResult> {
    const { root, projectId, place } = context;
    const transport = context.transport ?? root.transportFor({ projectId, workspaceId: place.workspace?.id });

    const { terminalId } = server;

    if (terminalId === null) return refused(m.desktop_server_no_output());
    if (!root.ui.hasPanelTab('terminal')) return done;

    const ui = root.projectUi(projectId);
    const version = ui.beginSidePanelNavigation();
    const navigation = ui.navigationVersion;
    const current = () => ui.sidePanelPlaceVersion === version && ui.navigationVersion === navigation;
    const terminals = terminalsStoreOf(transport);
    const find = () => terminals.sessions.find(session => session.id === terminalId);

    await terminals.load(projectId);

    if (!find()) await terminals.reload(projectId);

    const session = find();

    if (!current()) return done;

    if (!session) {
        toast.error({
            get title() {
                return m.desktop_workspace_couldn_t_show_the_output_text();
            },
            get message() {
                return m.desktop_workspace_the_terminal_is_gone_text();
            },
        });

        return refused(m.desktop_workspace_the_terminal_is_gone_text());
    }

    terminals.select(session);
    ui.setSidePanelPlace(place, context.transport && root.daemonIdForTransport(context.transport));
    ui.openSidePanelTab('terminal');

    return done;
}
