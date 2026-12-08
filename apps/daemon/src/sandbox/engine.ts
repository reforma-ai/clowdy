import variant from '@jitl/quickjs-singlefile-cjs-release-sync';
import { newQuickJSWASMModuleFromVariant, newVariant } from 'quickjs-emscripten-core';

import { assertJsonValue } from './bridge';

import type {
    EmscriptenModuleCallbacks,
    EmscriptenModuleLoaderOptions,
    QuickJSContext,
    QuickJSDeferredPromise,
    QuickJSHandle,
    QuickJSRuntime,
    QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import type { JsonValue } from './bridge';

/** The resource limits of the sandbox (the workflow spec, section 3.2). They are fixed; a test may pass smaller ones. */
export interface SandboxLimits {
    /** The memory limit QuickJS keeps itself. It cannot size a string or a buffer here, so it is only the first line of defence: see `heapBytes`. */
    memoryBytes: number;
    /** The whole heap of the run's WebAssembly instance: the wall nothing goes past, whatever it allocates. */
    heapBytes: number;
    stackBytes: number;
    /** How long the script may run, in milliseconds, each time it is entered: at the start and after each settled call. */
    deadlineMs: number;
}

/**
 * `stackBytes` is what QuickJS counts on its own stack, and the engine runs on the daemon's stack too, which QuickJS cannot see. A script that recurses
 * through built-ins (`map`, `JSON.stringify`, a getter, a promise executor) uses several times more of the daemon's stack per level than plain
 * recursion does, and where the daemon's stack runs out first the script gets no error it can catch: the engine is cut off and dropped. Measured on
 * Bun 1.4 on macOS, the daemon's stack ends at 230 to 260 KiB of QuickJS's count for the worst recursion through a built-in (an object whose `toString`
 * calls `String` on itself) and at about 510 KiB for plain recursion. With 512 KiB, 11 of 14 recursions measured ended that way, and plain endless
 * recursion, the likeliest mistake, stopped one call before the daemon's stack did; with 256 KiB, one did; with 192 KiB every one ended with QuickJS's own
 * error, with at least 30% to spare. A value 256 levels deep, the deepest the sandbox passes, needs about 96 KiB; plain recursion gets about 1,100 calls.
 */
export const SANDBOX_LIMITS: Readonly<SandboxLimits> = {
    memoryBytes: 32 * 1024 * 1024,
    heapBytes: 64 * 1024 * 1024,
    stackBytes: 192 * 1024,
    deadlineMs: 1000,
};

/** The limits a caller asked for: each may be smaller than the sandbox allows, never larger, or a test could build an engine the other checks do not hold for. */
export function narrow(limits: Readonly<SandboxLimits>, asked: Partial<SandboxLimits> = {}): SandboxLimits {
    const narrowed = { ...limits };

    for (const name of Object.keys(limits) as (keyof SandboxLimits)[]) {
        const value = asked[name];

        if (value === undefined) {
            continue;
        }

        if (!Number.isFinite(value) || value < 1 || value > limits[name]) {
            throw new RangeError(`The sandbox limit ${name} must be a number from 1 to ${limits[name]}`);
        }

        narrowed[name] = value;
    }

    return narrowed;
}

/** The longest text of an error the script threw that goes into the error of the run: a script can throw a message as long as its heap. */
const MAX_ERROR_CHARS = 2000;

/** The size a WebAssembly page, and the least memory the engine's module asks for (16 MiB). */
const PAGE_BYTES = 64 * 1024;
const ENGINE_MIN_PAGES = 256;

export interface Engine {
    module: QuickJSWASMModule;
    /** The memory of this engine alone: its size shows how much of `heapBytes` the run has taken. */
    memory: WebAssembly.Memory;
}

/**
 * A QuickJS engine of its own for one run. Its WebAssembly memory has a hard maximum of `heapBytes`, so a script that makes strings or buffers
 * (which QuickJS's own memory limit cannot count here) hits a wall at that size, fails with "out of memory", and leaves nothing behind: the memory
 * goes with the engine, and neither another run nor the daemon feels it. Making one takes about 10 ms on the daemon's own thread, and a child workflow
 * makes another; the WASM is a string inside the package.
 *
 * The engine prints nothing: the only thing it ever writes to stderr is the `Aborted(...)` line of an engine that cannot be closed (see
 * `SandboxRun.finish`), which is counted in `sandboxStats` and is no news to whoever reads the daemon's log. The same text comes with the exception.
 */
export async function createEngine(heapBytes: number): Promise<Engine> {
    const memory = new WebAssembly.Memory({
        initial: ENGINE_MIN_PAGES,
        maximum: Math.max(ENGINE_MIN_PAGES, Math.ceil(heapBytes / PAGE_BYTES)),
    });
    // `printErr` is an Emscripten option the package passes on but does not declare.
    const emscriptenModule = { printErr: () => {} } as EmscriptenModuleLoaderOptions;

    return {
        module: await newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmMemory: memory, emscriptenModule })),
        memory,
    };
}

