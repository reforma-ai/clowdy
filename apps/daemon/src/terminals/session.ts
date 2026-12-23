import { rmSync } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isTerminalSize, TERMINAL_SCROLLBACK } from '@clowdy/protocol';
import { SerializeAddon } from '@xterm/addon-serialize';
import { Terminal } from '@xterm/headless';

import { type Pty, probeForegroundProcess, type SpawnPty } from './pty';

import type {
    FolderId,
    ProjectId,
    TerminalInfo,
    TerminalServerMessage,
    TerminalState,
    WorkspaceId,
} from '@clowdy/protocol';
import type { Shell } from './shell';

/** Output is passed on once per turn of the event loop, or at once when this much has piled up: a burst becomes few frames, a keystroke's echo waits no longer than a turn. */
const MAX_BATCH_BYTES = 64 * 1024;

/** How long output waits before the log is rewritten with it: one rewrite a second at most however busy the shell (the log is for agents to read). */
const LOG_DELAY_MS = 1000;

/**
 * A command typed for the person (`typeWhenReady`) waits until the shell has drawn its prompt: the first output, then this long with nothing more. Typed before that the shell would
 * still run it, from the terminal's input queue, but the line would show twice, once as the terminal echoed it and once after the prompt.
 */
const PROMPT_QUIET_MS = 150;
/** The most `typeWhenReady` waits for a shell that prints nothing, or never stops: it types then, and the terminal's own queue holds the line until the shell reads. */
const PROMPT_MAX_WAIT_MS = 3000;

/** How often attached terminals check whether the shell started or finished a foreground command. */
const BUSY_POLL_MS = 500;

/** DECSET mouse report encodings (UTF-8, SGR, urxvt, SGR pixels); setting one replaces the other. */
const MOUSE_ENCODINGS = new Set([1005, 1006, 1015, 1016]);

export interface TerminalSpec {
    ownerKey?: string;
    projectId: ProjectId;
    folderId: FolderId;
    /** The worktree of the folder the shell runs in, in place of the folder's own checkout. */
    workspaceId?: WorkspaceId;
    cwd: string;
    shell: Shell;
    env: Record<string, string>;
    cols: number;
    rows: number;
    /** Absolute path of the plain-text log. Absent when the daemon is not writing one. */
    logPath?: string;
    /** Internal operation callback, invoked once the process exits. */
    onExit?: (exitCode: number) => void;
    /** The running operation was explicitly closed. */
    onCancel?: () => void;
    /** A trusted operation may inspect output as well as displaying it. */
    onOutput?: (data: Uint8Array) => void;
    /** Seam for tests: reports whether a shell `pid` is currently running a foreground command. */
    probeBusy?: (pid: number) => boolean | Promise<boolean>;
    /** Seam for tests: how often attached clients poll `probeBusy`. */
    busyPollMs?: number;
}

export type ScreenMessage = Extract<TerminalServerMessage, { type: 'screen' }>;

/** What a client of a terminal receives. All calls come from the daemon's one thread, in the order things happened. */
export interface TerminalListener {
    /** The whole screen, first and again whenever the client has to start over. Output after it continues from exactly there. */
    screen: (message: ScreenMessage) => void;
    output: (data: Uint8Array) => void;
    busy?: (busy: boolean) => void;
    exit: (exitCode: number) => void;
    /** The terminal was closed: nothing more will come, and attaching again finds it gone. */
    gone: () => void;
}

interface Attachment {
    /** Output that came while the screen was being taken, by batch number; `undefined` once the client is up to date. */
    queue: Array<{ seq: number; data: Uint8Array }> | undefined;
    /** Latest busy transition that arrived while the screen was being taken; delivered right after the screen. */
    busy?: boolean;
}

function concat(chunks: Uint8Array[], size: number): Uint8Array {
    if (chunks.length === 1) {
        return chunks[0];
    }

    const result = new Uint8Array(size);
    let offset = 0;

    for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.length;
    }

    return result;
}

