import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

import { type ActorContext, getChatOwner, sameChatOwner } from '../actor';
import { readClowdyWorkflowsEnabled } from '../db/appSettings';
import { activeAutomationRunForChat, recordAutomationWorkflow } from '../db/automationRuns';
import { getChat } from '../db/chats';
import {
    appendWorkflowLog,
    countWorkflowLogs,
    getWorkflowRun,
    getWorkflowSource,
    listUnfinishedWorkflowCalls,
    listWorkflowCalls,
    listWorkflowLogs,
    listWorkflowRuns,
} from '../db/workflowRuns';
import { readWorkflowConcurrency } from '../db/workflowSettings';
import { requireWorkflowRun, saveWorkflowCall, saveWorkflowRun } from '../domain/workflowRuns';
import { conflict, errorMessage, invalid, notFound } from '../errors';
import { newId } from '../ids';
import { CallBook } from './calls';
import {
    type Delay,
    failureOf,
    MAX_CHILD_WORKFLOWS,
    MAX_LABEL_CHARS,
    MAX_LOG_LINES,
    NOTICE_MAX_TRIES,
    NOTICE_RETRY_MS,
    type RunConfig,
    type RunCtx,
    sleep,
    vanish,
} from './context';
import { assertJsonValue } from './key';
import { CallRunner } from './runner';
import {
    checkWorkflowBody,
    executeWorkflow,
    WorkflowCancelledError,
    type WorkflowCapabilities,
    type WorkflowContext,
    type WorkflowReference,
} from './sandbox';
import { literalSelections } from './scan';
import { validateValue } from './schema';
import { parseWorkflow, resolveSource, WorkflowSourceError } from './source';
import {
    type CallDetail,
    type CallsPage,
    callDetail,
    callsPage,
    clip,
    isFinalRun,
    noticeOf,
    type RunStats,
    type RunsPage,
    runsPage,
    statusOf,
    type WorkflowStatus,
} from './views';

import type { WorkflowNotice, WorkflowPhase, WorkflowRun, WorkflowRunState } from '@clowdy/protocol';
import type { Store } from '../store';
import type { WorkflowHost } from './host';
import type { JsonValue, WorkflowMeta } from './types';

export { MAX_LOG_LINES } from './context';

export type { Delay } from './context';

export interface WorkflowServiceOptions {
    store: Store;
    host: WorkflowHost;
    config: RunConfig;
    assertStartAdmission?: () => void;
    /** The wait between the attempts of a call and between the tries of a notice; the real one by default. */
    delay?: Delay;
    now?: () => number;
    /** Told of what the service could not do on its own and cannot throw to anyone (a row it could not write after a run ended); the daemon's log by default. */
    onError?: (message: string, error: unknown) => void;
}

/** Where a script comes from: exactly one of the three, or none on a resume (the script of the run that is resumed). */
export interface ScriptInput {
    script?: string;
    scriptPath?: string;
    name?: string;
}

export interface StartInput extends ScriptInput {
    /** The chat whose agent starts the run: it is told when the run ends, and the run is removed with it. */
    originChatId: string;
    args?: JsonValue;
    /** A final run of the same project and folder whose finished calls this run replays (spec section 6.4). */
    resume?: string;
}

export interface ValidateInput extends ScriptInput {
    originChatId: string;
    /** When given, checked against the script's `inputSchema`. */
    args?: JsonValue;
}

export interface ValidationResult {
    ok: boolean;
    name?: string;
    description?: string;
    phases: WorkflowPhase[];
    errors: { line?: number; message: string }[];
}

export interface StopResult {
    runId: string;
    state: WorkflowRunState;
    /** False when the run was over already and nothing was done. */
    changed: boolean;
    message: string;
}

export interface RecoveryReport {
    /** Runs that were working and go on. */
    continued: number;
    /** Runs that were waiting for a free place and still wait. */
    queued: number;
    /** Runs that a restart cut off too often: they ended `interrupted`. */
    interrupted: number;
    /** Runs that ended and whose origin was not told yet: told again. */
    notices: number;
}

type Problem = { line?: number; message: string };

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

