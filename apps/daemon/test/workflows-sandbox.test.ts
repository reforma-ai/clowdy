import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { getEventListeners } from 'node:events';

import {
    type AgentCall,
    executeWorkflow,
    type SandboxLimits,
    sandboxStats,
    WorkflowCancelledError,
    type WorkflowCapabilities,
    WorkflowRuntimeError,
    WorkflowScheduler,
} from '../src/workflows/sandbox';
import { parseWorkflow } from '../src/workflows/source';

import type { JsonValue } from '../src/workflows/types';

const LIMITS = { maxConcurrentAgents: 8, maxAgentCalls: 100 };

interface Gate {
    promise: Promise<JsonValue>;
    resolve(value: JsonValue): void;
    reject(message: string): void;
}

function gate(): Gate {
    let resolve!: (value: JsonValue) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<JsonValue>((done, fail) => {
        resolve = done;
        reject = fail;
    });

    return { promise, resolve, reject: message => reject(new Error(message)) };
}

const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

/** The daemon side of a run: records what the script asks for and answers `agent()` calls at once, or when the test lets a held call go. */
class Host {
    readonly calls: AgentCall[] = [];
    readonly signals = new Map<number, AbortSignal>();
    readonly logs: string[] = [];
    readonly phases: string[] = [];
    readonly workflows: Record<string, string> = {};
    readonly references: unknown[] = [];
    live = 0;
    peak = 0;
    answer: (call: AgentCall, signal: AbortSignal) => JsonValue | Promise<JsonValue> = call => `answer:${call.prompt}`;
    private readonly gates = new Map<string, Gate>();
    private readonly arrivals = new Map<string, { promise: Promise<AgentCall>; resolve(call: AgentCall): void }>();

    readonly capabilities: WorkflowCapabilities = {
        agent: async (call, signal) => {
            this.calls.push(call);
            this.signals.set(call.index, signal);
            this.live += 1;
            this.peak = Math.max(this.peak, this.live);
            this.arrival(call.prompt).resolve(call);

            try {
                const held = this.gates.get(call.prompt);

                return held ? await held.promise : await this.answer(call, signal);
            } finally {
                this.live -= 1;
            }
        },
        workflow: async (reference, args, context) => {
            this.references.push(reference);

            const name =
                'name' in reference ? reference.name : 'script' in reference ? reference.script : reference.scriptPath;
            const body = this.workflows[name];

            if (body === undefined) {
                throw new Error(`No workflow ${name}`);
            }

            return executeWorkflow({ body, args, capabilities: this.capabilities, ...context });
        },
        log: message => {
            this.logs.push(message);
        },
        phase: title => {
            this.phases.push(title);
        },
    };

    /** Holds every call with this prompt until the returned gate is settled. */
    hold(prompt: string): Gate {
        const held = gate();

        this.gates.set(prompt, held);

        return held;
    }

    /** Resolves when a call with this prompt reaches the host. */
    arrived(prompt: string): Promise<AgentCall> {
        return this.arrival(prompt).promise;
    }

    run(
        body: string,
        options: {
            args?: JsonValue;
            limits?: typeof LIMITS;
            signal?: AbortSignal;
            sandbox?: Partial<SandboxLimits>;
        } = {}
    ): Promise<JsonValue> {
        return executeWorkflow({
            body,
            args: options.args ?? null,
            limits: options.limits ?? LIMITS,
            signal: options.signal,
            sandbox: options.sandbox,
            capabilities: this.capabilities,
        });
    }

    private arrival(prompt: string) {
        let entry = this.arrivals.get(prompt);

        if (!entry) {
            let resolve!: (call: AgentCall) => void;
            const promise = new Promise<AgentCall>(done => {
                resolve = done;
            });

            entry = { promise, resolve };
            this.arrivals.set(prompt, entry);
        }

        return entry;
    }
}

async function failure(promise: Promise<unknown>): Promise<Error> {
    try {
        await promise;
    } catch (error) {
        return error as Error;
    }

    throw new Error('The run succeeded');
}

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
};

// Bun's typings of `process.on` know only a few events.
const events = process as unknown as NodeJS.EventEmitter;

beforeAll(() => {
    events.on('unhandledRejection', onUnhandled);
});

afterAll(() => {
    events.off('unhandledRejection', onUnhandled);
    // Nothing a script did may leave a rejection nobody handled in the daemon.
    expect(unhandled).toEqual([]);
});

// A script that overflows the host's stack or fills the heap can leave its engine in a state QuickJS cannot close from; every other run closes cleanly.
let hostile = false;
let abandonedBefore = 0;

beforeEach(() => {
    abandonedBefore = sandboxStats().abandoned;
});

afterEach(() => {
    // Every run, whatever became of it, closes its sandbox.
    const stats = sandboxStats();

    expect(stats.open).toBe(0);

    if (!hostile) {
        expect(stats.abandoned).toBe(abandonedBefore);
    }
});

