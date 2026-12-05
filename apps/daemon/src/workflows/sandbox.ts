import { BRIDGE_SOURCE } from '../sandbox/bridge';
import {
    checkScript,
    createEngine,
    messageOf,
    narrow,
    SANDBOX_LIMITS,
    SandboxRun,
    SandboxRuntimeError,
} from '../sandbox/engine';
import { assertJsonValue } from './key';
import { parseAgentOptions } from './options';

import type { QuickJSHandle } from 'quickjs-emscripten-core';
import type { DefineHost, Engine, SandboxLimits, SandboxWording, ScriptProblem } from '../sandbox/engine';
import type { AgentOptions, JsonValue, WorkflowLimits } from './types';

// The engine moved to `sandbox/engine.ts`, which the browser's script tool shares; what other files and tests import from here stays here.
export { SANDBOX_LIMITS, type SandboxLimits, sandboxStats } from '../sandbox/engine';

/** The longest `log()` message handed to the host, in characters (spec section 3.2). */
const MAX_LOG_CHARS = 2000;

/** What the engine's messages call the script and what it waits for: "The workflow ran for more than 1 s without waiting for an agent". */
const WORDING: SandboxWording = { subject: 'workflow', waitsFor: 'an agent', calls: 'agent or workflow call' };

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
export class WorkflowRuntimeError extends SandboxRuntimeError {
    constructor(message: string, line?: number) {
        super(message, line);
        this.name = 'WorkflowRuntimeError';
    }
}

/** The script as an async function whose first line is the first line of the body, so QuickJS reports the file's line numbers. */
export function wrapWorkflowBody(body: string): string {
    return `(async () => {${body}\n})`;
}

/** What is wrong with a body, as the first line it fails to compile on. */
export type BodyProblem = ScriptProblem;

/**
 * Compiles the body of a workflow without running it and returns the problems (at most one: the engine stops at the first), each with the line of the
 * file. An empty list means the syntax is valid. Used by `workflow_validate`.
 */
export async function checkWorkflowBody(body: string): Promise<BodyProblem[]> {
    return checkScript(wrapWorkflowBody(body), SCRIPT_FILE, WORDING);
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
 * relies on first (`BRIDGE_SOURCE` does, and defines how a value crosses out of the script), then removes what the script must not have, then
 * defines the globals. It is written without template strings so it needs no escaping.
 */
const RUNTIME_SOURCE = `
(host, argsText) => {
    'use strict';${BRIDGE_SOURCE}
    const map = ArrayPrototype.map;
    const then = Promise.prototype.then;
    const promiseAll = Promise.all.bind(Promise);
    const MAX_ITEMS = 4096;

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

/** One run of a workflow body: the globals a workflow is given and the calls it can make, over the engine that runs the script. */
class Execution {
    private readonly sandbox: SandboxRun;
    private phaseTitle: string | null = null;

    constructor(
        engine: Engine,
        private readonly input: ExecuteWorkflowInput,
        private readonly scheduler: WorkflowScheduler,
        private readonly depth: 0 | 1,
        limits: SandboxLimits
    ) {
        this.sandbox = new SandboxRun(engine, {
            limits,
            wording: WORDING,
            error: WorkflowRuntimeError,
            onEnd: () => {
                this.input.signal?.removeEventListener('abort', this.onStop);
                this.scheduler.stopSignal.removeEventListener('abort', this.onStop);
            },
        });
    }

    run(): Promise<JsonValue> {
        this.input.signal?.addEventListener('abort', this.onStop, { once: true });
        this.scheduler.stopSignal.addEventListener('abort', this.onStop, { once: true });

        return this.sandbox.run({
            runtime: { source: RUNTIME_SOURCE, file: 'workflow-runtime.js' },
            argsText: JSON.stringify(this.input.args),
            script: { source: wrapWorkflowBody(this.input.body), file: SCRIPT_FILE },
            host: define => this.defineHost(define),
        });
    }

    /** The run must stop: the engine interrupts a script that is running, and the run ends with the failure of the scheduler or with a cancellation. */
    private readonly onStop = (): void => {
        if (this.sandbox.stopped) {
            return;
        }

        this.sandbox.stop(this.scheduler.failure ?? new WorkflowCancelledError());
    };

    private defineHost(define: DefineHost): void {
        const read = (handle: QuickJSHandle | undefined): string => this.sandbox.read(handle);

        define('log', message => {
            if (!this.sandbox.stopped) {
                this.input.capabilities.log(read(message).slice(0, MAX_LOG_CHARS));
            }

            return undefined;
        });
        define('phase', title => {
            const next = read(title);

            // Moving to the phase the script is in already changes nothing, and a loop of them would be a call to the host each.
            if (!this.sandbox.stopped && next !== this.phaseTitle) {
                this.phaseTitle = next;
                this.input.capabilities.phase(next);
            }

            return undefined;
        });
        define('budget', () => this.sandbox.string(JSON.stringify(this.scheduler.budget())));
        define('agent', (prompt, options, problem) => this.startAgent(read(prompt), read(options), read(problem)));
        define('workflow', (reference, args) => this.startWorkflow(read(reference), read(args)));
    }

    private startAgent(prompt: string, optionsText: string, problem: string): QuickJSHandle {
        const { sandbox } = this;

        if (sandbox.stopReason) {
            return sandbox.rejectedPromise(sandbox.stopReason.message);
        }

        // Every invocation is numbered and counted, a call that is refused as well as one that goes to the host.
        const index = this.scheduler.next();
        const limit = this.scheduler.limits.maxAgentCalls;

        if (index >= limit) {
            const error = new WorkflowRuntimeError(
                `The workflow started more than the ${limit} agent calls a run may make`
            );

            this.scheduler.fail(error);

            return sandbox.rejectedPromise(error.message);
        }

        let options: AgentOptions;

        try {
            if (problem !== '') {
                throw new TypeError(problem);
            }

            options = parseAgentOptions(optionsText === '' ? undefined : JSON.parse(optionsText));
        } catch (error) {
            return sandbox.rejectedPromise(messageOf(error));
        }

        if (options.phase === undefined && this.phaseTitle !== null) {
            options.phase = this.phaseTitle;
        }

        return sandbox.launch(signal =>
            this.scheduler.run(() => this.input.capabilities.agent({ index, prompt, options }, signal), signal)
        );
    }

    private startWorkflow(referenceText: string, argsText: string): QuickJSHandle {
        const { sandbox } = this;

        if (sandbox.stopReason) {
            return sandbox.rejectedPromise(sandbox.stopReason.message);
        }

        if (this.depth >= 1) {
            return sandbox.rejectedPromise(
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
            return sandbox.rejectedPromise(messageOf(error));
        }

        return sandbox.launch(signal =>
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