const NOTICE_STATES: readonly WorkflowNotice[] = ['pending'];
const FINAL_STATES: readonly WorkflowRunState[] = ['succeeded', 'failed', 'cancelled', 'interrupted'];

const sameFolder = (a: string, b: string) => resolve(a) === resolve(b);

/**
 * Runs workflows (spec sections 4 to 7): starts a run from a script, evaluates it in the sandbox, turns each `agent()` call into a recorded call that the
 * `WorkflowHost` carries out, replays recorded successes, retries transient failures, bounds concurrency, cancels, continues after a restart, resumes a
 * finished run and tells the origin when the run ends. It knows nothing of chats beyond the id of the origin: everything outside goes through the host.
 *
 * Every change of a run or a call is one `Store.tx` that writes the row and publishes the event, and nothing is awaited inside one.
 */
export class WorkflowService {
    private readonly store: Store;
    private readonly host: WorkflowHost;
    private readonly config: RunConfig;
    private readonly assertStartAdmission: () => void;
    private readonly delay: Delay;
    private readonly now: () => number;
    private readonly report: (message: string, error: unknown) => void;
    private readonly runner: CallRunner;
    /** The runs being evaluated in this process: each holds one of the `workflowMaxActiveRuns` places. */
    private readonly active = new Map<string, RunCtx>();
    /** The runs that wait for a place, first in first out. */
    private readonly waiting: string[] = [];
    private readonly stats = new Map<string, RunStats>();
    private readonly lifetime = new AbortController();
    private recovered = false;

    constructor(options: WorkflowServiceOptions) {
        this.store = options.store;
        this.host = options.host;
        this.config = options.config;
        this.assertStartAdmission = options.assertStartAdmission ?? (() => undefined);
        this.delay = options.delay ?? sleep;
        this.now = options.now ?? Date.now;
        this.runner = new CallRunner({ store: this.store, host: this.host, delay: this.delay, now: this.now });
        this.report = options.onError ?? ((message, error) => console.error(`[clowdy] ${message}:`, error));
    }

    private get closing(): boolean {
        return this.lifetime.signal.aborted;
    }

    /* ------------------------------------ Start ------------------------------------ */

    private assertStartEnabled(): void {
        if (!readClowdyWorkflowsEnabled(this.store.db)) {
            throw conflict('Clowdy workflows are disabled');
        }
    }

    /**
     * Checks the script and starts a run, which is evaluated after this returns. The run is `running` when a place is free, else `queued` until one is.
     * Refuses a script that does not parse, whose `args` do not fit its `inputSchema`, or whose chat has no folder; with `resume`, a run that is not over,
     * is another project's, or ran in another folder.
     */
    async start(input: StartInput): Promise<{ runId: string; state: WorkflowRunState }> {
        this.assertOpen();
        this.assertStartEnabled();

        const origin = getChat(this.store.db, input.originChatId);

        if (!origin) {
            throw notFound('Chat', input.originChatId);
        }

        const folder = this.originFolderOf(input.originChatId);
        const old =
            input.resume === undefined
                ? undefined
                : this.resumable(input.resume, origin.projectId, folder, input.originChatId);
        const source = await this.sourceOf(input, folder, old);
        const args = (input.args ?? old?.args ?? null) as JsonValue;

        try {
            assertJsonValue(args, 'args');
        } catch (error) {
            throw invalid(errorMessage(error));
        }

        const inspected = await this.inspect(source, args);

        if (!inspected.meta || inspected.errors.length > 0) {
            throw invalid(this.describe(inspected.errors));
        }

        const { meta } = inspected;
        // A shutdown that came while the script was read must not leave a run behind that nothing will end.
        this.assertOpen();

        this.assertStartEnabled();
        this.assertStartAdmission();
        const at = this.now();
        // Read after the awaits above, in the same turn as the insert, so two starts never take one place.
        const place = this.hasPlace();
        const run: WorkflowRun = {
            id: newId('wfr'),
            projectId: origin.projectId,
            originChatId: origin.id,
            name: meta.name,
            description: meta.description,
            phases: meta.phases,
            sourceHash: sha256(source),
            ...(args !== null && { args }),
            state: place ? 'running' : 'queued',
            limits: {
                maxConcurrentAgents: readWorkflowConcurrency(this.store.db, this.config.workflowMaxConcurrentAgents),
                maxAgentCalls: this.config.workflowMaxAgentCalls,
                runTimeoutMs: this.config.workflowRunTimeoutMs,
                callTimeoutMs: this.config.workflowCallTimeoutMs,
                maxRecoveries: this.config.workflowMaxRecoveries,
            },
            folder,
            ...(old !== undefined && { resumedFrom: old.id }),
            recoveries: 0,
            notice: 'pending',
            createdAt: at,
            ...(place && { startedAt: at }),
        };

        this.store.tx(() => {
            saveWorkflowRun(this.store, run, source);
            const autoRunId = activeAutomationRunForChat(this.store.db, origin);
            if (autoRunId) recordAutomationWorkflow(this.store.db, autoRunId, run.id);
        });

        if (place) {
            this.begin(run.id);
        } else {
            this.enqueue(run.id);
        }

        return { runId: run.id, state: run.state };
    }