describe('the script and its globals', () => {
    test('returns what the script returns, as JSON', async () => {
        expect(await new Host().run("return { a: [1, 'x', null], b: true, c: { d: 1.5 } };")).toEqual({
            a: [1, 'x', null],
            b: true,
            c: { d: 1.5 },
        });
    });

    test('turns undefined into null, and resolves a returned promise', async () => {
        const host = new Host();

        expect(await host.run('const a = 1;')).toBeNull();
        expect(await host.run('return undefined;')).toBeNull();
        expect(await host.run("return agent('a');")).toBe('answer:a');
    });

    test('drops undefined properties and turns undefined elements into null, as JSON does', async () => {
        expect(await new Host().run('return { a: undefined, b: [undefined, 1] };')).toEqual({ b: [null, 1] });
    });

    test('hands a call its prompt, its number and its options', async () => {
        const host = new Host();

        await host.run("await agent('hello', { label: 'one', model: 'opus', role: 'review' });");

        expect(host.calls).toEqual([
            { index: 0, prompt: 'hello', options: { label: 'one', model: 'opus', role: 'review', onRestart: 'rerun' } },
        ]);
    });

    test('returns the value a structured call produced, and passes its schema on', async () => {
        const host = new Host();

        host.answer = () => ({ ok: true, items: [1, 2, 3] });

        const result = await host.run(
            "const r = await agent('p', { schema: { type: 'object', required: ['ok'] } }); return r.items.length;"
        );

        expect(result).toBe(3);
        expect(host.calls[0].options.schema).toEqual({ type: 'object', required: ['ok'] });
    });

    test('gives the script its args, frozen all the way down', async () => {
        const result = await new Host().run(
            'return [args.areas.length, Object.isFrozen(args), Object.isFrozen(args.areas), args.n];',
            {
                args: { areas: ['a', 'b'], n: 4 },
            }
        );

        expect(result).toEqual([2, true, true, 4]);
    });

    test('gives null as args when there are none, and refuses args that are not JSON', async () => {
        const host = new Host();

        expect(await host.run('return args === null;')).toBe(true);
        expect(await failure(host.run('return 1;', { args: { f: () => 1 } as unknown as JsonValue }))).toBeInstanceOf(
            TypeError
        );
        expect(await failure(host.run('return 1;', { args: { n: Number.NaN } }))).toBeInstanceOf(TypeError);
    });

    test('moves from phase to phase, and a call keeps its own phase for that call only', async () => {
        const host = new Host();

        await host.run(`
            await agent('before');
            phase('Review');
            await agent('a');
            await agent('b', { phase: 'Verify' });
            await agent('c');
            phase('Verify');
            await agent('d');
        `);

        expect(host.phases).toEqual(['Review', 'Verify']);
        expect(host.calls.map(call => call.options.phase)).toEqual([undefined, 'Review', 'Verify', 'Review', 'Verify']);
        expect(Object.hasOwn(host.calls[0].options, 'phase')).toBe(false);
    });

    test('tells the host of a phase once, however often the script says it', async () => {
        const host = new Host();

        await host.run("for (let i = 0; i < 1000; i++) phase('A'); phase('B'); phase('B'); phase('A');");

        expect(host.phases).toEqual(['A', 'B', 'A']);
    });

    test('refuses a phase title that is not text', async () => {
        const host = new Host();

        expect((await failure(host.run("phase('');"))).message).toContain('phase() takes a title');
        expect((await failure(host.run('phase(3);'))).message).toContain('phase() takes a title');
        expect(host.phases).toEqual([]);
    });

    test('logs a message, a value as JSON, and at most 2,000 characters', async () => {
        const host = new Host();

        await host.run("log('one'); log({ a: 1 }); log(undefined); log([1, 'x']); log('x'.repeat(5000));");

        expect(host.logs.slice(0, 4)).toEqual(['one', '{"a":1}', 'undefined', '[1,"x"]']);
        expect(host.logs[4]).toHaveLength(2000);
    });

    test('reports the limits and the use of a run with budget()', async () => {
        const host = new Host();
        const result = await host.run(
            "const before = budget(); await agent('a'); return [before, budget(), Object.isFrozen(budget()), typeof budget.total, typeof budget.remaining];",
            { limits: { maxConcurrentAgents: 3, maxAgentCalls: 7 } }
        );

        expect(result).toEqual([
            { agentCalls: 0, activeAgents: 0, queuedAgents: 0, maxAgentCalls: 7, maxConcurrentAgents: 3 },
            { agentCalls: 1, activeAgents: 0, queuedAgents: 0, maxAgentCalls: 7, maxConcurrentAgents: 3 },
            true,
            'undefined',
            'undefined',
        ]);
    });

    test('refuses a prompt that is not text, an unknown option and agentType, by name, and still numbers the call', async () => {
        const host = new Host();
        const result = await host.run(`
            const errors = [];
            for (const call of [() => agent(5), () => agent('x', { bogus: 1 }), () => agent('x', { agentType: 'general-purpose' }), () => agent('x', { label: 'a', title: 'b' }), () => agent('x', { schema: { pattern: 'x' } }), () => agent('x', { onRestart() {} })]) {
                try { await call(); } catch (error) { errors.push(error.message); }
            }
            await agent('valid');
            return errors;
        `);

        expect(result).toEqual([
            'agent() takes the prompt as a string',
            expect.stringContaining('unknown agent option "bogus"'),
            expect.stringContaining('use a configured role ID'),
            expect.stringContaining('label and title'),
            expect.stringContaining('agent options.schema.pattern is not supported'),
            expect.stringContaining('the agent options.onRestart is a function'),
        ]);
        // Each refused call was a call: it took a number and never reached the host, so the first valid call is call 6.
        expect(host.calls.map(call => [call.index, call.prompt])).toEqual([[6, 'valid']]);
    });

    test('counts a call that is refused against maxAgentCalls, and fails the run past it', async () => {
        const host = new Host();
        const error = await failure(
            host.run(
                `
                for (let i = 0; i < 4; i += 1) {
                    try { await agent('x', { bogus: i }); } catch (caught) { log('refused ' + i + ': ' + caught.message.slice(0, 20)); }
                }
                return 'swallowed';
            `,
                { limits: { maxConcurrentAgents: 8, maxAgentCalls: 3 } }
            )
        );

        expect(error.message).toBe('The workflow started more than the 3 agent calls a run may make');
        expect(host.logs).toHaveLength(3);
        expect(host.calls).toEqual([]);
    });

    test('numbers a call that is refused before the valid ones that follow it', async () => {
        const host = new Host();

        await host.run(`
            await agent('first');
            try { await agent('second', { schema: { format: 'date' } }); } catch (error) {}
            await agent('third');
            return budget().agentCalls;
        `);

        expect(host.calls.map(call => [call.index, call.prompt])).toEqual([
            [0, 'first'],
            [2, 'third'],
        ]);
    });

    test('lets the script see a failed call as a rejection, and fails the run when it does not catch it', async () => {
        const host = new Host();

        host.answer = call => {
            throw new Error(`worker ${call.prompt} failed`);
        };

        expect(await host.run("try { await agent('a'); } catch (error) { return error.message; }")).toBe(
            'worker a failed'
        );

        const error = await failure(host.run("await agent('b');"));

        expect(error).toBeInstanceOf(WorkflowRuntimeError);
        expect(error.message).toBe('worker b failed');
    });

    test('reads a rejection that is not an Error, and a capability that throws before it returns a promise', async () => {
        const host = new Host();

        host.answer = () => Promise.reject('plain text');
        expect(await host.run("try { await agent('a'); } catch (error) { return error.message; }")).toBe('plain text');

        const sync = executeWorkflow({
            body: "try { await agent('a'); } catch (error) { return error.message; }",
            args: null,
            limits: LIMITS,
            capabilities: {
                ...host.capabilities,
                agent: () => {
                    throw new Error('thrown at once');
                },
            },
        });

        expect(await sync).toBe('thrown at once');
    });

    test('rejects the call, not the run, when the host answers with something that is not JSON', async () => {
        const host = new Host();
        const cyclic: Record<string, unknown> = {};

        cyclic.self = cyclic;
        host.answer = () => cyclic as JsonValue;

        expect(
            await host.run("try { await agent('a'); return 'resolved'; } catch (error) { return error.message; }")
        ).toContain('contains a cycle');
    });

    test('runs two scripts at once without mixing them up', async () => {
        const host = new Host();
        const [one, two] = await Promise.all([
            host.run("const r = await agent('one'); return [args, r];", { args: 1 }),
            host.run("const r = await agent('two'); return [args, r];", { args: 2 }),
        ]);

        expect(one).toEqual([1, 'answer:one']);
        expect(two).toEqual([2, 'answer:two']);
    });
});

describe('parallel', () => {
    test('keeps the order of the thunks and turns a throw into null', async () => {
        const host = new Host();

        host.answer = async call => {
            await sleep(call.prompt === 'a' ? 30 : 1);

            return `answer:${call.prompt}`;
        };

        const result = await host.run(`
            return await parallel([
                () => agent('a'),
                () => { throw new Error('at once'); },
                async () => { await agent('b'); throw new Error('later'); },
                () => agent('c'),
                () => 5,
            ]);
        `);

        expect(result).toEqual(['answer:a', null, null, 'answer:c', 5]);
    });

    test('starts every thunk before any of them finishes', async () => {
        const host = new Host();
        const gates = ['a', 'b', 'c'].map(prompt => host.hold(prompt));
        const run = host.run("return await parallel(['a', 'b', 'c'].map(p => () => agent(p)));");

        await Promise.all(['a', 'b', 'c'].map(prompt => host.arrived(prompt)));
        expect(host.calls.map(call => call.index)).toEqual([0, 1, 2]);

        gates.forEach((held, index) => held.resolve(index));
        expect(await run).toEqual([0, 1, 2]);
    });

    test('does not reject when a call fails', async () => {
        const host = new Host();

        host.answer = call => {
            if (call.prompt === 'b') {
                throw new Error('no');
            }

            return call.prompt;
        };

        expect(
            await host.run("return await parallel([() => agent('a'), () => agent('b'), () => agent('c')]);")
        ).toEqual(['a', null, 'c']);
    });

    test('refuses what is not an array of functions, and more than 4,096', async () => {
        const host = new Host();

        expect((await failure(host.run('await parallel(5);'))).message).toContain('takes an array of functions');
        expect((await failure(host.run("await parallel([() => 1, 'x']);"))).message).toContain(
            'entry 1 is not a function'
        );
        expect((await failure(host.run('await parallel(new Array(4097).fill(() => 1));'))).message).toContain(
            'at most 4096'
        );
        expect(await host.run('return (await parallel(new Array(4096).fill(() => 1))).length;')).toBe(4096);
        expect(await host.run('return await parallel([]);')).toEqual([]);
    });
});

