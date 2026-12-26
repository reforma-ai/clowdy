import { createHash } from 'node:crypto';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { SERVER_TERMINAL_COLS, SERVER_TERMINAL_ROWS } from '@clowdy/protocol';

import { type ActorContext, actorKey, LOCAL_OWNER_ACTOR } from '../actor';
import { getWorkspace } from '../db/workspaces';
import { resolvePlace } from '../domain/places';
import { requireProject } from '../domain/projects';
import { assertNotBeingCloned, assertWorkspaceAvailable } from '../domain/workspaces';
import { CommandError, conflict, invalid } from '../errors';
import { killTree, processGroupAlive } from '../process/kill';
import { shellFamily, typedCommand } from '../terminals/commandLine';
import { readServerEntries } from './config';
import { applyServerInputs, readLaunchBranch } from './inputs';

import type { Project, ServerFileProblem, ServerInfo, ServerInputSubmission, ServerList } from '@clowdy/protocol';
import type { Place } from '../domain/places';
import type { Store } from '../store';
import type { TerminalService } from '../terminals/service';
import type { LaunchPlace, ServerEntry } from './config';

export type ServerAdmission = () => Promise<void | (() => void)>;

/** The timings of the service; a test shortens them. */
export interface ServerTuning {
    /** How long a look at a port waits for it to answer. */
    probeTimeoutMs?: number;
    /** How long what a look at a port found is reused, so that several clients that ask together look once. */
    probeCacheMs?: number;
    /** How often the servers of a place that is gone are ended. */
    sweepMs?: number;
    /** How long a server that was asked to end has before it is killed. */
    stopGraceMs?: number;
    /** How long a server that runs may take to answer on its port before its row says that it does not. */
    answerWaitMs?: number;
}

export interface ServerServiceOptions extends ServerTuning {
    store: Store;
    terminals: TerminalService;
}

/** A server the daemon started: the entry as it was then, and the terminal it runs in. */
interface ServerRun {
    ownerKey: string;
    projectId: string;
    folderId: string;
    workspaceId: string | undefined;
    name: string;
    terminalId: string;
    started: ServerEntry;
    /** When it was started, on the clock that does not jump (`performance.now()`). */
    startedAt: number;
    /** What the entry said when the server started: a later `fingerprint` that differs means the file changed since. */
    fingerprint: string;
    /** Set once the server is being ended: the end, which everything that asks to end it shares. */
    ending?: Promise<void>;
}

const DEFAULT_PROBE_TIMEOUT_MS = 300;
const DEFAULT_PROBE_CACHE_MS = 1000;
const DEFAULT_SWEEP_MS = 5000;
const DEFAULT_STOP_GRACE_MS = 3000;
/** How long a server that runs may take to answer on its port before its row says that it does not. The server is left alone: it may be slow, or listen somewhere else on purpose. */
export const DEFAULT_ANSWER_WAIT_MS = 30_000;

/**
 * The preview servers of a project's places. A place lists them in its launch files (`config.ts`); the daemon runs one only when asked (`start`), as a terminal whose shell types
 * the command (so its output is the terminal's, and it ends with the daemon), and says what each one is doing by looking: the process it started, and the port. A server is told
 * apart by its place and its name, so every chat of a place sees the same one.
 */
export class ServerService {
    readonly #store: Store;
    readonly #terminals: TerminalService;
    readonly #probeTimeoutMs: number;
    readonly #probeCacheMs: number;
    readonly #stopGraceMs: number;
    readonly #answerWaitMs: number;
    readonly #sweeper: ReturnType<typeof setInterval>;
    /** The servers the daemon started, by place and then by name. */
    readonly #runs = new Map<string, Map<string, ServerRun>>();
    /** Serializes start and stop per place/name; each caller retains its own admission check. */
    readonly #starting = new Map<string, Promise<ServerInfo>>();
    /** What the last look at a port found, by port, and when (`performance.now()`: a clock that is set back does not keep a look alive). */
    readonly #probes = new Map<number, { at: number; answers: Promise<boolean> }>();

