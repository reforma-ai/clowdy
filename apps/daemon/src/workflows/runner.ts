import { getWorkflowCall, getWorkflowRun } from '../db/workflowRuns';
import { saveWorkflowCall } from '../domain/workflowRuns';
import { errorMessage } from '../errors';
import {
    INTERRUPTED_BY_RESTART,
    labelRefusal,
    MAX_ATTEMPTS,
    MAX_LABEL_CHARS,
    MAX_RESULT_BYTES,
    promptRefusal,
    RETRY_DELAYS_MS,
    storedOptions,
    UNRESOLVED,
    vanish,
} from './context';
import { callKey } from './key';
import { type AgentCall, WorkflowCancelledError } from './sandbox';
import { clip } from './views';

import type { WorkflowCall } from '@clowdy/protocol';
import type { Store } from '../store';
import type { Delay, RunCtx } from './context';
import type { ResolvedSelection, WorkerOutcome, WorkerRequest, WorkflowHost } from './host';
import type { AgentOptions, JsonValue } from './types';

/**
 * Carries out the calls of a run (spec sections 5.3 and 6): turns each `agent()` call of the script into a row, decides whether a record answers it, and
 * otherwise has the host run a worker for it, one attempt at a time, retrying transient failures. It writes the call rows, one transaction for each change,
 * and never awaits inside one. Everything about the run as a whole (its state, its end, its place) stays with `WorkflowService`.
 */
export class CallRunner {
    private readonly store: Store;
    private readonly host: WorkflowHost;
    private readonly delay: Delay;
    private readonly now: () => number;

    constructor(options: { store: Store; host: WorkflowHost; delay: Delay; now: () => number }) {
        this.store = options.store;
        this.host = options.host;
        this.delay = options.delay;
        this.now = options.now;
    }

    assertRunning(ctx: RunCtx): void {
        if (ctx.mode !== 'running') {
            throw new WorkflowCancelledError();
        }
    }