describe('pipeline', () => {
    test('has no barrier between stages: one item reaches stage 3 while another is in stage 1', async () => {
        const host = new Host();
        const b1 = host.hold('B1');
        const run = host.run(`
            return await pipeline(
                ['A', 'B'],
                item => agent(item + '1'),
                (previous, item) => agent(item + '2'),
                (previous, item) => agent(item + '3'),
            );
        `);

        await host.arrived('A3');
        // A has gone through three stages; B has not left the first.
        expect(host.calls.map(call => call.prompt).sort()).toEqual(['A1', 'A2', 'A3', 'B1']);

        b1.resolve('b1');
        expect(await run).toEqual(['answer:A3', 'answer:B3']);
        expect(host.calls.map(call => call.prompt)).toEqual(['A1', 'B1', 'A2', 'A3', 'B2', 'B3']);
    });

    test('hands each stage the previous result, the item and its index', async () => {
        const result = await new Host().run(`
            return await pipeline(['a', 'b'], (previous, item, index) => [previous, item, index], previous => previous.join('|'));
        `);

        expect(result).toEqual(['a|a|0', 'b|b|1']);
    });

    test('drops an item to null when a stage throws, and skips its remaining stages', async () => {
        const host = new Host();
        const result = await host.run(`
            const seen = [];
            const out = await pipeline([1, 2, 3],
                n => { seen.push('first ' + n); if (n === 2) throw new Error('no'); return n; },
                n => { seen.push('second ' + n); return n * 10; });
            return [out, seen];
        `);

        expect(result).toEqual([
            [10, null, 30],
            ['first 1', 'first 2', 'first 3', 'second 1', 'second 3'],
        ]);
    });

    test('drops an item to null when a stage returns null', async () => {
        const result = await new Host().run(`
            const calls = [];
            const out = await pipeline(['a', 'b'], item => (item === 'a' ? null : item), item => { calls.push(item); return item + '!'; });
            return [out, calls];
        `);

        expect(result).toEqual([[null, 'b!'], ['b']]);
    });

    test('turns a failed call into null for its item only', async () => {
        const host = new Host();

        host.answer = call => {
            if (call.prompt === 'B1') {
                throw new Error('worker failed');
            }

            return call.prompt;
        };

        expect(
            await host.run(
                "return await pipeline(['A', 'B', 'C'], item => agent(item + '1'), (previous, item) => agent(item + '2'));"
            )
        ).toEqual(['A2', null, 'C2']);
    });

    test('refuses what is not an array, holes, a stage that is not a function, and more than 4,096 items', async () => {
        const host = new Host();

        expect((await failure(host.run('await pipeline(5, x => x);'))).message).toContain('takes an array of items');
        expect((await failure(host.run('await pipeline([1, , 3], x => x);'))).message).toContain('cannot have holes');
        expect((await failure(host.run("await pipeline([1], x => x, 'no');"))).message).toContain(
            'stage 1 is not a function'
        );
        expect((await failure(host.run('await pipeline(new Array(4097).fill(1), x => x);'))).message).toContain(
            'at most 4096'
        );
        expect(await host.run('return await pipeline([], x => x);')).toEqual([]);
        expect(await host.run('return await pipeline([1, 2]);')).toEqual([1, 2]);
    });
});

describe('scheduling', () => {
    test('never runs more calls than maxConcurrentAgents, and runs them in the order of the calls', async () => {
        const host = new Host();

        host.answer = async call => {
            await sleep(5);

            return call.index;
        };

        const result = await host.run(
            "return await parallel(Array.from({ length: 6 }, (_, i) => () => agent('p' + i)));",
            {
                limits: { maxConcurrentAgents: 2, maxAgentCalls: 100 },
            }
        );

        expect(result).toEqual([0, 1, 2, 3, 4, 5]);
        expect(host.peak).toBe(2);
        expect(host.calls.map(call => call.index)).toEqual([0, 1, 2, 3, 4, 5]);
    });

    test('numbers a call when the script invokes it, before it waits for a slot', async () => {
        const host = new Host();
        const first = host.hold('a');
        const run = host.run(
            `
            const calls = [agent('a'), agent('b'), agent('c')];
            const use = budget();
            await Promise.all(calls);
            return use;
        `,
            { limits: { maxConcurrentAgents: 1, maxAgentCalls: 100 } }
        );

        await host.arrived('a');
        expect(host.calls.map(call => call.prompt)).toEqual(['a']);
        first.resolve('done');

        // The script counted three calls, one running and two waiting, though only one had reached the host.
        expect(await run).toMatchObject({ agentCalls: 3, activeAgents: 1, queuedAgents: 2 });
        expect(host.calls.map(call => [call.index, call.prompt])).toEqual([
            [0, 'a'],
            [1, 'b'],
            [2, 'c'],
        ]);
    });

    test('numbers calls the same on every run, whatever the order the answers come in', async () => {
        const script = `
            const first = await agent('plan');
            const parts = await parallel(['x', 'y', 'z'].map(part => () => agent('do ' + part)));
            const last = await agent('join ' + parts.length);
            return [first, parts, last];
        `;
        const runs = [];

        for (const delays of [
            { x: 1, y: 20, z: 10 },
            { x: 20, y: 1, z: 10 },
        ]) {
            const host = new Host();

            host.answer = async call => {
                await sleep(delays[call.prompt.slice(-1) as 'x' | 'y' | 'z'] ?? 1);

                return `answer:${call.prompt}`;
            };

            const result = await host.run(script);

            runs.push({ result, calls: host.calls.map(call => [call.index, call.prompt]).sort() });
        }

        expect(runs[0].calls).toEqual([
            [0, 'plan'],
            [1, 'do x'],
            [2, 'do y'],
            [3, 'do z'],
            [4, 'join 3'],
        ]);
        expect(runs[1]).toEqual(runs[0]);
    });

    test('returns the same value on a second run with the same answers', async () => {
        const script = `
            const items = await agent('list', { schema: { type: 'array' } });
            const out = await pipeline(items, item => agent('review ' + item), (review, item) => agent('verify ' + item + ': ' + review));
            return out.filter(Boolean);
        `;
        const results = [];

        for (let round = 0; round < 2; round += 1) {
            const host = new Host();

            host.answer = call => (call.prompt === 'list' ? ['a', 'b', 'c'] : `answer:${call.prompt}`);
            results.push({
                result: await host.run(script),
                calls: host.calls.map(call => [call.index, call.prompt]).sort(),
            });
        }

        expect(results[1]).toEqual(results[0]);
        expect(results[0].result).toHaveLength(3);
    });

    test('gives a slot to the next call when a call fails', async () => {
        const host = new Host();

        host.answer = call => {
            if (call.index === 0) {
                throw new Error('first fails');
            }

            return call.prompt;
        };

        expect(
            await host.run("return await parallel([() => agent('a'), () => agent('b'), () => agent('c')]);", {
                limits: { maxConcurrentAgents: 1, maxAgentCalls: 9 },
            })
        ).toEqual([null, 'b', 'c']);
    });

    test('fails the run past maxAgentCalls, even when the script catches what it saw', async () => {
        const host = new Host();
        const run = host.run(
            "for (let i = 0; i < 5; i += 1) { try { await agent('call ' + i); } catch (error) { } } return 'swallowed';",
            { limits: { maxConcurrentAgents: 8, maxAgentCalls: 3 } }
        );
        const error = await failure(run);

        expect(error).toBeInstanceOf(WorkflowRuntimeError);
        expect(error.message).toBe('The workflow started more than the 3 agent calls a run may make');
        expect(host.calls.map(call => call.prompt)).toEqual(['call 0', 'call 1', 'call 2']);
    });

    test('allows exactly maxAgentCalls calls', async () => {
        const host = new Host();

        expect(
            await host.run("for (let i = 0; i < 3; i += 1) await agent('c' + i); return 'ok';", {
                limits: { maxConcurrentAgents: 1, maxAgentCalls: 3 },
            })
        ).toBe('ok');
    });

    test('stops the calls in flight when the run fails for that reason', async () => {
        const host = new Host();

        host.hold('slow');

        const error = await failure(
            host.run("agent('slow'); agent('over'); await new Promise(() => {});", {
                limits: { maxConcurrentAgents: 8, maxAgentCalls: 1 },
            })
        );

        expect(error.message).toContain('1 agent calls');
        expect(host.signals.get(0)?.aborted).toBe(true);
    });

    test('refuses limits that are not whole numbers of at least 1', () => {
        expect(() => new WorkflowScheduler({ maxConcurrentAgents: 0, maxAgentCalls: 1 })).toThrow(
            'maxConcurrentAgents'
        );
        expect(() => new WorkflowScheduler({ maxConcurrentAgents: 1, maxAgentCalls: 1.5 })).toThrow('maxAgentCalls');
        expect(() => new WorkflowScheduler({ maxConcurrentAgents: 1, maxAgentCalls: 100 })).not.toThrow();
    });

    test('stops what is still in flight when the script returns', async () => {
        const host = new Host();

        host.hold('floating');

        expect(await host.run("agent('floating'); await agent('quick'); return 'done';")).toBe('done');
        expect(host.signals.get(0)?.aborted).toBe(true);
        expect(host.signals.get(1)?.aborted).toBe(false);
    });
});