    /**
     * Reads and checks a script without starting anything: its shape and `meta`, the syntax of its body, `args` against its `inputSchema` when given, and the
     * agents it names with literals, against the installed ones. A script that is wrong is an answer (`ok: false` with the errors), not an exception.
     */
    async validate(input: ValidateInput): Promise<ValidationResult> {
        const folder = this.originFolderOf(input.originChatId);
        let source: string;

        try {
            source = await this.sourceOf(input, folder);
        } catch (error) {
            return { ok: false, phases: [], errors: [{ message: errorMessage(error) }] };
        }

        const inspected = await this.inspect(source, input.args);

        if (inspected.meta && inspected.body !== undefined) {
            const seen = new Set<string>();

            for (const { line, ...selection } of literalSelections(inspected.body)) {
                const wanted = JSON.stringify(selection);

                if (seen.has(wanted)) {
                    continue;
                }

                seen.add(wanted);

                try {
                    this.host.select(input.originChatId, selection);
                } catch (error) {
                    inspected.errors.push({ line, message: errorMessage(error) });
                }
            }
        }

        return {
            ok: inspected.errors.length === 0,
            ...(inspected.meta && { name: inspected.meta.name, description: inspected.meta.description }),
            phases: inspected.meta?.phases ?? [],
            errors: inspected.errors,
        };
    }

    private assertOpen(): void {
        if (this.closing) {
            throw new Error('The workflow service is shutting down');
        }
    }

    private originFolderOf(originChatId: string): string {
        const folder = this.host.originFolder(originChatId);

        if (folder === undefined) {
            throw invalid('The chat that starts the workflow is gone or archived, so there is no folder to run it in');
        }

        return folder;
    }

    private describe(problems: readonly Problem[]): string {
        return problems
            .map(({ line, message }) => (line === undefined ? message : `${message} (line ${line})`))
            .join('\n');
    }

    /** The source text: the script as given, or the one of the run being resumed when none is. */
    private async sourceOf(input: ScriptInput, folder: string, old?: WorkflowRun): Promise<string> {
        const given = [input.script, input.scriptPath, input.name].filter(value => value !== undefined);

        if (given.length === 0 && old) {
            const source = getWorkflowSource(this.store.db, old.id);

            if (source === undefined) {
                throw notFound('Script of workflow run', old.id);
            }

            return source;
        }

        try {
            return (await resolveSource(input, folder)).source;
        } catch (error) {
            throw invalid(errorMessage(error));
        }
    }

    /** Parses a script and reports everything wrong with it: the shape, the syntax of the body and `args` against the `inputSchema`. */
    private async inspect(
        source: string,
        args: JsonValue | undefined
    ): Promise<{ meta?: WorkflowMeta; body?: string; errors: Problem[] }> {
        let parsed: ReturnType<typeof parseWorkflow>;

        try {
            parsed = parseWorkflow(source);
        } catch (error) {
            return {
                errors: [
                    { message: errorMessage(error), ...(error instanceof WorkflowSourceError && { line: error.line }) },
                ],
            };
        }

        const errors: Problem[] = (await checkWorkflowBody(parsed.body)).map(({ line, message }) => ({
            line,
            message,
        }));

        if (args !== undefined && parsed.meta.inputSchema !== undefined) {
            for (const message of validateValue(parsed.meta.inputSchema, args)) {
                errors.push({ message: `The arguments do not fit the inputSchema: ${message}` });
            }
        }

        return { ...parsed, errors };
    }

