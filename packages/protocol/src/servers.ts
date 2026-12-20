import { z } from 'zod';

import type { FolderId, ProjectId, WorkspaceId } from './domain';
import type { TerminalId } from './terminals';

/**
 * Servers: the dev servers a project lists for itself, so the app can show them, start them, open them and stop them. A place (a project folder, or a worktree of it)
 * lists them in `.clowdy/launch.json` and `.claude/launch.json` (JSON with comments, `configurations[]`); the daemon reads both on every list, merges them (an entry of
 * `.clowdy/launch.json` replaces the same-named entry of `.claude/launch.json`) and answers one list. A worktree reads its own copy of each file and, where it has none, the
 * folder's checkout copy; the server always runs in the worktree. Nothing runs until `servers/start`: reading the list, opening a project, making a worktree and editing
 * the file never start a command. An entry with a `url` and no command is a link, an address the list keeps (`ServerKind`).
 *
 * A `port` (a number, or a text such as `"${env:PORT}"`) and a `url` may name a variable, `${env:NAME}`, which the daemon fills in from the entry's own `env` and then from its `envFile`
 * (a dotenv file, `KEY=value`, relative to the place). The daemon's own environment is not asked, and `${env:NAME}` in any other field is left as it is. The `envFile` is the place's
 * own: a worktree reads its own `.env` and never the folder's, so each worktree can keep a port of its own, while its launch files still fall back to the folder's copy. The row's `port`
 * and `url` are the filled-in ones. A name that nothing sets, or an `envFile` that is not there or leads out of the place, makes the entry `invalid`: its `problem` names the variable
 * or the file (`PORT is not set in .env`, `.env does not exist`) and never a value.
 *
 * A server is told apart by its place (`folderId` with `workspaceId` for a worktree) and its `name`, not by a chat: every chat of a place sees the same server. It runs as
 * a terminal of the daemon (`TerminalInfo.server` carries its name), so its output is the terminal's, it survives a window that closes and it ends when the daemon stops.
 * Closing that terminal stops the server. Its state is found by looking, not told by an event: a client that shows servers asks `GET /v1/servers` again every
 * couple of seconds while it is visible.
 *
 * GET  /v1/servers?projectId=&folderId=&workspaceId= -> ServerList. The place's servers, `workspaceId` (optional) naming the worktree in place of the folder's own
 *                                            checkout. Their `status` comes from the process the daemon started and from a look at the port (a connection attempt on
 *                                            `127.0.0.1` and `::1`, about 300 ms at the most, kept for about a second so that several clients do not multiply
 *                                            them); an entry with no `port` is never looked at. A file that cannot be read or parsed is in `problems`, the other
 *                                            file is still listed. `not_found` for a project, folder or workspace that is not there, `unavailable` for a worktree that is not
 *                                            made yet or is gone from the disk.
 * POST /v1/servers/start                  -> ServerInfo. Body `ServerStartRequest`. Starts the entry named `name` once any declared inputs have been supplied for its current revision. A server that is
 *                                            already `starting` or `running` is answered as it is, nothing is started twice. `not_found` for a name that no file lists,
 *                                            `invalid` (the entry's `problem`) for an entry that cannot run, and for a link (`A link cannot be started`), `conflict` (`details.reason: 'external'`, `details.port`) when
 *                                            the port already answers and the program is not this server's: the port is never changed. `conflict` (`details.reason: 'limit'`)
 *                                            past `MAX_TERMINALS` running terminals, and `unavailable` as `GET` says. A `not_found` that carries `details.reason: 'unlisted'`
 *                                            is the name no file lists; any other `not_found` is the project, folder or worktree that is not there.
 * POST /v1/servers/stop                   -> ServerInfo. Body `ServerStopRequest`. Ends the server's process tree (the terminal ends and is forgotten). A server that
 *                                            is not running is answered as it is, so a second stop is nothing; one that is `external` is not this daemon's to stop
 *                                            (`conflict`, `details.reason: 'external'`); a link is answered as it is, as it has no process. `not_found` for a name no file lists and
 *                                            no server of the daemon has.
 */

/** What a server is doing now. */
export type ServerStatus =
    /** Not running, and nothing answers on its port. */
    | 'stopped'
    /** The daemon's process is alive and the port does not answer yet. A server that keeps silent past a wait of about 30 seconds stays `starting`, and `problem` says that nothing answers. */
    | 'starting'
    /** The daemon's process is alive and the port answers; with no `port`, alive is enough. */
    | 'running'
    /**
     * The port answers but the program is not this place's: it can be opened and not stopped, and a start is refused. It may be a server this daemon runs in another place (the same
     * entry in a folder and in its worktree share a port): `problem` then says which.
     */
    | 'external'
    /** The process ended on its own and not for a failure: it ran to its end (exit code 0), as a command such as `bun install` does, or the person stopped it with Ctrl+C (exit code 130). The terminal still holds its output until the server is started or stopped again. */
    | 'finished'
    /** The process ended on its own, any other way: `problem` says how, and the terminal still holds its output until the server is started or stopped again. */
    | 'failed'
    /** The entry cannot run: `problem` says why. It is never started. */
    | 'invalid';

