import { lstatSync, readdirSync, realpathSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isTerminalSize, MAX_TERMINALS } from '@clowdy/protocol';

import { type ActorContext, actorKey, canAccessProject, LOCAL_OWNER_ACTOR } from '../actor';
import { ownsPlace } from '../domain/places';
import { CommandError, conflict, errorMessage, invalid, notFound, unavailable } from '../errors';
import { isBelow, normalizeFsPath, outside } from '../fs/paths';
import { newId } from '../ids';
import { spawnPty } from './pty';
import { TerminalSession } from './session';
import { resolveShell, terminalEnvironment } from './shell';

import type { Project, TerminalCreate, TerminalInfo } from '@clowdy/protocol';
import type { Place } from '../domain/places';
import type { SpawnPty } from './pty';
import type { Shell } from './shell';

/** A shell that ended stays listed this long, so that a window that comes back still reads what it printed last. */
const EXITED_TTL_MS = 30 * 60_000;
const SWEEP_MS = 60_000;

export interface TerminalServiceOptions {
    /** The program a terminal runs; the person's own shell. */
    shell?: () => Shell;
    /** What a shell inherits; the daemon's own environment. */
    env?: () => Record<string, string | undefined>;
    /** What one shell gets on top, by the terminal's id: the socket of its SSH agent. */
    envOf?: (id: string, actor: ActorContext) => Record<string, string>;
    /** Told when a terminal is gone. */
    onRemoved?: (id: string) => void;
    /** Starts the program on a PTY; Bun's. */
    spawn?: SpawnPty;
    maxTerminals?: number;
    exitedTtlMs?: number;
    /** How often exited shells past their time are dropped; a minute. A test shortens it. */
    sweepMs?: number;
    /** `<dataDir>/terminals`. Absent when no log is written. */
    logsDir?: string;
    /** Seam for tests: reports whether a shell `pid` is currently running a foreground command. */
    probeBusy?: (pid: number) => boolean | Promise<boolean>;
    /** Seam for tests: how often attached clients poll `probeBusy`. */
    busyPollMs?: number;
}

/** What a terminal that runs a preview server (`ServerService`) is given beyond the shell. */
export interface ServerTerminal {
    /** The server's name: what `TerminalInfo.server` says. Such a terminal is not dropped when it has exited, so a server that failed can still show why, until it is started or stopped again. */
    server: string;
    /** Variables the shell, and so the server it runs, gets on top of the daemon's own. */
    env?: Record<string, string>;
}

/**
 * The shells the daemon runs for its clients. They belong to the daemon, not to a connection: they live until they are closed, they exit, or the daemon
 * stops, and a client can come and go.
 */
export class TerminalService {
    readonly #sessions = new Map<string, TerminalSession>();
    /** The terminals that run a preview server, by id, with the server's name. */
    readonly #servers = new Map<string, string>();
    readonly #options: TerminalServiceOptions;
    readonly #sweeper: ReturnType<typeof setInterval>;

    constructor(options: TerminalServiceOptions = {}) {
        this.#options = options;
        // A killed daemon never reached stop(), and no shell is alive to own what it left.
        clearLeftoverLogs(options.logsDir);
        this.#sweeper = setInterval(() => this.#sweep(), options.sweepMs ?? SWEEP_MS);
        this.#sweeper.unref?.();
    }

