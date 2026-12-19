import * as m from '@clowdy/i18n/messages';

import { SERVERS_EXTERNAL_NOTE, type ServerRow } from './serversStore';

import type { ServerInfo, ServerStatus } from '@clowdy/protocol';

/** The icon size of every control of a row (Play, Stop, Open, Show output): Play and Stop come in 12 and are drawn at the 14 of the others, so the buttons of a row line up. */
export const SERVER_CONTROL_GLYPH = 14;

/**
 * What a server's row says under its name, in every state, so a row keeps its two lines and its height when the server moves from one state to the next. The empty browser tab, the Servers
 * popover and the Info tab take their words from here, so they cannot drift apart. Each caption is one short phrase with no final period; a surface cuts it with an ellipsis and keeps
 * the whole phrase in a tooltip.
 */
export const SERVER_CAPTIONS = {
    get stopped() {
        return m.desktop_workspace_not_running();
    },
    get starting() {
        return m.desktop_workspace_starting();
    },
    get stopping() {
        return m.desktop_workspace_stopping();
    },
    get running() {
        return m.desktop_workspace_running();
    },
    get finished() {
        return m.desktop_workspace_finished();
    },
    get failed() {
        return m.desktop_workspace_exited();
    },
    get invalid() {
        return m.desktop_workspace_this_entry_can_t_run();
    },
    get link() {
        return m.desktop_workspace_link();
    },
} as const;

/**
 * The state of a server in a word, for the corner of its card: the plain state the caption starts with, without the reason or the note that may follow it (the card says those below).
 * A link that works has none, as it is not run.
 */
export function serverStateLabel({ server, pending }: Pick<ServerRow, 'server' | 'pending'>): string | undefined {
    if (pending === 'stop') return SERVER_CAPTIONS.stopping;

    if (pending === 'start') return SERVER_CAPTIONS.starting;

    if (server.kind === 'link' && server.status !== 'invalid') return undefined;

    switch (server.status) {
        case 'stopped':
            return SERVER_CAPTIONS.stopped;
        case 'finished':
            return SERVER_CAPTIONS.finished;
        case 'starting':
            return SERVER_CAPTIONS.starting;
        case 'running':
            return SERVER_CAPTIONS.running;
        case 'external':
            return m.desktop_workspace_external();
        case 'failed':
            return SERVER_CAPTIONS.failed;
        case 'invalid':
            return m.desktop_workspace_invalid();
    }
}

/** What follows the state of a server whose entry was edited or removed after it started: what runs is no longer what the file says. */
export const SERVER_CHANGED_NOTE = 'edited since it started';

const withChange = (caption: string, changed: boolean) => (changed ? `${caption}, ${SERVER_CHANGED_NOTE}` : caption);

/**
 * The caption of a row. A start or a stop on its way says so first. The daemon's own phrase (`problem`) replaces the plain state where it explains more: why a server ended or cannot run, what
 * holds the port of one that runs outside Clowdy, and that nothing answers yet on the port of one that keeps starting.
 */
export function serverCaption({ server, pending }: Pick<ServerRow, 'server' | 'pending'>): string {
    if (pending === 'stop') return SERVER_CAPTIONS.stopping;

    if (pending === 'start') return SERVER_CAPTIONS.starting;

    // A link says where it leads, as the address is written without its scheme; an entry that cannot be used says why.
    if (server.kind === 'link' && server.status !== 'invalid') return serverAddress(server) ?? SERVER_CAPTIONS.link;

    switch (server.status) {
        case 'stopped':
            return SERVER_CAPTIONS.stopped;
        case 'finished':
            return SERVER_CAPTIONS.finished;
        case 'starting':
            return server.problem ?? withChange(SERVER_CAPTIONS.starting, server.changed);
        case 'running':
            return withChange(SERVER_CAPTIONS.running, server.changed);
        case 'external':
            return server.problem ?? SERVERS_EXTERNAL_NOTE;
        case 'failed':
            return server.problem ?? SERVER_CAPTIONS.failed;
        case 'invalid':
            return server.problem ?? SERVER_CAPTIONS.invalid;
    }
}

/**
 * The caption of a row that has something to say beyond what its dot and its buttons already show: why a server ended or cannot run, what holds the port of one that runs outside Clowdy,
 * that nothing answers yet on the port of one that keeps starting, that an entry was edited after it started. A server in a plain state (not running, on its way, running) has none: the grey
 * or green dot, the shimmer of the name while it starts and the buttons say it, so a compact row stays on one line until there is a reason to take a second.
 */
export function serverNote(row: Pick<ServerRow, 'server' | 'pending'>): string | undefined {
    const { server, pending } = row;

    if (pending !== undefined) return undefined;

    switch (server.status) {
        case 'stopped':
        case 'finished':
            return undefined;
        case 'starting':
        case 'running':
            return server.problem !== null || server.changed ? serverCaption(row) : undefined;
        default:
            return serverCaption(row);
    }
}

/** What an entry is, as a person tells it apart: a link is an address with nothing to run, a command runs and names no address, a server runs and has one to open. */
export type ServerType = 'server' | 'command' | 'link';

/**
 * The type of an entry. A link is what the daemon marks `link`. Of what runs, the address decides: a `port` or a `url` makes a server (Play waits for it and opens it), none makes a command
 * (Play shows its terminal). An entry that cannot run keeps the server's icon: it has no address to judge by, and it is not a command that was written without one.
 */
export function serverType({ kind, url, status }: Pick<ServerInfo, 'kind' | 'url' | 'status'>): ServerType {
    if (kind === 'link') return 'link';

    return url === null && status !== 'invalid' ? 'command' : 'server';
}

/** What a server's address looks like in a row: the daemon's `url` without its scheme (`localhost:3000`). The window never builds an address from the port. */
export function serverAddress({ url }: Pick<ServerInfo, 'url'>): string | undefined {
    if (url === null) return undefined;

    const text = url.replace(/^[a-z][a-z\d+.-]*:\/\//i, '').replace(/\/$/, '');

    return text === '' ? undefined : text;
}

/** The tone of the dot before an address: green while the port answers (the server runs, or something else holds the port), red when the server ended on its own, grey otherwise. */
export function serverDotTone(status: ServerStatus): 'success' | 'danger' | 'neutral' {
    if (status === 'running' || status === 'external') return 'success';

    return status === 'failed' ? 'danger' : 'neutral';
}

/** Where a server runs, on the disk: the place's folder, with the entry's own `cwd` (`''` for the project folder) below it, written with the separator the folder uses. */
export function serverDirectory(folder: string, cwd: string): string {
    const root = folder.replace(/[\\/]+$/, '');
    const below = cwd.replace(/^\.?[\\/]+/, '').replace(/[\\/]+$/, '');

    if (below === '' || below === '.') return root;

    return `${root}${root.includes('\\') && !root.includes('/') ? '\\' : '/'}${below}`;
}