    constructor(options: ServerServiceOptions) {
        this.#store = options.store;
        this.#terminals = options.terminals;
        this.#probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
        this.#probeCacheMs = options.probeCacheMs ?? DEFAULT_PROBE_CACHE_MS;
        this.#stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
        this.#answerWaitMs = options.answerWaitMs ?? DEFAULT_ANSWER_WAIT_MS;
        this.#sweeper = setInterval(() => this.#sweep(), options.sweepMs ?? DEFAULT_SWEEP_MS);
        this.#sweeper.unref?.();
    }

    /** The servers of a place and the launch files that could not be read. Starts nothing. */
    async list(project: Project, place: Place, actor: ActorContext = LOCAL_OWNER_ACTOR): Promise<ServerList> {
        const { entries, problems } = await readServerEntries(launchPlace(place));
        const runs = this.#runsOf(project.id, place, actorKey(actor));
        const claimed = new Set<string>();
        // A name that an invalid entry repeats belongs to the first entry that has it.
        const rows = entries.map(entry => {
            const run = claimed.has(entry.name) ? undefined : runs?.get(entry.name);

            claimed.add(entry.name);

            return this.#row(entry, run, project.id, place);
        });

        // What runs while its entry is gone from the files stays listed until it is stopped.
        for (const run of runs?.values() ?? []) {
            if (!claimed.has(run.name)) {
                rows.push(this.#orphan(run, problems));
            }
        }

        return { servers: (await Promise.all(rows)).filter(row => row !== undefined), problems };
    }

    /** Starts the server named `name` and answers how it is now. One that is already starting or running is answered as it is. */
    start(
        project: Project,
        place: Place,
        name: string,
        admit?: ServerAdmission,
        actor: ActorContext = LOCAL_OWNER_ACTOR,
        input?: ServerInputSubmission
    ): Promise<ServerInfo> {
        return this.#serialize(project, place, name, actor, () =>
            this.#start(project, place, name, admit, actor, input)
        );
    }