    private resumable(runId: string, projectId: string, folder: string, originChatId?: string): WorkflowRun {
        const old = getWorkflowRun(this.store.db, runId);

        if (!old) {
            throw notFound('Workflow run', runId);
        }

        if (
            originChatId !== undefined &&
            !sameChatOwner(getChatOwner(this.store.db, old.originChatId), getChatOwner(this.store.db, originChatId))
        ) {
            throw notFound('Workflow run', runId);
        }

        if (!isFinalRun(old.state)) {
            throw conflict(
                `Workflow run ${runId} is still ${old.state}: stop it or wait for it to end before resuming it`
            );
        }

        if (old.projectId !== projectId) {
            throw invalid(`Workflow run ${runId} belongs to another project`);
        }

        if (!sameFolder(old.folder, folder)) {
            throw invalid(
                `Workflow run ${runId} worked in ${old.folder}, and this chat works in ${folder}: a resume replays calls whose files are only there`
            );
        }

        return old;
    }

    /* ------------------------------------ Reads ------------------------------------ */

    status(runId: string): WorkflowStatus {
        return statusOf(this.store.db, requireWorkflowRun(this.store, runId), this.now(), this.stats.get(runId));
    }

    history(runId: string, query: { cursor?: string; limit?: number } = {}): CallsPage {
        return callsPage(this.store.db, requireWorkflowRun(this.store, runId), query);
    }

    call(runId: string, index: number): CallDetail {
        return callDetail(this.store.db, requireWorkflowRun(this.store, runId), index);
    }

    list(query: {
        chatId?: string;
        projectId?: string;
        actor?: ActorContext;
        limit?: number;
        cursor?: string;
    }): RunsPage {
        return runsPage(this.store.db, query);
    }

    /* ------------------------------------ Places ----------------------------------- */

    private hasPlace(): boolean {
        return this.waiting.length === 0 && this.active.size < this.config.workflowMaxActiveRuns;
    }

    /** Puts a run in line for a place, once. A second `recover` or a start that races one must not run it twice. */
    private enqueue(runId: string): void {
        if (!this.active.has(runId) && !this.waiting.includes(runId)) {
            this.waiting.push(runId);
        }
    }

    /** Starts the runs that wait, as many as there are places for. */
    private pump(): void {
        while (!this.closing && this.waiting.length > 0 && this.active.size < this.config.workflowMaxActiveRuns) {
            const id = this.waiting.shift() as string;
            const run = getWorkflowRun(this.store.db, id);

            if (!run || run.state !== 'queued') {
                continue;
            }

            this.patchRun(id, { state: 'running', startedAt: run.startedAt ?? this.now() });
            this.begin(id);
        }
    }

    /* ---------------------------------- Evaluation --------------------------------- */

    /** Takes a place and evaluates the run, which is in the database as `running`. A run already being evaluated is left to that evaluation. */
    private begin(runId: string): void {
        if (this.active.has(runId)) {
            return;
        }

        const run = getWorkflowRun(this.store.db, runId) as WorkflowRun;
        const calls = listWorkflowCalls(this.store.db, runId);
        const old = run.resumedFrom === undefined ? undefined : getWorkflowRun(this.store.db, run.resumedFrom);
        const logged = listWorkflowLogs(this.store.db, runId);
        const known = new Map<string, number>();

        for (const line of logged) {
            const key = `${line.phase ?? ''}\0${line.message}`;

            known.set(key, (known.get(key) ?? 0) + 1);
        }

        const ctx: RunCtx = {
            run,
            controller: new AbortController(),
            mode: 'running',
            book: new CallBook(calls),
            ...(old && {
                resume: {
                    runId: old.id,
                    book: new CallBook(listWorkflowCalls(this.store.db, old.id)),
                    // A call this run made itself (no `replayedFrom`) already ran live, so nothing copied from the old run may be used again.
                    replaying: calls.every(call => call.replayedFrom !== undefined),
                },
            }),
            stats: { live: 0, replayed: 0 },
            logs: { stored: countWorkflowLogs(this.store.db, runId), dropped: 0, known },
            children: 0,
            timers: new Set(),
            done: Promise.resolve(),
        };

        this.active.set(runId, ctx);
        this.remember(runId, ctx.stats);

        ctx.done = this.evaluate(ctx);
    }

