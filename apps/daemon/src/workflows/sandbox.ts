import variant from '@jitl/quickjs-singlefile-cjs-release-sync';
import { newQuickJSWASMModuleFromVariant, newVariant } from 'quickjs-emscripten-core';

import { assertJsonValue } from './key';
import { parseAgentOptions } from './options';

import type {
    EmscriptenModuleCallbacks,
    EmscriptenModuleLoaderOptions,
    QuickJSContext,
    QuickJSDeferredPromise,
    QuickJSHandle,
    QuickJSRuntime,
    QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import type { AgentOptions, JsonValue, WorkflowLimits } from './types';

/** The resource limits of the sandbox (spec section 3.2). They are fixed; a test may pass smaller ones. */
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

/** The longest `log()` message handed to the host, in characters (spec section 3.2). */
const MAX_LOG_CHARS = 2000;

/** The longest text of an error the script threw that goes into the error of the run: a script can throw a message as long as its heap. */
const MAX_ERROR_CHARS = 2000;

/** The name the script is given, so its errors read `workflow.js:12`. */
const SCRIPT_FILE = 'workflow.js';

/** What the sandbox needs of the limits of a run; the rest of `WorkflowLimits` belongs to the service. */
export type SchedulerLimits = Pick<WorkflowLimits, 'maxConcurrentAgents' | 'maxAgentCalls'>;

/** Another workflow a script asks for with `workflow()`: a name, a path inside the folder, or a source. */
export type WorkflowReference = { name: string } | { scriptPath: string } | { script: string };

/** One `agent()` call, as the host is asked to carry it out. `index` counts from 0 in the order the script invoked `agent()`, children included. */
export interface AgentCall {
    index: number;
    prompt: string;
    options: AgentOptions;
}

/**
 * What a child workflow shares with its parent (spec section 3.2): the scheduler (so the calls counter, the numbering and the concurrency are one),
 * the limits and the cancellation. The host resolves the reference to a source and passes this on to `executeWorkflow` with `depth: 1`.
 */
export interface WorkflowContext {
    signal: AbortSignal;
    limits: SchedulerLimits;
    scheduler: WorkflowScheduler;
    depth: 1;
}

/** The only things a script can cause outside its sandbox. */
export interface WorkflowCapabilities {
    /** Carries out one call. `signal` aborts when the run is cancelled or ends; the host stops its worker then. Rejects when the call failed. */
    agent(call: AgentCall, signal: AbortSignal): Promise<JsonValue>;
    /** Runs another workflow and returns its result. Resolves `reference` to a source and calls `executeWorkflow` again with `context`. */
    workflow(reference: WorkflowReference, args: JsonValue, context: WorkflowContext): Promise<JsonValue>;
    /** A line of progress. The message is at most 2,000 characters. */
    log(message: string): void;
    /** The script moved to the phase `title`. */
    phase(title: string): void;
}

export interface ExecuteWorkflowInput {
    /** The body of the script, from `parseWorkflow`: the source with `meta` blanked, so its line numbers are the file's. */
    body: string;
    args: JsonValue;
    limits: SchedulerLimits;
    signal?: AbortSignal;
    capabilities: WorkflowCapabilities;
    /** Set for a child workflow, from the `WorkflowContext` of its parent. `limits` is ignored then. */
    scheduler?: WorkflowScheduler;
    /** 0 for a run, 1 for a child workflow. A child cannot start another. */
    depth?: 0 | 1;
    /** Smaller limits for tests, each from 1 up to the sandbox's own: a larger one is refused. A run uses `SANDBOX_LIMITS`. */
    sandbox?: Partial<SandboxLimits>;
}

/** The run was cancelled: its signal aborted. */
export class WorkflowCancelledError extends Error {
    constructor() {
        super('Workflow cancelled');
        this.name = 'WorkflowCancelledError';
    }
}

/** The script failed: it threw, ran out of a resource, or asked for more than the run allows. `line` is the line of the script it failed on, when known. */
export class WorkflowRuntimeError extends Error {
    constructor(
        message: string,
        readonly line?: number
    ) {
        super(message);
        this.name = 'WorkflowRuntimeError';
    }
}

/** The size a WebAssembly page, and the least memory the engine's module asks for (16 MiB). */
const PAGE_BYTES = 64 * 1024;
const ENGINE_MIN_PAGES = 256;

interface Engine {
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
 * `Execution.finish`), which is counted in `sandboxStats` and is no news to whoever reads the daemon's log. The same text comes with the exception.
 */
async function createEngine(heapBytes: number): Promise<Engine> {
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

/** The limits a caller asked for: each may be smaller than the sandbox allows, never larger, or a test could build an engine the other checks do not hold for. */
function narrow(limits: Readonly<SandboxLimits>, asked: Partial<SandboxLimits> = {}): SandboxLimits {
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

/** The script as an async function whose first line is the first line of the body, so QuickJS reports the file's line numbers. */
export function wrapWorkflowBody(body: string): string {
    return `(async () => {${body}\n})`;
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function clip(text: string, limit = MAX_ERROR_CHARS): string {
    return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

const TOO_DEEP = "The workflow nests code or calls deeper than the sandbox's stack allows (endless recursion?)";

/**
 * The engine runs on the host's own stack as well as the stack QuickJS counts, and recursion through a built-in (`map`, a getter, `JSON.stringify`) or a
 * deeply nested source can overflow the host's first, as a `RangeError`. QuickJS is left half-way through a call then, and cannot be closed cleanly.
 */
function isNativeOverflow(error: unknown): boolean {
    return error instanceof RangeError && /call stack/i.test(error.message);
}

function lineOf(stack: unknown): number | undefined {
    const match = typeof stack === 'string' ? new RegExp(`${SCRIPT_FILE}:(\\d+)`).exec(stack) : null;

    return match ? Number(match[1]) : undefined;
}

/** What is wrong with a body, as the first line it fails to compile on. */
export interface BodyProblem {
    line: number;
    message: string;
}

/**
 * Compiles the body of a workflow without running it and returns the problems (at most one: the engine stops at the first), each with the line of the
 * file. An empty list means the syntax is valid. Used by `workflow_validate`.
 */
export async function checkWorkflowBody(body: string): Promise<BodyProblem[]> {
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
                compiled = vm.evalCode(wrapWorkflowBody(body), SCRIPT_FILE, { compileOnly: true });
            } catch (error) {
                if (isNativeOverflow(error)) {
                    poisoned = true;

                    return [{ line: 1, message: TOO_DEEP }];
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
                    line: lineOf(thrown?.stack) ?? 1,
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

interface QueuedCall {
    work: () => Promise<JsonValue>;
    signal: AbortSignal;
    resolve: (value: JsonValue) => void;
    reject: (error: unknown) => void;
    state: 'queued' | 'active' | 'done';
    onAbort: () => void;
}

/** What a script can read of the run with `budget()` (spec section 3.2). */
export interface WorkflowBudget {
    agentCalls: number;
    activeAgents: number;
    queuedAgents: number;
    maxAgentCalls: number;
    maxConcurrentAgents: number;
}

/**
 * The one scheduler of a run and its child workflows: it numbers every `agent()` call in the order the script invoked it, counts them against
 * `maxAgentCalls`, and runs at most `maxConcurrentAgents` at once, the rest waiting in first-in first-out order. A call over the limit fails the whole run.
 */
export class WorkflowScheduler {
    private readonly queue: QueuedCall[] = [];
    private readonly stopper = new AbortController();
    private active = 0;
    private invoked = 0;
    private failed: Error | undefined;

    readonly limits: Readonly<SchedulerLimits>;

    constructor(limits: SchedulerLimits) {
        // Only the two limits the scheduler enforces are kept: a caller may pass the whole `WorkflowLimits` of a run.
        const { maxConcurrentAgents, maxAgentCalls } = limits;

        for (const [name, value] of Object.entries({ maxConcurrentAgents, maxAgentCalls })) {
            if (!Number.isInteger(value) || value < 1) {
                throw new RangeError(`The workflow limit ${name} must be a whole number of at least 1`);
            }
        }

        this.limits = { maxConcurrentAgents, maxAgentCalls };
    }

    /** Set once the run failed for a reason of the scheduler (too many calls); the run ends with it. */
    get failure(): Error | undefined {
        return this.failed;
    }

    /** Aborts when the run must stop because of `failure`. */
    get stopSignal(): AbortSignal {
        return this.stopper.signal;
    }

    /** The number of `agent()` calls invoked so far. */
    get calls(): number {
        return this.invoked;
    }

    /** Takes the number of the next call, now: numbering is the order of invocation, before any queueing. */
    next(): number {
        const index = this.invoked;

        this.invoked += 1;

        return index;
    }

    /** Fails the run: every call stops, and the run ends with `error` even if the script caught what it saw. */
    fail(error: Error): void {
        if (this.failed) {
            return;
        }

        this.failed = error;
        this.stopper.abort(error);
    }

    budget(): WorkflowBudget {
        return {
            agentCalls: this.invoked,
            activeAgents: this.active,
            queuedAgents: this.queue.length,
            maxAgentCalls: this.limits.maxAgentCalls,
            maxConcurrentAgents: this.limits.maxConcurrentAgents,
        };
    }

    /** Runs `work` when a slot is free, in the order of the calls. A call whose `signal` aborts while it waits leaves the queue and rejects. */
    run(work: () => Promise<JsonValue>, signal: AbortSignal): Promise<JsonValue> {
        return new Promise((resolve, reject) => {
            const call: QueuedCall = {
                work,
                signal,
                resolve,
                reject,
                state: 'queued',
                onAbort: () => {
                    if (call.state === 'queued') {
                        this.queue.splice(this.queue.indexOf(call), 1);
                        call.state = 'done';
                        reject(this.stopReason());
                    }
                },
            };

            if (signal.aborted) {
                call.state = 'done';
                reject(this.stopReason());

                return;
            }

            signal.addEventListener('abort', call.onAbort, { once: true });
            this.queue.push(call);
            this.drain();
        });
    }

    private stopReason(): Error {
        return this.failed ?? new WorkflowCancelledError();
    }

    private drain(): void {
        while (this.active < this.limits.maxConcurrentAgents && this.queue.length > 0) {
            const call = this.queue.shift() as QueuedCall;

            call.signal.removeEventListener('abort', call.onAbort);

            // A call that was aborted a moment ago, before its own listener ran, never starts.
            if (call.signal.aborted) {
                call.state = 'done';
                call.reject(this.stopReason());

                continue;
            }

            call.state = 'active';
            this.active += 1;

            // Started from a microtask, never from inside the script's own call, so the host cannot re-enter the sandbox.
            void Promise.resolve()
                .then(() => (call.signal.aborted ? Promise.reject(this.stopReason()) : call.work()))
                .then(
                    value => this.finish(call, () => call.resolve(value)),
                    error => this.finish(call, () => call.reject(error))
                );
        }
    }

    private finish(call: QueuedCall, settle: () => void): void {
        call.state = 'done';
        this.active -= 1;
        settle();
        this.drain();
    }
}

/**
 * The code that runs inside the sandbox before the script. It is one function, `(host, argsText) => run`, and it holds everything the script is
 * given: the host functions are reachable only through the closures of the frozen globals it defines, never by name. It captures the built-ins it
 * relies on first, then removes what the script must not have, then defines the globals. It is written without template strings so it needs no escaping.
 */
const RUNTIME_SOURCE = `
(host, argsText) => {
    'use strict';
    const { parse, stringify } = JSON;
    const { freeze, defineProperty, getPrototypeOf, keys } = Object;
    const ObjectPrototype = Object.prototype;
    const ArrayPrototype = Array.prototype;
    const isArray = Array.isArray;
    const isFinite = Number.isFinite;
    const map = ArrayPrototype.map;
    const then = Promise.prototype.then;
    const promiseAll = Promise.all.bind(Promise);
    const MAX_ITEMS = 4096;
    const MAX_DEPTH = 256;

    // A path through a deep value would fill the message; the end of it is the part that helps.
    const shorten = (path) => (path.length > 80 ? '...' + path.slice(-60) : path);
    const describe = (value) => {
        const kind = typeof value;
        return kind === 'function' ? 'a function' : kind === 'symbol' ? 'a symbol' : kind === 'bigint' ? 'a bigint' : 'undefined';
    };

    // The text of a value that is plain JSON, or a TypeError that names where it is not. A value that crosses out of the script goes through here.
    const serialize = (value, path, depth, seen) => {
        if (value === null) return 'null';
        switch (typeof value) {
            case 'string': return stringify(value);
            case 'boolean': return value ? 'true' : 'false';
            case 'number':
                if (!isFinite(value)) throw new TypeError(shorten(path) + ' is not a finite number');
                return stringify(value);
            case 'object': break;
            default: throw new TypeError(shorten(path) + ' is ' + describe(value) + ', which is not JSON');
        }
        if (depth >= MAX_DEPTH) throw new RangeError(shorten(path) + ' nests deeper than ' + MAX_DEPTH + ' levels');
        if (seen.indexOf(value) !== -1) throw new TypeError(shorten(path) + ' contains a cycle');
        seen.push(value);
        const parts = [];
        let text;
        if (isArray(value)) {
            if (getPrototypeOf(value) !== ArrayPrototype) throw new TypeError(shorten(path) + ' is not a plain array');
            for (let index = 0; index < value.length; index += 1) {
                const item = value[index];
                parts.push(item === undefined ? 'null' : serialize(item, path + '[' + index + ']', depth + 1, seen));
            }
            text = '[' + parts.join(',') + ']';
        } else {
            const prototype = getPrototypeOf(value);
            if (prototype !== ObjectPrototype && prototype !== null) throw new TypeError(shorten(path) + ' is not a plain object');
            for (const key of keys(value)) {
                if (key === '__proto__') throw new TypeError(shorten(path) + ' has the key "__proto__", which is not allowed');
                const item = value[key];
                if (item !== undefined) parts.push(stringify(key) + ':' + serialize(item, path + '.' + key, depth + 1, seen));
            }
            text = '{' + parts.join(',') + '}';
        }
        seen.pop();
        return text;
    };
    const toText = (value, what) => (value === undefined ? 'null' : serialize(value, what, 0, []));

    const deepFreeze = (value) => {
        if (value !== null && typeof value === 'object') {
            freeze(value);
            for (const key of keys(value)) deepFreeze(value[key]);
        }
        return value;
    };

    const agent = async (prompt, options) => {
        // What is wrong with the arguments is told to the host, not thrown here: a call that fails is still a call, and is numbered and counted.
        let problem = '';
        let optionsText = '';
        if (typeof prompt !== 'string') {
            problem = 'agent() takes the prompt as a string';
        } else if (options !== undefined && options !== null) {
            try { optionsText = toText(options, 'the agent options'); } catch (error) { problem = error.message; }
        }
        // The host numbers the call here, before the first await: the order of invocation is the order of the numbers.
        return parse(await host.agent(typeof prompt === 'string' ? prompt : '', optionsText, problem));
    };
    const workflow = async (reference, childArgs) => {
        return parse(await host.workflow(toText(reference, 'the workflow reference'), toText(childArgs, 'the workflow arguments')));
    };
    const budget = () => freeze(parse(host.budget()));
    const phase = (title) => {
        if (typeof title !== 'string' || title.trim() === '') throw new TypeError('phase() takes a title');
        host.phase(title);
    };
    const log = (message) => {
        let text = message;
        if (typeof text !== 'string') {
            try { text = message === undefined ? 'undefined' : serialize(message, 'log', 0, []); } catch (error) { text = String(message); }
        }
        host.log(text);
    };

    const parallel = async (thunks) => {
        if (!isArray(thunks)) throw new TypeError('parallel() takes an array of functions');
        if (thunks.length > MAX_ITEMS) throw new RangeError('parallel() takes at most ' + MAX_ITEMS + ' functions');
        for (let index = 0; index < thunks.length; index += 1) {
            if (typeof thunks[index] !== 'function') throw new TypeError('parallel() entry ' + index + ' is not a function');
        }
        return promiseAll(map.call(thunks, async (thunk) => {
            try { return await thunk(); } catch (error) { return null; }
        }));
    };
    const pipeline = async (items, ...stages) => {
        if (!isArray(items)) throw new TypeError('pipeline() takes an array of items');
        if (items.length > MAX_ITEMS) throw new RangeError('pipeline() takes at most ' + MAX_ITEMS + ' items');
        for (let index = 0; index < items.length; index += 1) {
            if (!(index in items)) throw new TypeError('pipeline() items cannot have holes');
        }
        for (let index = 0; index < stages.length; index += 1) {
            if (typeof stages[index] !== 'function') throw new TypeError('pipeline() stage ' + index + ' is not a function');
        }
        return promiseAll(map.call(items, async (original, index) => {
            let current = original;
            for (let stage = 0; stage < stages.length; stage += 1) {
                if (current === null) return null;
                try { current = await stages[stage](current, original, index); } catch (error) { return null; }
            }
            return current;
        }));
    };

    // What the script must not have: time, chance, dynamic code and garbage-collection timing would all make a replay differ from the first run.
    const refuse = (name, why) => {
        const fail = () => { throw new Error(name + ' is unavailable in workflows: ' + why); };
        defineProperty(globalThis, name, { get: fail, set: fail, configurable: false });
    };
    refuse('Date', 'it would make a replay differ; pass a time in args');
    refuse('eval', 'dynamic code is not allowed');
    refuse('Function', 'dynamic code is not allowed');
    refuse('WeakRef', 'garbage collection is not deterministic');
    refuse('FinalizationRegistry', 'garbage collection is not deterministic');
    const random = function random() { throw new Error('Math.random is unavailable in workflows: it would make a replay differ; vary prompts by index'); };
    defineProperty(Math, 'random', { value: random, writable: false, configurable: false });
    const construct = function constructor() { throw new Error('Function constructors are unavailable in workflows: dynamic code is not allowed'); };
    for (const prototype of [
        getPrototypeOf(function () {}),
        getPrototypeOf(async function () {}),
        getPrototypeOf(function* () {}),
        getPrototypeOf(async function* () {}),
    ]) {
        defineProperty(prototype, 'constructor', { value: construct, writable: false, configurable: false });
    }
    freeze(Math);
    freeze(JSON);

    // An accessor, not a data property: QuickJS lets a script redefine a read-only data property of the global object, and it does not let it redefine this.
    const expose = (name, value) => defineProperty(globalThis, name, { get: () => value, configurable: false });
    expose('agent', freeze(agent));
    expose('pipeline', freeze(pipeline));
    expose('parallel', freeze(parallel));
    expose('phase', freeze(phase));
    expose('log', freeze(log));
    expose('budget', freeze(budget));
    expose('workflow', freeze(workflow));
    expose('args', deepFreeze(parse(argsText)));

    return (body) => then.call(body(), (value) => toText(value, 'the result'));
}
`;

interface HostCall {
    deferred: QuickJSDeferredPromise;
    controller: AbortController;
}

function parseReference(text: string): WorkflowReference {
    const value: unknown = JSON.parse(text);

    if (typeof value === 'string' && value !== '') {
        return { name: value };
    }

    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        const entries = Object.entries(value);
        const [key, setting] = entries[0] ?? [];

        if (
            entries.length === 1 &&
            (key === 'name' || key === 'scriptPath' || key === 'script') &&
            typeof setting === 'string' &&
            setting !== ''
        ) {
            return { [key]: setting } as WorkflowReference;
        }
    }

    throw new TypeError(
        'workflow() takes a name, or an object with exactly one of name, scriptPath and script as a non-empty string'
    );
}

/** One run of a script in its own QuickJS runtime, from the first line to the last handle freed. */
class Execution {
    private readonly runtime: QuickJSRuntime;
    private readonly vm: QuickJSContext;
    private readonly calls = new Set<HostCall>();
    private root: QuickJSHandle | undefined;
    private phaseTitle: string | null = null;
    private deadline = Number.POSITIVE_INFINITY;
    /** The script was interrupted at the deadline at least once. It fails the run, whether or not the script let the interrupt through. */
    private timedOut = false;
    /** How many times the engine asked to stop since the script was last entered: a second one means the first was swallowed (`hardenInterrupt`). */
    private interrupts = 0;
    private interrupted = false;
    private stopReason: Error | undefined;
    private done = false;
    /** The engine was cut off half-way through a call, by an overflow of the host's stack or by the hard stop: it is dropped, not closed. */
    private poisoned = false;
    private resolve: (value: JsonValue) => void = () => {};
    private reject: (error: unknown) => void = () => {};

    constructor(
        private readonly engine: Engine,
        private readonly input: ExecuteWorkflowInput,
        private readonly scheduler: WorkflowScheduler,
        private readonly depth: 0 | 1,
        private readonly sandbox: SandboxLimits
    ) {
        this.runtime = engine.module.newRuntime();

        try {
            this.runtime.setMemoryLimit(this.sandbox.memoryBytes);
            this.runtime.setMaxStackSize(this.sandbox.stackBytes);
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

    run(): Promise<JsonValue> {
        return new Promise((resolve, reject) => {
            this.resolve = resolve;
            this.reject = reject;
            this.input.signal?.addEventListener('abort', this.onStop, { once: true });
            this.scheduler.stopSignal.addEventListener('abort', this.onStop, { once: true });

            try {
                this.boot();
            } catch (error) {
                this.fail(error);
            }
        });
    }

    /** The run must stop: a script that is running is interrupted, and the run ends from a microtask, never from inside the script's own call. */
    private readonly onStop = (): void => {
        if (this.stopReason || this.done) {
            return;
        }

        const reason = this.scheduler.failure ?? new WorkflowCancelledError();

        this.stopReason = reason;
        this.interrupted = true;
        queueMicrotask(() => this.finish({ error: reason }));
    };

    /** Whether the script must stop now: the run was stopped, or the time it was given for this entry has run out. */
    private mustStop(): boolean {
        return this.interrupted || Date.now() > this.deadline;
    }

    private enter(ms = this.sandbox.deadlineMs): void {
        this.deadline = Date.now() + ms;
        this.interrupts = 0;
    }

    private timeoutError(line?: number): WorkflowRuntimeError {
        return new WorkflowRuntimeError(
            `The workflow ran for more than ${this.sandbox.deadlineMs / 1000} s without waiting for an agent (an endless loop?)`,
            line
        );
    }

    /** An interrupt that a promise swallowed, or one the script was past, still means it ran too long, unless the heap was what it ran out of. */
    private checkDeadline(): void {
        if (this.timedOut) {
            throw this.heapFull() ? new WorkflowRuntimeError(this.outOfMemory()) : this.timeoutError();
        }
    }

    /** What an error that came out of the engine itself means: the engine was cut off half-way through a call and is never touched again. */
    private cut(error: unknown): WorkflowRuntimeError {
        this.poisoned = true;

        if (error instanceof SandboxHardStop) {
            return this.timeoutError();
        }

        return new WorkflowRuntimeError(isNativeOverflow(error) ? TOO_DEEP : `The sandbox failed: ${messageOf(error)}`);
    }

    /** Opens the result of a call into the VM: a handle to free, or an error that carries what the script threw. */
    private unwrap(result: { value: QuickJSHandle } | { error: QuickJSHandle }): QuickJSHandle {
        if ('error' in result && result.error) {
            throw this.thrown(result.error);
        }

        return (result as { value: QuickJSHandle }).value;
    }

    private thrown(handle: QuickJSHandle): WorkflowRuntimeError {
        if (this.interrupted) {
            handle.dispose();

            return new WorkflowRuntimeError('The workflow was interrupted');
        }

        this.enter(100);

        try {
            return this.explain(this.vm.dump(handle));
        } catch (error) {
            if (error instanceof SandboxHardStop || isNativeOverflow(error)) {
                return this.cut(error);
            }

            return new WorkflowRuntimeError('The workflow failed, and what it threw could not be read');
        } finally {
            if (!this.poisoned) {
                handle.dispose();
            }
        }
    }

    private explain(value: unknown): WorkflowRuntimeError {
        // With no memory left QuickJS cannot even make the error it throws, and throws null or undefined.
        if ((value === null || value === undefined) && this.heapFull()) {
            return new WorkflowRuntimeError(this.outOfMemory());
        }

        if (typeof value !== 'object' || value === null) {
            return new WorkflowRuntimeError(`The workflow threw ${clip(JSON.stringify(value) ?? String(value))}`);
        }

        const { name, message, stack } = value as { name?: unknown; message?: unknown; stack?: unknown };

        if (typeof message !== 'string') {
            return new WorkflowRuntimeError(`The workflow threw ${clip(JSON.stringify(value), 200)}`);
        }

        const line = lineOf(stack);

        if (name === 'InternalError') {
            if (message === 'interrupted') {
                return this.timedOut
                    ? this.timeoutError(line)
                    : new WorkflowRuntimeError('The workflow was interrupted', line);
            }

            if (message === 'out of memory') {
                return new WorkflowRuntimeError(this.outOfMemory(), line);
            }
        }

        // `JSON.parse` of a text that nests too deeply reports it as a `SyntaxError`, when QuickJS notices before the daemon's own stack gives out.
        if (message === 'stack overflow' && (name === 'InternalError' || name === 'SyntaxError')) {
            return new WorkflowRuntimeError(TOO_DEEP, line);
        }

        const prefix = typeof name === 'string' && name !== 'Error' ? `${name}: ` : '';

        return new WorkflowRuntimeError(clip(`${prefix}${message}`) + (line ? ` (line ${line})` : ''), line);
    }

    private heapFull(): boolean {
        return this.engine.memory.buffer.byteLength >= this.sandbox.heapBytes - 2 * 1024 * 1024;
    }

    private outOfMemory(): string {
        return `The workflow ran out of memory (the sandbox allows ${this.sandbox.memoryBytes / 1024 / 1024} MiB)`;
    }

    private boot(): void {
        const { vm } = this;
        const host = vm.newObject();
        const argsText = vm.newString(JSON.stringify(this.input.args));
        let install: QuickJSHandle | undefined;
        let run: QuickJSHandle | undefined;
        let body: QuickJSHandle | undefined;

        try {
            this.defineHost(host);

            this.enter();
            install = this.unwrap(vm.evalCode(RUNTIME_SOURCE, 'workflow-runtime.js'));
            this.enter();
            run = this.unwrap(vm.callFunction(install, vm.undefined, host, argsText));
            this.enter();
            body = this.unwrap(vm.evalCode(wrapWorkflowBody(this.input.body), SCRIPT_FILE));
            this.enter();
            this.root = this.unwrap(vm.callFunction(run, vm.undefined, body));
            this.checkDeadline();
        } catch (error) {
            throw error instanceof WorkflowRuntimeError ? error : this.cut(error);
        } finally {
            if (!this.poisoned) {
                for (const handle of [body, run, install, argsText, host]) {
                    handle?.dispose();
                }
            }
        }

        this.pump();
    }

    private defineHost(host: QuickJSHandle): void {
        const { vm } = this;
        const define = (
            name: string,
            implementation: (...args: QuickJSHandle[]) => QuickJSHandle | undefined
        ): void => {
            const handle = vm.newFunction(name, (...args) => implementation(...args) ?? undefined);

            vm.setProp(host, name, handle);
            handle.dispose();
        };
        const read = (handle: QuickJSHandle | undefined): string => (handle ? vm.getString(handle) : '');

        define('log', message => {
            if (!this.stopReason && !this.done) {
                this.input.capabilities.log(read(message).slice(0, MAX_LOG_CHARS));
            }

            return undefined;
        });
        define('phase', title => {
            const next = read(title);

            // Moving to the phase the script is in already changes nothing, and a loop of them would be a call to the host each.
            if (!this.stopReason && !this.done && next !== this.phaseTitle) {
                this.phaseTitle = next;
                this.input.capabilities.phase(next);
            }

            return undefined;
        });
        define('budget', () => vm.newString(JSON.stringify(this.scheduler.budget())));
        define('agent', (prompt, options, problem) => this.startAgent(read(prompt), read(options), read(problem)));
        define('workflow', (reference, args) => this.startWorkflow(read(reference), read(args)));
    }

    private rejectedPromise(message: string): QuickJSHandle {
        const { vm } = this;
        const deferred = vm.newPromise();
        const error = vm.newError(message);

        deferred.reject(error);
        error.dispose();

        const handle = deferred.handle.dup();

        deferred.dispose();

        return handle;
    }

    private rejectCall(call: HostCall, message: string): void {
        const error = this.vm.newError(message);

        call.deferred.reject(error);
        error.dispose();
        call.deferred.dispose();
    }

    /** Starts a host call: the script gets a promise now, and settles it when `work` does. */
    private launch(work: (signal: AbortSignal) => Promise<JsonValue>): QuickJSHandle {
        const call: HostCall = { deferred: this.vm.newPromise(), controller: new AbortController() };

        this.calls.add(call);
        work(call.controller.signal).then(
            value => this.settleCall(call, { value }),
            error => this.settleCall(call, { error })
        );

        return call.deferred.handle;
    }

    private startAgent(prompt: string, optionsText: string, problem: string): QuickJSHandle {
        if (this.stopReason) {
            return this.rejectedPromise(this.stopReason.message);
        }

        // Every invocation is numbered and counted, a call that is refused as well as one that goes to the host.
        const index = this.scheduler.next();
        const limit = this.scheduler.limits.maxAgentCalls;

        if (index >= limit) {
            const error = new WorkflowRuntimeError(
                `The workflow started more than the ${limit} agent calls a run may make`
            );

            this.scheduler.fail(error);

            return this.rejectedPromise(error.message);
        }

        let options: AgentOptions;

        try {
            if (problem !== '') {
                throw new TypeError(problem);
            }

            options = parseAgentOptions(optionsText === '' ? undefined : JSON.parse(optionsText));
        } catch (error) {
            return this.rejectedPromise(messageOf(error));
        }

        if (options.phase === undefined && this.phaseTitle !== null) {
            options.phase = this.phaseTitle;
        }

        return this.launch(signal =>
            this.scheduler.run(() => this.input.capabilities.agent({ index, prompt, options }, signal), signal)
        );
    }

    private startWorkflow(referenceText: string, argsText: string): QuickJSHandle {
        if (this.stopReason) {
            return this.rejectedPromise(this.stopReason.message);
        }

        if (this.depth >= 1) {
            return this.rejectedPromise(
                'A child workflow cannot start another workflow: workflow() goes one level deep'
            );
        }

        let reference: WorkflowReference;
        let args: JsonValue;

        try {
            reference = parseReference(referenceText);
            args = JSON.parse(argsText) as JsonValue;
            // The text was made by the script's own code, which may have changed the built-ins that code used: what the host gets is checked here.
            assertJsonValue(args, 'the workflow arguments');
        } catch (error) {
            return this.rejectedPromise(messageOf(error));
        }

        return this.launch(signal =>
            Promise.resolve().then(() =>
                this.input.capabilities.workflow(reference, args, {
                    signal,
                    limits: this.scheduler.limits,
                    scheduler: this.scheduler,
                    depth: 1,
                })
            )
        );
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
        if (!this.root || this.stopReason) {
            return;
        }

        const state = this.vm.getPromiseState(this.root);

        if (state.type === 'pending') {
            if (this.calls.size === 0) {
                // A job that ran out of memory half-way leaves its promise pending: the heap being full is the better account.
                this.fail(
                    new WorkflowRuntimeError(
                        this.heapFull()
                            ? this.outOfMemory()
                            : 'The workflow waits for something that can never happen: no agent or workflow call is running'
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
            this.fail(new WorkflowRuntimeError(messageOf(error)));
        }
    }

    private fail(error: unknown): void {
        const reason =
            error instanceof WorkflowRuntimeError || error instanceof WorkflowCancelledError ? error : this.cut(error);

        // A script that was stopped while it ran fails with the interruption; the reason it was stopped for is the better account.
        this.finish({ error: this.stopReason ?? reason });
    }

    /** Ends the run once: stops what is in flight, frees every handle, then settles the promise of `executeWorkflow`. */
    private finish(outcome: { value: JsonValue } | { error: Error }): void {
        if (this.done) {
            return;
        }

        this.done = true;
        this.input.signal?.removeEventListener('abort', this.onStop);
        this.scheduler.stopSignal.removeEventListener('abort', this.onStop);

        for (const call of this.calls) {
            call.controller.abort(this.stopReason);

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

        // An engine cut off by an overflow of the host's stack cannot close: QuickJS would abort. Its memory is its own, and goes with it.
        if (!this.poisoned) {
            try {
                this.root?.dispose();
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

/**
 * Runs the body of a workflow in a QuickJS sandbox (spec sections 3.2 and 6.2) and returns what it returns, as JSON (`undefined` becomes `null`).
 * Every run gets an engine of its own, with a heap of its own, so what one script does to its memory never reaches another run or the daemon.
 *
 * The script sees `agent`, `pipeline`, `parallel`, `phase`, `log`, `args`, `budget` and `workflow` and the JavaScript built-ins, minus `Date`,
 * `Math.random`, `eval`, `Function`, dynamic `import()` and the code-making constructors; `Math` and `JSON` are frozen. It has 32 MiB, 192 KiB of
 * stack and 1 s of running time each time it is entered. Every `agent()` call is numbered in the order it was invoked and handed to
 * `capabilities.agent`, at most `limits.maxConcurrentAgents` at a time in first-in first-out order.
 *
 * A script that throws, that breaks a limit or that asks for more than `maxAgentCalls` calls rejects with a `WorkflowRuntimeError`. An aborted
 * `signal` aborts the signal of every call in flight, drops the calls that were waiting for a slot, rejects with a `WorkflowCancelledError`
 * (`Workflow cancelled`) and closes the engine.
 */
export async function executeWorkflow(input: ExecuteWorkflowInput): Promise<JsonValue> {
    const depth = input.depth ?? 0;

    if (depth !== 0 && depth !== 1) {
        throw new RangeError('The workflow depth must be 0 or 1');
    }

    if (input.scheduler !== undefined && !(input.scheduler instanceof WorkflowScheduler)) {
        throw new TypeError('A child workflow runs on the scheduler it was given by its parent');
    }

    if (depth === 1 && !input.scheduler) {
        throw new TypeError('A child workflow needs the scheduler of its parent');
    }

    assertJsonValue(input.args, 'the arguments');

    const scheduler = input.scheduler ?? new WorkflowScheduler(input.limits);

    if (scheduler.failure) {
        throw scheduler.failure;
    }

    if (input.signal?.aborted) {
        throw new WorkflowCancelledError();
    }

    const sandbox = narrow(SANDBOX_LIMITS, input.sandbox);
    const engine = await createEngine(sandbox.heapBytes);

    if (scheduler.failure) {
        throw scheduler.failure;
    }

    if (input.signal?.aborted) {
        throw new WorkflowCancelledError();
    }

    return new Execution(engine, input, scheduler, depth, sandbox).run();
}