    /**
     * Starts a shell in the folder, or below it at `request.path`. With a `place` (`resolvePlace`'s answer for the request's folder and workspace) that is a worktree, the
     * shell starts in the worktree and the terminal says so (`workspaceId`), in place of the folder's own checkout: a project's terminals are told apart by folder and
     * workspace. The place is the caller's to have judged, as the folder lookup is here for a request without one. `typed`, given the shell that was chosen, is the line the
     * shell is to be typed (Enter included, in its own quoting) once it shows its prompt: what a button that opens a terminal for one command asks for. `server` makes it the
     * terminal of a preview server (`ServerTerminal`).
     */
    create(
        project: Project,
        request: TerminalCreate,
        place?: Place,
        typed?: (shell: Shell) => string,
        server?: ServerTerminal,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): TerminalInfo {
        if (!isTerminalSize(request.cols, request.rows)) {
            throw invalid('The size of the terminal is not one a terminal can have');
        }

        const limit = this.#options.maxTerminals ?? MAX_TERMINALS;

        if ([...this.#sessions.values()].filter(session => session.isRunning).length >= limit) {
            throw conflict(`This machine already runs ${limit} terminals`, { reason: 'limit' });
        }

        // A worktree asked for and not judged would start the shell in the folder's own checkout under the worktree's name.
        if (request.workspaceId && place?.workspace?.id !== request.workspaceId) {
            throw invalid('The worktree of the terminal was not resolved');
        }

        if (place && (!ownsPlace(project, place) || place.folder.id !== request.folderId)) {
            throw notFound('Folder', request.folderId);
        }

        const folder = place?.folder ?? project.folders.find(candidate => candidate.id === request.folderId);

        if (!folder) {
            throw notFound('Folder', request.folderId);
        }

        const id = newId('trm');
        const shell = (this.#options.shell ?? resolveShell)();
        // Before anything is started: a line that cannot be typed safely refuses the terminal.
        const line = typed?.(shell);
        const session = new TerminalSession(id, {
            ownerKey: actorKey(actor),
            projectId: project.id,
            folderId: folder.id,
            ...(place?.workspace && { workspaceId: place.workspace.id }),
            cwd: directoryIn(place?.path ?? folder.path, request.path, place?.workspace ? 'worktree' : 'folder'),
            shell,
            env: {
                ...terminalEnvironment(this.#options.env?.() ?? process.env),
                ...this.#options.envOf?.(id, actor),
                ...server?.env,
            },
            cols: request.cols,
            rows: request.rows,
            ...(this.#options.logsDir && { logPath: join(this.#options.logsDir, project.id, `${id}.log`) }),
            ...(this.#options.probeBusy && { probeBusy: this.#options.probeBusy }),
            ...(this.#options.busyPollMs !== undefined && { busyPollMs: this.#options.busyPollMs }),
        });

        try {
            session.start(this.#options.spawn ?? spawnPty);
        } catch (error) {
            session.dispose();

            throw unavailable(`The shell could not be started: ${errorMessage(error)}`);
        }

        if (line !== undefined) {
            session.typeWhenReady(line);
        }

        this.#sessions.set(session.id, session);

        if (server) {
            this.#servers.set(session.id, server.server);
        }

        return this.#info(session);
    }

    /** Starts a trusted operation directly on a PTY, preserving its explicit environment and working directory. */
    createOperation(
        project: Project,
        request: TerminalCreate,
        operation: {
            command: string;
            args: string[];
            cwd: string;
            env: Record<string, string>;
            onExit: (code: number) => void;
            onCancel?: () => void;
            onOutput?: (data: Uint8Array) => void;
        }
    ): TerminalInfo {
        if (!isTerminalSize(request.cols, request.rows))
            throw invalid('The size of the terminal is not one a terminal can have');
        if (request.projectId !== project.id || request.workspaceId || request.path)
            throw invalid('The operation terminal does not belong to this place');
        const limit = this.#options.maxTerminals ?? MAX_TERMINALS;
        if ([...this.#sessions.values()].filter(session => session.isRunning).length >= limit)
            throw conflict(`This machine already runs ${limit} terminals`, { reason: 'limit' });
        if (!project.folders.some(folder => folder.id === request.folderId)) throw notFound('Folder', request.folderId);
        const id = newId('trm');
        const session = new TerminalSession(id, {
            ownerKey: 'owner',
            projectId: project.id,
            folderId: request.folderId,
            cwd: operation.cwd,
            shell: { file: operation.command, args: operation.args, name: 'operation' },
            env: { ...operation.env, TERM: 'xterm-256color' },
            cols: request.cols,
            rows: request.rows,
            onExit: operation.onExit,
            onCancel: operation.onCancel,
            onOutput: operation.onOutput,
        });
        try {
            session.start(this.#options.spawn ?? spawnPty);
        } catch (error) {
            session.dispose();
            throw unavailable(`The process could not be started: ${errorMessage(error)}`);
        }
        this.#sessions.set(id, session);
        return this.#info(session);
    }

    /** Refreshes foreground command state asynchronously for running terminals matching the filter. */
    async refreshBusy(projectId?: string, actor: ActorContext = LOCAL_OWNER_ACTOR): Promise<void> {
        const callerKey = actorKey(actor);
        const sessions = [...this.#sessions.values()].filter(
            session =>
                session.isRunning &&
                (session.spec.ownerKey ?? 'owner') === callerKey &&
                canAccessProject(actor, session.spec.projectId) &&
                (projectId === undefined || session.spec.projectId === projectId)
        );

        await Promise.all(sessions.map(session => session.refreshBusy()));
    }

    /** Running terminals and recently exited ones, oldest first; those of one project when it is named. */
    list(projectId?: string, actor: ActorContext = LOCAL_OWNER_ACTOR): TerminalInfo[] {
        const callerKey = actorKey(actor);
        return [...this.#sessions.values()]
            .filter(
                session =>
                    (session.spec.ownerKey ?? 'owner') === callerKey &&
                    canAccessProject(actor, session.spec.projectId) &&
                    (projectId === undefined || session.spec.projectId === projectId)
            )
            .map(session => this.#info(session));
    }

    find(id: string, actor?: ActorContext): TerminalSession | undefined {
        const session = this.#sessions.get(id);
        if (!session || !actor) return session;

        return (session.spec.ownerKey ?? 'owner') === actorKey(actor) && canAccessProject(actor, session.spec.projectId)
            ? session
            : undefined;
    }

    require(id: string, actor?: ActorContext): TerminalSession {
        const session = this.find(id, actor);

        if (!session) {
            throw notFound('Terminal', id);
        }

        return session;
    }

    /** Ends the shell and forgets the terminal. */
    remove(id: string, actor?: ActorContext): void {
        this.require(id, actor).dispose();
        this.#sessions.delete(id);
        this.#options.onRemoved?.(id);
        this.#servers.delete(id);
    }

    /** Ends and forgets every shell, whoever started it. */
    removeAll(): void {
        for (const id of [...this.#sessions.keys()]) this.remove(id);
    }

    /** Ends every shell: the daemon is stopping. */
    stop(): void {
        clearInterval(this.#sweeper);

        for (const session of this.#sessions.values()) {
            session.dispose();
        }

        this.#sessions.clear();
        this.#servers.clear();
    }

    #info(session: TerminalSession): TerminalInfo {
        const server = this.#servers.get(session.id);

        return server === undefined ? session.info() : { ...session.info(), server };
    }

    #sweep(): void {
        const ttl = this.#options.exitedTtlMs ?? EXITED_TTL_MS;

        for (const [id, session] of this.#sessions) {
            // A server's terminal that ended keeps what it printed until the server is started or stopped again (`ServerService` removes it).
            if (!this.#servers.has(id) && session.endedAt !== undefined && Date.now() - session.endedAt > ttl) {
                session.dispose();
                this.#sessions.delete(id);
                this.#options.onRemoved?.(id);
            }
        }
    }
}

/** Deletes log files left under `root`. A link is left alone, and so is anything that is not a log. */
function clearLeftoverLogs(root: string | undefined): void {
    if (!root) {
        return;
    }

    let projects: string[];

    try {
        projects = readdirSync(root);
    } catch {
        return;
    }

    for (const project of projects) {
        const dir = join(root, project);

        try {
            if (!lstatSync(dir).isDirectory()) {
                continue;
            }
        } catch {
            continue;
        }

        let names: string[];

        try {
            names = readdirSync(dir);
        } catch {
            continue;
        }

        for (const name of names) {
            if (!name.endsWith('.log') && !name.endsWith('.log.tmp')) {
                continue;
            }

            const file = join(dir, name);

            try {
                if (lstatSync(file).isFile()) {
                    rmSync(file);
                }
            } catch {
                // locked, or already gone
            }
        }

        try {
            rmdirSync(dir);
        } catch {
            // still holds something
        }
    }
}

/** The real path of the project folder (or of its worktree, `what` saying which), or of a folder below it, which must be a folder that is there and that no link leads out of. */
function directoryIn(root: string, path = '', what: 'folder' | 'worktree' = 'folder'): string {
    let base: string;

    try {
        base = realpathSync(root);
    } catch {
        throw unavailable(`The ${what} ${root} is missing`);
    }

    const wanted = join(base, normalizeFsPath(path));
    let real: string;

    try {
        real = realpathSync(wanted);
    } catch {
        throw new CommandError('not_found', `${path} does not exist`, { path });
    }

    if (!isBelow(base, real, { allowSelf: true })) {
        throw outside('The path leads out of the folder');
    }

    if (!statSync(real).isDirectory()) {
        throw invalid(`${path} is not a folder`, { path });
    }

    return real;
}