/**
 * One shell on a PTY, mirrored into a headless xterm so that a client that comes later (a reloaded window, a second one, one on the far side of a bad
 * connection) is given the exact screen, full-screen programs and scrollback included, and then the live output from that very point.
 */
export class TerminalSession {
    readonly createdAt = Date.now();
    readonly #mirror: Terminal;
    readonly #serializer = new SerializeAddon();
    readonly #clients = new Map<TerminalListener, Attachment>();
    #pty: Pty | undefined;
    #state: TerminalState = 'running';
    #exitCode: number | undefined;
    #endedAt: number | undefined;
    #cols: number;
    #rows: number;
    /** Resolves once every write to the mirror so far has been parsed. */
    #parsed: Promise<void> = Promise.resolve();
    #batch: Uint8Array[] = [];
    #batchBytes = 0;
    #flushScheduled = false;
    #disposed = false;
    /** How many batches of output there have been: a client that is shown a screen knows which batches it already holds. */
    #seq = 0;
    // `addon-serialize` restores mouse tracking but not these, so a screen appends them.
    #mouseEncoding: number | undefined;
    #cursorHidden = false;
    /** The rewrite of the log that is waiting for `LOG_DELAY_MS` to pass. */
    #logTimer: ReturnType<typeof setTimeout> | undefined;
    /** The rewrites of the log, one after the other: the last one that was started, done when all are. */
    #logWrites: Promise<void> = Promise.resolve();
    /** A line waiting for the prompt (`typeWhenReady`), with the timers that decide when. */
    #typing: { text: string; quiet?: ReturnType<typeof setTimeout>; limit: ReturnType<typeof setTimeout> } | undefined;
    #busy = false;
    #busyTimer: ReturnType<typeof setInterval> | undefined;
    #busyPromise: Promise<boolean> | undefined;