    /**
     * One `agent()` call. It is entered in the order the script invoked its calls, and everything up to the decision to replay or run is synchronous, so a
     * resume decides in that order. A call is its key and its occurrence (spec section 6.2), found in the rows this run holds already.
     */
    async agent(ctx: RunCtx, call: AgentCall, signal: AbortSignal): Promise<JsonValue> {
        this.assertRunning(ctx);

        const { prompt, options } = call;
        // A label or a phase is not part of the key, so it is checked only once a recorded answer cannot stand in. A prompt that is too long is a
        // different request, and resolving an agent for it would not find the old one.
        const promptProblem = promptRefusal(prompt);
        let refusal = promptProblem;
        let selection: ResolvedSelection | undefined;

        if (promptProblem === undefined) {
            try {
                const matches = (previous: WorkflowCall, sameRun: boolean) => {
                    const selected = previous.options.selection;
                    // A role can be removed while a run is suspended. Matching calls of that same run keep their selection.
                    return (
                        (selected?.strictModel === true ||
                            (sameRun &&
                                selected !== undefined &&
                                (selected.profile !== undefined || previous.options.role !== undefined))) &&
                        previous.options.role === options.role &&
                        previous.options.effort === options.effort &&
                        previous.options.engine === options.engine &&
                        previous.options.model === options.model &&
                        previous.key ===
                            callKey({
                                prompt,
                                selection: selected,
                                ...(options.isolation !== undefined && { isolation: options.isolation }),
                                schema: options.schema ?? null,
                            })
                    );
                };
                const recorded =
                    ctx.book.nextMatching(previous => matches(previous, true)) ??
                    (ctx.resume?.replaying
                        ? ctx.resume.book.nextMatching(
                              previous => answered(previous) && matches(previous, false),
                              ctx.book
                          )
                        : undefined);
                selection =
                    recorded?.options.selection ??
                    this.host.select(ctx.run.originChatId, {
                        ...(options.role !== undefined && { role: options.role }),
                        ...(options.engine !== undefined && { engine: options.engine }),
                        ...(options.model !== undefined && { model: options.model }),
                        ...(options.effort !== undefined && { effort: options.effort }),
                    });
            } catch (error) {
                refusal = errorMessage(error);
            }
        }

        const key = callKey({
            prompt,
            selection: selection ?? UNRESOLVED,
            ...(options.isolation !== undefined && { isolation: options.isolation }),
            schema: options.schema ?? null,
        });
        const { occurrence, stored } = ctx.book.claim(key);
        const index = stored?.index ?? ctx.book.takeIndex();

        if (answered(stored)) {
            // A record of this identity in this run: its answer is the call's, wherever in the order of invocation it falls (spec section 6.3).
            ctx.stats.replayed += 1;

            if (ctx.resume && stored.replayedFrom === undefined) {
                ctx.resume.replaying = false;
            }

            return stored.result as JsonValue;
        }

        if (ctx.resume?.replaying) {
            // The same occurrence in the old run. A counter of its own would start over after a restart and hand out the first record again.
            const old = ctx.resume.book.at(key, occurrence);

            if (stored === undefined && answered(old)) {
                const at = this.now();
                const row: WorkflowCall = {
                    ...this.rowOf(call, key, index, selection, undefined),
                    state: 'succeeded',
                    attempts: 0,
                    chats: [],
                    result: old.result as JsonValue,
                    replayedFrom: { runId: ctx.resume.runId, index: old.index },
                    startedAt: at,
                    finishedAt: at,
                };

                // The label and the phase are not part of the key. One that is over the limit is not stored; the record's own is.
                if (options.label !== undefined && options.label.length > MAX_LABEL_CHARS) {
                    if (old.label === undefined) {
                        delete row.label;
                    } else {
                        row.label = old.label;
                    }
                }

                if (options.phase !== undefined && options.phase.length > MAX_LABEL_CHARS) {
                    if (old.phase === undefined) {
                        delete row.phase;
                    } else {
                        row.phase = old.phase;
                    }
                }

                this.saveCall(ctx, row);
                ctx.stats.replayed += 1;

                return old.result as JsonValue;
            }

            // The first call that is new, changed or did not finish turns replay off for every call invoked after it.
            ctx.resume.replaying = false;
        }

        refusal ??= labelRefusal(options);

        if (refusal !== undefined) {
            this.saveCall(ctx, {
                ...this.rowOf(call, key, index, selection, stored),
                prompt: clip(prompt, 1000),
                state: 'failed',
                attempts: 0,
                chats: [],
                error: refusal,
                finishedAt: this.now(),
            });

            throw new Error(refusal);
        }

        const afterRestart = stored?.state === 'interrupted' || stored?.state === 'running';

        if (afterRestart && options.onRestart === 'fail') {
            this.saveCall(ctx, {
                ...this.rowOf(call, key, index, selection, stored),
                state: 'failed',
                error: INTERRUPTED_BY_RESTART,
                finishedAt: this.now(),
            });

            throw new Error(INTERRUPTED_BY_RESTART);
        }

        const row = this.saveCall(ctx, this.rowOf(call, key, index, selection, stored));

        return this.runLive(ctx, row, selection as ResolvedSelection, options, signal, afterRestart);
    }

    /** The row of a call that is about to be carried out: what is stored of it, or a new one. A failed call that runs again is a new request at its number. */
    private rowOf(
        call: AgentCall,
        key: string,
        index: number,
        selection: ResolvedSelection | undefined,
        stored: WorkflowCall | undefined
    ): WorkflowCall {
        const keep = stored !== undefined && stored.state !== 'failed' && stored.state !== 'cancelled';
        const { prompt, options } = call;

        return {
            index,
            key,
            ...(options.label !== undefined && { label: options.label }),
            ...(options.phase !== undefined && { phase: options.phase }),
            prompt,
            options: storedOptions(options, selection),
            state: keep ? stored.state : 'queued',
            attempts: keep ? stored.attempts : 0,
            chats: keep ? stored.chats : [],
            ...(keep && stored.startedAt !== undefined && { startedAt: stored.startedAt }),
            createdAt: stored?.createdAt ?? this.now(),
        };
    }