/**
 * What an entry is. A `server` has a command the daemon runs. A `link` has none: it is an address the project keeps in its list, a bookmark (an entry with a `url` and no command, as
 * Claude's launch.json has it for a server the person runs themselves). A link is never started or stopped: `command` is `''`, `cwd` is `''`, `terminalId` is `null`, `changed` is `false`,
 * `url` is its address (any `http` or `https` address without a user name or password, on this machine or not, with its path and query), `port` is the port of an address on this machine
 * (the address's own, the scheme's default when it has none; a `port` the entry names must be that one) and `null` for any other (a `port` the entry names is then ignored), and `status`
 * is `running` when that port answers or there is no port to look at, `stopped` when the port does not answer, and `invalid` when the entry cannot be used (`problem` says why); it is
 * never `starting`, `failed` or `external`. A link and a server share one name space. Starting one is refused as an entry that cannot run (`invalid`: `A link cannot be started`);
 * stopping one answers its row as it is.
 */
export type ServerKind = 'server' | 'link';

export const MAX_SERVER_INPUT_LENGTH = 4096;
export const MAX_SERVER_INPUTS = 12;
export const SERVER_INPUT_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export interface ServerInputField {
    id: string;
    label: string;
    default?: string;
}

export interface ServerInputPrompt {
    fields: ServerInputField[];
    /** Identifies the configuration the form was opened for. */
    revision: string;
}

export const serverInputSubmissionSchema = z.strictObject({
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    values: z
        .record(z.string().regex(SERVER_INPUT_ID), z.string().max(MAX_SERVER_INPUT_LENGTH))
        .refine(values => Object.keys(values).length <= MAX_SERVER_INPUTS),
});

export type ServerInputSubmission = z.infer<typeof serverInputSubmissionSchema>;

/** One server of a place. The same row serves every surface that shows servers; nothing in it assumes how the server was named beyond `file`. */
export interface ServerInfo {
    /** Fields shown before Play starts this entry, when the entry declares inputs. */
    inputPrompt?: ServerInputPrompt;
    /** A server the daemon runs, or a link it only lists. */
    kind: ServerKind;
    /** The entry's `name`. Unique among the rows that can run; an `invalid` row may repeat the name of an earlier row of its own file. */
    name: string;
    /** The command as a person would read it, `bun run --cwd apps/api dev`: what a tooltip shows. Empty for an entry that has none. */
    command: string;
    /** The folder it runs in, relative to the place with `/` separators, `''` for the place itself. For an entry whose `cwd` is refused, what the file says. */
    cwd: string;
    /** The port it listens on (`PORT` is given to it), `null` when the entry names none; for a link, the port of its address when that is on this machine. */
    port: number | null;
    /**
     * The address to open: `http://localhost:<port>`, or the entry's own `url`. `null` when the entry has neither. A client opens this and never builds an address of its
     * own, so a server that is not described by a port alone can reuse the row.
     */
    url: string | null;
    /** The file the entry comes from, relative to the place: `.clowdy/launch.json` or `.claude/launch.json`. */
    file: string;
    status: ServerStatus;
    /**
     * One phrase, no period, for the states that have something to explain: why the entry is `invalid`, how the process ended (`failed`), what holds the port
     * (`external`: `Port 3000 is in use by buzz-api in another folder`, or `... in the worktree <branch>`, when the holder is a server of this daemon; `null` when the daemon does
     * not know what holds it), that nothing answers yet (`starting` for longer than the wait: `Not answering on port 3000 yet`). `null` otherwise.
     */
    problem: string | null;
    /** The terminal that holds the server's output: set while it runs and after it failed. `null` when none exists. */
    terminalId: TerminalId | null;
    /**
     * The entry was edited or removed since this server started. The row then describes what runs (its command, port and address as they were when it started), and
     * starting it again picks up the file. Always `false` for a server that is not running.
     */
    changed: boolean;
}

/** A launch file the daemon could not use, or an entry of it that has no name to list it under. */
export interface ServerFileProblem {
    /** `.clowdy/launch.json` or `.claude/launch.json`. */
    file: string;
    /** One phrase, no period: `Not valid JSON, Unexpected }`, `The file is too large`. A client says `Couldn't read <file>` and shows this as the reason. */
    problem: string;
}

/** The answer of `GET /v1/servers`: the servers in the order of the files (`.clowdy/launch.json` first), and what could not be read. */
export interface ServerList {
    servers: ServerInfo[];
    problems: ServerFileProblem[];
}

/** The body of `POST /v1/servers/start`: the place and the entry's name. */
export interface ServerStartRequest {
    projectId: ProjectId;
    folderId: FolderId;
    /** The worktree to run in, in place of the folder's own checkout. */
    workspaceId?: WorkspaceId;
    name: string;
    input?: ServerInputSubmission;
}

/** The body of `POST /v1/servers/stop`: the same as a start. */
export type ServerStopRequest = Omit<ServerStartRequest, 'input'>;

/** The files a place lists its servers in, the first one the stronger. */
export const SERVER_FILES = ['.clowdy/launch.json', '.claude/launch.json'] as const;

/** The size of the terminal a server starts in; a window that shows it resizes it. */
export const SERVER_TERMINAL_COLS = 120;
export const SERVER_TERMINAL_ROWS = 30;