    /** Keeps the counts of the runs being watched, and drops a finished run's once more than 500 are remembered. A run still in `active` keeps its own. */
    private remember(runId: string, stats: RunStats): void {
        this.stats.set(runId, stats);

        if (this.stats.size <= 500) {
            return;
        }

        for (const id of this.stats.keys()) {
            if (this.stats.size <= 500) {
                return;
            }

            if (id !== runId && !this.active.has(id)) {
                this.stats.delete(id);
            }
        }
    }

    private async evaluate(ctx: RunCtx): Promise<void> {
        try {
            const source = getWorkflowSource(this.store.db, ctx.run.id) as string;
            const { meta, body } = parseWorkflow(source);

            ctx.meta = meta;
            this.armRunTimeout(ctx);

            const value = await executeWorkflow({
                body,
                args: (ctx.run.args ?? null) as JsonValue,
                limits: ctx.run.limits,
                signal: ctx.controller.signal,
                capabilities: this.capabilities(ctx),
            });

            if (ctx.mode !== 'running') {
                return;
            }

            const problem = this.outputProblem(meta, value);

            if (problem === undefined) {
                this.end(ctx, 'succeeded', { result: value });
            } else {
                this.end(ctx, 'failed', { error: problem });
            }
        } catch (error) {
            if (ctx.mode === 'running') {
                this.end(ctx, 'failed', { error: failureOf(error) });
            }
        } finally {
            for (const timer of ctx.timers) {
                clearTimeout(timer);
            }

            ctx.timers.clear();
            this.active.delete(ctx.run.id);
            this.pump();
        }
    }

    private outputProblem(meta: WorkflowMeta, value: JsonValue): string | undefined {
        if (meta.outputSchema === undefined) {
            return undefined;
        }

        const errors = validateValue(meta.outputSchema, value);

        return errors.length === 0
            ? undefined
            : `The workflow returned a value that does not fit its outputSchema: ${errors.slice(0, 5).join('; ')}`;
    }

    private armRunTimeout(ctx: RunCtx): void {
        const { runTimeoutMs } = ctx.run.limits;
        const started = getWorkflowRun(this.store.db, ctx.run.id)?.startedAt ?? this.now();
        const timer = setTimeout(
            () => {
                if (ctx.mode === 'running') {
                    this.end(ctx, 'failed', { error: `The workflow ran longer than its limit of ${runTimeoutMs} ms` });
                }
            },
            Math.max(0, started + runTimeoutMs - this.now())
        );

        ctx.timers.add(timer);
    }

    /** What the script can cause outside its sandbox. */
    private capabilities(ctx: RunCtx): WorkflowCapabilities {
        return {
            agent: (call, signal) => this.runner.agent(ctx, call, signal),
            workflow: (reference, args, context) => this.child(ctx, reference, args, context),
            log: message => this.log(ctx, message),
            phase: title => this.phase(ctx, title),
        };
    }

    private log(ctx: RunCtx, message: string): void {
        if (ctx.mode !== 'running') {
            return;
        }

        const key = `${ctx.phase ?? ''}\0${message}`;
        const earlier = ctx.logs.known.get(key) ?? 0;

        // A line an earlier evaluation of this run wrote already: the script is deterministic, so it logs the same lines again after a restart.
        if (earlier > 0) {
            ctx.logs.known.set(key, earlier - 1);

            return;
        }

        if (ctx.logs.stored >= MAX_LOG_LINES) {
            ctx.logs.dropped += 1;

            return;
        }

        try {
            this.store.tx(() =>
                appendWorkflowLog(this.store.db, ctx.run.id, {
                    message,
                    at: this.now(),
                    ...(ctx.phase !== undefined && { phase: ctx.phase }),
                })
            );
            ctx.logs.stored += 1;
        } catch {
            vanish(ctx);
        }
    }

