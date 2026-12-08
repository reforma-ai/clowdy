import { errorMessage } from '../errors';
import { WorkflowCancelledError, WorkflowRuntimeError } from './sandbox';

import type { WorkflowCall, WorkflowRun } from '@clowdy/protocol';
import type { Config } from '../config';
import type { CallBook } from './calls';
import type { ResolvedSelection } from './host';
import type { AgentOptions, WorkflowMeta } from './types';
import type { RunStats } from './views';

/*
 * What the service and the call runner share: the bounds a script is held to, the context of a run at work, and the small pure helpers that decide
 * what a call is refused for and how it is stored.
 */

/* ------------------------------ What it is held to ----------------------------- */

/** The lines a run keeps from its script's `log()`; the rest are counted and dropped (spec section 3.2). */
export const MAX_LOG_LINES = 500;
/** The longest prompt, and the largest result of a worker, in bytes (spec section 5.2). */
export const MAX_PROMPT_BYTES = 1024 * 1024;
export const MAX_RESULT_BYTES = 1024 * 1024;
/** The longest `label`, `title` and `phase` of a call, in characters. */
export const MAX_LABEL_CHARS = 200;
/** How many `workflow()` invocations one run may make: each one costs an engine. */
export const MAX_CHILD_WORKFLOWS = 100;
/** The wait before the second and the third attempt of a call whose worker failed in a way worth another try (spec section 5.3). */
export const RETRY_DELAYS_MS: readonly number[] = [5000, 20_000];
/** An attempt, the first one included, that a transient failure may be followed by a retry: after it the call fails. */
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
/** How often a notice that could not be delivered is tried again. */
export const NOTICE_RETRY_MS = 30_000;
/** Maximum direct delivery attempts before holding the notice for the user. */
export const NOTICE_MAX_TRIES = 5;

export const INTERRUPTED_BY_RESTART = 'interrupted by a restart, outcome unknown';

/** What a call is keyed by when it was refused before its agent could be resolved: no real agent has an empty name, so no real call has this key. */
export const UNRESOLVED: ResolvedSelection = { engine: '', mode: '' };

export type RunConfig = Pick<
    Config,
    | 'workflowMaxActiveRuns'
    | 'workflowMaxConcurrentAgents'
    | 'workflowMaxAgentCalls'
    | 'workflowRunTimeoutMs'
    | 'workflowCallTimeoutMs'
    | 'workflowMaxRecoveries'
>;

/** Waits `ms`, or rejects when `signal` aborts first. Tests pass a delay they control. */
export type Delay = (ms: number, signal: AbortSignal) => Promise<void>;

export const sleep: Delay = (ms, signal) =>
    new Promise<void>((done, fail) => {
        if (signal.aborted) {
            fail(signal.reason);

            return;
        }

        const onAbort = () => {
            clearTimeout(timer);
            fail(signal.reason);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            done();
        }, ms);

        signal.addEventListener('abort', onAbort, { once: true });
    });

/* ------------------------------- A run at work ------------------------------- */

/**
 * `running`: the script is being evaluated. `stopped`: a stop was recorded; a late answer of a worker is kept on its call but never reaches the script.
 * `ended`: the run ended by itself (the script returned, failed or ran out of time); late answers are ignored. `shutdown`: the daemon is going down, or
 * the run's rows are gone; nothing is written, so a restart finds the run as a crash would leave it.
 */
export type Mode = 'running' | 'stopped' | 'ended' | 'shutdown';

export interface RunCtx {
    /** The run as it was made: its identity, limits, folder and origin do not change. */
    run: WorkflowRun;
    meta?: WorkflowMeta;
    controller: AbortController;
    mode: Mode;
    book: CallBook;
    /** Set on a run that resumes another: where the finished calls it may replay are, and whether nothing has run live yet. */
    resume?: { runId: string; book: CallBook; replaying: boolean };
    stats: RunStats;
    phase?: string;
    logs: { stored: number; dropped: number; known: Map<string, number> };
    children: number;
    timers: Set<ReturnType<typeof setTimeout>>;
    done: Promise<void>;
}

/** The text of a failure of the script, with the line it failed on when the engine knows it. */
export function failureOf(error: unknown): string {
    if (error instanceof WorkflowRuntimeError && error.line !== undefined) {
        return `${error.message} (line ${error.line})`;
    }

    return errorMessage(error);
}

/** Why a prompt is refused before a worker is asked for, or `undefined`. A prompt this long is a different request: it is part of the replay key. */
export function promptRefusal(prompt: string): string | undefined {
    const bytes = Buffer.byteLength(prompt, 'utf8');

    return bytes > MAX_PROMPT_BYTES ? `The prompt is ${bytes} bytes, over the limit of ${MAX_PROMPT_BYTES}` : undefined;
}

/** Why a label or a phase is refused, or `undefined`. Neither is part of the replay key, so a recorded answer can still stand. */
export function labelRefusal(options: AgentOptions): string | undefined {
    for (const field of ['label', 'phase'] as const) {
        const value = options[field];

        if (value !== undefined && value.length > MAX_LABEL_CHARS) {
            return `The ${field} is ${value.length} characters, over the limit of ${MAX_LABEL_CHARS}`;
        }
    }

    return undefined;
}

/** Why a call is refused before a worker is asked for, or `undefined` (the bounds the sandbox leaves to the service). */
export function refusalOf(prompt: string, options: AgentOptions): string | undefined {
    return promptRefusal(prompt) ?? labelRefusal(options);
}

/** The options of a call as they are stored: what was asked for, and the agent it resolved to. */
export function storedOptions(
    options: AgentOptions,
    selection: ResolvedSelection | undefined
): WorkflowCall['options'] {
    return {
        ...options,
        ...(selection !== undefined && {
            selection: {
                engine: selection.engine,
                ...(selection.model !== undefined && { model: selection.model }),
                ...(selection.effort !== undefined && { effort: selection.effort }),
                mode: selection.mode,
                ...(selection.strictModel && { strictModel: true }),
                // The role's instructions and denied tools, as resolved: a rerun after a restart launches its worker with the same ones.
                ...(selection.profile && { profile: selection.profile }),
                ...(selection.delegationRole && { delegationRole: selection.delegationRole }),
            },
        }),
    };
}

/** Ends the run's part in the daemon without a word to the database: its rows are gone (the origin chat was deleted), or the daemon is going down. */
export function vanish(ctx: RunCtx): void {
    ctx.mode = 'shutdown';
    ctx.controller.abort(new WorkflowCancelledError());
}