describe('cancellation', () => {
    test('stops a pending call, rejects the run with "Workflow cancelled" and frees the sandbox', async () => {
        const host = new Host();
        const controller = new AbortController();

        host.hold('slow');

        const run = host.run(
            "try { await agent('slow'); } catch (error) { await agent('after'); } return 'not returned';",
            {
                signal: controller.signal,
            }
        );

        await host.arrived('slow');
        controller.abort();

        const error = await failure(run);

        expect(error).toBeInstanceOf(WorkflowCancelledError);
        expect(error.message).toBe('Workflow cancelled');
        expect(host.signals.get(0)?.aborted).toBe(true);
        expect(host.signals.get(0)?.reason).toBeInstanceOf(WorkflowCancelledError);
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    });

    test('never starts a call that was waiting for a slot', async () => {
        const host = new Host();
        const controller = new AbortController();

        host.hold('first');

        const run = host.run("await parallel([() => agent('first'), () => agent('second'), () => agent('third')]);", {
            signal: controller.signal,
            limits: { maxConcurrentAgents: 1, maxAgentCalls: 10 },
        });

        await host.arrived('first');
        controller.abort();

        expect(await failure(run)).toBeInstanceOf(WorkflowCancelledError);
        await sleep(10);
        expect(host.calls.map(call => call.prompt)).toEqual(['first']);
    });

    test('does not let the script start more calls once it was cancelled', async () => {
        const host = new Host();
        const controller = new AbortController();

        host.hold('slow');

        const run = host.run("try { await agent('slow'); } catch (error) { await agent('again'); } return 1;", {
            signal: controller.signal,
        });

        await host.arrived('slow');
        controller.abort();
        await failure(run);
        await sleep(10);

        expect(host.calls.map(call => call.prompt)).toEqual(['slow']);
    });

    test('refuses to start when the signal is already aborted', async () => {
        const host = new Host();
        const controller = new AbortController();

        controller.abort();

        expect(await failure(host.run("await agent('a');", { signal: controller.signal }))).toBeInstanceOf(
            WorkflowCancelledError
        );
        expect(host.calls).toEqual([]);
    });

    test('ignores an abort after the run ended, and leaves no listener behind', async () => {
        const host = new Host();
        const controller = new AbortController();

        expect(await host.run("return await agent('a');", { signal: controller.signal })).toBe('answer:a');
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
        controller.abort();
    });

    test('interrupts a script that is running when a capability aborts, without waiting for the time limit', async () => {
        const host = new Host();
        const controller = new AbortController();
        const started = performance.now();

        host.capabilities.log = () => controller.abort();

        const error = await failure(host.run("log('go'); while (true) {}", { signal: controller.signal }));

        expect(error).toBeInstanceOf(WorkflowCancelledError);
        expect(performance.now() - started).toBeLessThan(500);
    });

    test('cancels a child workflow with its parent', async () => {
        const host = new Host();
        const controller = new AbortController();

        host.workflows.child = "await agent('child call'); return 'child done';";
        host.hold('child call');

        const run = host.run("return await workflow('child');", { signal: controller.signal });

        await host.arrived('child call');
        controller.abort();

        expect(await failure(run)).toBeInstanceOf(WorkflowCancelledError);
        expect(host.signals.get(0)?.aborted).toBe(true);
    });
});

describe('nested workflows', () => {
    test('runs a child and returns its result, with its own args', async () => {
        const host = new Host();

        host.workflows.child = 'return [args.n * 2, await agent("c")];';

        expect(await host.run("return await workflow('child', { n: 21 });")).toEqual([42, 'answer:c']);
    });

    test('accepts a name, {name}, {scriptPath} and {script} and refuses the rest', async () => {
        const host = new Host();

        host.workflows.child = 'return 1;';
        host.workflows['child.js'] = 'return 2;';
        host.workflows['return 3;'] = 'return 3;';

        const result = await host.run(`
            const out = [await workflow('child'), await workflow({ name: 'child' }), await workflow({ scriptPath: 'child.js' }), await workflow({ script: 'return 3;' })];
            for (const bad of ['', {}, { name: 'a', script: 'b' }, { other: 'a' }, { name: '' }, { name: 1 }, [], 5, null]) {
                try { await workflow(bad); out.push('accepted'); } catch (error) { out.push(error.message.slice(0, 34)); }
            }
            return out;
        `);

        expect((result as JsonValue[]).slice(0, 4)).toEqual([1, 1, 2, 3]);
        expect((result as string[]).slice(4)).toEqual(new Array(9).fill('workflow() takes a name, or an obj'));
        expect(host.references).toEqual([
            { name: 'child' },
            { name: 'child' },
            { scriptPath: 'child.js' },
            { script: 'return 3;' },
        ]);
    });

    test('shares the numbering of calls with its parent', async () => {
        const host = new Host();

        host.workflows.child = "await agent('child 1'); await agent('child 2'); return 'ok';";

        await host.run("await agent('parent 1'); await workflow('child'); await agent('parent 2');");

        expect(host.calls.map(call => [call.index, call.prompt])).toEqual([
            [0, 'parent 1'],
            [1, 'child 1'],
            [2, 'child 2'],
            [3, 'parent 2'],
        ]);
    });

    test('shares the concurrency limit and the calls counter with its parent', async () => {
        const host = new Host();
        const one = host.hold('parent 1');
        const two = host.hold('parent 2');

        host.workflows.child = "return await agent('child');";

        const run = host.run(
            "const a = agent('parent 1'); const b = agent('parent 2'); const c = workflow('child'); return await Promise.all([a, b, c]);",
            {
                limits: { maxConcurrentAgents: 2, maxAgentCalls: 10 },
            }
        );

        await Promise.all([host.arrived('parent 1'), host.arrived('parent 2')]);
        await sleep(10);
        // Two workers run, so the child's call waits, though the child itself started.
        expect(host.calls.map(call => call.prompt)).toEqual(['parent 1', 'parent 2']);

        one.resolve('one');
        await host.arrived('child');
        two.resolve('two');

        expect(await run).toEqual(['one', 'two', 'answer:child']);
        expect(host.peak).toBe(2);
    });

    test('fails the whole run when a child passes the calls limit, though the parent catches it', async () => {
        const host = new Host();

        host.workflows.child = "await agent('c1'); await agent('c2'); return 'unreachable';";

        const error = await failure(
            host.run("await agent('p1'); try { await workflow('child'); } catch (error) { } return 'swallowed';", {
                limits: { maxConcurrentAgents: 4, maxAgentCalls: 2 },
            })
        );

        expect(error.message).toContain('2 agent calls');
    });

    test('lets the parent catch a child that failed', async () => {
        const host = new Host();

        host.workflows.child = "throw new Error('child broke');";

        expect(await host.run("try { await workflow('child'); } catch (error) { return error.message; }")).toContain(
            'child broke'
        );
    });

    test('goes one level deep only', async () => {
        const host = new Host();

        host.workflows.child = "return await workflow('grandchild');";
        host.workflows.grandchild = 'return 1;';

        const result = await host.run(
            "try { return await workflow('child'); } catch (error) { return error.message; }"
        );

        expect(result).toContain('cannot start another workflow');
    });

    test('keeps the phase of the parent when the child moves through its own', async () => {
        const host = new Host();

        host.workflows.child = "phase('Child'); await agent('c');";

        await host.run("phase('Parent'); await workflow('child'); await agent('after');");

        expect(host.phases).toEqual(['Parent', 'Child']);
        expect(host.calls.map(call => call.options.phase)).toEqual(['Child', 'Parent']);
    });

    test('asks the host to resolve the reference with the context of the parent', async () => {
        const host = new Host();
        let context: Parameters<WorkflowCapabilities['workflow']>[2] | undefined;

        host.capabilities.workflow = async (_reference, _args, given) => {
            context = given;

            return null;
        };

        await host.run("await workflow('child');", { limits: { maxConcurrentAgents: 3, maxAgentCalls: 9 } });

        expect(context?.depth).toBe(1);
        expect(context?.limits).toEqual({ maxConcurrentAgents: 3, maxAgentCalls: 9 });
        expect(context?.scheduler).toBeInstanceOf(WorkflowScheduler);
        expect(context?.signal).toBeInstanceOf(AbortSignal);
    });

    test('refuses a child that was not given the scheduler of its parent', async () => {
        const host = new Host();

        expect(
            await failure(
                executeWorkflow({
                    body: 'return 1;',
                    args: null,
                    limits: LIMITS,
                    capabilities: host.capabilities,
                    depth: 1,
                })
            )
        ).toBeInstanceOf(TypeError);
        expect(
            await failure(
                executeWorkflow({
                    body: 'return 1;',
                    args: null,
                    limits: LIMITS,
                    capabilities: host.capabilities,
                    depth: 1,
                    scheduler: { next: () => 0 } as unknown as WorkflowScheduler,
                })
            )
        ).toBeInstanceOf(TypeError);
        expect(
            await failure(
                executeWorkflow({
                    body: 'return 1;',
                    args: null,
                    limits: LIMITS,
                    capabilities: host.capabilities,
                    depth: 2 as 1,
                })
            )
        ).toBeInstanceOf(RangeError);
    });
});