    constructor(
        readonly id: string,
        readonly spec: TerminalSpec
    ) {
        this.#cols = spec.cols;
        this.#rows = spec.rows;
        this.#mirror = new Terminal({
            cols: spec.cols,
            rows: spec.rows,
            scrollback: TERMINAL_SCROLLBACK,
            allowProposedApi: true,
        });
        this.#mirror.loadAddon(this.#serializer);
        this.#trackModes();
    }

    get state(): TerminalState {
        return this.#state;
    }

    get exitCode(): number | undefined {
        return this.#exitCode;
    }

    /** When the shell ended, if it did. */
    get endedAt(): number | undefined {
        return this.#endedAt;
    }

    get isRunning(): boolean {
        return this.#state === 'running';
    }

    get pid(): number | undefined {
        return this.#pty?.pid;
    }

    get isBusy(): boolean {
        return this.isRunning && this.#busy;
    }

    info(): TerminalInfo {
        const { projectId, folderId, workspaceId, cwd, shell } = this.spec;

        return {
            id: this.id,
            projectId,
            folderId,
            ...(workspaceId !== undefined && { workspaceId }),
            cwd,
            shell: shell.name,
            cols: this.#cols,
            rows: this.#rows,
            state: this.#state,
            exitCode: this.#exitCode,
            createdAt: this.createdAt,
            ...(this.spec.logPath !== undefined && { logPath: this.spec.logPath }),
            ...(this.isBusy && { busy: true }),
        };
    }

    /** Probes the shell's foreground command state asynchronously and notifies attached listeners if it changed. */
    refreshBusy(): Promise<boolean> {
        this.#busyPromise ??= this.#runBusyProbe();

        return this.#busyPromise;
    }

    async #runBusyProbe(): Promise<boolean> {
        try {
            const next = await this.#probeBusyAsync();

            this.#applyBusy(next);

            return this.isBusy;
        } finally {
            this.#busyPromise = undefined;
        }
    }

    /** Starts the shell. Throws when the program cannot be started; nothing of the session is left running then. */
    start(spawn: SpawnPty): void {
        const { shell, cwd, env } = this.spec;

        this.#pty = spawn({
            cmd: [shell.file, ...shell.args],
            cwd,
            env,
            cols: this.#cols,
            rows: this.#rows,
            onData: data => this.#receive(data),
            onExit: exitCode => this.#ended(exitCode),
        });
    }

    write(data: string | Uint8Array): void {
        this.#pty?.write(data);
    }

    /**
     * Types `text` into the shell as the person would, once it shows its prompt (no output for `PROMPT_QUIET_MS` after the first, or `PROMPT_MAX_WAIT_MS` at the most), so the
     * command a button opened the terminal for is already on the screen and already run. The caller ends `text` with the Enter. A shell that ended meanwhile gets nothing.
     */
    typeWhenReady(text: string): void {
        this.#typing = { text, limit: setTimeout(() => this.#typeNow(), PROMPT_MAX_WAIT_MS) };
    }

    /** Resizes the shell and the mirror. A size the PTY cannot take is ignored. */
    resize(cols: number, rows: number): boolean {
        if (!this.isRunning || !isTerminalSize(cols, rows)) {
            return false;
        }

        if (cols !== this.#cols || rows !== this.#rows) {
            this.#pty?.resize(cols, rows);
            this.#mirror.resize(cols, rows);
            this.#cols = cols;
            this.#rows = rows;
            this.#scheduleLog();
        }

        return true;
    }

    kill(): void {
        this.#pty?.kill();
    }

    /**
     * Gives the client the screen as it is now, then everything the shell prints after it. Attaching a client again starts it over with a new screen, which is
     * how a client that fell behind catches up.
     */
    async attach(listener: TerminalListener): Promise<void> {
        if (this.#disposed) {
            listener.gone();

            return;
        }

        const attachment: Attachment = { queue: [] };

        this.#clients.set(listener, attachment);
        await this.refreshBusy();

        if (this.#clients.get(listener) !== attachment) {
            return;
        }

        const screen = await this.#screen();

        // Detached, attached again, or the terminal closed, while the screen was being taken.
        if (!screen || this.#clients.get(listener) !== attachment) {
            return;
        }

        const { message, seq } = screen;
        const queued = attachment.queue ?? [];
        const pendingBusy = attachment.busy;

        attachment.queue = undefined;
        attachment.busy = undefined;
        this.#startBusyPoll();
        listener.screen(message);

        for (const { seq: batch, data } of queued) {
            // The screen holds every batch up to `seq`.
            if (batch > seq) {
                listener.output(data);
            }
        }

        if (pendingBusy !== undefined && pendingBusy !== Boolean(message.busy)) {
            listener.busy?.(pendingBusy);
        }
    }

    detach(listener: TerminalListener): void {
        this.#clients.delete(listener);
        if (this.#clients.size === 0) {
            this.#stopBusyPoll();
        }
    }

    /** Kills the shell, frees the mirror and tells the clients the terminal is gone. */
    dispose(): void {
        if (this.#disposed) return;
        if (this.isRunning) this.spec.onCancel?.();
        this.#disposed = true;
        this.#stopBusyPoll();
        this.#busy = false;
        this.#dropTyping();
        clearTimeout(this.#logTimer);
        this.#removeLog();
        // A rewrite that was under way when the terminal closed may land after the removal.
        void this.#logWrites.then(() => this.#removeLog());
        this.kill();
        this.#mirror.dispose();

        const listeners = [...this.#clients.keys()];

        this.#clients.clear();

        for (const listener of listeners) {
            listener.gone();
        }
    }

    #receive(data: Uint8Array): void {
        try {
            this.spec.onOutput?.(data);
        } catch {
            // An operation's output observer must not interrupt the terminal stream.
        }
        if (this.#typing) {
            clearTimeout(this.#typing.quiet);
            this.#typing.quiet = setTimeout(() => this.#typeNow(), PROMPT_QUIET_MS);
        }

        // Bun reuses the buffer behind a chunk.
        this.#batch.push(data.slice());
        this.#batchBytes += data.length;

        if (this.#batchBytes >= MAX_BATCH_BYTES) {
            this.#flush();
        } else if (!this.#flushScheduled) {
            this.#flushScheduled = true;
            setImmediate(() => this.#flush());
        }
    }

    /** Forgets the line `typeWhenReady` was holding: the shell is gone. */
    #dropTyping(): void {
        if (this.#typing) {
            clearTimeout(this.#typing.quiet);
            clearTimeout(this.#typing.limit);
            this.#typing = undefined;
        }
    }

    /** Types the line `typeWhenReady` was holding. */
    #typeNow(): void {
        const typing = this.#typing;

        this.#typing = undefined;

        if (typing) {
            clearTimeout(typing.quiet);
            clearTimeout(typing.limit);
            this.write(typing.text);
        }
    }

    #flush(): void {
        this.#flushScheduled = false;

        // What a shell prints while it is being killed has nowhere to go.
        if (this.#disposed || this.#batch.length === 0) {
            return;
        }

        const data = concat(this.#batch, this.#batchBytes);
        const seq = ++this.#seq;

        this.#batch = [];
        this.#batchBytes = 0;
        this.#parsed = new Promise(resolve => this.#mirror.write(data, resolve));
        this.#scheduleLog();

        for (const [listener, attachment] of this.#clients) {
            if (attachment.queue) {
                attachment.queue.push({ seq, data });
            } else {
                listener.output(data);
            }
        }
    }

    #ended(exitCode: number): void {
        this.#stopBusyPoll();
        this.#busy = false;
        this.#dropTyping();
        this.#flush();
        // What the shell printed last is in the log at once, not a second later.
        this.#scheduleLog(0);
        this.#state = 'exited';
        this.#exitCode = exitCode;
        this.#endedAt = Date.now();
        this.#pty = undefined;
        this.spec.onExit?.(exitCode);

        for (const [listener, attachment] of this.#clients) {
            // A client still being given its screen gets the state with it.
            if (!attachment.queue) {
                listener.exit(exitCode);
            }
        }
    }

    /** The mirror's screen once it has parsed everything received, and the number of the last batch it holds; `undefined` when the terminal was closed meanwhile. */
    async #screen(): Promise<{ message: ScreenMessage; seq: number } | undefined> {
        this.#flush();

        // Output can arrive while waiting; take the screen only when nothing is left to parse.
        let parsed: Promise<void>;

        do {
            parsed = this.#parsed;
            await parsed;
        } while (parsed !== this.#parsed);

        if (this.#disposed) {
            return undefined;
        }

        const modes =
            (this.#mouseEncoding ? `\x1b[?${this.#mouseEncoding}h` : '') + (this.#cursorHidden ? '\x1b[?25l' : '');
        const message: ScreenMessage = {
            type: 'screen',
            screen: this.#serializer.serialize({ scrollback: TERMINAL_SCROLLBACK }) + modes,
            cols: this.#cols,
            rows: this.#rows,
            state: this.#state,
            ...(this.#exitCode !== undefined && { exitCode: this.#exitCode }),
            ...(this.isBusy && { busy: true }),
        };

        return { message, seq: this.#seq };
    }

    async #probeBusyAsync(): Promise<boolean> {
        if (!this.isRunning || this.#disposed) return false;
        if (this.spec.shell.name === 'operation') return true;
        const pid = this.#pty?.pid;
        if (pid === undefined) return false;
        if (this.spec.probeBusy) return await this.spec.probeBusy(pid);
        return await probeForegroundProcess(pid, this.spec.shell);
    }

    #applyBusy(next: boolean): void {
        const resolved = this.isRunning && !this.#disposed && next;
        if (resolved === this.#busy) return;

        this.#busy = resolved;

        for (const [listener, attachment] of this.#clients) {
            if (attachment.queue) {
                attachment.busy = resolved;
            } else {
                listener.busy?.(resolved);
            }
        }
    }

    #startBusyPoll(): void {
        if (this.#busyTimer || !this.isRunning || this.#disposed) return;
        this.#busyTimer = setInterval(() => {
            if (!this.isRunning || this.#disposed || this.#clients.size === 0) return;
            void this.refreshBusy();
        }, this.spec.busyPollMs ?? BUSY_POLL_MS);
        this.#busyTimer.unref?.();
    }

    #stopBusyPoll(): void {
        if (this.#busyTimer) {
            clearInterval(this.#busyTimer);
            this.#busyTimer = undefined;
        }
    }

    /** Watches DECSET/DECRST and RIS without consuming them; the mirror still applies each. */
    #trackModes(): void {
        const onMode =
            (isSet: boolean) =>
            (params: Array<number | number[]>): boolean => {
                for (const param of params) {
                    if (param === 25) {
                        this.#cursorHidden = !isSet;
                    } else if (typeof param === 'number' && MOUSE_ENCODINGS.has(param)) {
                        this.#mouseEncoding = isSet ? param : undefined;
                    }
                }

                return false;
            };

        this.#mirror.parser.registerCsiHandler({ prefix: '?', final: 'h' }, onMode(true));
        this.#mirror.parser.registerCsiHandler({ prefix: '?', final: 'l' }, onMode(false));
        this.#mirror.parser.registerEscHandler({ final: 'c' }, () => {
            this.#mouseEncoding = undefined;
            this.#cursorHidden = false;

            return false;
        });
    }

    /** Rewrites the log `delayMs` from now (`LOG_DELAY_MS` by default), once the mirror has parsed the output it has by then: all the output of that time is one write. */
    #scheduleLog(delayMs = LOG_DELAY_MS): void {
        if (!this.spec.logPath || this.#disposed) {
            return;
        }

        if (this.#logTimer) {
            if (delayMs > 0) return;

            clearTimeout(this.#logTimer);
        }

        this.#logTimer = setTimeout(() => {
            this.#logTimer = undefined;
            this.#logWrites = this.#logWrites.then(() => this.#writeLog());
        }, delayMs);
        this.#logTimer.unref?.();
    }

    async #writeLog(): Promise<void> {
        const path = this.spec.logPath;

        if (!path) {
            return;
        }

        try {
            let parsed: Promise<void>;

            // Output that arrives while waiting is part of this rewrite, not a second one.
            do {
                parsed = this.#parsed;
                await parsed;
            } while (parsed !== this.#parsed);
        } catch {
            // The mirror discarded the burst. A later one schedules another rewrite.
            return;
        }

        if (this.#disposed) {
            return;
        }

        try {
            const text = plainBuffer(this.#mirror);

            if (
                text === '' &&
                !(await stat(path).then(
                    () => true,
                    () => false
                ))
            ) {
                return;
            }

            await mkdir(dirname(path), { recursive: true, mode: 0o700 });
            const temporary = join(dirname(path), `.${this.id}.log.tmp`);

            // Replacing the file keeps the previous log when the rename does not land.
            await writeFile(temporary, text, { mode: 0o600 });

            if (this.#disposed) {
                await rm(temporary, { force: true });

                return;
            }

            await rename(temporary, path);
        } catch (error) {
            console.warn('[clowdy] could not write the terminal log:', error);
        }
    }

    #removeLog(): void {
        const path = this.spec.logPath;

        if (!path) {
            return;
        }

        const temporary = join(dirname(path), `.${this.id}.log.tmp`);

        // A file the process cannot remove must not keep the shell alive.
        for (const target of [path, temporary]) {
            try {
                rmSync(target, { force: true });
            } catch {
                // already gone, or not ours to force
            }
        }
    }
}

/** The active buffer as plain rows: one line per drawn row, trailing blanks cut, trailing empty rows dropped. */
function plainBuffer(terminal: Terminal): string {
    const buffer = terminal.buffer.active;
    const lines: string[] = [];

    for (let index = 0; index < buffer.length; index++) {
        lines.push(buffer.getLine(index)?.translateToString(true) ?? '');
    }

    while (lines.length > 0 && lines[lines.length - 1] === '') {
        lines.pop();
    }

    return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}