    /** Carries the call out: one worker per attempt, a transient failure retried after 5 s and 20 s, the outcome settled on the row in one transaction. */
    private async runLive(
        ctx: RunCtx,
        first: WorkflowCall,
        selection: ResolvedSelection,
        options: AgentOptions,
        signal: AbortSignal,
        afterRestart: boolean
    ): Promise<JsonValue> {
        const { run } = ctx;
        let row = first;

        ctx.stats.live += 1;

        for (;;) {
            this.assertLive(ctx, signal);

            const attempt = row.attempts + 1;

            row = this.patchCall(ctx, row.index, {
                state: 'running',
                attempts: attempt,
                startedAt: row.startedAt ?? this.now(),
                error: undefined,
                finishedAt: undefined,
            });

            const request: WorkerRequest = {
                runId: run.id,
                originChatId: run.originChatId,
                folder: run.folder,
                index: row.index,
                attempt,
                title: options.label ?? `${run.name} #${row.index}`,
                prompt: row.prompt,
                selection,
                ...(options.isolation !== undefined && { isolation: options.isolation }),
                ...(options.schema !== undefined && { schema: options.schema }),
                ...(afterRestart && { afterRestart: true }),
            };
            const { outcome, timedOut } = await this.attempt(ctx, request, signal);

            if (signal.aborted || ctx.mode !== 'running') {
                // The run was stopped, or ended while this worker was going: its late answer is kept when a stop was recorded, and never reaches the script.
                if (
                    ctx.mode === 'stopped' &&
                    outcome.kind === 'succeeded' &&
                    this.sizeProblem(outcome.value) === undefined
                ) {
                    this.patchCall(ctx, row.index, this.succeeded(row, outcome));
                }

                throw new WorkflowCancelledError();
            }

            if (outcome.kind === 'succeeded' && !timedOut) {
                const problem = this.sizeProblem(outcome.value);

                if (problem === undefined) {
                    this.patchCall(ctx, row.index, this.succeeded(row, outcome));

                    return outcome.value;
                }

                row = this.patchCall(ctx, row.index, this.failed(row, problem, outcome.chatId));

                throw new Error(problem);
            }

            // A result that arrives after the attempt's time is up is the late outcome of a timed-out attempt: it does not count, and it is not retried.
            const error = timedOut
                ? `The worker did not finish within ${run.limits.callTimeoutMs} ms`
                : outcome.kind === 'failed'
                  ? outcome.error
                  : 'The worker was cancelled';
            const transient = !timedOut && outcome.kind === 'failed' && outcome.transient && attempt < MAX_ATTEMPTS;

            if (!transient) {
                this.patchCall(ctx, row.index, this.failed(row, error, outcome.chatId));

                throw new Error(error);
            }

            // Between attempts the call waits, `queued`, with the error of the attempt that failed.
            row = this.patchCall(ctx, row.index, {
                ...this.failed(row, error, outcome.chatId),
                state: 'queued',
                finishedAt: undefined,
            });

            try {
                await this.delay(RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length) - 1], signal);
            } catch {
                throw new WorkflowCancelledError();
            }
        }
    }

    private assertLive(ctx: RunCtx, signal: AbortSignal): void {
        if (signal.aborted || ctx.mode !== 'running') {
            throw new WorkflowCancelledError();
        }
    }

    /** One worker attempt, under the call's time limit and the call's own signal. */
    private async attempt(
        ctx: RunCtx,
        request: WorkerRequest,
        signal: AbortSignal
    ): Promise<{ outcome: WorkerOutcome; timedOut: boolean }> {
        const controller = new AbortController();
        const onAbort = () => controller.abort(signal.reason);
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            controller.abort(new Error('The worker took too long'));
        }, ctx.run.limits.callTimeoutMs);

        signal.addEventListener('abort', onAbort, { once: true });

        try {
            const outcome = await this.host.execute(
                request,
                chatId => {
                    try {
                        this.patchCall(ctx, request.index, current =>
                            current.chats.includes(chatId) ? {} : { chats: [...current.chats, chatId] }
                        );
                    } catch {
                        // The run is going down or its rows are gone: there is nothing to record the worker on, and the host's own work goes on.
                    }
                },
                controller.signal
            );

            return { outcome, timedOut };
        } catch (error) {
            // The host settles a failed attempt as an outcome; one that throws instead is a failure it did not classify.
            return { outcome: { kind: 'failed', error: errorMessage(error), transient: false }, timedOut };
        } finally {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
        }
    }

    private sizeProblem(value: JsonValue): string | undefined {
        const bytes = Buffer.byteLength(JSON.stringify(value) ?? 'null', 'utf8');

        return bytes > MAX_RESULT_BYTES
            ? `The worker's result is ${bytes} bytes, over the limit of ${MAX_RESULT_BYTES}`
            : undefined;
    }

    private succeeded(
        row: WorkflowCall,
        outcome: Extract<WorkerOutcome, { kind: 'succeeded' }>
    ): Partial<WorkflowCall> {
        return {
            state: 'succeeded',
            result: outcome.value,
            error: undefined,
            finishedAt: this.now(),
            chats: row.chats.includes(outcome.chatId) ? row.chats : [...row.chats, outcome.chatId],
        };
    }

    private failed(row: WorkflowCall, error: string, chatId?: string): Partial<WorkflowCall> {
        return {
            state: 'failed',
            error,
            finishedAt: this.now(),
            chats: chatId === undefined || row.chats.includes(chatId) ? row.chats : [...row.chats, chatId],
        };
    }

    /* ----------------------------------- Writing ----------------------------------- */

    /** Writes a whole call row (in one transaction with its event). Nothing is written once the daemon is going down. */
    private saveCall(ctx: RunCtx, call: WorkflowCall): WorkflowCall {
        if (ctx.mode === 'shutdown') {
            throw new WorkflowCancelledError();
        }

        try {
            return this.store.tx(() => saveWorkflowCall(this.store, ctx.run.id, call));
        } catch (error) {
            return this.writeFailed(ctx, error);
        }
    }

    /** Changes what is stored of a call, as it is stored now (a stop may have changed its state since the caller last read it). */
    private patchCall(
        ctx: RunCtx,
        index: number,
        patch: Partial<WorkflowCall> | ((current: WorkflowCall) => Partial<WorkflowCall>)
    ): WorkflowCall {
        if (ctx.mode === 'shutdown') {
            throw new WorkflowCancelledError();
        }

        try {
            return this.store.tx(() => {
                const current = getWorkflowCall(this.store.db, ctx.run.id, index) as WorkflowCall;
                const changes = typeof patch === 'function' ? patch(current) : patch;

                return Object.keys(changes).length === 0
                    ? current
                    : saveWorkflowCall(this.store, ctx.run.id, { ...current, ...changes });
            });
        } catch (error) {
            return this.writeFailed(ctx, error);
        }
    }

    /** A write failed: when the run's rows are gone (its origin chat was deleted) the run is over without a word, else the error stands. */
    private writeFailed(ctx: RunCtx, error: unknown): never {
        if (getWorkflowRun(this.store.db, ctx.run.id)) {
            throw error;
        }

        vanish(ctx);

        throw new WorkflowCancelledError();
    }
}

/** A succeeded call whose result is stored, `null` and `''` included. One without a result is not an answer (spec section 6.4). */
function answered(call: WorkflowCall | undefined): call is WorkflowCall & { state: 'succeeded' } {
    return call !== undefined && call.state === 'succeeded' && 'result' in call;
}