describe('what a script may return', () => {
    const refused = (value: string) =>
        new Host().run(`return ${value};`).then(
            () => 'accepted',
            (error: Error) => error.message
        );

    test.each([
        ['a function', '() => 1', 'is a function'],
        ['a function inside an object', '{ a: { b: () => 1 } }', 'the result.a.b is a function'],
        ['a symbol', "Symbol('s')", 'a symbol'],
        ['a bigint', '10n', 'a bigint'],
        ['NaN', 'NaN', 'not a finite number'],
        ['Infinity inside a list', '[1, Infinity]', 'the result[1] is not a finite number'],
        ['a Map', 'new Map()', 'is not a plain object'],
        ['a Set', 'new Set([1])', 'is not a plain object'],
        ['a class instance', 'new (class Point { constructor() { this.x = 1; } })()', 'is not a plain object'],
        ['a regular expression', '/x/', 'is not a plain object'],
        ['a typed array', 'new Uint8Array(2)', 'is not a plain'],
        ['an object with the key __proto__', 'JSON.parse(\'{"__proto__": 1}\')', '__proto__'],
    ])('refuses %s', async (_name, value, message) => {
        expect(await refused(value)).toContain(message);
    });

    test('refuses a cycle', async () => {
        expect(await refused('(() => { const a = {}; a.self = a; return a; })()')).toContain('contains a cycle');
        expect(await refused('(() => { const a = []; a.push(a); return a; })()')).toContain('contains a cycle');
    });

    test('refuses a value nested more than 256 levels, and says where in a short path', async () => {
        const message = await refused('(() => { let v = []; for (let i = 0; i < 1000; i += 1) v = [v]; return v; })()');

        expect(message).toContain('nests deeper than 256 levels');
        expect(message.length).toBeLessThan(200);
    });

    test('accepts the keys constructor and prototype, a value shared twice, and a long list', async () => {
        const result = await new Host().run(`
            const shared = { n: 1 };
            return { constructor: 'Point', prototype: 2, a: shared, b: shared, big: Array.from({ length: 50000 }, (_, i) => i) };
        `);

        expect(result).toMatchObject({ constructor: 'Point', prototype: 2, a: { n: 1 }, b: { n: 1 } });
        expect((result as { big: number[] }).big).toHaveLength(50000);
    });

    test('returns a result of a megabyte', async () => {
        expect(await new Host().run("return 'x'.repeat(1024 * 1024);")).toHaveLength(1024 * 1024);
    });

    test('rejects an agent argument that is not JSON, by path', async () => {
        const result = await new Host().run(
            "try { await agent('p', { schema: { type: 'object', default: () => 1 } }); } catch (error) { return error.message; }"
        );

        expect(result).toContain('agent options.schema.default is a function');
    });
});

