import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { PROVIDERS } from './builtin';
import { GenerateFailure, runRecipe } from './recipe';

import type { GenerateTarget, Recipe } from './recipe';
import type { Provider } from './types';

// What the provider modules import from `recipe.ts` (not from here: see the note there) is also what the rest of the daemon takes from this file.
export { GenerateFailure, runRecipe } from './recipe';

export type { CleanupContext, GenerateTarget, PrepareContext, Prepared, Recipe } from './recipe';

/** What a run is for: the provider has a way of running its agent for each (`Provider.commitMessage`, `Provider.chatTitle`), and the instructions file of each is its own. */
export type TextKind = 'commitMessage' | 'chatTitle';

const INSTRUCTIONS_FILES: Record<TextKind, string> = {
    commitMessage: 'commit-message-instructions.md',
    chatTitle: 'chat-title-instructions.md',
};

/** A model call has this long to answer: the runs this serves take about 4 s. */
const RUN_TIMEOUT_MS = 30_000;

export interface TextGenerationOptions {
    /** An agent's program and environment, or nothing for one that is off or not installed: `AgentRegistry.probeTarget`. */
    target(agentId: string): Promise<GenerateTarget | undefined>;
    /** Where the instructions file of an agent that takes one is written once. */
    dataDir: string;
    /** How long a run may take: 30 s. */
    timeoutMs?: number;
    providers?: readonly Provider[];
}

/**
 * Runs an agent once for a piece of text, with no tools, no session and none of the person's configuration (`Recipe`): a separate process in an empty folder of its own, the prompt on its
 * standard input, a limit of 30 s, ended when the daemon stops. Nothing here runs unless it is asked to, and the person's agent settings are never written. This is not an agent
 * session (`src/engine`): it has no chat, no run and no permission to ask.
 */
export class TextGeneration {
    readonly #options: TextGenerationOptions;
    readonly #stopper = new AbortController();
    /** The instructions files that are written, by agent and kind. */
    readonly #files = new Map<string, Promise<string>>();

    constructor(options: TextGenerationOptions) {
        this.#options = options;
    }

    /** Ends the runs that are going on, and refuses new ones. */
    stop(): void {
        this.#stopper.abort();
    }

    /** Reads the agent's answer. A caller can check its permission again immediately before the prompt is sent. `kind` is what the run is for (a commit message unless said). */
    async run(
        agentId: string,
        prompt: string,
        {
            signal,
            beforeStart,
            kind = 'commitMessage',
        }: { signal?: AbortSignal; beforeStart?: () => void; kind?: TextKind } = {}
    ): Promise<string> {
        const stop = signal ? AbortSignal.any([signal, this.#stopper.signal]) : this.#stopper.signal;
        stop.throwIfAborted();
        const capability = (this.#options.providers ?? PROVIDERS).find(provider => provider.spec.id === agentId)?.[
            kind
        ];
        if (capability?.kind === 'custom') {
            const target = await this.#options.target(agentId);
            stop.throwIfAborted();
            if (!target) throw new GenerateFailure('failed');
            const answer = await capability.run(
                target,
                prompt,
                stop,
                this.#options.timeoutMs ?? RUN_TIMEOUT_MS,
                beforeStart
            );
            stop.throwIfAborted();
            return answer;
        }
        const recipe = capability?.kind === 'process' ? capability.recipe : undefined;
        const target = recipe ? await this.#options.target(agentId) : undefined;

        if (!recipe || !target) throw new GenerateFailure('failed');

        const instructions = recipe.asFile
            ? await this.#instructionsOf(agentId, kind, recipe).catch(() => undefined)
            : recipe.instructions;

        if (instructions === undefined) throw new GenerateFailure('failed');

        return runRecipe(recipe, instructions, target, prompt, {
            signal: stop,
            timeoutMs: this.#options.timeoutMs ?? RUN_TIMEOUT_MS,
            beforeStart,
        });
    }

    /** The file the agent's instructions are in for a kind of run, written when it is first asked for (and again if it is not what it should be). */
    #instructionsOf(agentId: string, kind: TextKind, recipe: Recipe): Promise<string> {
        const key = `${agentId}:${kind}`;
        let file = this.#files.get(key);

        if (!file) {
            const path = join(this.#options.dataDir, `${agentId}-${INSTRUCTIONS_FILES[kind]}`);

            file = (async () => {
                const kept = await readFile(path, 'utf8').catch(() => undefined);

                if (kept !== `${recipe.instructions}\n`) await writeFile(path, `${recipe.instructions}\n`);

                return path;
            })();
            // A write that failed is tried again by the next run.
            file.catch(() => this.#files.delete(key));
            this.#files.set(key, file);
        }

        return file;
    }
}
