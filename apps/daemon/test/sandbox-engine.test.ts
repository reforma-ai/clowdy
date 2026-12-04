import { afterEach, describe, expect, test } from 'bun:test';

import { BRIDGE_SOURCE } from '../src/sandbox/bridge';
import {
    createEngine,
    narrow,
    SANDBOX_LIMITS,
    SandboxRun,
    SandboxRuntimeError,
    sandboxStats,
} from '../src/sandbox/engine';

import type { JsonValue } from '../src/sandbox/bridge';
import type { SandboxLimits } from '../src/sandbox/engine';

// The engine under a consumer that is not workflows: its own runtime over the value bridge, one host function, a name for its errors and its own words.
// The workflow suites (`workflows-sandbox.test.ts` and the rest) judge the limits, the hard stop and the memory wall through `executeWorkflow`.

const RUNTIME = `
(host, argsText) => {
    'use strict';${BRIDGE_SOURCE}
    const then = Promise.prototype.then;
    const ask = async (value) => parse(await host.ask(toText(value, 'the question')));
    defineProperty(globalThis, 'ask', { get: () => freeze(ask), configurable: false });
    return (body) => then.call(body(), (value) => toText(value, 'the result'));
}`;

class ReplError extends SandboxRuntimeError {
    constructor(message: string, line?: number) {
        super(message, line);
        this.name = 'ReplError';
    }
}

const WORDING = { subject: 'repl', waitsFor: 'the page', calls: 'page action' };

interface StartOptions {
    sandbox?: Partial<SandboxLimits>;
    ask?: (question: JsonValue, signal: AbortSignal) => Promise<JsonValue>;
    onEnd?: () => void;
}

async function start(body: string, options: StartOptions = {}) {
    const limits = narrow(SANDBOX_LIMITS, options.sandbox);
    const engine = await createEngine(limits.heapBytes);
    const run = new SandboxRun(engine, { limits, wording: WORDING, error: ReplError, onEnd: options.onEnd });
    const ask = options.ask ?? (async question => ({ asked: question }));
    const result = run.run({
        runtime: { source: RUNTIME, file: 'repl-runtime.js' },
        argsText: 'null',
        script: { source: `(async () => {${body}\n})`, file: 'repl.js' },
        host: define => define('ask', question => run.launch(signal => ask(JSON.parse(run.read(question)), signal))),
    });

    return { run, result };
}

afterEach(() => {
    // Every run, whatever became of it, closes its sandbox.
    expect(sandboxStats().open).toBe(0);
});

describe('a consumer other than workflows', () => {
    test('passes values to a host function and back, as JSON, and returns what the script returns', async () => {
        const { result } = await start(
            "const reply = await ask({ list: [1, 'a', null] }); return { reply, again: await ask(2) };"
        );

        expect(await result).toEqual({ reply: { asked: { list: [1, 'a', null] } }, again: { asked: 2 } });
    });

    test.each([
        [
            'runs too long',
            'for (;;) {}',
            'The repl ran for more than 0.05 s without waiting for the page (an endless loop?)',
        ],
        [
            'waits for something that can never happen',
            'await new Promise(() => {});',
            'The repl waits for something that can never happen: no page action is running',
        ],
    ])('fails a script that %s with its own error class and its own words', async (_name, body, message) => {
        const { result } = await start(body, { sandbox: { deadlineMs: 50 } });
        const error = await result.catch((failure: unknown) => failure);

        expect(error).toBeInstanceOf(ReplError);
        expect((error as ReplError).message).toBe(message);
    });

    test('ends with the reason it was stopped for, once, and aborts the call in flight', async () => {
        let ended = 0;
        let inFlight: AbortSignal | undefined;
        const { run, result } = await start('await ask(1);', {
            ask: (_question, signal) => {
                inFlight = signal;

                return new Promise(() => {});
            },
            onEnd: () => {
                ended += 1;
            },
        });
        const reason = new Error('Stopped by the user');

        run.stop(reason);

        await expect(result).rejects.toBe(reason);
        expect(ended).toBe(1);
        expect(inFlight?.aborted).toBe(true);
    });
});