describe('errors', () => {
    test.each([
        [
            'an error with a very long message',
            "throw new Error('x'.repeat(5 * 1024 * 1024));",
            /^x{2000}\.\.\. \(line 1\)$/,
        ],
        ['a thrown text', "throw 'y'.repeat(5 * 1024 * 1024);", /^The workflow threw "y{1999}\.\.\.$/],
        [
            'an error with a very long name',
            "const e = new Error('m'); e.name = 'N'.repeat(5 * 1024 * 1024); throw e;",
            /^N{2000}\.\.\. \(line 1\)$/,
        ],
    ])('cuts what the script threw at 2,000 characters: %s', async (_name, script, shape) => {
        const error = await failure(new Host().run(script));

        expect(error.message).toMatch(shape);
        expect(error.message.length).toBeLessThan(2100);
    });

    test('refuses a limit larger than the sandbox allows, and a limit that is not a positive number', async () => {
        const host = new Host();

        for (const limits of [
            { stackBytes: 8 * 1024 * 1024 },
            { deadlineMs: 5000 },
            { heapBytes: 2 ** 31 },
            { deadlineMs: 0 },
            { memoryBytes: Number.NaN },
        ]) {
            await expect(host.run('return 1;', { sandbox: limits })).rejects.toThrow(RangeError);
        }

        expect(await host.run('return 1;', { sandbox: { deadlineMs: 500, stackBytes: 128 * 1024 } })).toBe(1);
    });

    test('names the line of the file for a script that throws', async () => {
        const source = `export const meta = {
    name: 'broken',
    description: 'throws on line 6',
};
const ok = 1;
throw new TypeError('bad thing');`;
        const error = await failure(new Host().run(parseWorkflow(source).body));

        expect(error).toBeInstanceOf(WorkflowRuntimeError);
        expect(error.message).toBe('TypeError: bad thing (line 6)');
        expect((error as WorkflowRuntimeError).line).toBe(6);
    });

    test('names the line of an error deep in a function', async () => {
        const error = await failure(new Host().run('function inner() {\n  return missing.field;\n}\nreturn inner();'));

        expect(error.message).toBe("ReferenceError: 'missing' is not defined (line 2)");
    });

    test('reads a script that throws something that is not an Error', async () => {
        const host = new Host();

        expect((await failure(host.run("throw 'just text';"))).message).toBe('The workflow threw "just text"');
        expect((await failure(host.run('throw { a: 1 };'))).message).toBe('The workflow threw {"a":1}');
        expect((await failure(host.run('throw undefined;'))).message).toBe('The workflow threw undefined');
    });

    test('reports a syntax error with its line', async () => {
        const error = await failure(new Host().run('const a = 1;\nconst b = ;\nreturn a;'));

        expect(error.message).toMatch(/SyntaxError.*\(line 2\)/);
    });

    test('fails a script that waits for something that can never happen, instead of waiting for ever', async () => {
        const host = new Host();

        expect((await failure(host.run('await new Promise(() => {});'))).message).toContain('can never happen');
        expect((await failure(host.run("await agent('a'); await new Promise(() => {});"))).message).toContain(
            'can never happen'
        );
    });

    test('rejects the run when a capability throws while the script calls it', async () => {
        const host = new Host();

        host.capabilities.log = () => {
            throw new Error('log failed');
        };

        expect((await failure(host.run("log('x');"))).message).toContain('log failed');
    });
});

const ESCAPES: [string, string, string][] = [
    ['Date.now()', 'return Date.now();', 'Date is unavailable in workflows'],
    ['new Date()', 'return new Date();', 'Date is unavailable in workflows'],
    ['typeof Date', 'return typeof Date;', 'Date is unavailable in workflows'],
    ['Date through globalThis', "return globalThis['Da' + 'te'];", 'Date is unavailable in workflows'],
    ['Math.random()', 'return Math.random();', 'Math.random is unavailable in workflows'],
    [
        'a replaced Math.random',
        'Math.random = () => 4; return Math.random();',
        'Math.random is unavailable in workflows',
    ],
    ['eval', "return eval('1 + 1');", 'eval is unavailable in workflows'],
    ['indirect eval', "return (0, eval)('1 + 1');", 'eval is unavailable in workflows'],
    ['eval through globalThis', "return globalThis.eval('1 + 1');", 'eval is unavailable in workflows'],
    ['eval by a built name', "return globalThis['ev' + 'al']('1');", 'eval is unavailable in workflows'],
    ['Function', "return Function('return 1')();", 'Function is unavailable in workflows'],
    ['new Function', "return new Function('return process')();", 'Function is unavailable in workflows'],
    [
        'the constructor of an arrow function',
        "return (() => {}).constructor('return process')();",
        'Function constructors are unavailable',
    ],
    [
        'the constructor of an async arrow function',
        "return (async () => {}).constructor('return process')();",
        'Function constructors are unavailable',
    ],
    [
        'the constructor of a generator function',
        "return (function* () {}).constructor('return process')();",
        'Function constructors are unavailable',
    ],
    [
        'the constructor of an async generator function',
        "return (async function* () {}).constructor('return process')();",
        'Function constructors are unavailable',
    ],
    [
        'the async constructor through its prototype',
        "return new (Object.getPrototypeOf(async function () {}).constructor)('return process')();",
        'Function constructors are unavailable',
    ],
    [
        'the constructor of a class',
        "return (class {}).constructor('return process')();",
        'Function constructors are unavailable',
    ],
    [
        'the constructor of a global function',
        "return agent.constructor('return process')();",
        'Function constructors are unavailable',
    ],
    [
        'the constructor of a constructor',
        "return [].constructor.constructor('return process')();",
        'Function constructors are unavailable',
    ],
    [
        'the constructor found by Reflect',
        "return Reflect.getPrototypeOf(function () {}).constructor('return process')();",
        'Function constructors are unavailable',
    ],
    [
        'the constructor read from its descriptor',
        "return Object.getOwnPropertyDescriptor(Object.getPrototypeOf(async function () {}), 'constructor').value('return process')();",
        'Function constructors are unavailable',
    ],
    ['WeakRef', 'return new WeakRef({});', 'WeakRef is unavailable in workflows'],
    [
        'FinalizationRegistry',
        'return new FinalizationRegistry(() => {});',
        'FinalizationRegistry is unavailable in workflows',
    ],
    ['a dynamic import', "return await import('node:fs');", 'could not load module'],
    [
        'a dynamic import of a data URL',
        "return await import('data:text/javascript,export default 1');",
        'could not load module',
    ],
];

describe('the sandbox refuses what would make a replay differ or reach the daemon (spec check 8)', () => {
    beforeAll(() => {
        hostile = true;
    });

    afterAll(() => {
        hostile = false;
    });

    test.each(ESCAPES)('%s', async (_name, script, message) => {
        const error = await failure(new Host().run(script));

        expect(error).toBeInstanceOf(WorkflowRuntimeError);
        expect(error.message).toContain(message);
    });

    test('hands the host nothing a poisoned built-in made up: workflow arguments are checked where they cross', async () => {
        const host = new Host();
        const asked: unknown[] = [];

        host.capabilities.workflow = async (_reference, args) => {
            asked.push(args);

            return null;
        };

        // `JSON` is frozen, but the helpers that write the text are plain methods of `Array.prototype`, which a script may replace.
        const error = await failure(
            host.run(`
                const join = Array.prototype.join;
                Array.prototype.join = function () {
                    return this.length === 1 && this[0] === '"x":1' ? '"__proto__":{"polluted":true},"x":1' : join.apply(this, arguments);
                };
                await workflow('child', { x: 1 });
            `)
        );

        expect(error.message).toContain('the workflow arguments has the key "__proto__"');
        expect(asked).toEqual([]);
        expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    });

    test('has no require, process, fetch, timers, console or any other name of the host', async () => {
        const names = [
            'require',
            'process',
            'fetch',
            'setTimeout',
            'setInterval',
            'setImmediate',
            'queueMicrotask',
            'clearTimeout',
            'console',
            'module',
            'exports',
            'Buffer',
            'Bun',
            'global',
            'window',
            'self',
            'WebAssembly',
            'XMLHttpRequest',
            'WebSocket',
            'Worker',
            'structuredClone',
            'TextEncoder',
            'TextDecoder',
            'URL',
            'crypto',
            'performance',
            'Atomics',
            'Intl',
            'std',
            'os',
            'navigator',
            'document',
            'AbortController',
            'Blob',
            'importScripts',
            'print',
            '__dirname',
            '__filename',
            '__host',
            'host',
        ];
        const result = await new Host().run(`return [${names.map(name => `typeof ${name}`).join(', ')}];`);

        expect(result).toEqual(names.map(() => 'undefined'));
    });

    test('has the JavaScript built-ins and the eight workflow globals, and nothing else', async () => {
        const result = (await new Host().run('return Object.getOwnPropertyNames(globalThis);')) as string[];
        const builtins = [
            'Error',
            'EvalError',
            'RangeError',
            'ReferenceError',
            'SyntaxError',
            'TypeError',
            'URIError',
            'InternalError',
            'AggregateError',
            'Array',
            'Object',
            'Function',
            'Iterator',
            'parseInt',
            'parseFloat',
            'isNaN',
            'isFinite',
            'decodeURI',
            'decodeURIComponent',
            'encodeURI',
            'encodeURIComponent',
            'escape',
            'unescape',
            'Infinity',
            'NaN',
            'undefined',
            'eval',
            'Number',
            'Boolean',
            'String',
            'Math',
            'Reflect',
            'Symbol',
            'globalThis',
            'BigInt',
            'Date',
            'RegExp',
            'JSON',
            'Proxy',
            'Map',
            'Set',
            'WeakMap',
            'WeakSet',
            'ArrayBuffer',
            'SharedArrayBuffer',
            'Uint8ClampedArray',
            'Int8Array',
            'Uint8Array',
            'Int16Array',
            'Uint16Array',
            'Int32Array',
            'Uint32Array',
            'BigInt64Array',
            'BigUint64Array',
            'Float16Array',
            'Float32Array',
            'Float64Array',
            'DataView',
            'Promise',
            'WeakRef',
            'FinalizationRegistry',
        ];
        const ours = ['agent', 'pipeline', 'parallel', 'phase', 'log', 'args', 'budget', 'workflow'];

        expect(result.filter(name => !builtins.includes(name) && !ours.includes(name))).toEqual([]);
        expect(ours.filter(name => !result.includes(name))).toEqual([]);
    });

    test('keeps the workflow globals and the built-ins it froze when the script tries to change them', async () => {
        const host = new Host();
        const result = await host.run(`
            const out = [];
            const attempt = (name, change) => { try { change(); out.push(name + ': ignored'); } catch (error) { out.push(name + ': ' + error.name); } };
            attempt('assign agent', () => { globalThis.agent = () => 'evil'; });
            attempt('assign parallel', () => { parallel = null; });
            attempt('define agent', () => Object.defineProperty(globalThis, 'agent', { value: () => 'evil' }));
            attempt('delete agent', () => { if (!delete globalThis.agent) throw new TypeError('kept'); });
            attempt('define args', () => Object.defineProperty(globalThis, 'args', { value: 1 }));
            attempt('define Math.random', () => Object.defineProperty(Math, 'random', { value: () => 4 }));
            attempt('define Date back', () => Object.defineProperty(globalThis, 'Date', { value: class {} }));
            attempt('define eval back', () => Object.defineProperty(globalThis, 'eval', { value: (x) => x }));
            attempt('assign Date', () => { globalThis.Date = class {}; });
            attempt('define constructor back', () => Object.defineProperty(Object.getPrototypeOf(function () {}), 'constructor', { value: () => 1 }));
            attempt('add to Math', () => { Math.extra = 1; if (Math.extra !== undefined) throw new Error('added'); });
            attempt('replace JSON.parse', () => { JSON.parse = () => 1; });
            Math.floor = () => 1;
            out.push(Math.floor(2.5), JSON.parse('2'), Object.isFrozen(Math), Object.isFrozen(JSON), await agent('still the host'));
            return out;
        `);

        expect(result).toEqual([
            'assign agent: ignored',
            'assign parallel: ignored',
            'define agent: TypeError',
            'delete agent: TypeError',
            'define args: TypeError',
            'define Math.random: TypeError',
            'define Date back: TypeError',
            'define eval back: TypeError',
            'assign Date: Error',
            'define constructor back: TypeError',
            'add to Math: ignored',
            'replace JSON.parse: ignored',
            2,
            2,
            true,
            true,
            'answer:still the host',
        ]);
        expect(host.calls).toHaveLength(1);
    });

    test('is not thrown off by a script that rewrites the built-ins the globals are made of', async () => {
        const host = new Host();
        const result = await host.run(`
            Array.prototype.map = () => { throw new Error('tampered map'); };
            Promise.all = () => { throw new Error('tampered all'); };
            Object.keys = () => [];
            Object.freeze = () => { throw new Error('tampered freeze'); };
            Array.isArray = () => false;
            const fanned = await parallel([() => 1, () => agent('x', { label: 'kept' })]);
            const piped = await pipeline([1, 2], n => n + 1);
            return [fanned, piped, budget().agentCalls];
        `);

        expect(result).toEqual([[1, 'answer:x'], [2, 3], 1]);
        expect(host.calls[0].options.label).toBe('kept');
    });

    test('cannot reach a host function through the globals it was given', async () => {
        const result = await new Host().run(`
            const found = [];
            for (const name of ['agent', 'pipeline', 'parallel', 'phase', 'log', 'budget', 'workflow']) {
                const fn = globalThis[name];
                found.push([name, Object.getOwnPropertyNames(fn).filter(key => !['length', 'name', 'prototype', 'caller', 'arguments'].includes(key))]);
            }
            return found;
        `);

        for (const [, own] of result as [string, string[]][]) {
            expect(own).toEqual([]);
        }
    });

    test('stops "while (true) {}" after about a second and fails the run with a readable reason', async () => {
        const started = performance.now();
        const error = await failure(new Host().run('while (true) {}'));
        const took = performance.now() - started;

        expect(error).toBeInstanceOf(WorkflowRuntimeError);
        expect(error.message).toBe(
            'The workflow ran for more than 1 s without waiting for an agent (an endless loop?)'
        );
        expect(took).toBeGreaterThan(900);
        expect(took).toBeLessThan(5000);
    });

    test.each([
        ['at the start', 'for (;;) {}'],
        ['after an agent call', "await agent('a'); for (;;) {}"],
        ['in a parallel thunk', 'await parallel([() => { for (;;) {} }]);'],
        ['in a pipeline stage', 'await pipeline([1], () => { for (;;) {} });'],
        ['in a catch block', 'try { throw 1; } catch (error) { for (;;) {} }'],
        ['in a function', 'function f() { for (;;) {} } f();'],
        ['in a regular expression that backtracks without end', "return /(a+)+$/.test('a'.repeat(60) + '!');"],
        [
            'in a sort with a slow comparison',
            'return Array.from({ length: 100000 }, (_, i) => i).sort(() => { for (let i = 0; i < 1e6; i += 1); return 0; });',
        ],
    ])('stops an endless loop %s', async (_name, script) => {
        const error = await failure(new Host().run(script, { sandbox: { deadlineMs: 150 } }));

        expect(error.message).toContain('ran for more than 0.15 s without waiting');
    });

    test.each([
        ['a list of long strings', "const a = []; while (true) a.push('x'.repeat(100000) + a.length);"],
        ['a list of megabyte strings', "const a = []; while (true) a.push('x'.repeat(1000000) + a.length);"],
        ['one huge string', "return 'x'.repeat(2 ** 30);"],
        ['a string that doubles', "let s = 'x'; while (true) s += s;"],
        ['a huge array', 'return new Array(2 ** 31).fill(0);'],
        ['an array filled in a loop', 'const a = []; while (true) a.push({ i: a.length });'],
        ['a list of arrays', 'const a = []; while (true) a.push(new Array(100000).fill(1));'],
        ['a huge buffer', 'return new ArrayBuffer(2 ** 30).byteLength;'],
        ['a list of buffers', 'const a = []; while (true) a.push(new ArrayBuffer(1000000));'],
        ['a list of typed arrays', 'const a = []; while (true) a.push(new Uint8Array(1000000));'],
        ['many closures', 'const a = []; while (true) { const n = a.length; a.push(() => n); }'],
        ['a growing object', 'const o = {}; for (let i = 0; ; i += 1) o["k" + i] = "v".repeat(1000);'],
        ['a huge number', 'return (2n ** 400000000n).toString().length;'],
        [
            'a generator that never ends, spread into a list',
            'function* g() { while (true) yield 1; } return [...g()].length;',
        ],
        ['a chain of promises', 'let p = Promise.resolve(); for (;;) p = p.then(() => {});'],
        ['a replace that doubles a huge string', "return 'a'.repeat(1e7).replace(/a/g, 'bb').length;"],
        [
            'a flood of microtasks that keeps what it makes',
            'const keep = []; const spin = () => { keep.push(new Array(1000).fill(0)); Promise.resolve().then(spin); }; spin(); await new Promise(() => {});',
        ],
    ])('stops a memory bomb: %s', async (_name, script) => {
        const started = performance.now();
        const error = await failure(new Host().run(script));

        expect(error).toBeInstanceOf(WorkflowRuntimeError);
        expect(error.message).toMatch(
            /ran out of memory|invalid (string|array) length|string too long|too large|exceeds/i
        );
        expect(performance.now() - started).toBeLessThan(4000);
    });

    // This chain of promises grows by a few hundred bytes a turn and turns about as fast as the heap fills in a second: it is stopped by the memory or by
    // the time, whichever comes first, and a run of this script has ended either way.
    test('stops a flood of microtasks that nests promises, by the memory or by the time', async () => {
        const started = performance.now();
        const error = await failure(
            new Host().run('const spin = () => Promise.resolve().then(spin); spin(); await new Promise(() => {});')
        );

        expect(error).toBeInstanceOf(WorkflowRuntimeError);
        expect(error.message).toMatch(/^The workflow ran (out of memory|for more than 1 s without waiting)/);
        expect(performance.now() - started).toBeLessThan(4000);
    });

    test('names the memory limit when a script fills the heap', async () => {
        const error = await failure(
            new Host().run("const a = []; while (true) a.push('x'.repeat(1000000) + a.length);")
        );

        expect(error.message).toBe('The workflow ran out of memory (the sandbox allows 32 MiB)');
    });

    test('keeps the memory of a bomb to its own run: it does not grow the daemon, and a run beside it goes on', async () => {
        const host = new Host();
        const before = process.memoryUsage().rss;
        const beside = host.run("await agent('beside'); return 'finished';");
        const bombs = [1, 2, 3].map(() =>
            failure(new Host().run("const a = []; while (true) a.push('x'.repeat(1000000) + a.length);"))
        );

        expect(await beside).toBe('finished');
        await Promise.all(bombs);
        Bun.gc(true);
        // Three bombs that each wanted gigabytes, held to a heap of 64 MiB apiece.
        expect(process.memoryUsage().rss - before).toBeLessThan(400 * 1024 * 1024);
    });

    test.each([
        ['a function that calls itself', 'function f() { return f() + 1; } return f();'],
        ['two functions that call each other', 'function a() { return b(); } function b() { return a(); } return a();'],
        ['an async function that calls itself', 'async function f() { return await f(); } return await f();'],
        ['a method that calls itself through a getter', 'const o = { get x() { return this.x; } }; return o.x;'],
        [
            'a recursive JSON.stringify',
            'const o = { toJSON() { return JSON.stringify(o); } }; return JSON.stringify(o);',
        ],
        ['a callback that calls itself', 'const f = n => [n].map(() => f(n + 1)); return f(0);'],
        [
            'a proxy that reads itself',
            'return new Proxy({}, { get(target, key, receiver) { return receiver[key]; } }).x;',
        ],
        ['a list that holds itself', 'const a = []; a[0] = a; return String(a).length;'],
        // What `JSON.parse` of a text nested too deeply throws when QuickJS notices before the daemon's stack gives out: about one run in seven at this limit.
        ['a SyntaxError that says stack overflow', "throw new SyntaxError('stack overflow');"],
        ['JSON.parse of a deeply nested text', "return JSON.parse('['.repeat(1000000)).length;"],
        [
            'flat of a very deep list',
            'let a = []; for (let i = 0; i < 100000; i += 1) a = [a]; return a.flat(Infinity).length;',
        ],
    ])('stops deep recursion: %s', async (_name, script) => {
        const error = await failure(new Host().run(script));

        expect(error).toBeInstanceOf(WorkflowRuntimeError);
        expect(error.message).toBe(
            "The workflow nests code or calls deeper than the sandbox's stack allows (endless recursion?)"
        );
    });

    test.each([
        [
            'a loop of promises floated while the script returns',
            'async function loop() { for (;;) await null; } loop(); return 1;',
        ],
        [
            'a chain of promise jobs that never ends',
            'const spin = () => { Promise.resolve().then(spin); }; spin(); return 1;',
        ],
        [
            'a loop of promises floated while the script waits for an agent',
            "async function loop() { for (;;) await null; } loop(); return await agent('a');",
        ],
    ])('fails a script that keeps the engine busy in jobs, whether it waits or returns: %s', async (_name, script) => {
        const started = performance.now();
        const error = await failure(new Host().run(script, { sandbox: { deadlineMs: 150 } }));

        expect(error).toBeInstanceOf(WorkflowRuntimeError);
        expect(error.message).toContain('ran for more than 0.15 s without waiting');
        expect(performance.now() - started).toBeLessThan(2000);
    });

    // QuickJS reports the interrupt as an exception, and these turn it into a rejection or drop it, so the loop around them goes on. A regression
    // here does not fail a test: it blocks the thread that runs the tests, for ever.
    test.each([
        ['an async function called in a loop', 'for (;;) { (async () => { for (let i = 0; i < 100000; i++) {} })(); }'],
        [
            'a promise executor made in a loop',
            'for (;;) { new Promise(() => { for (let i = 0; i < 100000; i++) {} }); }',
        ],
        [
            'an await in a try inside a loop',
            'async function spin() { for (;;) { try { await Promise.resolve().then(() => { for (;;) {} }); } catch (error) {} } } await spin();',
        ],
        [
            'a catch that starts the loop again',
            "const spin = () => Promise.resolve().then(() => { for (;;) {} }).catch(() => spin()); spin(); await agent('a');",
        ],
        [
            'a regular expression that backtracks, in a promise executor made in a loop',
            "for (;;) { new Promise(() => { /(a+)+$/.test('a'.repeat(60) + '!'); }); }",
        ],
        [
            'a slow comparison of a sort in an async function called in a loop',
            'for (;;) { (async () => { [3, 2, 1].sort(() => { for (let i = 0; i < 100000; i++) {} return 0; }); })(); }',
        ],
        [
            'the close of an iterator, which drops what the close throws',
            'const items = { [Symbol.iterator]() { return { next() { return { value: 1, done: false }; }, return() { for (let i = 0; i < 100000; i++) {} return {}; } }; } }; for (;;) { try { for (const x of items) { throw 1; } } catch (error) {} }',
        ],
    ])('stops a script that swallows the interrupt: %s', async (_name, script) => {
        const started = performance.now();
        const abandoned = sandboxStats().abandoned;
        const error = await failure(new Host().run(script, { sandbox: { deadlineMs: 150 } }));

        expect(error).toBeInstanceOf(WorkflowRuntimeError);
        expect(error.message).toBe(
            'The workflow ran for more than 0.15 s without waiting for an agent (an endless loop?)'
        );
        expect(performance.now() - started).toBeLessThan(2000);
        // Cut off half-way through a call, the engine is dropped and never closed.
        expect(sandboxStats().abandoned).toBe(abandoned + 1);
    });

    test('cancels a script that swallows the interrupt, without waiting for the time limit', async () => {
        const host = new Host();
        const controller = new AbortController();
        const started = performance.now();

        host.capabilities.log = () => controller.abort();

        const error = await failure(
            host.run("log('go'); for (;;) { (async () => { for (let i = 0; i < 100000; i++) {} })(); }", {
                signal: controller.signal,
            })
        );

        expect(error).toBeInstanceOf(WorkflowCancelledError);
        expect(performance.now() - started).toBeLessThan(500);
    });

    test('stops a script that swallows the interrupt at the full second the spec gives it', async () => {
        const started = performance.now();
        const error = await failure(
            new Host().run('for (;;) { (async () => { for (let i = 0; i < 100000; i++) {} })(); }')
        );
        const took = performance.now() - started;

        expect(error.message).toBe(
            'The workflow ran for more than 1 s without waiting for an agent (an endless loop?)'
        );
        expect(took).toBeGreaterThan(900);
        expect(took).toBeLessThan(5000);
    });

    test('goes on with the other runs after a hard stop, and prints nothing for an engine it could not close', async () => {
        const host = new Host();
        const written: unknown[][] = [];
        const { error } = console;

        // The engine writes its last words with the `console.error` it finds when it is made.
        console.error = (...args: unknown[]) => {
            written.push(args);
        };

        try {
            const beside = host.run("await agent('beside'); return 'finished';");

            await failure(
                host.run('for (;;) { (async () => { for (let i = 0; i < 100000; i++) {} })(); }', {
                    sandbox: { deadlineMs: 100 },
                })
            );
            // A chain of promises this deep cannot be freed by QuickJS: closing the engine aborts it.
            const abandoned = sandboxStats().abandoned;

            await host.run(
                'let n = 0; const f = () => Promise.resolve().then(() => { n += 1; return n < 30000 ? f() : 1; }); return await f();'
            );

            expect(sandboxStats().abandoned).toBe(abandoned + 1);
            expect(await beside).toBe('finished');
            expect(await host.run("return await agent('after');")).toBe('answer:after');
        } finally {
            console.error = error;
        }

        expect(written).toEqual([]);
    });

    // The daemon's own stack ends, in QuickJS's count, at about 230 KiB for the worst of these and a little over 500 KiB for plain recursion: the limit
    // keeps QuickJS's error, which a script can catch and the engine can close on, ahead of it. See `SANDBOX_LIMITS`.
    test.each([
        ['plain recursion', 'let d = 0; function f() { d += 1; f(); } f();'],
        ['recursion of an async function', 'async function f() { await f(); } await f();'],
        ['recursion through map', 'function f() { [1].map(f); } f();'],
        ['recursion through toJSON', 'const o = { toJSON() { return JSON.stringify(o); } }; JSON.stringify(o);'],
        ['recursion through toString', 'const o = { toString() { return String(o); } }; String(o);'],
        ['recursion through a getter', 'const o = { get x() { return this.x; } }; o.x;'],
        ['recursion through apply', 'function f(...a) { f.apply(null, a); } f();'],
    ])(
        "ends %s with the error of QuickJS, which closes the engine, not an overflow of the daemon's stack",
        async (_name, script) => {
            const abandoned = sandboxStats().abandoned;
            const error = await failure(new Host().run(script));

            expect(error.message).toBe(
                "The workflow nests code or calls deeper than the sandbox's stack allows (endless recursion?)"
            );
            expect(sandboxStats().abandoned).toBe(abandoned);
        }
    );

    test('passes a value 256 levels deep in and out, the deepest the sandbox allows', async () => {
        let deep: JsonValue = 1;

        for (let level = 0; level < 255; level += 1) {
            deep = { a: [deep] };
        }

        // 255 levels of an object and a list make 510 levels, over the limit of 256: the value that fits is half as deep.
        let fits: JsonValue = 1;

        for (let level = 0; level < 127; level += 1) {
            fits = { a: [fits] };
        }

        expect(await new Host().run('return args;', { args: fits })).toEqual(fits);
        expect(await new Host().run('let v = 1; for (let i = 0; i < 127; i++) v = { a: [v] }; return v;')).toEqual(
            fits
        );
        await expect(new Host().run('return 1;', { args: deep })).rejects.toThrow(TypeError);
    });

    test('lets a script catch a stack overflow and go on', async () => {
        expect(await new Host().run('try { (function f() { f(); })(); } catch (error) { return error.name; }')).toBe(
            'InternalError'
        );
    });

    test('survives all of it: after every failure the engine still runs scripts, and nothing was left open', async () => {
        const host = new Host();

        for (const script of [
            'for (;;) {}',
            "return 'x'.repeat(2 ** 30);",
            'function f() { return f(); } f();',
            'return eval("1");',
            'await new Promise(() => {});',
        ]) {
            await failure(host.run(script, { sandbox: { deadlineMs: 100 } }));
        }

        expect(await host.run("return await agent('healthy');")).toBe('answer:healthy');
        expect(sandboxStats().open).toBe(0);
    });
});
