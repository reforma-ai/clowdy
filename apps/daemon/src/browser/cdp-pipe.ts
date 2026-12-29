import { Readable, Writable } from 'node:stream';

import { CommandError, unavailable } from '../errors';

import type { ChildProcess } from 'node:child_process';

const COMMAND_MS = 4_000;
const OPTIONAL_COMMAND_MS = 1_500;
const MAX_MESSAGE = 2 * 1024 * 1024;
const STDERR_DRAIN_MS = 100;
const RETRY_MS = 25;

type Result = Record<string, unknown>;

/** Narrow debugging pipe `HostedTab` drives: either a local Chromium process (`CdpPipe`) or an attached desktop tab. */
export interface HostedTabPipe {
    readonly stopped: AbortSignal;
    onEvent?: (method: string, params: Result, sessionId?: string) => void;
    send(method: string, params?: object, sessionId?: string): Promise<Result>;
    optional(method: string, params: object, sessionId: string, signal: AbortSignal): Promise<Result>;
    close(): Promise<void>;
}

interface Pending {
    resolve: (result: Result) => void;
    reject: (error: Error) => void;
}

interface Message {
    id?: number;
    method?: string;
    params?: Result;
    sessionId?: string;
    result?: Result;
    error?: { message: unknown };
}

/** Chromium answered, and refused the command. */
export class BrowserProtocolError extends CommandError {
    constructor(readonly protocolMessage: unknown) {
        super('unavailable', 'The browser couldn’t complete the action');
    }
}

/** Chromium briefly rejects page commands while a navigation replaces its renderer. */
export const isReplacingPage = (error: unknown): boolean =>
    error instanceof BrowserProtocolError && error.protocolMessage === 'Not attached to an active page';

/** Runs a page command again until the renderer it reaches is the new one. */
export async function throughNavigation<T>(command: () => Promise<T>, deadline = Date.now() + COMMAND_MS): Promise<T> {
    for (;;) {
        try {
            return await command();
        } catch (error) {
            if (!isReplacingPage(error) || Date.now() >= deadline) throw error;
            await new Promise(resolve => setTimeout(resolve, RETRY_MS));
        }
    }
}

/** Chromium's debugging pipe reads fd 3, writes fd 4, and separates JSON messages with NUL. */
export class CdpPipe {
    #pending = new Map<number, Pending>();
    #sequence = 0;
    #unread = Buffer.alloc(0);
    #closed?: Promise<void>;
    #groupSignaled = false;
    readonly #stopped = new AbortController();
    /** Aborted as soon as the browser starts to close, for any reason. */
    readonly stopped = this.#stopped.signal;
    /** Receives protocol events, which share the pipe with replies. `sessionId` names the target they came from. */
    onEvent?: (method: string, params: Result, sessionId?: string) => void;
    readonly #input: Writable;
    readonly #output: Readable;
    readonly #exited: Promise<void>;

    constructor(
        private readonly child: ChildProcess,
        private readonly disposeProfile: () => Promise<void>,
        private readonly signal: AbortSignal,
        private readonly onClose: () => void
    ) {
        this.#exited = new Promise(resolve => child.once('close', () => resolve()));
        child.once('exit', this.#abort);
        child.on('error', this.#abort);
        const [, , , input, output] = child.stdio;
        if (!(input instanceof Writable) || !(output instanceof Readable)) {
            this.#abort();
            throw unavailable('Couldn’t open the browser control pipe');
        }
        this.#input = input;
        this.#output = output;
        input.on('error', this.#abort);
        output.on('error', this.#abort);
        output.on('end', this.#abort);
        output.on('data', (data: Buffer) => this.#receive(data));
        signal.addEventListener('abort', this.#abort, { once: true });
        if (signal.aborted) this.#abort();
    }

    #abort = () => void this.close().catch(() => undefined);

    #receive(data: Buffer): void {
        if (this.#closed) return;
        // What was left over holds no separator. The limit is on one message, however many arrive together.
        const scanned = this.#unread.length;
        this.#unread = Buffer.concat([this.#unread, data]);
        let start = 0;
        for (let end = this.#unread.indexOf(0, scanned); end !== -1; end = this.#unread.indexOf(0, start)) {
            if (end - start > MAX_MESSAGE) return this.#abort();
            try {
                this.#dispatch(JSON.parse(this.#unread.toString('utf8', start, end)));
            } catch {
                return this.#abort();
            }
            start = end + 1;
        }
        this.#unread = this.#unread.subarray(start);
        if (this.#unread.length > MAX_MESSAGE) this.#abort();
    }

    #dispatch(message: Message): void {
        if (message.id === undefined) {
            if (message.method) this.onEvent?.(message.method, message.params ?? {}, message.sessionId);
            return;
        }
        const pending = this.#pending.get(message.id);
        if (!pending) return;
        this.#pending.delete(message.id);
        if (message.error) pending.reject(new BrowserProtocolError(message.error.message));
        else pending.resolve(message.result ?? {});
    }

    #write(method: string, params: object, sessionId?: string) {
        if (this.#closed) throw unavailable('The device browser closed');
        const id = ++this.#sequence;
        const reply = Promise.withResolvers<Result>();
        this.#pending.set(id, reply);
        this.#input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
        return { id, ...reply };
    }

    /** A command the tab cannot work without: when it goes unanswered, the browser closes. */
    async send(method: string, params: object = {}, sessionId?: string): Promise<Result> {
        const { promise } = this.#write(method, params, sessionId);
        const timer = setTimeout(this.#abort, COMMAND_MS).unref();
        try {
            return await promise;
        } finally {
            clearTimeout(timer);
        }
    }

    /** Optional metadata may fail without retiring the tab or other commands on its pipe. */
    async optional(method: string, params: object, sessionId: string, signal: AbortSignal): Promise<Result> {
        const ended = () => unavailable('The optional browser request ended');
        if (signal.aborted) throw ended();
        const { id, promise, reject } = this.#write(method, params, sessionId);
        const end = () => {
            this.#pending.delete(id);
            reject(ended());
        };
        const timer = setTimeout(end, OPTIONAL_COMMAND_MS).unref();
        signal.addEventListener('abort', end, { once: true });
        try {
            return await promise;
        } finally {
            clearTimeout(timer);
            signal.removeEventListener('abort', end);
        }
    }

    close(): Promise<void> {
        this.#stopGroup();
        this.#stopped.abort();
        return (this.#closed ??= Promise.resolve().then(async () => {
            this.signal.removeEventListener('abort', this.#abort);
            for (const pending of this.#pending.values())
                pending.reject(unavailable('The device browser stopped responding'));
            this.#pending.clear();
            this.#input?.destroy();
            this.#output?.destroy();
            // Preserve the startup refusal, even if a helper inherited stderr and outlives the browser.
            const stderrDeadline = setTimeout(() => this.child.stderr?.destroy(), STDERR_DRAIN_MS).unref();
            try {
                await this.#exited;
                await this.disposeProfile();
            } finally {
                clearTimeout(stderrDeadline);
                this.onClose();
            }
        }));
    }

    #stopGroup(): void {
        const { pid } = this.child;
        if (!pid || this.#groupSignaled) return;
        this.#groupSignaled = true;
        // The detached Chromium leader owns this group. Its workers can still be alive when the leader exits.
        try {
            process.kill(-pid, 'SIGKILL');
        } catch {
            if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL');
        }
    }
}
