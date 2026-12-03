import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runProgram } from '../process/run';

import type { RunResult } from '../process/run';

/*
 * The parts of a text run that every provider module needs as values or as types: what a run is (`Recipe`), why one failed (`GenerateFailure`), and how it is done (`runRecipe`). This
 * file imports nothing of the providers and nothing that does, because `builtin.ts` imports the provider modules and `generate.ts` imports `builtin.ts`: a provider module that took
 * these from `generate.ts` would be a cycle, and loaded first (`import './providers/pi'`) would fail with `Cannot access 'pi' before initialization`.
 * `generate.ts` re-exports all of it, so the rest of the daemon imports from there as before. `test/provider-modules.test.ts` loads every module in a fresh process.
 */

/**
 * Why a run that was asked for gave no text: it failed (the program, the login, the model, an answer that is not one) or did not end in time. `hint` is a plain sentence for the person
 * when the run knew why before it started anything (`Recipe.prepare`: no model, no key, a program too old): it is shown beside the failure and holds nothing of the person's data.
 */
export class GenerateFailure extends Error {
    constructor(
        readonly reason: 'failed' | 'timed_out',
        readonly hint?: string
    ) {
        super(reason === 'timed_out' ? 'The run did not end in time' : 'The run failed');
        this.name = 'GenerateFailure';
    }
}

/** The program of an agent as the daemon found it, and the environment a run of it gets (`AgentRegistry.probeTarget`: the person's own, minus the daemon's secrets and the agent's provider keys). */
export interface GenerateTarget {
    program: string;
    env: Record<string, string>;
}

/** The most a run may print that is kept: its events are a few lines. */
const MAX_PRINTED_CHARS = 1024 * 1024;

/** What a run is given to make what it needs for itself (`Recipe.prepare`). */
export interface PrepareContext {
    target: GenerateTarget;
    /** What the run is told, as `args` gets it: an agent that takes it in its configuration, not in its arguments, puts it there. */
    instructions: string;
    /** A folder made for this run and removed when it ends, apart from the working folder (`dir/work`, empty): files the program is pointed at (a configuration, a database) go here. */
    dir: string;
    signal: AbortSignal;
    /** How long the whole run may take, what `prepare` itself may use included. */
    timeoutMs: number;
}

/** What `Recipe.prepare` adds to the run: arguments after the recipe's own, and variables over its environment. */
export interface Prepared {
    args?: string[];
    env?: Record<string, string>;
}

/** What an agent's run for plain text is: the arguments its program takes, how its answer is read, and what it is told as instructions. */
export interface Recipe {
    /** The one line that replaces the agent's own instructions. */
    instructions: string;
    /** `instructions` is given to the program as a file, written once into the data folder (Codex takes a path), and not inline. */
    asFile?: true;
    /** The arguments after the program. The prompt is on standard input. `instructions` is the text, or for a recipe `asFile` the absolute path of the file it is in. */
    args(instructions: string): string[];
    /** Variables the run has besides the agent's own environment. */
    env?: Record<string, string>;
    /** Variables of the agent's own environment the run does not get: the ones that would change what a run with no configuration does. */
    scrub?: RegExp;
    /**
     * What this agent needs made for each run: the model the person has set it up with, a key, a folder of configuration and data of its own so nothing of theirs is read or written. It runs
     * in the person's own environment before the program of the run starts, may ask the program questions that change nothing, and refuses with a `GenerateFailure` that has a `hint`
     * when the agent cannot do it (nothing is started then). Never copies a file of the person's: what it takes from them goes into `dir`, only what the run needs, and goes with it.
     */
    prepare?(context: PrepareContext): Promise<Prepared>;
    /** The text the run answered with, or `undefined` for a run that did not answer (a failure, or no message in what it printed). */
    answer(run: RunResult): string | undefined;
}

/**
 * One run of a recipe with the instructions it is to have: a folder of its own (and in it an empty working folder, so the agent reads no project's documents and nothing of the person's
 * folders is in reach), what `Recipe.prepare` adds, the prompt on standard input, and the limit of time. The folder goes when the run ends, however it ends. A caller that is not a
 * `TextGeneration` run (the pull request writers) uses it as it is.
 */
export async function runRecipe(
    recipe: Recipe,
    instructions: string,
    target: GenerateTarget,
    prompt: string,
    { signal, timeoutMs, beforeStart }: { signal: AbortSignal; timeoutMs: number; beforeStart?: () => void }
): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'clowdy-generate-'));
    const cwd = join(dir, 'work');
    const began = Date.now();

    try {
        await mkdir(cwd);
        signal.throwIfAborted();

        const prepared = await recipe.prepare?.({ target, instructions, dir, signal, timeoutMs });

        signal.throwIfAborted();
        beforeStart?.();

        const run = await runProgram(target.program, [...recipe.args(instructions), ...(prepared?.args ?? [])], {
            env: {
                ...Object.fromEntries(Object.entries(target.env).filter(([name]) => !recipe.scrub?.test(name))),
                ...recipe.env,
                ...prepared?.env,
            },
            cwd,
            timeoutMs: Math.max(1000, timeoutMs - (Date.now() - began)),
            maxChars: MAX_PRINTED_CHARS,
            input: prompt,
            signal,
        });

        signal.throwIfAborted();
        if (run.timedOut) throw new GenerateFailure('timed_out');

        const answer = recipe.answer(run);

        if (answer === undefined || answer.trim() === '') throw new GenerateFailure('failed');

        return answer;
    } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
}