/** The sandbox cut its engine off half-way through a call, because the script went on running after it was interrupted. */
class SandboxHardStop extends Error {}

/**
 * QuickJS reports an interrupt as an exception, and a script can swallow an exception without a `try`: an `async` function, a `Promise` executor, a
 * promise job and the closing of an iterator all turn it into a rejection or drop it, and the loop that called them goes on. A script that
 * does that in a loop (`for (;;) { (async () => { for (let i = 0; i < 1e5; i++); })(); }`) is never stopped by the interrupt handler, and the whole
 * daemon waits on it, since the engine runs on the daemon's own thread. So the first poll after the deadline lets the interrupt through (the usual
 * way out, which keeps the engine closable), and a second one throws from the host side of the poll: the exception passes through the engine's
 * frames, which nothing in the script can catch, and ends the call. The engine is half-way through that call and must never be touched again.
 *
 * The package catches what its own interrupt handler throws, so the hook is the callback the WebAssembly module imports, which is what `shouldInterrupt` is.
 */
function hardenInterrupt(module: QuickJSWASMModule, hardStop: () => boolean): void {
    const callbacks = (module as unknown as { module?: { callbacks?: Partial<EmscriptenModuleCallbacks> } }).module
        ?.callbacks;
    const shouldInterrupt = callbacks?.shouldInterrupt;

    if (!callbacks || typeof shouldInterrupt !== 'function') {
        throw new Error(
            'The QuickJS package no longer has the interrupt callback the sandbox hardens: update hardenInterrupt'
        );
    }

    callbacks.shouldInterrupt = (...args) => {
        if (hardStop()) {
            throw new SandboxHardStop('The script went on running after it was interrupted');
        }

        return shouldInterrupt.apply(callbacks, args);
    };
}

const stats = { open: 0, abandoned: 0 };

/**
 * How many sandboxes are open right now, and how many were dropped without a clean close since the daemon started: a script that overflowed the host's
 * stack or ran out of memory half-way through a call leaves QuickJS in a state it cannot close from. Nothing is lost by that, since the memory of an
 * engine is its own; the count tells a test that a run which should have ended cleanly did not.
 */
export function sandboxStats(): { open: number; abandoned: number } {
    return { ...stats };
}

/** The script failed: it threw, ran out of a resource, or was cut off. `line` is the line of the script it failed on, when known. */
export class SandboxRuntimeError extends Error {
    constructor(
        message: string,
        readonly line?: number
    ) {
        super(message);
        this.name = 'SandboxRuntimeError';
    }
}

/**
 * How the messages of the engine name what it runs. `subject: 'workflow'`, `waitsFor: 'an agent'` and `calls: 'agent or workflow call'` give "The
 * workflow ran for more than 1 s without waiting for an agent" and "no agent or workflow call is running".
 */
export interface SandboxWording {
    /** What the script is called in a sentence about it. */
    subject: string;
    /** What a script that is not running waits for: the end of a host call, in a sentence about a script that ran too long. */
    waitsFor: string;
    /** What counts as a call in flight, in a sentence about a script that waits and nothing is running. */
    calls: string;
}

