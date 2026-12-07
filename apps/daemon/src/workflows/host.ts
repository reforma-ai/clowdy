import type { Chat } from '@clowdy/protocol';
import type { AgentOptions, JsonSchema, JsonValue, WorkflowRunState } from './types';

/** The agent a call will run on, as the host resolved it: the part of the replay key that is not the prompt (spec section 6.2). */
export interface ResolvedSelection {
    engine: string;
    model?: string;
    effort?: string;
    strictModel?: boolean;
    profile?: import('../db/appSettings').DelegationSnapshot;
    delegationRole?: Chat['delegationRole'];
    /** The permission mode the worker runs in. Always `autopilot` today; it is in the key so a change of mode never replays an old answer. */
    mode: string;
}

/** One attempt of one call, as the host is asked to carry it out. */
export interface WorkerRequest {
    runId: string;
    originChatId: string;
    /** The folder the run was started in: where a worker without `isolation` works, and what a worktree is made from. */
    folder: string;
    index: number;
    /** From 1; a retry or a rerun after a restart is the next number. */
    attempt: number;
    /** The call's `label`, else `<workflow name> #<index>`: the worker chat's title. */
    title: string;
    prompt: string;
    selection: ResolvedSelection;
    isolation?: 'worktree';
    /** Set when the call wants a structured result: the worker must submit a value this schema accepts. */
    schema?: JsonSchema;
    /** Set on a rerun after a restart: tell the worker an earlier attempt was interrupted and may have changed files (spec section 6.3). */
    afterRestart?: boolean;
}

/** How one attempt ended. `transient` marks a failure worth another attempt (overload, rate limit, server error, network; spec section 5.3). */
export type WorkerOutcome =
    | { kind: 'succeeded'; value: JsonValue; chatId: string }
    | { kind: 'failed'; error: string; transient: boolean; chatId?: string }
    | { kind: 'cancelled'; chatId?: string };

/** What the origin is told when a run ends (spec section 4.3). */
export interface RunNotice {
    runId: string;
    name: string;
    state: Extract<WorkflowRunState, 'succeeded' | 'failed' | 'cancelled' | 'interrupted'>;
    durationMs: number;
    calls: { total: number; live: number; replayed: number; failed: number };
    /** The returned value, as JSON, cut at 16 KiB; absent unless the run succeeded. */
    result?: string;
    error?: string;
}

/**
 * What the workflow service needs from the rest of the daemon. `WorkflowService` (the run, its calls, replay and recovery) depends on this and nothing
 * else of the chat machinery; `workers.ts` implements it over chats and runs, and tests implement it with a script.
 */
export interface WorkflowHost {
    /**
     * Resolves a call's agent the way a thread does for the origin chat: `role`, then `engine`, `model` and `effort`, then the origin's own. Throws an
     * `Error` with a readable message for an agent or a model that is not installed or not known. Never falls back to another model.
     */
    select(
        originChatId: string,
        options: Pick<AgentOptions, 'role' | 'engine' | 'model' | 'effort'>
    ): ResolvedSelection;

    /**
     * Carries out one attempt and settles when it ended. `onChat` is called with the worker's chat id as soon as the chat exists, so the service can
     * store it before the attempt ends. When `signal` aborts, the host stops the worker (as the person's Stop does) and settles with `cancelled`.
     * Never rejects for a failed attempt: that is a `failed` outcome.
     */
    execute(request: WorkerRequest, onChat: (chatId: string) => void, signal: AbortSignal): Promise<WorkerOutcome>;

    /** The folder the origin chat works in (its worktree when it has one); `undefined` when the chat is gone or archived. */
    originFolder(originChatId: string): string | undefined;

    /** Tells the origin chat that a run ended. `hold` requests a paused queue if direct delivery repeatedly fails. */
    notify(originChatId: string, notice: RunNotice, hold?: boolean): 'delivered' | 'abandoned' | 'retry';
}