    private phase(ctx: RunCtx, title: string): void {
        // The title is kept as the run's phase and on its log lines: a script cannot make it longer than a label.
        const shown = clip(title, MAX_LABEL_CHARS);

        if (ctx.mode !== 'running' || ctx.phase === shown) {
            return;
        }

        ctx.phase = shown;
        this.patchRun(ctx.run.id, { phase: shown });
    }

    /* ----------------------------------- A child ----------------------------------- */

    private async child(
        ctx: RunCtx,
        reference: WorkflowReference,
        args: JsonValue,
        context: WorkflowContext
    ): Promise<JsonValue> {
        this.runner.assertRunning(ctx);

        ctx.children += 1;

        if (ctx.children > MAX_CHILD_WORKFLOWS) {
            throw new Error(`A run may start at most ${MAX_CHILD_WORKFLOWS} child workflows`);
        }

        const resolved = await resolveSource(reference, ctx.run.folder);
        let parsed: ReturnType<typeof parseWorkflow>;

        try {
            parsed = parseWorkflow(resolved.source);
        } catch (error) {
            throw new Error(
                error instanceof WorkflowSourceError ? `${error.message} (line ${error.line})` : errorMessage(error)
            );
        }

        const [problem] = await checkWorkflowBody(parsed.body);

        if (problem) {
            throw new Error(`${problem.message} (line ${problem.line})`);
        }

        if (parsed.meta.inputSchema !== undefined) {
            const errors = validateValue(parsed.meta.inputSchema, args);

            if (errors.length > 0) {
                throw new Error(
                    `The arguments do not fit the inputSchema of ${parsed.meta.name}: ${errors.slice(0, 5).join('; ')}`
                );
            }
        }

        this.runner.assertRunning(ctx);

        const value = await executeWorkflow({
            body: parsed.body,
            args,
            limits: context.limits,
            signal: context.signal,
            capabilities: this.capabilities(ctx),
            scheduler: context.scheduler,
            depth: context.depth,
        });
        const problemWith = this.outputProblem(parsed.meta, value);

        if (problemWith !== undefined) {
            throw new Error(problemWith);
        }

        return value;
    }

    /* ----------------------------------- Writing ----------------------------------- */

    /** Changes the run as it is stored now. A run that is over keeps everything but the record of whether its origin was told. */
    private patchRun(runId: string, patch: Partial<WorkflowRun>): WorkflowRun | undefined {
        return this.store.tx(() => {
            const current = getWorkflowRun(this.store.db, runId);

            if (!current) {
                return undefined;
            }

            if (isFinalRun(current.state) && Object.keys(patch).some(key => key !== 'notice')) {
                return current;
            }

            return saveWorkflowRun(this.store, { ...current, ...patch });
        });
    }

    /* ------------------------------------- Ends ------------------------------------ */

    /**
     * Writes the end of a run in one transaction: its state, result or error, the time, the notice still to be sent, and every call that is not over, which
     * becomes `cancelled` (a running one becomes `interrupted` instead for a run a restart cut off). Returns the run, or `undefined` when it was over already.
     */
    private close(
        runId: string,
        end: {
            state: Extract<WorkflowRunState, 'succeeded' | 'failed' | 'cancelled' | 'interrupted'>;
            result?: JsonValue;
            error?: string;
            cancelRequestedAt?: number;
            notice?: WorkflowNotice;
            notes?: string[];
        }
    ): WorkflowRun | undefined {
        const at = this.now();

        return this.store.tx(() => {
            const current = getWorkflowRun(this.store.db, runId);

            if (!current || isFinalRun(current.state)) {
                return undefined;
            }

            for (const call of listUnfinishedWorkflowCalls(this.store.db, runId)) {
                const cutOff =
                    end.state === 'interrupted' && (call.state === 'running' || call.state === 'interrupted');

                saveWorkflowCall(this.store, runId, {
                    ...call,
                    state: cutOff ? 'interrupted' : 'cancelled',
                    finishedAt: at,
                });
            }

            for (const message of end.notes ?? []) {
                appendWorkflowLog(this.store.db, runId, { message, at });
            }

            return saveWorkflowRun(this.store, {
                ...current,
                state: end.state,
                ...(end.result !== undefined && { result: end.result }),
                ...(end.error !== undefined && { error: end.error }),
                ...(end.cancelRequestedAt !== undefined && { cancelRequestedAt: end.cancelRequestedAt }),
                finishedAt: at,
                notice: end.notice ?? 'pending',
            });
        });
    }