export function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function clip(text: string, limit = MAX_ERROR_CHARS): string {
    return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function tooDeep(wording: SandboxWording): string {
    return `The ${wording.subject} nests code or calls deeper than the sandbox's stack allows (endless recursion?)`;
}

/**
 * The engine runs on the host's own stack as well as the stack QuickJS counts, and recursion through a built-in (`map`, a getter, `JSON.stringify`) or a
 * deeply nested source can overflow the host's first, as a `RangeError`. QuickJS is left half-way through a call then, and cannot be closed cleanly.
 */
function isNativeOverflow(error: unknown): boolean {
    return error instanceof RangeError && /call stack/i.test(error.message);
}

function lineOf(file: string, stack: unknown): number | undefined {
    const match = typeof stack === 'string' ? new RegExp(`${file}:(\\d+)`).exec(stack) : null;

    return match ? Number(match[1]) : undefined;
}

/** What is wrong with a script, as the first line it fails to compile on. */
export interface ScriptProblem {
    line: number;
    message: string;
}

/**
 * Compiles a script without running it and returns the problems (at most one: the engine stops at the first), each with the line of the file `file`
 * names. An empty list means the syntax is valid.
 */
export async function checkScript(source: string, file: string, wording: SandboxWording): Promise<ScriptProblem[]> {
    const { module } = await createEngine(SANDBOX_LIMITS.heapBytes);
    const runtime = module.newRuntime();
    let poisoned = false;

    try {
        runtime.setMemoryLimit(SANDBOX_LIMITS.memoryBytes);
        runtime.setMaxStackSize(SANDBOX_LIMITS.stackBytes);

        const deadline = Date.now() + SANDBOX_LIMITS.deadlineMs;

        runtime.setInterruptHandler(() => Date.now() > deadline);

        const vm = runtime.newContext();

        try {
            let compiled: ReturnType<QuickJSContext['evalCode']>;

            try {
                compiled = vm.evalCode(source, file, { compileOnly: true });
            } catch (error) {
                if (isNativeOverflow(error)) {
                    poisoned = true;

                    return [{ line: 1, message: tooDeep(wording) }];
                }

                throw error;
            }

            if (!('error' in compiled) || !compiled.error) {
                compiled.value.dispose();

                return [];
            }

            const thrown = vm.dump(compiled.error) as { name?: string; message?: string; stack?: string } | undefined;

            compiled.error.dispose();

            return [
                {
                    line: lineOf(file, thrown?.stack) ?? 1,
                    message: `${thrown?.name ?? 'SyntaxError'}: ${thrown?.message ?? 'invalid script'}`,
                },
            ];
        } finally {
            if (!poisoned) {
                vm.dispose();
            }
        }
    } finally {
        if (!poisoned) {
            runtime.dispose();
        }
    }
}

interface HostCall {
    deferred: QuickJSDeferredPromise;
    controller: AbortController;
}

/** Defines a function of the `host` object the runtime is given. It receives what the script passed, as handles, and may return one. */
export type DefineHost = (
    name: string,
    implementation: (...args: QuickJSHandle[]) => QuickJSHandle | undefined
) => void;

/** What one run executes. */
export interface SandboxScript {
    /**
     * The code that sets the sandbox up, a function `(host, argsText) => run` as source text, and the name its errors report. It holds everything
     * the script is given: the host functions are reachable only through the closures of the globals it defines, never by name. The `run` it returns
     * takes the script's function and returns a promise of the JSON text of what it returned (see `toText` of `BRIDGE_SOURCE`).
     */
    runtime: { source: string; file: string };
    /** The JSON text the runtime gets as its second argument. */
    argsText: string;
    /** The script: an expression whose value is an async function, and the name its errors report, so they read `workflow.js:12`. */
    script: { source: string; file: string };
    /** Defines the functions of `host` before the runtime is installed. They are the only things a script can cause outside its sandbox. */
    host(define: DefineHost): void;
}

export interface SandboxRunOptions {
    /** The limits of the run: `narrow` of `SANDBOX_LIMITS`, the same as the ones the engine was made with. */
    limits: SandboxLimits;
    wording: SandboxWording;
    /** The class of the errors of the script, a `SandboxRuntimeError` that a consumer names after itself. */
    error?: new (
        message: string,
        line?: number
    ) => SandboxRuntimeError;
    /** Called once, as the run ends and before its promise settles: where a consumer takes back what it put on the run. It must not throw. */
    onEnd?: () => void;
    /** Keep the context between evaluations. A script that only threw keeps it; one that was stopped, timed out or ran out of memory discards it. */
    persistent?: boolean;
}

/**
 * One run of a script in its own QuickJS runtime, from the first line to the last handle freed. It holds what every script that runs in the sandbox
 * has in common: the limits, the interrupt and the hard stop, the host calls that hand the script a promise and settle it from the host, the
 * errors written with the line the script failed on, and the closing of the engine. What the script is given, and what a call means, is the
 * consumer's: it supplies the runtime, the host functions and the reason to stop.
 */
export class SandboxRun {
    private readonly runtime: QuickJSRuntime;
    private readonly vm: QuickJSContext;
    private readonly calls = new Set<HostCall>();
    private readonly ErrorClass: new (
        message: string,
        line?: number
    ) => SandboxRuntimeError;
    private root: QuickJSHandle | undefined;
    private scriptFile = '';
    private deadline = Number.POSITIVE_INFINITY;
    /** The script was interrupted at the deadline at least once. It fails the run, whether or not the script let the interrupt through. */
    private timedOut = false;
    /** How many times the engine asked to stop since the script was last entered: a second one means the first was swallowed (`hardenInterrupt`). */
    private interrupts = 0;
    private interrupted = false;
    private reason: Error | undefined;
    private done = false;
    /** The engine was cut off half-way through a call, by an overflow of the host's stack or by the hard stop: it is dropped, not closed. */
    private poisoned = false;
    private resolve: (value: JsonValue) => void = () => {};
    private reject: (error: unknown) => void = () => {};
    private installed?: QuickJSHandle;
    private closed = false;
    private started = false;
    private readonly hostFunctions = new Map<string, (...args: QuickJSHandle[]) => QuickJSHandle | undefined>();

    constructor(
        private readonly engine: Engine,
        private readonly options: SandboxRunOptions
    ) {
        this.ErrorClass = options.error ?? SandboxRuntimeError;
        this.runtime = engine.module.newRuntime();

        try {
            this.runtime.setMemoryLimit(options.limits.memoryBytes);
            this.runtime.setMaxStackSize(options.limits.stackBytes);
            this.runtime.setInterruptHandler(() => {
                if (!this.mustStop()) {
                    return false;
                }

                this.timedOut ||= Date.now() > this.deadline;
                this.interrupts += 1;

                return true;
            });
            hardenInterrupt(engine.module, () => {
                this.poisoned ||= this.interrupts > 0 && this.mustStop();

                return this.poisoned;
            });
            this.vm = this.runtime.newContext();
        } catch (error) {
            this.runtime.dispose();

            throw error;
        }

        stats.open += 1;
    }

    /** Why the run was stopped by `stop`, if it was. */
    get stopReason(): Error | undefined {
        return this.reason;
    }

    /** The run was stopped or has ended: a host function that would carry something out has nothing to do. */
    get stopped(): boolean {
        return this.reason !== undefined || this.done;
    }

    /** Runs the script and resolves with what it returned, as JSON (`undefined` becomes `null`), or rejects with the error that ended it. */
    run(script: SandboxScript): Promise<JsonValue> {
        return new Promise((resolve, reject) => {
            if (this.closed || (this.options.persistent && !this.done && this.installed)) {
                reject(new Error('The sandbox is unavailable'));
                return;
            }
            this.done = false;
            this.started = true;
            this.reason = undefined;
            this.interrupted = false;
            this.timedOut = false;
            this.interrupts = 0;
            this.resolve = resolve;
            this.reject = reject;
            this.scriptFile = script.script.file;

            try {
                this.boot(script);
            } catch (error) {
                this.fail(error);
            }
        });
    }

    get disposed(): boolean {
        return this.closed;
    }

    /** Release an idle persistent context. */
    dispose(): void {
        if (this.closed) return;
        if (this.started && !this.done) throw new Error('The sandbox is running');
        this.closed = true;
        try {
            this.installed?.dispose();
            this.vm.dispose();
            this.runtime.dispose();
        } catch {
            stats.abandoned += 1;
        }
        stats.open -= 1;
    }

    /** The run must stop for `reason`: a script that is running is interrupted, and the run ends from a microtask, never from inside the script's own call. */
    stop(reason: Error): void {
        if (this.reason || this.done) {
            return;
        }

        this.reason = reason;
        this.interrupted = true;
        queueMicrotask(() => this.finish({ error: reason }));
    }

    /** The text a host function was given, or an empty text where the script passed nothing. */
    read(handle: QuickJSHandle | undefined): string {
        return handle ? this.vm.getString(handle) : '';
    }

    /** A string for the script, to return from a host function. */
    string(text: string): QuickJSHandle {
        return this.vm.newString(text);
    }

    /** A promise the script gets already rejected with `message`, to return from a host function. */
    rejectedPromise(message: string): QuickJSHandle {
        const { vm } = this;
        const deferred = vm.newPromise();
        const error = vm.newError(message);

        deferred.reject(error);
        error.dispose();

        const handle = deferred.handle.dup();

        deferred.dispose();

        return handle;
    }

    /** Starts a host call: the script gets a promise now, to return from a host function, and settles it when `work` does. */
    launch(work: (signal: AbortSignal) => Promise<JsonValue>): QuickJSHandle {
        const call: HostCall = { deferred: this.vm.newPromise(), controller: new AbortController() };

        this.calls.add(call);
        work(call.controller.signal).then(
            value => this.settleCall(call, { value }),
            error => this.settleCall(call, { error })
        );

        return call.deferred.handle;
    }

    /** Whether the script must stop now: the run was stopped, or the time it was given for this entry has run out. */
    private mustStop(): boolean {
        return this.interrupted || Date.now() > this.deadline;
    }

    private enter(ms = this.options.limits.deadlineMs): void {
        this.deadline = Date.now() + ms;
        this.interrupts = 0;
    }

    private fault(message: string, line?: number): SandboxRuntimeError {
        return new this.ErrorClass(message, line);
    }

    private timeoutError(line?: number): SandboxRuntimeError {
        const { wording, limits } = this.options;

        return this.fault(
            `The ${wording.subject} ran for more than ${limits.deadlineMs / 1000} s without waiting for ${wording.waitsFor} (an endless loop?)`,
            line
        );
    }

    /** An interrupt that a promise swallowed, or one the script was past, still means it ran too long, unless the heap was what it ran out of. */
    private checkDeadline(): void {
        if (this.timedOut) {
            throw this.heapFull() ? this.fault(this.outOfMemory()) : this.timeoutError();
        }
    }

    /** What an error that came out of the engine itself means: the engine was cut off half-way through a call and is never touched again. */
    private cut(error: unknown): SandboxRuntimeError {
        this.poisoned = true;

        if (error instanceof SandboxHardStop) {
            return this.timeoutError();
        }

        return this.fault(
            isNativeOverflow(error) ? tooDeep(this.options.wording) : `The sandbox failed: ${messageOf(error)}`
        );
    }

    /** Opens the result of a call into the VM: a handle to free, or an error that carries what the script threw. */
    private unwrap(result: { value: QuickJSHandle } | { error: QuickJSHandle }): QuickJSHandle {
        if ('error' in result && result.error) {
            throw this.thrown(result.error);
        }

        return (result as { value: QuickJSHandle }).value;
    }

    private thrown(handle: QuickJSHandle): SandboxRuntimeError {
        const { subject } = this.options.wording;

        if (this.interrupted) {
            handle.dispose();

            return this.fault(`The ${subject} was interrupted`);
        }

        this.enter(100);

        try {
            return this.explain(this.vm.dump(handle));
        } catch (error) {
            if (error instanceof SandboxHardStop || isNativeOverflow(error)) {
                return this.cut(error);
            }

            return this.fault(`The ${subject} failed, and what it threw could not be read`);
        } finally {
            if (!this.poisoned) {
                handle.dispose();
            }
        }
    }

    private explain(value: unknown): SandboxRuntimeError {
        const { subject } = this.options.wording;

        // With no memory left QuickJS cannot even make the error it throws, and throws null or undefined.
        if ((value === null || value === undefined) && this.heapFull()) {
            return this.fault(this.outOfMemory());
        }

        if (typeof value !== 'object' || value === null) {
            return this.fault(`The ${subject} threw ${clip(JSON.stringify(value) ?? String(value))}`);
        }

        const { name, message, stack } = value as { name?: unknown; message?: unknown; stack?: unknown };

        if (typeof message !== 'string') {
            return this.fault(`The ${subject} threw ${clip(JSON.stringify(value), 200)}`);
        }

        const line = lineOf(this.scriptFile, stack);

        if (name === 'InternalError') {
            if (message === 'interrupted') {
                return this.timedOut ? this.timeoutError(line) : this.fault(`The ${subject} was interrupted`, line);
            }

            if (message === 'out of memory') {
                return this.fault(this.outOfMemory(), line);
            }
        }

        // `JSON.parse` of a text that nests too deeply reports it as a `SyntaxError`, when QuickJS notices before the daemon's own stack gives out.
        if (message === 'stack overflow' && (name === 'InternalError' || name === 'SyntaxError')) {
            return this.fault(tooDeep(this.options.wording), line);
        }

        const prefix = typeof name === 'string' && name !== 'Error' ? `${name}: ` : '';

        return this.fault(clip(`${prefix}${message}`) + (line ? ` (line ${line})` : ''), line);
    }

    private heapFull(): boolean {
        return this.engine.memory.buffer.byteLength >= this.options.limits.heapBytes - 2 * 1024 * 1024;
    }

    private outOfMemory(): string {
        return `The ${this.options.wording.subject} ran out of memory (the sandbox allows ${this.options.limits.memoryBytes / 1024 / 1024} MiB)`;
    }

    private boot(script: SandboxScript): void {
        const { vm } = this;
        const host = vm.newObject();
        const argsText = vm.newString(script.argsText);
        let install: QuickJSHandle | undefined;
        let run: QuickJSHandle | undefined;
        let body: QuickJSHandle | undefined;

        try {
            this.hostFunctions.clear();
            script.host((name, implementation) => {
                this.hostFunctions.set(name, implementation);
                if (this.options.persistent && this.installed) return;
                const handle = vm.newFunction(name, (...args) => this.hostFunctions.get(name)?.(...args) ?? undefined);

                vm.setProp(host, name, handle);
                handle.dispose();
            });

            this.enter();
            if (this.options.persistent && this.installed) {
                run = this.installed.dup();
            } else {
                install = this.unwrap(vm.evalCode(script.runtime.source, script.runtime.file));
                this.enter();
                run = this.unwrap(vm.callFunction(install, vm.undefined, host, argsText));
                if (this.options.persistent) this.installed = run.dup();
            }
            this.enter();
            body = this.unwrap(
                vm.evalCode(script.script.source, script.script.file, this.options.persistent ? 128 : undefined)
            );
            this.enter();
            this.root = this.unwrap(vm.callFunction(run, vm.undefined, body));
            this.checkDeadline();
        } catch (error) {
            throw error instanceof SandboxRuntimeError ? error : this.cut(error);
        } finally {
            if (!this.poisoned) {
                for (const handle of [body, run, install, argsText, host]) {
                    handle?.dispose();
                }
            }
        }

        this.pump();
    }

    private rejectCall(call: HostCall, message: string): void {
        const error = this.vm.newError(message);

        call.deferred.reject(error);
        error.dispose();
        call.deferred.dispose();
    }

    /** A host call ended: give its outcome to the script and let the script run on. */
    private settleCall(call: HostCall, outcome: { value: JsonValue } | { error: unknown }): void {
        if (!this.calls.delete(call)) {
            return;
        }

        try {
            let text: string | undefined;
            let problem = 'error' in outcome ? messageOf(outcome.error) : '';

            if ('value' in outcome) {
                try {
                    assertJsonValue(outcome.value, 'the result of the call');
                    text = JSON.stringify(outcome.value);
                } catch (error) {
                    problem = messageOf(error);
                }
            }

            if (text === undefined) {
                this.rejectCall(call, problem);
            } else {
                const handle = this.vm.newString(text);

                call.deferred.resolve(handle);
                handle.dispose();
                call.deferred.dispose();
            }

            this.pump();
        } catch (error) {
            this.fail(error);
        }
    }

    /** Runs the script's pending jobs, then looks at where the script stands. */
    private pump(ms?: number): void {
        if (this.done) {
            return;
        }

        this.enter(ms);

        const jobs = this.runtime.executePendingJobs();

        if ('error' in jobs && jobs.error) {
            throw this.thrown(jobs.error);
        }

        this.checkDeadline();
        this.look();
    }

    private look(): void {
        if (!this.root || this.reason) {
            return;
        }

        const state = this.vm.getPromiseState(this.root);

        if (state.type === 'pending') {
            if (this.calls.size === 0) {
                const { wording } = this.options;

                // A job that ran out of memory half-way leaves its promise pending: the heap being full is the better account.
                this.fail(
                    this.fault(
                        this.heapFull()
                            ? this.outOfMemory()
                            : `The ${wording.subject} waits for something that can never happen: no ${wording.calls} is running`
                    )
                );
            }

            return;
        }

        if (state.type === 'rejected') {
            this.fail(this.thrown(state.error));

            return;
        }

        const text = this.vm.getString(state.value);

        state.value.dispose();

        try {
            const value: unknown = JSON.parse(text);

            assertJsonValue(value, 'the result');
            this.finish({ value });
        } catch (error) {
            this.fail(this.fault(messageOf(error)));
        }
    }

    private fail(error: unknown): void {
        const reason = error instanceof SandboxRuntimeError ? error : this.cut(error);

        // A script that was stopped while it ran fails with the interruption; the reason it was stopped for is the better account.
        this.finish({ error: this.reason ?? reason });
    }

    /**
     * A persistent context survives a script that threw: nothing was cut off, the script was not stopped or timed out, and the heap is not full. What it
     * left behind is its own bindings, which the next call can assign or declare again. Anything else discards the context.
     */
    private recoverable(error: Error): boolean {
        return (
            !!this.installed &&
            !this.reason &&
            !this.interrupted &&
            !this.timedOut &&
            !this.heapFull() &&
            !error.message.includes(this.outOfMemory())
        );
    }

    /** Ends the run once: stops what is in flight, frees every handle, then settles the promise of `run`. */
    private finish(outcome: { value: JsonValue } | { error: Error }): void {
        if (this.done) {
            return;
        }

        this.done = true;
        this.options.onEnd?.();

        for (const call of this.calls) {
            call.controller.abort(this.reason);

            if (this.poisoned) {
                continue;
            }

            try {
                call.deferred.dispose();
            } catch {
                this.poisoned = true;
            }
        }

        this.calls.clear();

        if (this.options.persistent && !this.poisoned && ('value' in outcome || this.recoverable(outcome.error))) {
            this.root?.dispose();
            this.root = undefined;
            this.hostFunctions.clear();

            if ('value' in outcome) {
                this.resolve(outcome.value);
            } else {
                this.reject(outcome.error);
            }

            return;
        }

        this.closed = true;

        // An engine cut off by an overflow of the host's stack cannot close: QuickJS would abort. Its memory is its own, and goes with it.
        if (!this.poisoned) {
            try {
                this.root?.dispose();
                this.installed?.dispose();
                this.vm.dispose();
                this.runtime.dispose();
            } catch {
                // A handle that was not freed, or an engine cut off by running out of memory, makes QuickJS refuse to close. The run's own outcome stands.
                this.poisoned = true;
            }
        }

        if (this.poisoned) {
            stats.abandoned += 1;
        }

        stats.open -= 1;

        if ('error' in outcome) {
            this.reject(outcome.error);
        } else {
            this.resolve(outcome.value);
        }
    }
}