    #serialize(
        project: Project,
        place: Place,
        name: string,
        actor: ActorContext,
        work: () => Promise<ServerInfo>
    ): Promise<ServerInfo> {
        const key = startKey(project, place, name, actorKey(actor));
        const previous = this.#starting.get(key);
        const next = previous ? previous.catch(() => undefined).then(work) : work();
        this.#starting.set(key, next);
        const done = () => {
            if (this.#starting.get(key) === next) this.#starting.delete(key);
        };
        next.then(done, done);
        return next;
    }

    /** Ends the server named `name`, its process tree and its terminal, and answers how it is now. One that is not running is answered as it is. */
    stop(
        project: Project,
        place: Place,
        name: string,
        admit?: ServerAdmission,
        actor: ActorContext = LOCAL_OWNER_ACTOR
    ): Promise<ServerInfo> {
        return this.#serialize(project, place, name, actor, () => this.#stop(project, place, name, admit, actor));
    }

    async #stop(
        project: Project,
        place: Place,
        name: string,
        admit: ServerAdmission | undefined,
        actor: ActorContext
    ): Promise<ServerInfo> {
        const run = this.#runsOf(project.id, place, actorKey(actor))?.get(name);

        if (run) {
            const validate = await admit?.();
            validate?.();
            await this.#end(run);

            // The server is ended whatever the files say now; a folder that has gone since is no reason to fail the stop.
            const after = await this.#find(project, place, name, actor).catch(() => undefined);

            return after ?? snapshot(run.started, 'stopped');
        }

        const { entries } = await readServerEntries(launchPlace(place));
        const entry = entries.find(candidate => candidate.name === name);
        const row = entry && (await this.#row(entry, undefined, project.id, place));

        if (!row) {
            throw unlisted(name);
        }

        if (row.status === 'external') {
            throw conflict(`The program on port ${row.port} was not started here, so it is not stopped here`, {
                reason: 'external',
                port: row.port,
            });
        }

        const validate = await admit?.();
        validate?.();
        return row;
    }

    /** Ends every server and the sweep: the daemon is stopping. */
    async stopAll(): Promise<void> {
        clearInterval(this.#sweeper);
        await Promise.all([...this.#runs.values()].flatMap(runs => [...runs.values()]).map(run => this.#end(run)));
    }

    async #start(
        project: Project,
        place: Place,
        name: string,
        admit: ServerAdmission | undefined,
        actor: ActorContext,
        input?: ServerInputSubmission
    ): Promise<ServerInfo> {
        const owner = actorKey(actor);
        let run = this.#runsOf(project.id, place, owner)?.get(name);

        // A server that is being ended is ended before another is started.
        if (run?.ending) {
            await run.ending;
            run = undefined;
        }

        if (run && this.#terminals.find(run.terminalId)?.isRunning) {
            const validate = await admit?.();
            validate?.();
            const row = await this.#find(project, place, name, actor);

            return row ?? snapshot(run.started, 'running');
        }

        const { entries } = await readServerEntries(launchPlace(place));
        const entry = entries.find(candidate => candidate.name === name);

        if (!entry) {
            throw unlisted(name);
        }

        // A link is an address the project keeps, not a program: there is nothing to run.
        if (entry.problem !== null || !entry.command) {
            throw invalid(
                entry.problem ?? (entry.kind === 'link' ? 'A link cannot be started' : 'The entry has no command')
            );
        }

        const { port, command } = entry;
        const args = applyServerInputs(command.args, entry.inputs, inputPrompt(entry)?.revision, input);

        if (port !== null && (await this.#answers(port, 0))) {
            throw conflict(`Port ${port} is already in use`, { reason: 'external', port });
        }

        const branch = await readLaunchBranch(place.path);
        const validate = await admit?.();
        if (admit) {
            const fresh = (await readServerEntries(launchPlace(place))).entries.find(
                candidate => candidate.name === name
            );
            if (!fresh || fingerprint(fresh) !== fingerprint(entry)) throw conflict('The launch entry changed');
            if (port !== null && (await this.#answers(port, 0)))
                throw conflict(`Port ${port} is already in use`, { reason: 'external', port });
        }
        assertNotBeingCloned(this.#store, place.path);
        assertWorkspaceAvailable(this.#store, place.path);
        assertWorkspaceAvailable(this.#store, join(place.path, entry.cwd));
        validate?.();
        const terminal = this.#terminals.create(
            project,
            {
                projectId: project.id,
                folderId: place.folder.id,
                ...(place.workspace && { workspaceId: place.workspace.id }),
                ...(entry.cwd !== '' && { path: entry.cwd }),
                cols: SERVER_TERMINAL_COLS,
                rows: SERVER_TERMINAL_ROWS,
            },
            place,
            shell => {
                const line = typedCommand(shell, command.program, args);

                // A shell that is asked to `exec` a program it cannot find stays at its prompt (bash and sh do), and the server would look alive for good.
                return `${shellFamily(shell) === 'posix' ? `${line} || exit 127` : line}\r`;
            },
            {
                server: name,
                env: { ...(port !== null && { PORT: String(port) }), ...entry.env, CLOWDY_BRANCH: branch ?? '' },
            },
            actor
        );
        // Preserve the previous output when the replacement cannot be created.
        if (run) this.#release(run);

        if (port !== null) {
            this.#probes.delete(port);
        }

        const started: ServerRun = {
            ownerKey: owner,
            projectId: project.id,
            folderId: place.folder.id,
            workspaceId: place.workspace?.id,
            name,
            terminalId: terminal.id,
            started: entry,
            startedAt: performance.now(),
            fingerprint: fingerprint(entry),
        };
        const runs = this.#runs.get(placeKey(project.id, place, owner)) ?? new Map<string, ServerRun>();

        runs.set(name, started);
        this.#runs.set(placeKey(project.id, place, owner), runs);

        return (await this.#find(project, place, name, actor)) ?? snapshot(entry, 'starting', terminal.id);
    }

    /** The row of one name, as the list gives it. */
    async #find(project: Project, place: Place, name: string, actor: ActorContext): Promise<ServerInfo | undefined> {
        return (await this.list(project, place, actor)).servers.find(row => row.name === name);
    }

    /** One listed entry: what it is doing now, from its process when it has one and from its port. */
    async #row(
        entry: ServerEntry,
        run: ServerRun | undefined,
        projectId: string,
        place: Place
    ): Promise<ServerInfo | undefined> {
        const session = run && this.#terminals.find(run.terminalId);

        // The terminal was closed, which ended the server.
        if (run && !session) {
            this.#forget(run);
            run = undefined;
        }

        if (run && session?.isRunning) {
            return this.#alive(run, run.fingerprint !== fingerprint(entry));
        }

        if (entry.problem !== null) {
            // An entry that cannot run, whatever it did before.
            if (run) {
                this.#release(run);
            }

            return snapshot(entry, 'invalid', null, entry.problem);
        }

        if (entry.kind === 'link') {
            return this.#link(entry, run);
        }

        // A look that was made before the process ended says nothing of the port now.
        const { port } = entry;
        const sinceEnded = session?.endedAt === undefined ? undefined : Date.now() - session.endedAt;

        if (port !== null && (await this.#answers(port, sinceEnded))) {
            return snapshot(entry, 'external', run?.terminalId ?? null, this.#holderOf(port, projectId, place) ?? null);
        }

        if (run && session) {
            return ended(entry, run.terminalId, session.exitCode);
        }

        return snapshot(entry, 'stopped');
    }

    /** A link: it has no process, so it is running while its port answers (or when it has none to look at) and stopped when the port does not. A server of this name that ended is let go. */
    async #link(entry: ServerEntry, run: ServerRun | undefined): Promise<ServerInfo> {
        if (run) {
            this.#release(run);
        }

        return snapshot(entry, entry.port === null || (await this.#answers(entry.port)) ? 'running' : 'stopped');
    }

    /** A server that runs: its row is what runs, not what the file says now. */
    async #alive(run: ServerRun, changed: boolean): Promise<ServerInfo> {
        const { started } = run;
        const answers = started.port === null || (await this.#answers(started.port));
        // The server is left alone, as it may be slow or listen elsewhere on purpose: its row says that it has not answered.
        const silent = !answers && performance.now() - run.startedAt > this.#answerWaitMs;

        return {
            ...snapshot(
                started,
                answers ? 'running' : 'starting',
                run.terminalId,
                silent ? `Not answering on port ${started.port} yet` : null
            ),
            changed,
        };
    }

    /**
     * What holds the port when it is a server of this daemon: its name and where it runs, so that the same example in a folder and in its worktree (one port) does not read as a program
     * outside Clowdy. `undefined` when no server of the daemon is known to hold it.
     */
    #holderOf(port: number, projectId: string, place: Place): string | undefined {
        for (const runs of this.#runs.values()) {
            for (const run of runs.values()) {
                if (run.started.port !== port || !this.#terminals.find(run.terminalId)?.isRunning) {
                    continue;
                }

                const same =
                    run.projectId === projectId &&
                    run.folderId === place.folder.id &&
                    run.workspaceId === place.workspace?.id;
                const branch = run.workspaceId ? getWorkspace(this.#store.db, run.workspaceId)?.branch : undefined;
                const where = same
                    ? ''
                    : run.workspaceId
                      ? ` in ${branch ? `the worktree ${branch}` : 'another worktree'}`
                      : ' in another folder';

                return `Port ${port} is in use by ${run.name}${where}`;
            }
        }

        return undefined;
    }

    /** A server whose entry is no longer in the files. One that runs stays; one that failed goes with its entry, unless a file that cannot be read may still hold it. */
    async #orphan(run: ServerRun, problems: ServerFileProblem[]): Promise<ServerInfo | undefined> {
        const session = this.#terminals.find(run.terminalId);

        if (!session) {
            this.#forget(run);

            return undefined;
        }

        if (session.isRunning) {
            return this.#alive(run, true);
        }

        if (problems.length > 0) {
            return ended(run.started, run.terminalId, session.exitCode);
        }

        this.#release(run);

        return undefined;
    }

    /**
     * Whether something answers on the port, as a look not older than `within` ms says (the cache's age unless told less: 0 asks for a new one, and the time since a process ended says that
     * a look from before it ended is no use). Ages are of the clock that does not jump.
     */
    #answers(port: number, within = this.#probeCacheMs): Promise<boolean> {
        const now = performance.now();
        const last = this.#probes.get(port);

        if (last && now - last.at < Math.min(within, this.#probeCacheMs)) {
            return last.answers;
        }

        const answers = answersOn(port, this.#probeTimeoutMs);

        for (const [other, probe] of this.#probes) {
            if (now - probe.at >= this.#probeCacheMs) {
                this.#probes.delete(other);
            }
        }

        this.#probes.set(port, { at: now, answers });

        return answers;
    }

    /** Ends the server's process tree and forgets it, with its terminal. */
    #end(run: ServerRun): Promise<void> {
        run.ending ??= (async () => {
            const session = this.#terminals.find(run.terminalId);

            // A server that ended already left its group to the system: its number may be anyone's now.
            if (session?.isRunning && session.pid !== undefined) {
                const { pid } = session;
                // What the server started is in its group, and outlives a leader that ended on the signal.
                const over = () => !session.isRunning && !processGroupAlive(pid);

                killTree(pid, 'SIGTERM');
                // The hang-up reaches what the group signal did not (a shell that is still the leader).
                session.kill();

                if (!(await waitUntil(over, this.#stopGraceMs))) {
                    killTree(pid, 'SIGKILL');
                    await waitUntil(over, this.#stopGraceMs);
                }
            } else if (session?.isRunning) {
                session.kill();
                await waitUntil(() => !session.isRunning, this.#stopGraceMs);
            }

            this.#release(run);
        })();

        return run.ending;
    }

    /** Forgets the server and closes the terminal it left, which holds nothing anyone needs now. */
    #release(run: ServerRun): void {
        this.#forget(run);

        if (this.#terminals.find(run.terminalId)) {
            this.#terminals.remove(run.terminalId);
        }
    }

    #forget(run: ServerRun): void {
        const key = `${run.ownerKey}\0${run.projectId}\0${run.folderId}\0${run.workspaceId ?? ''}`;
        const runs = this.#runs.get(key);

        if (runs?.get(run.name) === run) {
            runs.delete(run.name);
        }

        if (runs?.size === 0) {
            this.#runs.delete(key);
        }

        if (run.started.port !== null) {
            this.#probes.delete(run.started.port);
        }
    }

    #runsOf(projectId: string, place: Place, ownerKey: string): Map<string, ServerRun> | undefined {
        return this.#runs.get(placeKey(projectId, place, ownerKey));
    }

    /** Ends the servers of a project, a folder or a worktree that is gone, and forgets those whose terminal was closed. */
    #sweep(): void {
        for (const runs of [...this.#runs.values()]) {
            for (const run of [...runs.values()]) {
                if (!this.#terminals.find(run.terminalId)) {
                    this.#forget(run);
                    continue;
                }

                try {
                    resolvePlace(
                        this.#store,
                        requireProject(this.#store, run.projectId),
                        run.folderId,
                        run.workspaceId
                    );
                } catch {
                    void this.#end(run);
                }
            }
        }
    }
}

const placeKey = (projectId: string, place: Place, ownerKey: string): string =>
    `${ownerKey}\0${projectId}\0${place.folder.id}\0${place.workspace?.id ?? ''}`;

const startKey = (project: Project, place: Place, name: string, ownerKey: string): string =>
    `${placeKey(project.id, place, ownerKey)}\0${name}`;

/** Where the files of a place are read: its own directory, and for a worktree the folder's own checkout in place of a file the worktree has not. */
function launchPlace(place: Place): LaunchPlace {
    return place.workspace ? { path: place.path, checkoutPath: place.folder.path } : { path: place.path };
}

/** What the file said about an entry that matters to a running server: when it differs from what it said at the start, the server is out of date. */
function fingerprint(entry: ServerEntry): string {
    return JSON.stringify([
        entry.kind,
        entry.file,
        entry.command,
        entry.cwd,
        entry.port,
        entry.url,
        entry.env,
        entry.problem,
        entry.inputs,
    ]);
}

function inputPrompt(entry: ServerEntry) {
    if (!entry.inputs) return undefined;

    return {
        fields: entry.inputs,
        revision: createHash('sha256').update(fingerprint(entry)).digest('hex'),
    };
}

function snapshot(
    entry: ServerEntry,
    status: ServerInfo['status'],
    terminalId: string | null = null,
    problem: string | null = null
): ServerInfo {
    return {
        name: entry.name,
        command: entry.commandLine,
        cwd: entry.cwd,
        port: entry.port,
        url: entry.url,
        file: entry.file,
        status,
        problem,
        terminalId,
        kind: entry.kind,
        changed: false,
        ...(entry.inputs && { inputPrompt: inputPrompt(entry) }),
    };
}

/** No file lists a server of this name; `reason` tells it from a place that is not there, which a client words differently. */
const unlisted = (name: string) =>
    new CommandError('not_found', `Server ${name} does not exist`, { reason: 'unlisted' });

/** How a server that ended on its own is told to the person. */
/** The exit codes that are no failure: the program ran to its end (0), or the person stopped it with Ctrl+C (130, the code of SIGINT). */
const CLEAN_EXIT_CODES: readonly (number | undefined)[] = [0, 130];

/** The row of a server whose process has ended: `finished` when it ended without a failure, `failed` with the way it ended otherwise. The terminal holds the output either way. */
function ended(entry: ServerEntry, terminalId: string, code: number | undefined): ServerInfo {
    return CLEAN_EXIT_CODES.includes(code)
        ? snapshot(entry, 'finished', terminalId)
        : snapshot(entry, 'failed', terminalId, exitReason(code));
}

function exitReason(code: number | undefined): string {
    if (code === 127) {
        return 'The command was not found (exit code 127)';
    }

    return code !== undefined && code > 128 ? `Ended by a signal (exit code ${code})` : `Exited with code ${code}`;
}

/** Waits until `done` holds, at most `limit` ms. */
async function waitUntil(done: () => boolean, limit: number): Promise<boolean> {
    const deadline = performance.now() + limit;

    while (!done()) {
        if (performance.now() > deadline) {
            return false;
        }

        await new Promise(resolve => setTimeout(resolve, 10));
    }

    return true;
}

/** Whether something accepts a connection on the port, on this machine's IPv4 or IPv6 loopback. */
async function answersOn(port: number, timeoutMs: number): Promise<boolean> {
    const answers = await Promise.all(['127.0.0.1', '::1'].map(host => connects(host, port, timeoutMs)));

    return answers.some(Boolean);
}

function connects(host: string, port: number, timeoutMs: number): Promise<boolean> {
    return new Promise(resolve => {
        const socket = createConnection({ host, port });
        const done = (answered: boolean) => {
            socket.destroy();
            resolve(answered);
        };

        socket.setTimeout(timeoutMs, () => done(false));
        socket.once('connect', () => done(true));
        socket.once('error', () => done(false));
    });
}