    /** The evaluation ended by itself: records it, stops what is still going, and tells the origin. */
    private end(ctx: RunCtx, state: 'succeeded' | 'failed', outcome: { result?: JsonValue; error?: string }): void {
        if (ctx.mode !== 'running') {
            return;
        }

        const notes: string[] = [];
        const unused = ctx.book.unusedSucceeded();

        if (ctx.logs.dropped > 0) {
            notes.push(`${ctx.logs.dropped} more log lines were dropped: a run keeps ${MAX_LOG_LINES}`);
        }

        if (unused > 0) {
            notes.push(`${unused} recorded calls were not asked for again by the script and were not used`);
        }

        let closed: WorkflowRun | undefined;

        try {
            closed = this.close(ctx.run.id, { state, ...outcome, notes });
        } catch (error) {
            // The run stays as it was in the database, and a restart continues it: its recorded calls are replayed.
            this.report(`Could not record the end of workflow run ${ctx.run.id}`, error);
        } finally {
            ctx.mode = 'ended';
            ctx.controller.abort(new WorkflowCancelledError());
        }

        if (closed) {
            this.announce(closed.id);
        }
    }

    /**
     * Cancels a run that is not over (spec section 7): records the cancellation and the cancelled calls in one transaction, then aborts the evaluation, which
     * makes the host stop the workers and the sandbox reject what is pending. Stopping a run that is over changes nothing and says so.
     */
    stop(runId: string, reason?: string): StopResult {
        const run = requireWorkflowRun(this.store, runId);

        if (isFinalRun(run.state)) {
            return {
                runId,
                state: run.state,
                changed: false,
                message: `The run is over already (${run.state}): nothing to stop`,
            };
        }

        this.cancel(run, reason, 'pending');

        return { runId, state: 'cancelled', changed: true, message: 'The run was cancelled' };
    }

    /** Cancels every run the chat started that is not over (or only those in `onlyRunIds` when given). */
    cancelForChat(chatId: string, reason: string, onlyRunIds?: ReadonlySet<string>): number {
        const runs = listWorkflowRuns(this.store.db, { originChatId: chatId, states: ['queued', 'running'] }).filter(
            run => onlyRunIds === undefined || onlyRunIds.has(run.id)
        );

        for (const run of runs) {
            this.cancel(run, reason, 'abandoned');
        }

        return runs.length;
    }

    private cancel(run: WorkflowRun, reason: string | undefined, notice: WorkflowNotice): void {
        const ctx = this.active.get(run.id);
        const closed = this.close(run.id, {
            state: 'cancelled',
            error: reason === undefined || reason === '' ? 'Cancelled' : `Cancelled: ${reason}`,
            cancelRequestedAt: this.now(),
            notice,
        });

        if (!closed) {
            return;
        }

        const waits = this.waiting.indexOf(run.id);

        if (waits >= 0) {
            this.waiting.splice(waits, 1);
        }

        if (ctx && ctx.mode === 'running') {
            ctx.mode = 'stopped';
            ctx.controller.abort(new WorkflowCancelledError());
        }

        if (notice === 'pending') {
            this.announce(run.id);
        }
    }

    /* ----------------------------------- Notices ----------------------------------- */

    /** Retry direct delivery at most five times, then keep the report in a held queue. */
    private announce(runId: string, tries = 1): void {
        if (this.closing) return;

        const run = getWorkflowRun(this.store.db, runId);
        if (!run || run.notice !== 'pending' || !isFinalRun(run.state)) return;

        let verdict: ReturnType<WorkflowHost['notify']> = 'retry';
        let deliveryError: unknown;
        try {
            const notice = noticeOf(this.store.db, run, this.now(), this.stats.get(runId));
            try {
                verdict = this.host.notify(run.originChatId, notice);
            } catch (error) {
                // A failed direct send may still be safely held in the origin's queue.
                deliveryError = error;
            }
            if (verdict === 'retry' && tries >= NOTICE_MAX_TRIES) {
                verdict = this.host.notify(run.originChatId, notice, true);
            }
        } catch (error) {
            verdict = 'retry';
            deliveryError = error;
        }

        if (verdict !== 'retry') {
            try {
                this.patchRun(runId, { notice: verdict });
                return;
            } catch (error) {
                this.report(`Could not record that workflow run ${runId} told its origin`, error);
            }
        }
        if (tries >= NOTICE_MAX_TRIES) {
            this.report(
                `Could not preserve workflow run ${runId}'s notice after ${tries} attempts; it remains pending for recovery`,
                deliveryError
            );
            return;
        }
        this.delay(NOTICE_RETRY_MS, this.lifetime.signal).then(
            () => this.announce(runId, tries + 1),
            () => undefined
        );
    }

    /* ---------------------------------- Restart ------------------------------------ */

    /**
     * Run once when the daemon starts, after the chats' own recovery. Every run that was working goes on (spec section 6.3) up to `maxRecoveries` times,
     * else it ends `interrupted`; runs that waited keep waiting; the origin of a run that ended without being told is told.
     */
    recover(): RecoveryReport {
        const report: RecoveryReport = { continued: 0, queued: 0, interrupted: 0, notices: 0 };

        if (this.recovered || this.closing) {
            return report;
        }

        this.recovered = true;

        const runs = listWorkflowRuns(this.store.db, { states: ['queued', 'running'] }).reverse();

        for (const run of runs) {
            // This process already has the run: it did not crash, and marking its calls interrupted would start them a second time.
            if (this.active.has(run.id) || this.waiting.includes(run.id)) {
                continue;
            }

            if (run.state === 'running') {
                if (run.recoveries >= run.limits.maxRecoveries) {
                    const closed = this.close(run.id, {
                        state: 'interrupted',
                        error: `The daemon restarted ${run.recoveries} times while the run was working, so it is not continued`,
                    });

                    if (closed) {
                        report.interrupted += 1;
                        this.announce(run.id);
                    }

                    continue;
                }

                const place = this.hasPlace();

                this.store.tx(() => {
                    for (const call of listWorkflowCalls(this.store.db, run.id)) {
                        if (call.state === 'running') {
                            saveWorkflowCall(this.store, run.id, { ...call, state: 'interrupted' });
                        }
                    }

                    saveWorkflowRun(this.store, {
                        ...run,
                        recoveries: run.recoveries + 1,
                        state: place ? 'running' : 'queued',
                    });
                });
                report.continued += 1;

                if (place) {
                    this.begin(run.id);
                } else {
                    this.enqueue(run.id);
                }
            } else {
                report.queued += 1;
                this.enqueue(run.id);
            }
        }

        this.pump();

        for (const run of listWorkflowRuns(this.store.db, { states: FINAL_STATES, notices: NOTICE_STATES })) {
            report.notices += 1;
            this.announce(run.id);
        }

        return report;
    }

    /**
     * The daemon is going down: every evaluation is aborted and nothing more is written, so a run that was working is found by `recover()` as a crash would
     * leave it, not cancelled. Resolves when the evaluations have let go.
     */
    async shutdown(): Promise<void> {
        const going = [...this.active.values()];

        this.lifetime.abort(new WorkflowCancelledError());

        for (const ctx of going) {
            if (ctx.mode === 'running') {
                ctx.mode = 'shutdown';
            }

            ctx.controller.abort(new WorkflowCancelledError());
        }

        await Promise.allSettled(going.map(ctx => ctx.done));
    }
}
