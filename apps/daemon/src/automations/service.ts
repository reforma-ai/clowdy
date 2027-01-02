import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
    DEFAULT_AUTOMATION_RUN_MINUTES,
    flattenAutomationSteps,
    isAgentStep,
    isParallelBlock,
    isScriptStep,
    isTerminalAutomationRunState,
    isTerminalRunStatus,
    isValidAutomationRunId,
    isValidAutomationStepId,
    laneItems,
    mainFolder,
} from '@clowdy/protocol';

import {
    type ActorContext,
    type ChatOwner,
    canAccessProject,
    getChatOwner,
    isOwnerVisible,
    sameChatOwner,
} from '../actor';
import { cachedSpaceBranchPrefix } from '../backend/worker/settings';
import { readBranchPrefix } from '../db/appSettings';
import { insertAutomationAnswer, type StoredAutomationAnswer } from '../db/automationAnswers';
import { recountAutomationMessages } from '../db/automationMessages';
import {
    type AutomationActiveStepState,
    type AutomationPendingStop,
    type AutomationRunQuery,
    appendAutomationRunEvent,
    automationRunsEndedBefore,
    countAutomationRuns,
    getStoredAutomationRun,
    insertAutomationRun,
    isChatAbandonedByForceCancel,
    latestSubjectRootChat,
    latestSubjectRunWithChat,
    listActiveAutomationRuns,
    listAutomationRunEventsSince,
    listAutomationRuns,
    type StoredAutomationRun,
    updateAutomationRun,
    updateAutomationStep,
} from '../db/automationRuns';
import { getChat, listChatDescendants } from '../db/chats';
import { listItems } from '../db/items';
import { getRun } from '../db/runs';
import { getWorkspace, listWorkspacesOfProject } from '../db/workspaces';
import { requireProject } from '../domain/projects';
import { queueOf } from '../domain/queue';
import { createStandaloneWorktree, hasNoCommit, readRepository, samePlace } from '../domain/workspaces';
import { conflict, errorMessage, invalid, notFound } from '../errors';
import { workingTreeRoot } from '../git/state';
import { describeItem } from '../runs/threads';
import { chatsOfOtherSteps, executeAgentStep, isChatWorking, keepThreadReport, threadsBelow } from './agent-steps';
import { fetchCheckout, moveToCheckout, standOnCheckout } from './checkout';
import { runStepDisplayName, stepDisplayName } from './prompts';
import { automationRunReport, chatIdsOfSteps } from './report';
import {
    executeScriptStep,
    killInterruptedScript,
    readScriptLog,
    removeScriptLogs,
    SCRIPT_RESTART_INTERRUPTED_REASON,
    type ScriptProcessLiveness,
} from './scripts';
import { countStepUsage } from './usage';

import type {
    AutomationCheckout,
    AutomationDocument,
    AutomationFlowItem,
    AutomationGitAccess,
    AutomationProgressEvent,
    AutomationProgressEventType,
    AutomationRun,
    AutomationRunId,
    AutomationRunReport,
    AutomationRunState,
    AutomationRunsPage,
    AutomationStepLog,
    AutomationStepRun,
    AutomationTriggerData,
    Chat,
} from '@clowdy/protocol';
import type { AttachmentsService } from '../attachments/service';
import type { Config } from '../config';
import type { AgentRegistry } from '../engine/acp/registry';
import type { GitNetwork } from '../github/gitTransport';
import type { Autopilot } from '../runs/autopilot';
import type { CiRuns } from '../runs/ciRuns';
import type { RunDriver } from '../runs/driver';
import type { ThreadNotices } from '../runs/notices';
import type { PrTriageService } from '../runs/prTriage';
import type { ChatQueue } from '../runs/queue';
import type { RunService } from '../runs/service';
import type { ThreadService } from '../runs/threads';
import type { Store } from '../store';
import type { WorkflowService } from '../workflows/service';

export { SCRIPT_RESTART_INTERRUPTED_REASON };

/**
 * Single visibility rule for automation runs, their steps, and their logs: matches `requireChat`
 * (`canAccessProject` + `isOwnerVisible` on `actAs`), so a caller sees a run iff it may read its chats.
 */
export function isAutomationRunVisible(
    stored: Pick<StoredAutomationRun, 'run' | 'actAs'>,
    actor: ActorContext
): boolean {
    return canAccessProject(actor, stored.run.projectId) && isOwnerVisible(stored.actAs, actor);
}

export type AutomationProgressListener = (event: AutomationProgressEvent) => void;

export interface StartAutomationRunInput {
    /** Caller-provided run ID; starting the same ID twice is idempotent and returns the existing run. */
    runId: AutomationRunId;
    projectId: string;
    /** Optional folder ID inside `projectId`; defaults to the project's main folder. */
    folderId?: string;
    /** Already-validated automation document snapshot. */
    document: AutomationDocument;
    /** What fired this run (marked as data in agent prompts and CLOWDY_CONTEXT). */
    trigger: AutomationTriggerData;
    /** Subject key for `where.chat: 'same'` and `where.overlap: 'cancel'`; defaults to `document.name`. */
    subject?: string;
    /** Non-owner identity the run acts as, when triggered on behalf of a team member (absent for local owner). */
    actAs?: ChatOwner;
    /** Optional pre-resolved role IDs keyed by agent step ID (from `validateAutomationDocument`). */
    roleIds?: Record<string, string>;
    /** Whose access the Git of the folder uses, as Cloud decided. */
    git?: AutomationGitAccess;
    /** The code the run is about, as Cloud asked for it just before the start. */
    checkout?: AutomationCheckout;
}

/** Small run-lifecycle interface consumed by Part 3 (Cloud), HTTP routes, commands, and UI screens. */
export interface AutomationRunController {
    subscribe(listener: AutomationProgressListener): () => void;
    eventsSince(runId: AutomationRunId, afterSeq?: number): AutomationProgressEvent[];
    getRun(runId: AutomationRunId, actor?: ActorContext): AutomationRun | undefined;
    listRuns(query?: AutomationRunQuery & { limit?: number; cursor?: string }): AutomationRunsPage;
    getStepLog(
        runId: AutomationRunId,
        stepId: string,
        options?: { tailLines?: number; actor?: ActorContext }
    ): AutomationStepLog;
    start(input: StartAutomationRunInput): Promise<AutomationRun>;
    cancel(runId: AutomationRunId, reason?: string): Promise<AutomationRun>;
    retry(runId: AutomationRunId): Promise<AutomationRun>;
}

export interface AutomationServiceDeps {
    store: Store;
    runs: RunService;
    driver: RunDriver;
    attachments: AttachmentsService;
    agents: AgentRegistry;
    queue: ChatQueue;
    threads: ThreadService;
    notices: ThreadNotices;
    workflows?: Pick<WorkflowService, 'cancelForChat'>;
    config: Config;
    autopilot?: Autopilot;
    ciRuns?: CiRuns;
    prTriage?: PrTriageService;
    gitNetwork?: GitNetwork;
}

export interface AutomationServiceOptions {
    now?: () => number;
    /** Delay before retrying a crashed agent in ms (default 2000 ms). */
    retryDelayMs?: number;
    /** Override run active-work time limit in ms (for deterministic tests). */
    runTimeoutMs?: number;
    /** Override script step timeout in ms (for deterministic tests). */
    scriptTimeoutMs?: number;
    /** Delay before checking if an idle agent needs a reminder (default 50 ms so queue/notices settle). */
    reminderSettleMs?: number;
    /** Grace period given to an agent that called `automation stop` to finish its turn before cancelling it (default 2000 ms). */
    stopGraceMs?: number;
    /** Calm poll interval in ms while waiting for a lingering process or session to end (default 500 ms). */
    stoppingPollMs?: number;
    /** How long a run must already be in `stopping` before an explicit second `cancel` may force-cancel it (default 60 000 ms). */
    forceCancelAfterMs?: number;
    /** How often the work time of a run is saved, and so the most that a kill of the daemon loses of it (default 15 000 ms). */
    clockSaveMs?: number;
    /** Optional OS process liveness overrides for deterministic tests. */
    processLiveness?: ScriptProcessLiveness;
}

/** Internal execution context carried through a sequential chain or parallel lane. */
export interface LaneContext {
    folderPath: string;
    workspaceId?: string;
    /** Earlier agent IDs visible in this lane (for default `if_fails` target). */
    recentAgents: string[];
}

/** In-memory coordination handle for one active automation run. */
export interface LiveAutomationRun {
    runId: AutomationRunId;
    controller: AbortController;
    /** Aborted only on daemon shutdown or explicit force-cancel after >1 min in `stopping`. */
    forceStopController: AbortController;
    mode: 'running' | 'cancelling' | 'force_cancelled' | 'shutdown';
    forceCancelReason?: string;
    workTimer?: ReturnType<typeof setTimeout>;
    activeScripts: Map<string, { kill: () => void }>;
    chatLocks: Map<string, Promise<void>>;
    wakeups: Set<() => void>;
    done: Promise<void>;
    /** Threads of its chats that were told of since the daemon started. */
    toldThreads?: Set<string>;
}

/** Changes a step, its place among the open steps and the run around it. It gives back `false` when there is nothing to change. */
export type StepChange = (context: {
    stored: StoredAutomationRun;
    row: AutomationStepRun;
    active?: AutomationActiveStepState;
    at: number;
}) => false | undefined | void;

/** Explicit runtime surface passed to `agent-steps.ts` and `scripts.ts` without exposing `AutomationService` internals. */
export interface StepRuntime {
    readonly deps: AutomationServiceDeps;
    readonly now: () => number;
    readonly retryDelayMs: number;
    readonly reminderSettleMs: number;
    readonly scriptTimeoutMsOverride?: number;
    readonly stoppingPollMs: number;
    readonly processLiveness?: ScriptProcessLiveness;
    isShuttingDown(live: LiveAutomationRun): boolean;
    checkSignal(live: LiveAutomationRun, signal?: AbortSignal): void;
    waitForWake(live: LiveAutomationRun, signal: AbortSignal, maxWaitMs?: number): Promise<void>;
    /** Runs `work` of a step while no other step of the run has its chat. */
    withChatLock<T>(
        live: LiveAutomationRun,
        stepId: string,
        chatId: string,
        signal: AbortSignal,
        work: () => Promise<T>
    ): Promise<T>;
    /** Stops all that a thread has opened, for one that failed for good. */
    stopThreadsBelow(live: LiveAutomationRun, chatId: string, signal: AbortSignal): Promise<void>;
    completeStepRow(live: LiveAutomationRun, stepId: string, result: string): void;
    /** `goesOn`: the flow goes on past the failure, so no restart and no retry runs the step again. */
    failStepRow(live: LiveAutomationRun, stepId: string, error: string, options?: { goesOn?: boolean }): void;
    markStepRetrying(live: LiveAutomationRun, stepId: string, error: string): void;
    /** `askedIn` is the chat with the question, when it is not the one of the step. */
    enterWaitingUser(live: LiveAutomationRun, stepId: string, chatId: string, reason: string, askedIn?: string): void;
    leaveWaitingUser(live: LiveAutomationRun, stepId: string): void;
    setStepWaitingReason(live: LiveAutomationRun, stepId: string, reason: string | undefined): void;
    changeStep(live: LiveAutomationRun, stepId: string, change: StepChange): void;
    shutdownError(): Error;
    cancelledError(message?: string): Error;
    stopRequestedError(reason: string, failed: boolean, chatId?: string, stepId?: string): Error;
}

class ShutdownError extends Error {
    constructor() {
        super('Daemon is shutting down');
    }
}

class CancelledError extends Error {
    constructor(message = 'Automation run cancelled') {
        super(message);
    }
}

class StopRequestedError extends Error {
    constructor(
        readonly reason: string,
        readonly failed: boolean,
        readonly chatId?: string,
        readonly stepId?: string
    ) {
        super(reason);
    }
}

class TimeLimitError extends Error {
    constructor(message = 'Automation run exceeded its work time limit') {
        super(message);
    }
}

const DEFAULT_RETRY_DELAY_MS = 2000;
const DEFAULT_REMINDER_SETTLE_MS = 50;
const DEFAULT_STOP_GRACE_MS = 2000;
const DEFAULT_STOPPING_POLL_MS = 500;
const DEFAULT_FORCE_CANCEL_AFTER_MS = 60_000;
const DEFAULT_CLOCK_SAVE_MS = 15_000;
const DAY_MS = 24 * 60 * 60_000;
/** How long the logs of scripts stay on the device after their run ended. The chats of agents have their own rules. */
const LOG_RETENTION_DAYS = 30;
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;

function assertRunId(runId: string): void {
    if (!isValidAutomationRunId(runId)) {
        throw invalid(`Invalid automation run ID "${runId}"`);
    }
}

function assertStepId(stepId: string): void {
    if (!isValidAutomationStepId(stepId)) {
        throw invalid(`Invalid automation step ID "${stepId}"`);
    }
}

function encodeCursor(createdAt: number, id: string): string {
    return Buffer.from(JSON.stringify([createdAt, id]), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string | undefined): { createdAt: number; id: string } | undefined {
    if (!cursor) return undefined;
    try {
        const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
        if (Array.isArray(parsed) && typeof parsed[0] === 'number' && typeof parsed[1] === 'string') {
            return { createdAt: parsed[0], id: parsed[1] };
        }
    } catch {
        // Invalid cursor ignored.
    }
    return undefined;
}

function slugBranchPart(raw: string, maxLen: number): string {
    const cleaned = raw
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    return (cleaned || 'run').slice(0, maxLen);
}

/**
 * Durable automation run engine on a device.
 * Owns run lifecycle, state transitions, overlap/cancel/retry/recovery, progress streaming,
 * and delegates step execution to `agent-steps.ts` and `scripts.ts`.
 */
export class AutomationService implements AutomationRunController {
    private readonly now: () => number;
    private readonly retryDelayMs: number;
    private readonly runTimeoutMsOverride?: number;
    private readonly scriptTimeoutMsOverride?: number;
    private readonly reminderSettleMs: number;
    private readonly stopGraceMs: number;
    private readonly stoppingPollMs: number;
    private readonly forceCancelAfterMs: number;
    private readonly clockSaveMs: number;
    private readonly processLiveness?: ScriptProcessLiveness;
    private readonly stepRuntime: StepRuntime;

    private readonly listeners = new Set<AutomationProgressListener>();
    private readonly active = new Map<AutomationRunId, LiveAutomationRun>();
    private readonly unsubscribeStore: () => void;
    private readonly previousNoticeFlushed: (parentChatId: string) => void;
    private logTimer?: ReturnType<typeof setInterval>;
    private clockTimer?: ReturnType<typeof setInterval>;
    private readonly previousUsage: RunService['onUsage'];
    private readonly previousTurnEnd: RunDriver['onTurnEnd'];
    private stopped = false;

    constructor(
        private readonly deps: AutomationServiceDeps,
        options: AutomationServiceOptions = {}
    ) {
        this.now = options.now ?? Date.now;
        this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
        this.runTimeoutMsOverride = options.runTimeoutMs;
        this.scriptTimeoutMsOverride = options.scriptTimeoutMs;
        this.reminderSettleMs = options.reminderSettleMs ?? DEFAULT_REMINDER_SETTLE_MS;
        this.stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
        this.stoppingPollMs = options.stoppingPollMs ?? DEFAULT_STOPPING_POLL_MS;
        this.forceCancelAfterMs = options.forceCancelAfterMs ?? DEFAULT_FORCE_CANCEL_AFTER_MS;
        this.clockSaveMs = options.clockSaveMs ?? DEFAULT_CLOCK_SAVE_MS;
        this.processLiveness = options.processLiveness;

        this.stepRuntime = {
            deps: this.deps,
            now: this.now,
            retryDelayMs: this.retryDelayMs,
            reminderSettleMs: this.reminderSettleMs,
            scriptTimeoutMsOverride: this.scriptTimeoutMsOverride,
            stoppingPollMs: this.stoppingPollMs,
            processLiveness: this.processLiveness,
            isShuttingDown: live => this.isShuttingDown(live),
            checkSignal: (live, signal) => this.checkSignal(live, signal),
            waitForWake: (live, signal, maxWaitMs) => this.waitForWake(live, signal, maxWaitMs),
            withChatLock: (live, stepId, chatId, signal, work) => this.withChatLock(live, stepId, chatId, signal, work),
            stopThreadsBelow: (live, chatId, signal) => this.stopThreadsBelow(live, chatId, signal),
            completeStepRow: (live, stepId, result) => this.completeStepRow(live, stepId, result),
            failStepRow: (live, stepId, error, options) => this.failStepRow(live, stepId, error, options),
            markStepRetrying: (live, stepId, error) => this.markStepRetrying(live, stepId, error),
            enterWaitingUser: (live, stepId, chatId, reason, askedIn) =>
                this.enterWaitingUser(live, stepId, chatId, reason, askedIn),
            leaveWaitingUser: (live, stepId) => this.leaveWaitingUser(live, stepId),
            setStepWaitingReason: (live, stepId, reason) => this.setStepWaitingReason(live, stepId, reason),
            changeStep: (live, stepId, change) => this.changeStep(live, stepId, change),
            shutdownError: () => new ShutdownError(),
            cancelledError: message => new CancelledError(message),
            stopRequestedError: (reason, failed, chatId, stepId) =>
                new StopRequestedError(reason, failed, chatId, stepId),
        };

        this.previousUsage = deps.runs.onUsage;
        deps.runs.onUsage = (run, usage) => {
            this.previousUsage(run, usage);
            countStepUsage(deps.store, run.chatId, usage);
        };

        this.previousTurnEnd = deps.driver.onTurnEnd;
        deps.driver.onTurnEnd = (run, text) => {
            this.previousTurnEnd(run, text);
            if (run.chatId && text?.trim()) keepThreadReport(deps.store.db, run.chatId, text.trim());
        };

        this.unsubscribeStore = deps.store.subscribe(events => {
            if (this.active.size === 0) return;
            for (const { data } of events)
                if (data.type === 'chat.pullRequests.changed') this.tellAgain(data.chatId);
                else if (data.type === 'chat.upserted') this.threadStarted(data.chat);
            const relevant = events.some(
                event =>
                    event.data.type === 'run.upserted' ||
                    event.data.type === 'chat.upserted' ||
                    event.data.type === 'chat.deleted' ||
                    event.data.type === 'chat.ci.changed' ||
                    event.data.type === 'workflow.run.upserted'
            );
            if (relevant) this.wakeAll();
        });

        this.previousNoticeFlushed = deps.notices.onFlushed;
        deps.notices.onFlushed = parentChatId => {
            this.previousNoticeFlushed(parentChatId);
            this.wakeAll();
        };
    }

    /* ----------------------------- Subscriptions ----------------------------- */

    /** Registers the progress listener. Every run event carries a strictly growing `seq` per run. */
    subscribe(listener: AutomationProgressListener): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    /** Replays persisted progress events for `runId` strictly after `afterSeq` (for reconnect catch-up). */
    eventsSince(runId: AutomationRunId, afterSeq = 0): AutomationProgressEvent[] {
        assertRunId(runId);
        return listAutomationRunEventsSince(this.deps.store.db, runId, afterSeq);
    }

    /* --------------------------------- Reads --------------------------------- */

    requireVisibleRun(runId: AutomationRunId, actor: ActorContext, projectId?: string): StoredAutomationRun {
        assertRunId(runId);
        const stored = getStoredAutomationRun(this.deps.store.db, runId);
        if (
            !stored ||
            (projectId !== undefined && stored.run.projectId !== projectId) ||
            !isAutomationRunVisible(stored, actor)
        ) {
            throw notFound('Automation run', runId);
        }
        return stored;
    }

    getRun(runId: AutomationRunId, actor?: ActorContext): AutomationRun | undefined {
        assertRunId(runId);
        const stored = getStoredAutomationRun(this.deps.store.db, runId);
        if (!stored) return undefined;
        if (actor && !isAutomationRunVisible(stored, actor)) return undefined;
        return stored.run;
    }

    listRuns(query: AutomationRunQuery & { limit?: number; cursor?: string } = {}): AutomationRunsPage {
        const limit = Math.max(1, Math.min(MAX_LIST_LIMIT, query.limit ?? DEFAULT_LIST_LIMIT));
        const after = decodeCursor(query.cursor);
        const filter: AutomationRunQuery = {
            ...(query.projectId !== undefined && { projectId: query.projectId }),
            ...(query.subject !== undefined && { subject: query.subject }),
            ...(query.automationName !== undefined && { automationName: query.automationName }),
            ...(query.states !== undefined && { states: query.states }),
            ...(query.actor !== undefined && { actor: query.actor }),
        };
        if (query.actor && query.projectId !== undefined && !canAccessProject(query.actor, query.projectId)) {
            return { runs: [], total: 0 };
        }
        const rows = listAutomationRuns(this.deps.store.db, filter, { limit: limit + 1, after });
        const hasMore = rows.length > limit;
        const runs = hasMore ? rows.slice(0, limit) : rows;
        const total = countAutomationRuns(this.deps.store.db, filter);
        const last = runs.at(-1);
        return {
            runs,
            total,
            ...(hasMore && last && { nextCursor: encodeCursor(last.createdAt, last.id) }),
        };
    }

    getStepLog(
        runId: AutomationRunId,
        stepId: string,
        options: { tailLines?: number; actor?: ActorContext } = {}
    ): AutomationStepLog {
        assertRunId(runId);
        assertStepId(stepId);
        const stored = options.actor
            ? this.requireVisibleRun(runId, options.actor)
            : getStoredAutomationRun(this.deps.store.db, runId);
        if (!stored) throw notFound('Automation run', runId);
        const run = stored.run;
        const step = run.steps.find(candidate => candidate.stepId === stepId);
        if (!step) throw notFound('Automation step', stepId);
        if (
            options.actor &&
            step.chatId &&
            !isOwnerVisible(getChatOwner(this.deps.store.db, step.chatId), options.actor)
        ) {
            throw notFound('Automation run', runId);
        }

        if (step.kind === 'script') {
            const { content, truncated } = readScriptLog(
                this.deps.config.dataDir,
                runId,
                stepId,
                options.tailLines ?? 200
            );
            return {
                runId,
                stepId,
                kind: 'script',
                state: step.state,
                ...(step.chatId && { chatId: step.chatId }),
                ...(step.exitCode !== undefined && { exitCode: step.exitCode }),
                ...(step.logPath && { logPath: step.logPath }),
                content: content || step.outputTail || '',
                ...(truncated && { truncated: true }),
            };
        }

        const chat = step.chatId ? getChat(this.deps.store.db, step.chatId) : undefined;
        const orchestratorRunId = chat?.orchestratorRunId;
        const tailLines = options.tailLines ?? 200;
        if (!orchestratorRunId) {
            return {
                runId,
                stepId,
                kind: 'agent',
                state: step.state,
                ...(step.chatId && { chatId: step.chatId }),
                content: '',
            };
        }
        const items = listItems(this.deps.store.db, orchestratorRunId, 0);
        const lines = items.map(item => describeItem(item));
        const truncated = lines.length > tailLines;
        return {
            runId,
            stepId,
            kind: 'agent',
            state: step.state,
            ...(step.chatId && { chatId: step.chatId }),
            content: (truncated ? lines.slice(-tailLines) : lines).join('\n'),
            ...(truncated && { truncated: true }),
        };
    }

    /* ---------------------------- Start & Control ---------------------------- */

    /**
     * Starts an automation run with caller-provided `runId`.
     * Idempotent: if `runId` already exists, returns that run immediately without starting a second execution.
     */
    async start(input: StartAutomationRunInput): Promise<AutomationRun> {
        if (this.stopped) throw conflict('The automation engine is shutting down');
        assertRunId(input.runId);
        const { store, runs } = this.deps;

        const assertIdempotentScope = (found: StoredAutomationRun): AutomationRun => {
            if (found.run.projectId !== input.projectId || !sameChatOwner(found.actAs, input.actAs)) {
                throw notFound('Automation run', input.runId);
            }
            return found.run;
        };

        const existing = getStoredAutomationRun(store.db, input.runId);
        if (existing) {
            return assertIdempotentScope(existing);
        }

        runs.assertRunAdmission();

        const created = store.tx(() => {
            const dup = getStoredAutomationRun(store.db, input.runId);
            if (dup) return { run: assertIdempotentScope(dup), alreadyExisted: true };

            const project = requireProject(store, input.projectId);
            const folder = input.folderId
                ? project.folders.find(candidate => candidate.id === input.folderId)
                : mainFolder(project);
            if (!folder) throw invalid(`Folder ${input.folderId} does not belong to space ${project.id}`);

            const at = this.now();
            const subject = input.subject?.trim() || input.document.name;
            const flat = flattenAutomationSteps(input.document.flow);
            const steps: AutomationStepRun[] = flat.map(entry => ({
                stepId: entry.id,
                kind: entry.kind,
                ...(entry.name && { name: entry.name }),
                state: 'pending',
                attempts: 0,
                reminders: 0,
            }));

            const activeOthers = listActiveAutomationRuns(store.db, {
                projectId: project.id,
                subject,
                actAs: input.actAs,
                matchActAs: true,
            }).filter(other => other.run.id !== input.runId);
            const shouldCancelPrevious =
                input.document.where?.chat === 'same' || input.document.where?.overlap === 'cancel';
            const replacesRunId = shouldCancelPrevious ? activeOthers.at(-1)?.run.id : undefined;

            const run: AutomationRun = {
                id: input.runId,
                projectId: project.id,
                automationName: input.document.name,
                subject,
                state: 'preparing',
                snapshot: input.document,
                trigger: input.trigger,
                folderId: folder.id,
                folderPath: folder.path,
                ...(input.git && { git: input.git }),
                ...(input.checkout && { checkout: input.checkout }),
                workMs: 0,
                seq: 0,
                steps,
                createdAt: at,
            };

            const stored: StoredAutomationRun = {
                run,
                createdOrder: 0,
                ...(input.actAs && { actAs: input.actAs }),
                ...(replacesRunId && { replacesRunId }),
                runtimeState: {
                    agentChats: {},
                    activeSteps: {},
                    ...(input.roleIds && { roleIds: { ...input.roleIds } }),
                    ...(input.git && { git: input.git }),
                    ...(input.checkout && { checkout: input.checkout }),
                },
            };

            insertAutomationRun(store.db, stored);
            const event = appendAutomationRunEvent(store.db, run.id, 'run.updated', run, at);
            this.publishEvent(stored, event);
            return { run: event.run, alreadyExisted: false };
        });

        if (!created.alreadyExisted) {
            this.launchRun(created.run.id);
        }

        return created.run;
    }

    /**
     * Cancels an active automation run and waits until all of its scripts and agent runs have truly stopped.
     * When called explicitly on a run that has already been in `stopping` for more than a minute, ends the run
     * as `cancelled` noting that something may still be running and frees the subject.
     */
    async cancel(
        runId: AutomationRunId,
        reason = 'Cancelled',
        options: { allowForce?: boolean } = {}
    ): Promise<AutomationRun> {
        assertRunId(runId);
        const stored = getStoredAutomationRun(this.deps.store.db, runId);
        if (!stored) throw notFound('Automation run', runId);
        if (isTerminalAutomationRunState(stored.run.state)) {
            return stored.run;
        }
        if (this.stopped) {
            throw conflict('The automation engine is shutting down');
        }

        const allowForce = options.allowForce !== false;
        const at = this.now();
        let forceCancelled = false;
        let forceMessage: string | undefined;

        this.deps.store.tx(() => {
            const current = getStoredAutomationRun(this.deps.store.db, runId);
            if (!current || isTerminalAutomationRunState(current.run.state)) return;

            const stoppingSince = current.runtimeState.stoppingStartedAt ?? current.run.cancelRequestedAt;
            if (
                allowForce &&
                current.run.state === 'stopping' &&
                stoppingSince !== undefined &&
                at - stoppingSince > this.forceCancelAfterMs
            ) {
                forceCancelled = true;
                const detail = current.run.waitingReason
                    ? `${current.run.waitingReason}, something may still be running`
                    : 'Something may still be running';
                forceMessage = `Cancelled while stopping: ${detail}`;
                current.run.cancelRequestedAt = current.run.cancelRequestedAt ?? at;
                current.runtimeState.cancelReason = forceMessage;
                current.runtimeState.abandonedOnForceCancel = true;
                updateAutomationRun(this.deps.store.db, current);
                return;
            }

            current.run.cancelRequestedAt = current.run.cancelRequestedAt ?? at;
            current.runtimeState.cancelReason = current.runtimeState.cancelReason ?? reason;
            this.enterStoppingStateInTx(current, at);
        });

        let live = this.active.get(runId);
        if (forceCancelled) {
            const finalReason = forceMessage ?? 'Cancelled while stopping: something may still be running';
            if (live) {
                live.mode = 'force_cancelled';
                live.forceCancelReason = finalReason;
                live.forceStopController.abort(new CancelledError(finalReason));
                live.controller.abort(new CancelledError(finalReason));
                this.wake(live);
                await live.done;
            } else {
                this.finalizeRun(runId, 'cancelled', { error: finalReason, abandoned: true });
            }
            return this.getRun(runId) ?? stored.run;
        }

        if (live) {
            live.mode = 'cancelling';
            live.controller.abort(new CancelledError(reason));
            for (const script of live.activeScripts.values()) script.kill();
            this.wake(live);
        } else {
            this.launchRun(runId);
            live = this.active.get(runId);
        }

        if (live) {
            await live.done;
        }

        return this.getRun(runId) ?? stored.run;
    }

    /** Retries a failed automation run from its failed step, keeping snapshot, worktree, chats and earlier results. */
    async retry(runId: AutomationRunId): Promise<AutomationRun> {
        if (this.stopped) throw conflict('The automation engine is shutting down');
        assertRunId(runId);
        this.deps.runs.assertRunAdmission();

        const updated = this.deps.store.tx(() => {
            const stored = getStoredAutomationRun(this.deps.store.db, runId);
            if (!stored) throw notFound('Automation run', runId);
            if (stored.run.state !== 'failed') {
                throw conflict(`Automation run ${runId} is ${stored.run.state} and cannot be retried`);
            }

            const sharesOrReplaces = (doc: AutomationDocument): boolean =>
                doc.where?.chat === 'same' || doc.where?.overlap === 'cancel';
            const blocking = listActiveAutomationRuns(this.deps.store.db, {
                projectId: stored.run.projectId,
                subject: stored.run.subject,
                actAs: stored.actAs,
                matchActAs: true,
            }).find(
                other =>
                    other.run.id !== runId &&
                    (sharesOrReplaces(stored.run.snapshot) || sharesOrReplaces(other.run.snapshot))
            );
            if (blocking) {
                throw conflict(
                    `Cannot retry automation run ${runId} while run ${blocking.run.id} for "${stored.run.subject}" is ${blocking.run.state}`
                );
            }

            const at = this.now();
            // A later step works with the failure of a thread once it was told of it. A failure nobody was told of is what failed the run, so that thread runs again.
            const toldFailures = new Set(stored.runtimeState.toldFailures ?? []);
            stored.runtimeState.failedThreads = stored.runtimeState.failedThreads?.filter(id => toldFailures.has(id));
            const isHandledFailedThread = (step: AutomationStepRun): boolean =>
                step.state === 'failed' && toldFailures.has(step.stepId);
            const failedIdx = stored.run.steps.findIndex(
                step => step.state === 'failed' && !isHandledFailedThread(step)
            );
            const timedOut = stored.run.error?.includes('work time limit') === true;

            for (let i = 0; i < stored.run.steps.length; i++) {
                const step = stored.run.steps[i]!;
                if (isHandledFailedThread(step)) continue;
                if (
                    step.state === 'failed' ||
                    step.state === 'cancelled' ||
                    step.state === 'skipped' ||
                    (failedIdx >= 0 && i > failedIdx && step.state !== 'succeeded')
                ) {
                    step.state = 'pending';
                    step.attempts = 0;
                    step.reminders = 0;
                    delete step.error;
                    delete step.exitCode;
                    delete step.targetAgentId;
                    delete step.startedAt;
                    delete step.finishedAt;
                    if (step.chatId && isChatAbandonedByForceCancel(this.deps.store.db, step.chatId)) {
                        delete step.chatId;
                    }
                    updateAutomationStep(this.deps.store.db, runId, step);
                }
            }

            if (stored.run.rootChatId && isChatAbandonedByForceCancel(this.deps.store.db, stored.run.rootChatId)) {
                delete stored.run.rootChatId;
            }
            for (const [agentId, ref] of Object.entries(stored.runtimeState.agentChats)) {
                if (isChatAbandonedByForceCancel(this.deps.store.db, ref.chatId)) {
                    delete stored.runtimeState.agentChats[agentId];
                }
            }

            stored.runtimeState.activeSteps = {};
            delete stored.runtimeState.stoppingStartedAt;
            delete stored.runtimeState.cancelReason;
            delete stored.runtimeState.pendingStop;
            delete stored.runtimeState.timedOutReason;
            // One that failed before its steps has no place to work in yet.
            stored.run.state = stored.run.startedAt === undefined ? 'preparing' : 'running';
            delete stored.run.error;
            delete stored.run.waitingReason;
            delete stored.run.waitingChatId;
            delete stored.run.waitingStepId;
            delete stored.run.finishedAt;
            delete stored.run.cancelRequestedAt;
            if (timedOut) stored.run.workMs = 0;
            stored.run.workStartedAt = at;

            updateAutomationRun(this.deps.store.db, stored);
            const event = appendAutomationRunEvent(this.deps.store.db, runId, 'run.updated', stored.run, at);
            this.publishEvent(stored, event);
            return event.run;
        });

        this.launchRun(runId);
        return updated;
    }

    /* -------------------------- Step Tool Callbacks -------------------------- */

    /** Returns the active open step expecting `done`/`stop` for `chatId`, if any. */
    openStepForChat(chatId: string): { runId: AutomationRunId; stepId: string } | undefined {
        const chat = getChat(this.deps.store.db, chatId);
        if (!chat?.automationRunId) return undefined;
        const stored = getStoredAutomationRun(this.deps.store.db, chat.automationRunId);
        if (!stored || isTerminalAutomationRunState(stored.run.state)) return undefined;

        for (const activeStep of Object.values(stored.runtimeState.activeSteps)) {
            if (activeStep.chatId !== chatId) continue;
            if (activeStep.phase === 'starting') continue;
            // The agent does not know of a step whose message still waits, so its word is about something else.
            if (queueOf(chat).some(({ id }) => id === activeStep.queuedMessageId)) continue;
            // Threads finish when their turn ends and do not use done/stop.
            if (activeStep.kind === 'agent' && chat.parentChatId !== undefined) continue;
            if (activeStep.kind === 'script' && !activeStep.scriptHandedOff && activeStep.phase !== 'telling_agent') {
                continue;
            }
            return { runId: stored.run.id, stepId: activeStep.stepId };
        }
        return undefined;
    }

    /** Called by `clowdy automation done "<result>"` from the owning chat. */
    completeStep(chatId: string, result: string): { runId: AutomationRunId; stepId: string; result: string } {
        const trimmed = result.trim();
        if (!trimmed) throw invalid('Result cannot be empty');

        return this.deps.store.tx(() => {
            const open = this.openStepForChat(chatId);
            if (!open) {
                throw conflict('This chat has no open automation step waiting for done');
            }
            const stored = getStoredAutomationRun(this.deps.store.db, open.runId)!;
            if (
                stored.run.state === 'stopping' ||
                stored.run.cancelRequestedAt !== undefined ||
                stored.runtimeState.pendingStop !== undefined ||
                stored.runtimeState.timedOutReason !== undefined
            ) {
                throw conflict('This run is already stopping. End your turn.');
            }
            const activeStep = stored.runtimeState.activeSteps[open.stepId];
            if (!activeStep) {
                throw conflict('This chat has no open automation step waiting for done');
            }
            if (activeStep.acceptedResult !== undefined) {
                throw conflict('This step was already marked done. End your turn.');
            }
            if (activeStep.stopRequested !== undefined) {
                throw conflict('This run is already stopping. End your turn.');
            }

            const work = isChatWorking(this.deps, chatId, {
                ignoreSubtreeRoots: chatsOfOtherSteps(this.deps, stored, chatId),
            });
            const stepLabel = runStepDisplayName(stored.run, open.stepId);
            if (work.workingThreads.length > 0) {
                const names = work.workingThreads.map(thread => `"${thread.title}" (${thread.id})`).join(', ');
                throw conflict(
                    `Cannot finish step "${stepLabel}" while threads are still working: ${names}. Wait for them to finish or stop them first.`
                );
            }
            if (work.pendingNotices) {
                throw conflict(
                    `Cannot finish step "${stepLabel}" while thread reports are still on their way. Wait for them to arrive first.`
                );
            }
            if (work.workingWorkflows) {
                throw conflict(
                    `Cannot finish step "${stepLabel}" while workflows are still running. Wait for them to finish or stop them first.`
                );
            }
            if (work.pendingWorkflowNotices) {
                throw conflict(
                    `Cannot finish step "${stepLabel}" while workflow reports are still on their way. Wait for them to arrive first.`
                );
            }

            activeStep.acceptedResult = trimmed;
            updateAutomationRun(this.deps.store.db, stored);
            this.deps.store.afterCommit(() => {
                const live = this.active.get(open.runId);
                if (live) this.wake(live);
            });
            return { runId: open.runId, stepId: open.stepId, result: trimmed };
        });
    }

    /** Called by `clowdy automation stop "<reason>" [--failed]` from the owning chat. */
    stopRun(
        chatId: string,
        reason: string,
        failed = false
    ): { runId: AutomationRunId; stepId: string; state: 'succeeded' | 'failed'; reason: string } {
        const trimmed = reason.trim();
        if (!trimmed) throw invalid('Reason cannot be empty');

        return this.deps.store.tx(() => {
            const open = this.openStepForChat(chatId);
            if (!open) {
                throw conflict('This chat has no open automation step');
            }
            const stored = getStoredAutomationRun(this.deps.store.db, open.runId)!;
            if (
                stored.run.state === 'stopping' ||
                stored.run.cancelRequestedAt !== undefined ||
                stored.runtimeState.pendingStop !== undefined ||
                stored.runtimeState.timedOutReason !== undefined
            ) {
                throw conflict('This run is already stopping. End your turn.');
            }
            const activeStep = stored.runtimeState.activeSteps[open.stepId];
            if (!activeStep) {
                throw conflict('This chat has no open automation step');
            }
            if (activeStep.acceptedResult !== undefined) {
                throw conflict('This step was already marked done. End your turn.');
            }
            if (activeStep.stopRequested !== undefined) {
                throw conflict('This run is already stopping. End your turn.');
            }

            const at = this.now();
            activeStep.stopRequested = { reason: trimmed, failed };
            stored.runtimeState.pendingStop = {
                chatId,
                stepId: open.stepId,
                reason: trimmed,
                failed,
                requestedAt: at,
            };
            this.enterStoppingStateInTx(stored, at);
            this.deps.store.afterCommit(() => {
                const live = this.active.get(open.runId);
                if (live) {
                    live.controller.abort(new StopRequestedError(trimmed, failed, chatId, open.stepId));
                    for (const script of live.activeScripts.values()) script.kill();
                    this.wake(live);
                }
            });
            return {
                runId: open.runId,
                stepId: open.stepId,
                state: failed ? 'failed' : 'succeeded',
                reason: trimmed,
            };
        });
    }

    /**
     * Called from `sendMessage` when a real person writes in a chat (`!input.from`) or answers a question card.
     */
    personWrote(chatId: string): void {
        this.deps.store.tx(() => {
            recountAutomationMessages(this.deps.store.db, chatId);
            this.goOn(chatId);
        });
    }

    /** Resets the reminder streak and wakes a run that was waiting for a person with "stopped without a result". */
    goOn(chatId: string): void {
        this.deps.store.tx(() => {
            const chat = getChat(this.deps.store.db, chatId);
            if (!chat?.automationRunId) return;
            const stored = getStoredAutomationRun(this.deps.store.db, chat.automationRunId);
            if (!stored || isTerminalAutomationRunState(stored.run.state)) return;

            let touched = false;
            let resumedStep: AutomationStepRun | undefined;
            const at = this.now();

            for (const activeStep of Object.values(stored.runtimeState.activeSteps)) {
                if (activeStep.chatId !== chatId) continue;
                const step = stored.run.steps.find(candidate => candidate.stepId === activeStep.stepId);
                if (!step) continue;

                let stepTouched = false;
                if (step.reminders > 0) {
                    step.reminders = 0;
                    stepTouched = true;
                }
                if (step.state === 'waiting_user') {
                    if (activeStep.phase === 'starting') {
                        step.state = step.startedAt !== undefined ? 'running' : 'pending';
                        delete stored.runtimeState.activeSteps[activeStep.stepId];
                    } else {
                        step.state = 'running';
                        activeStep.phase = activeStep.scriptHandedOff ? 'telling_agent' : 'running';
                        delete activeStep.waitingReason;
                        delete activeStep.waitingChatId;
                    }
                    resumedStep = step;
                    stepTouched = true;
                }
                if (stepTouched) {
                    updateAutomationStep(this.deps.store.db, stored.run.id, step);
                    touched = true;
                }
            }

            if (!touched) return;

            this.recomputeRunStateInTx(stored, at);
            updateAutomationRun(this.deps.store.db, stored);
            const event = appendAutomationRunEvent(
                this.deps.store.db,
                stored.run.id,
                resumedStep ? 'step.updated' : 'run.updated',
                stored.run,
                at,
                resumedStep
            );
            this.publishEvent(stored, event);

            this.deps.store.afterCommit(() => {
                const live = this.active.get(stored.run.id);
                if (live) {
                    this.armWorkTimer(live);
                    this.wake(live);
                }
            });
        });
    }

    /** Somebody answered a question card in a chat. Called in the transaction that answers it, so what is known about the answer and the answer itself are never apart. */
    personAnswered(chatId: string, answer: Omit<StoredAutomationAnswer, 'at'>): void {
        this.deps.store.tx(() => {
            const runId = getChat(this.deps.store.db, chatId)?.automationRunId;
            if (!runId || !getStoredAutomationRun(this.deps.store.db, runId)) return;
            insertAutomationAnswer(this.deps.store.db, runId, { ...answer, at: this.now() });
            this.personWrote(chatId);
        });
    }

    /* -------------------------- Lifecycle & Recovery ------------------------- */

    /**
     * Recovers every non-terminal automation run after a daemon restart.
     * Runs with a persisted cancel, stop, or timeout intention are launched first so nothing resumes or
     * reuses their chat/worktree before their termination is confirmed.
     */
    recover(): number {
        this.removeOldLogs();
        this.logTimer = setInterval(() => this.removeOldLogs(), DAY_MS);
        this.logTimer.unref?.();
        this.clockTimer = setInterval(() => this.saveClocks(), this.clockSaveMs);
        this.clockTimer.unref?.();
        const activeRuns = listActiveAutomationRuns(this.deps.store.db);
        const hasStopIntention = (stored: StoredAutomationRun): boolean =>
            stored.run.cancelRequestedAt !== undefined ||
            stored.runtimeState.pendingStop !== undefined ||
            stored.runtimeState.timedOutReason !== undefined ||
            stored.run.state === 'stopping';

        const ordered = [
            ...activeRuns.filter(hasStopIntention),
            ...activeRuns.filter(stored => !hasStopIntention(stored)),
        ];

        for (const stored of ordered) {
            if (hasStopIntention(stored)) {
                const reason =
                    stored.runtimeState.cancelReason ??
                    stored.runtimeState.pendingStop?.reason ??
                    stored.runtimeState.timedOutReason ??
                    'Cancelled';
                const chatIds = this.allChatIdsOfRun(stored);
                this.purgePendingNoticesAndWorkflows(stored.run.id, chatIds, reason);
            } else {
                this.skipDowntime(stored);
            }
            this.markCutOffUsage(stored);
            this.launchRun(stored.run.id);
        }
        return ordered.length;
    }

    /**
     * The time without the daemon is no work. Nothing tells when it was killed but the clock itself, which was last saved then (`saveClocks`): whatever else the run has written
     * may come from this start of the daemon.
     */
    private skipDowntime(stored: StoredAutomationRun): void {
        const { run } = stored;
        if (run.workStartedAt === undefined) return;
        const at = this.now();
        this.skipTimeInTx(stored, Math.max(0, at - run.workStartedAt), at);
        run.workStartedAt = at;
        updateAutomationRun(this.deps.store.db, stored);
    }

    /** Nobody tells what a turn used that the end of the daemon cut off, so the numbers of its step are not whole. */
    private markCutOffUsage(stored: StoredAutomationRun): void {
        const { store } = this.deps;
        for (const chatId of this.allChatIdsOfRun(stored)) {
            const turnId = getChat(store.db, chatId)?.orchestratorRunId;
            if (turnId && getRun(store.db, turnId)?.status === 'interrupted') countStepUsage(store, chatId, {});
        }
    }

    /** Takes time without work out of the open steps, so they are as long as the work in them. */
    private skipTimeInTx({ run, runtimeState }: StoredAutomationRun, ms: number, at: number): void {
        for (const active of Object.values(runtimeState.activeSteps)) {
            if (active.backgroundSince !== undefined)
                active.backgroundSince = Math.min(at, active.backgroundSince + ms);
            const step = run.steps.find(candidate => candidate.stepId === active.stepId);
            if (step?.startedAt === undefined || step.finishedAt !== undefined) continue;
            step.startedAt = Math.min(at, step.startedAt + ms);
            updateAutomationStep(this.deps.store.db, run.id, step);
        }
    }

    /**
     * The work since the clock was last saved. It is saved on every tick, so a gap much longer than a tick means the computer slept, and one tick is the most that was work.
     */
    private workSinceSaved(run: AutomationRun, at: number): number {
        const gap = run.workStartedAt === undefined ? 0 : Math.max(0, at - run.workStartedAt);
        return gap > 2 * this.clockSaveMs ? this.clockSaveMs : gap;
    }

    /** Adds the work since the clock was last saved, and tells whether it took a sleep out of the steps. */
    private countWorkInTx(stored: StoredAutomationRun, at: number): boolean {
        const { run } = stored;
        if (run.workStartedAt === undefined) return false;
        const worked = this.workSinceSaved(run, at);
        const slept = at - run.workStartedAt - worked;
        if (slept > 0) this.skipTimeInTx(stored, slept, at);
        run.workMs += worked;
        run.workStartedAt = at;
        return slept > 0;
    }

    /** Stops live timers and running scripts cleanly on daemon shutdown without failing runs so restart recovers them. */
    async shutdown(): Promise<void> {
        this.stopped = true;
        clearInterval(this.logTimer);
        clearInterval(this.clockTimer);
        this.unsubscribeStore();
        this.deps.runs.onUsage = this.previousUsage;
        this.deps.driver.onTurnEnd = this.previousTurnEnd;
        this.deps.notices.onFlushed = this.previousNoticeFlushed;

        const running = [...this.active.values()];
        for (const live of running) {
            live.mode = 'shutdown';
            if (live.workTimer) clearTimeout(live.workTimer);
            live.forceStopController.abort(new ShutdownError());
            live.controller.abort(new ShutdownError());
            for (const script of live.activeScripts.values()) script.kill();
            this.wake(live);
        }

        await Promise.allSettled(running.map(live => live.done));
    }

    /* ------------------------------ Execution Loop --------------------------- */

    private launchRun(runId: AutomationRunId): void {
        if (this.stopped || this.active.has(runId)) return;
        const live: LiveAutomationRun = {
            runId,
            controller: new AbortController(),
            forceStopController: new AbortController(),
            mode: 'running',
            activeScripts: new Map(),
            chatLocks: new Map(),
            wakeups: new Set(),
            done: Promise.resolve(),
        };
        this.active.set(runId, live);
        live.done = this.driveRun(live).finally(() => {
            if (live.workTimer) clearTimeout(live.workTimer);
            if (this.active.get(runId) === live) {
                this.active.delete(runId);
            }
        });
    }

    private async driveRun(live: LiveAutomationRun): Promise<void> {
        const { runId } = live;
        try {
            const stored = getStoredAutomationRun(this.deps.store.db, runId);
            if (!stored || isTerminalAutomationRunState(stored.run.state)) return;

            if (await this.resumePersistedStoppingIntention(live, stored)) {
                return;
            }

            if (stored.run.state === 'queued' || stored.run.state === 'preparing') {
                await this.prepareRun(live);
            }

            const ready = getStoredAutomationRun(this.deps.store.db, runId);
            if (!ready || isTerminalAutomationRunState(ready.run.state)) return;
            if (await this.resumePersistedStoppingIntention(live, ready)) {
                return;
            }

            this.armWorkTimer(live);

            const initialLane: LaneContext = {
                folderPath: ready.run.worktreePath ?? ready.run.folderPath,
                ...(ready.run.workspaceId && { workspaceId: ready.run.workspaceId }),
                recentAgents: [],
            };

            await this.runSequence(live, ready.run.snapshot.flow, initialLane, live.controller.signal);

            const finalStored = getStoredAutomationRun(this.deps.store.db, runId);
            if (!finalStored || isTerminalAutomationRunState(finalStored.run.state)) return;
            if (await this.resumePersistedStoppingIntention(live, finalStored)) {
                return;
            }

            // A later step worked with the failure of a thread it was told of. One that nobody was told of is the failure of the run.
            const told = finalStored.runtimeState.toldFailures ?? [];
            const failedStep = finalStored.run.steps.find(
                ({ state, stepId }) => state === 'failed' && !told.includes(stepId)
            );
            if (failedStep) {
                this.finalizeRun(runId, 'failed', {
                    error: failedStep.error ?? `Step "${stepDisplayName(failedStep)}" failed`,
                });
            } else {
                const lastResult = [...finalStored.run.steps].reverse().find(step => step.result)?.result;
                this.finalizeRun(runId, 'succeeded', { ...(lastResult && { result: lastResult }) });
            }
        } catch (error) {
            if (error instanceof ShutdownError || this.isShuttingDown(live)) {
                this.saveClock(runId);
                return;
            }
            if (this.isForceCancelled(live)) {
                this.finalizeRun(runId, 'cancelled', {
                    error: live.forceCancelReason ?? 'Cancelled while stopping: something may still be running',
                    abandoned: true,
                });
                return;
            }
            const current = getStoredAutomationRun(this.deps.store.db, runId);
            if (!current || isTerminalAutomationRunState(current.run.state)) return;

            try {
                if (
                    current.run.cancelRequestedAt !== undefined ||
                    error instanceof CancelledError ||
                    live.mode === 'cancelling'
                ) {
                    const reason =
                        current.runtimeState.cancelReason ?? (error instanceof Error ? error.message : 'Cancelled');
                    this.persistCancelIntention(runId, reason);
                    await this.finishStoppingRun(live, { kind: 'cancel', reason });
                    return;
                }
                if (error instanceof StopRequestedError || current.runtimeState.pendingStop) {
                    const stop: AutomationPendingStop = current.runtimeState.pendingStop ?? {
                        chatId: error instanceof StopRequestedError ? (error.chatId ?? '') : '',
                        stepId: error instanceof StopRequestedError ? (error.stepId ?? '') : '',
                        reason: error instanceof StopRequestedError ? error.reason : 'Stopped',
                        failed: error instanceof StopRequestedError ? error.failed : false,
                        requestedAt: this.now(),
                    };
                    await this.finishStoppingRun(live, { kind: 'stop', stop });
                    return;
                }
                if (error instanceof TimeLimitError || current.runtimeState.timedOutReason) {
                    const reason = current.runtimeState.timedOutReason ?? (error as Error).message;
                    this.persistTimeoutIntention(runId, reason);
                    await this.finishStoppingRun(live, { kind: 'timeout', reason });
                    return;
                }

                const reason = errorMessage(error);
                // Cloud gets a reason in our own words (`report.ts`), so the whole one is here.
                console.warn(`[clowdy] automation run ${runId} failed: ${reason}`);
                await this.finishStoppingRun(live, { kind: 'error', reason });
            } catch (stopError) {
                if (stopError instanceof ShutdownError || this.isShuttingDown(live)) {
                    this.saveClock(runId);
                    return;
                }
                throw stopError;
            }
        }
    }

    private async resumePersistedStoppingIntention(
        live: LiveAutomationRun,
        stored: StoredAutomationRun
    ): Promise<boolean> {
        if (stored.run.cancelRequestedAt !== undefined) {
            const reason = stored.runtimeState.cancelReason ?? 'Cancelled';
            this.persistCancelIntention(live.runId, reason);
            await this.finishStoppingRun(live, { kind: 'cancel', reason });
            return true;
        }
        if (stored.runtimeState.pendingStop) {
            await this.finishStoppingRun(live, { kind: 'stop', stop: stored.runtimeState.pendingStop });
            return true;
        }
        if (stored.runtimeState.timedOutReason) {
            await this.finishStoppingRun(live, { kind: 'timeout', reason: stored.runtimeState.timedOutReason });
            return true;
        }
        if (stored.run.state === 'stopping') {
            const reason = stored.run.error ?? 'Stopped';
            await this.finishStoppingRun(live, { kind: 'error', reason });
            return true;
        }
        const maxMs = this.runLimitMsOf(stored.run);
        const activeMs =
            stored.run.workMs + (stored.run.state === 'waiting_user' ? 0 : this.workSinceSaved(stored.run, this.now()));
        if (activeMs >= maxMs) {
            const reason = `Automation run exceeded its work time limit of ${maxMs} ms`;
            this.persistTimeoutIntention(live.runId, reason);
            await this.finishStoppingRun(live, { kind: 'timeout', reason });
            return true;
        }
        return false;
    }

    private async prepareRun(live: LiveAutomationRun): Promise<void> {
        const { runId } = live;
        const stored = getStoredAutomationRun(this.deps.store.db, runId);
        if (!stored) return;

        const { document, projectId, subject } = {
            document: stored.run.snapshot,
            projectId: stored.run.projectId,
            subject: stored.run.subject,
        };
        const shouldCancelPrevious = document.where?.chat === 'same' || document.where?.overlap === 'cancel';
        const myOrder = stored.createdOrder;

        if (shouldCancelPrevious) {
            // Only cancel strictly older runs of this `(projectId, subject, actAs)`: an earlier run never cancels a newer one.
            const older = listActiveAutomationRuns(this.deps.store.db, {
                projectId,
                subject,
                actAs: stored.actAs,
                matchActAs: true,
            }).filter(other => other.run.id !== runId && other.createdOrder < myOrder);
            for (const other of older) {
                this.checkSignal(live);
                this.setWaitingReason(runId, 'Waiting for the previous run to stop');
                await this.raceAbort(
                    this.cancel(other.run.id, 'A newer run replaced this one', { allowForce: false }),
                    live.controller.signal
                );
            }

            // Even if the previous run with a chat already finished (e.g. a person is chatting in its root chat),
            // do not leave `preparing` until its active work and pending reports have settled.
            const previousRun = latestSubjectRunWithChat(
                this.deps.store.db,
                projectId,
                subject,
                stored.actAs,
                runId,
                myOrder
            );
            if (previousRun) {
                const prevRoots = this.rootChatIdsOfRun(previousRun);
                for (;;) {
                    this.checkSignal(live);
                    const workingChatId = [...prevRoots].find(chatId => isChatWorking(this.deps, chatId).working);
                    if (!workingChatId) break;
                    const workingChat = getChat(this.deps.store.db, workingChatId);
                    this.setWaitingReason(
                        runId,
                        workingChat?.title
                            ? `Waiting for "${workingChat.title}" to finish its current turn`
                            : 'Waiting for the previous chat to finish its current turn'
                    );
                    await this.waitForWake(live, live.controller.signal, 100);
                }
            }
        }

        this.checkSignal(live);

        let reusedRootChatId: string | undefined;
        let reusedWorkspaceId: string | undefined;
        let reusedWorktreePath: string | undefined;

        if (document.where?.chat === 'same') {
            const previous = latestSubjectRootChat(
                this.deps.store.db,
                projectId,
                subject,
                stored.actAs,
                runId,
                myOrder
            );
            if (previous) {
                const prevChat = getChat(this.deps.store.db, previous.rootChatId);
                if (
                    prevChat &&
                    prevChat.archivedAt === undefined &&
                    sameChatOwner(getChatOwner(this.deps.store.db, prevChat.id), stored.actAs)
                ) {
                    reusedRootChatId = prevChat.id;
                    reusedWorkspaceId = prevChat.workspace?.id ?? previous.workspaceId;
                    reusedWorktreePath = prevChat.workspace?.path ?? previous.worktreePath;
                }
            }
        }

        this.checkSignal(live);

        const isFolderUsed = document.where?.checkout === 'existing' || (await this.worksInFolder(stored.run));
        const { checkout } = stored.run;
        const root = checkout && (await workingTreeRoot(stored.run.folderPath));
        if (checkout && root)
            await this.raceAbort(
                fetchCheckout(root, checkout, this.deps.gitNetwork, live.controller.signal),
                live.controller.signal
            );
        // The code of a fork can run commands as soon as it is checked out, and a folder of the person is not ours to move.
        const kept = reusedWorkspaceId ? getWorkspace(this.deps.store.db, reusedWorkspaceId) : undefined;
        const isOurs = reusedRootChatId ? Boolean(kept?.managed && kept.branch) : !isFolderUsed;
        const isCheckedOut = Boolean(checkout && root && !checkout.isForeign && isOurs);
        if (isCheckedOut && kept) await moveToCheckout(root!, kept.path, kept.branch!, checkout!);

        this.checkSignal(live);

        let workspaceId = reusedWorkspaceId ?? stored.run.workspaceId;
        let worktreePath = reusedWorktreePath ?? stored.run.worktreePath;

        if (!reusedRootChatId && !workspaceId && !isFolderUsed) {
            const project = requireProject(this.deps.store, projectId);
            const branchPrefix =
                cachedSpaceBranchPrefix(this.deps.config.dataDir, project.id) ?? readBranchPrefix(this.deps.store.db);
            const branchName = `auto-${slugBranchPart(runId.slice(-8), 16)}`;
            const created = await createStandaloneWorktree(
                this.deps.store,
                this.deps.config,
                project,
                {
                    folderId: stored.run.folderId,
                    branchName,
                    branchPrefix,
                    ...(this.deps.gitNetwork && { network: this.deps.gitNetwork }),
                    ...(checkout && {
                        start: {
                            base: `origin/${checkout.base}`,
                            ...(isCheckedOut && { commit: checkout.commit }),
                        },
                    }),
                },
                stored.actAs
            );
            const record = listWorkspacesOfProject(this.deps.store.db, project.id).find(ws =>
                samePlace(ws.path, created.path)
            );
            workspaceId = record?.id;
            worktreePath = created.path;
            if (isCheckedOut) await standOnCheckout(created.path, created.branch, checkout!);
        }

        this.checkSignal(live);

        this.deps.store.tx(() => {
            const current = getStoredAutomationRun(this.deps.store.db, runId);
            if (!current || isTerminalAutomationRunState(current.run.state)) return;
            const at = this.now();
            current.replacesRunId = undefined;
            if (reusedRootChatId) current.run.rootChatId = reusedRootChatId;
            if (workspaceId) current.run.workspaceId = workspaceId;
            if (worktreePath) current.run.worktreePath = worktreePath;
            if (checkout && isCheckedOut) {
                current.runtimeState.checkout = { ...checkout, isCheckedOut: true };
                current.run.checkout = current.runtimeState.checkout;
            }
            current.run.state = 'running';
            delete current.run.waitingReason;
            current.run.startedAt = current.run.startedAt ?? at;
            current.run.workStartedAt = at;
            updateAutomationRun(this.deps.store.db, current);
            const event = appendAutomationRunEvent(this.deps.store.db, runId, 'run.updated', current.run, at);
            this.publishEvent(current, event);
        });
    }

    /**
     * A repository without a commit has nothing to make a worktree from, and its first commit may be the very work. The same goes for a folder without a repository, unless
     * the document asks for a worktree by name. A `.git` that git cannot read is an error and not such a folder.
     */
    private async worksInFolder(run: AutomationRun): Promise<boolean> {
        const folder = requireProject(this.deps.store, run.projectId).folders.find(({ id }) => id === run.folderId);
        if (!folder) return false;
        const repository = await readRepository(folder);
        const isPlain = !repository.root && !existsSync(join(folder.path, '.git'));
        return hasNoCommit(repository) || (isPlain && run.snapshot.where?.checkout === undefined);
    }

    private async runSequence(
        live: LiveAutomationRun,
        items: readonly AutomationFlowItem[],
        lane: LaneContext,
        signal: AbortSignal
    ): Promise<void> {
        let currentLane: LaneContext = { ...lane, recentAgents: [...lane.recentAgents] };
        for (const item of items) {
            this.checkSignal(live, signal);
            if (isAgentStep(item)) {
                currentLane = await executeAgentStep(this.stepRuntime, live, item, currentLane, signal);
            } else if (isScriptStep(item)) {
                await executeScriptStep(this.stepRuntime, live, item, currentLane, signal);
            } else if (isParallelBlock(item)) {
                await this.executeParallelBlock(live, item.parallel, currentLane, signal);
                const stored = getStoredAutomationRun(this.deps.store.db, live.runId);
                if (stored) {
                    for (const id of Object.keys(stored.runtimeState.agentChats)) {
                        if (!currentLane.recentAgents.includes(id)) currentLane.recentAgents.push(id);
                    }
                }
            }
        }
    }

    private async executeParallelBlock(
        live: LiveAutomationRun,
        lanes: readonly (AutomationFlowItem | AutomationFlowItem[])[],
        enclosingLane: LaneContext,
        parentSignal: AbortSignal
    ): Promise<void> {
        const blockAbort = new AbortController();
        const combined = AbortSignal.any([parentSignal, blockAbort.signal]);
        let firstError: unknown;

        const results = await Promise.allSettled(
            lanes.map(async lane => {
                const branchLane: LaneContext = {
                    folderPath: enclosingLane.folderPath,
                    ...(enclosingLane.workspaceId && { workspaceId: enclosingLane.workspaceId }),
                    recentAgents: [...enclosingLane.recentAgents],
                };
                try {
                    await this.runSequence(live, laneItems(lane), branchLane, combined);
                } catch (error) {
                    if (firstError === undefined) {
                        firstError = error;
                        blockAbort.abort(error);
                    }
                    throw error;
                }
            })
        );

        if (firstError !== undefined) {
            throw firstError;
        }
        for (const res of results) {
            if (res.status === 'rejected') throw res.reason;
        }
    }

    /* ----------------------------- State Helpers ----------------------------- */

    /** The one way a step changes: the run is what its steps make of it, and its clock runs while one of them works. */
    private changeStep(live: LiveAutomationRun, stepId: string, change: StepChange): void {
        const { runId } = live;
        this.deps.store.tx(() => {
            const stored = getStoredAutomationRun(this.deps.store.db, runId);
            const row = stored?.run.steps.find(candidate => candidate.stepId === stepId);
            if (!stored || !row) return;
            const at = this.now();
            const wasWaiting = stored.run.state === 'waiting_user';
            // The clock is saved with the step, so a kill leaves the run as long as its steps.
            const hasSlept = this.countWorkInTx(stored, at);
            if (change({ stored, row, active: stored.runtimeState.activeSteps[stepId], at }) === false) {
                if (hasSlept) updateAutomationRun(this.deps.store.db, stored);
                return;
            }
            updateAutomationStep(this.deps.store.db, runId, row);
            this.recomputeRunStateInTx(stored, at);
            updateAutomationRun(this.deps.store.db, stored);
            const type: AutomationProgressEventType =
                stored.run.state === 'waiting_user' && (!wasWaiting || row.state === 'waiting_user')
                    ? 'run.waiting'
                    : 'step.updated';
            const event = appendAutomationRunEvent(this.deps.store.db, runId, type, stored.run, at, row);
            this.publishEvent(stored, event);
            this.deps.store.afterCommit(() => this.armWorkTimer(live));
        });
    }

    private markStepRetrying(live: LiveAutomationRun, stepId: string, error: string): void {
        this.changeStep(live, stepId, ({ row, active }) => {
            if (!active) return false;
            row.state = 'retrying';
            row.error = error;
            active.phase = 'retrying';
        });
    }

    private enterWaitingUser(
        live: LiveAutomationRun,
        stepId: string,
        chatId: string,
        reason: string,
        askedIn: string = chatId
    ): void {
        this.changeStep(live, stepId, ({ stored, row, at }) => {
            const active = (stored.runtimeState.activeSteps[stepId] ??= {
                stepId,
                kind: row.kind,
                chatId,
                phase: 'starting',
            });
            const wasAskedIn = row.state === 'waiting_user' ? (active.waitingChatId ?? active.chatId) : undefined;
            if (wasAskedIn === askedIn && active.waitingReason === reason) return false;
            if (wasAskedIn !== askedIn) active.waitingSince = at;
            row.state = 'waiting_user';
            if (active.phase !== 'starting') active.phase = 'waiting_user';
            active.chatId = chatId;
            active.waitingReason = reason;
            active.waitingChatId = askedIn === chatId ? undefined : askedIn;
        });
    }

    private leaveWaitingUser(live: LiveAutomationRun, stepId: string): void {
        this.changeStep(live, stepId, ({ stored, row, active }) => {
            if (!active || row.state !== 'waiting_user') return false;
            if (active.phase === 'starting') {
                row.state = row.startedAt !== undefined ? 'running' : 'pending';
                delete stored.runtimeState.activeSteps[stepId];
                return;
            }
            row.state = 'running';
            active.phase = active.scriptHandedOff ? 'telling_agent' : 'running';
            delete active.waitingReason;
            delete active.waitingChatId;
        });
    }

    private completeStepRow(live: LiveAutomationRun, stepId: string, result: string): void {
        this.changeStep(live, stepId, ({ stored, row, at }) => {
            row.state = 'succeeded';
            row.result = result;
            delete row.error;
            row.finishedAt = at;
            delete stored.runtimeState.activeSteps[stepId];
        });
    }

    private failStepRow(
        live: LiveAutomationRun,
        stepId: string,
        error: string,
        { goesOn = false }: { goesOn?: boolean } = {}
    ): void {
        this.changeStep(live, stepId, ({ stored, row, at }) => {
            row.state = 'failed';
            row.error = error;
            row.finishedAt = at;
            delete stored.runtimeState.activeSteps[stepId];
            if (goesOn) stored.runtimeState.failedThreads = [...(stored.runtimeState.failedThreads ?? []), stepId];
        });
    }

    private recomputeRunStateInTx(stored: StoredAutomationRun, at: number): void {
        if (isTerminalAutomationRunState(stored.run.state) || stored.run.state === 'stopping') return;
        const activeIds = Object.keys(stored.runtimeState.activeSteps);
        const activeRows = activeIds
            .map(id => stored.run.steps.find(step => step.stepId === id))
            .filter((step): step is AutomationStepRun => step !== undefined);

        let nextState: AutomationRunState = 'running';
        if (activeRows.length > 0 && activeRows.every(step => step.state === 'waiting_user')) {
            nextState = 'waiting_user';
        } else if (activeRows.length > 0 && activeRows.every(step => step.state === 'retrying')) {
            nextState = 'retrying';
        }

        const firstWaiting = stored.run.steps.find(
            step => step.state === 'waiting_user' && stored.runtimeState.activeSteps[step.stepId] !== undefined
        );
        if (firstWaiting) {
            const active = stored.runtimeState.activeSteps[firstWaiting.stepId]!;
            stored.run.waitingStepId = firstWaiting.stepId;
            stored.run.waitingChatId = active.waitingChatId ?? active.chatId ?? firstWaiting.chatId;
            stored.run.waitingReason = active.waitingReason ?? 'Waiting for your answer';
        } else {
            delete stored.run.waitingStepId;
            delete stored.run.waitingChatId;
            const firstExplained = stored.run.steps.find(
                step => stored.runtimeState.activeSteps[step.stepId]?.waitingReason !== undefined
            );
            if (firstExplained) {
                stored.run.waitingReason = stored.runtimeState.activeSteps[firstExplained.stepId]!.waitingReason;
            } else {
                delete stored.run.waitingReason;
            }
        }

        if (nextState === 'waiting_user') {
            this.countWorkInTx(stored, at);
            delete stored.run.workStartedAt;
        } else {
            stored.run.workStartedAt = stored.run.workStartedAt ?? at;
        }
        stored.run.state = nextState;
    }

    private enterStoppingStateInTx(stored: StoredAutomationRun, at: number): void {
        if (isTerminalAutomationRunState(stored.run.state)) return;
        this.countWorkInTx(stored, at);
        delete stored.run.workStartedAt;
        const changed = stored.run.state !== 'stopping';
        stored.run.state = 'stopping';
        stored.runtimeState.stoppingStartedAt = stored.runtimeState.stoppingStartedAt ?? at;
        if (changed) {
            delete stored.run.waitingReason;
        }
        delete stored.run.waitingChatId;
        delete stored.run.waitingStepId;
        updateAutomationRun(this.deps.store.db, stored);
        if (changed) {
            const event = appendAutomationRunEvent(this.deps.store.db, stored.run.id, 'run.updated', stored.run, at);
            this.publishEvent(stored, event);
        }
    }

    /** Updates or clears one step's waiting reason so a lane never clobbers another lane's reason. */
    private setStepWaitingReason(live: LiveAutomationRun, stepId: string, reason: string | undefined): void {
        const { runId } = live;
        const at = this.now();
        this.deps.store.tx(() => {
            const current = getStoredAutomationRun(this.deps.store.db, runId);
            if (!current || isTerminalAutomationRunState(current.run.state)) return;
            if (current.run.state === 'stopping') {
                if (reason !== undefined && current.run.waitingReason !== reason) {
                    current.run.waitingReason = reason;
                    updateAutomationRun(this.deps.store.db, current);
                    const event = appendAutomationRunEvent(this.deps.store.db, runId, 'run.updated', current.run, at);
                    this.publishEvent(current, event);
                }
                return;
            }
            const active = current.runtimeState.activeSteps[stepId];
            if (!active) return;
            const row = current.run.steps.find(candidate => candidate.stepId === stepId);
            if (row?.state === 'waiting_user') return;
            if (active.waitingReason === reason) return;
            const prevRunReason = current.run.waitingReason;
            if (reason === undefined) delete active.waitingReason;
            else active.waitingReason = reason;
            this.recomputeRunStateInTx(current, at);
            updateAutomationRun(this.deps.store.db, current);
            if (current.run.waitingReason !== prevRunReason) {
                const event = appendAutomationRunEvent(this.deps.store.db, runId, 'run.updated', current.run, at);
                this.publishEvent(current, event);
            }
        });
    }

    /** Updates or clears the run's plain-words waiting reason during run-level waits (`preparing` or `stopping`). */
    private setWaitingReason(runId: AutomationRunId, reason: string | undefined): void {
        const at = this.now();
        this.deps.store.tx(() => {
            const current = getStoredAutomationRun(this.deps.store.db, runId);
            if (!current || isTerminalAutomationRunState(current.run.state)) return;
            if (reason === undefined) {
                if (current.run.state === 'waiting_user') return;
                if (current.run.waitingReason === undefined) return;
                delete current.run.waitingReason;
            } else {
                if (current.run.waitingReason === reason) return;
                current.run.waitingReason = reason;
            }
            updateAutomationRun(this.deps.store.db, current);
            const event = appendAutomationRunEvent(this.deps.store.db, runId, 'run.updated', current.run, at);
            this.publishEvent(current, event);
        });
    }

    private persistCancelIntention(runId: AutomationRunId, reason: string): void {
        const at = this.now();
        this.deps.store.tx(() => {
            const current = getStoredAutomationRun(this.deps.store.db, runId);
            if (!current || isTerminalAutomationRunState(current.run.state)) return;
            current.run.cancelRequestedAt = current.run.cancelRequestedAt ?? at;
            current.runtimeState.cancelReason = current.runtimeState.cancelReason ?? reason;
            this.enterStoppingStateInTx(current, at);
        });
    }

    private persistTimeoutIntention(runId: AutomationRunId, reason: string): void {
        const at = this.now();
        this.deps.store.tx(() => {
            const current = getStoredAutomationRun(this.deps.store.db, runId);
            if (!current || isTerminalAutomationRunState(current.run.state)) return;
            current.runtimeState.timedOutReason = current.runtimeState.timedOutReason ?? reason;
            this.enterStoppingStateInTx(current, at);
        });
    }

    private saveClocks(): void {
        for (const runId of this.active.keys()) this.saveClock(runId);
    }

    /** Counts the work so far. A kill of the daemon loses only what came after. */
    private saveClock(runId: AutomationRunId): void {
        try {
            this.deps.store.tx(() => {
                const current = getStoredAutomationRun(this.deps.store.db, runId);
                if (current?.run.workStartedAt === undefined) return;
                this.countWorkInTx(current, this.now());
                updateAutomationRun(this.deps.store.db, current);
            });
        } catch {
            // Store may already be closing during shutdown.
        }
    }

    private finalizeRun(
        runId: AutomationRunId,
        state: 'succeeded' | 'failed' | 'cancelled',
        outcome: { result?: string; error?: string; abandoned?: boolean }
    ): void {
        const finishingLive = this.active.get(runId);
        this.deps.store.tx(() => {
            const current = getStoredAutomationRun(this.deps.store.db, runId);
            if (!current || isTerminalAutomationRunState(current.run.state)) return;

            const at = this.now();
            this.countWorkInTx(current, at);
            delete current.run.workStartedAt;

            const pendingStop = current.runtimeState.pendingStop;
            const hasAlreadyFailedStep = current.run.steps.some(step => step.state === 'failed');
            for (const step of current.run.steps) {
                const active = current.runtimeState.activeSteps[step.stepId];
                const stopChoice =
                    active?.stopRequested ??
                    (pendingStop && pendingStop.stepId === step.stepId
                        ? { reason: pendingStop.reason, failed: pendingStop.failed }
                        : undefined);
                if (stopChoice && state !== 'cancelled') {
                    step.state = stopChoice.failed ? 'failed' : 'succeeded';
                    if (stopChoice.failed) {
                        step.error = stopChoice.reason;
                        current.runtimeState.statedFailure = stopChoice.reason;
                    } else step.result = stopChoice.reason;
                    step.finishedAt = at;
                    updateAutomationStep(this.deps.store.db, runId, step);
                    continue;
                }
                if (active?.acceptedResult !== undefined) {
                    step.state = 'succeeded';
                    step.result = active.acceptedResult;
                    delete step.error;
                    step.finishedAt = step.finishedAt ?? at;
                    updateAutomationStep(this.deps.store.db, runId, step);
                    continue;
                }
                if (step.state === 'running' || step.state === 'waiting_user' || step.state === 'retrying') {
                    step.state = state === 'cancelled' || pendingStop || hasAlreadyFailedStep ? 'cancelled' : 'failed';
                    if (outcome.error && !step.error && step.state === 'failed') step.error = outcome.error;
                    step.finishedAt = at;
                    updateAutomationStep(this.deps.store.db, runId, step);
                } else if (step.state === 'pending') {
                    step.state = state === 'cancelled' ? 'cancelled' : 'skipped';
                    updateAutomationStep(this.deps.store.db, runId, step);
                }
            }

            current.runtimeState.activeSteps = {};
            if (outcome.abandoned) {
                current.runtimeState.abandonedOnForceCancel = true;
            }
            // Drop any remaining queued messages of this run (leaving person messages and queue pauses intact).
            this.dropQueuedMessagesOfRunInTx(runId, this.allChatIdsOfRun(current));
            delete current.runtimeState.stoppingStartedAt;
            delete current.runtimeState.cancelReason;
            delete current.runtimeState.pendingStop;
            delete current.runtimeState.timedOutReason;
            current.run.state = state;
            delete current.run.waitingReason;
            delete current.run.waitingChatId;
            delete current.run.waitingStepId;
            if (outcome.result !== undefined) current.run.result = outcome.result;
            if (outcome.error !== undefined) current.run.error = outcome.error;
            current.run.finishedAt = at;

            updateAutomationRun(this.deps.store.db, current);
            const event = appendAutomationRunEvent(this.deps.store.db, runId, 'run.finished', current.run, at);
            // Release the active slot before `run.finished` listeners fire so a synchronous `retry(runId)` starts.
            this.deps.store.afterCommit(() => {
                if (finishingLive && this.active.get(runId) === finishingLive) {
                    if (finishingLive.workTimer) {
                        clearTimeout(finishingLive.workTimer);
                        finishingLive.workTimer = undefined;
                    }
                    this.active.delete(runId);
                }
            });
            this.publishEvent(current, event);
        });
    }

    /* ---------------------------- Timers & Stopping -------------------------- */

    private runLimitMsOf(run: AutomationRun): number {
        return (
            this.runTimeoutMsOverride ?? (run.snapshot.limits?.run_minutes ?? DEFAULT_AUTOMATION_RUN_MINUTES) * 60_000
        );
    }

    private armWorkTimer(live: LiveAutomationRun): void {
        if (live.workTimer) {
            clearTimeout(live.workTimer);
            live.workTimer = undefined;
        }
        const stored = getStoredAutomationRun(this.deps.store.db, live.runId);
        if (!stored || isTerminalAutomationRunState(stored.run.state) || stored.run.state === 'stopping') return;
        if (stored.run.state === 'waiting_user' || stored.run.workStartedAt === undefined) return;

        const maxMs = this.runLimitMsOf(stored.run);
        const elapsed = stored.run.workMs + this.workSinceSaved(stored.run, this.now());
        const remaining = Math.max(0, maxMs - elapsed);

        live.workTimer = setTimeout(() => {
            live.workTimer = undefined;
            if (live.mode !== 'running') return;
            const latest = getStoredAutomationRun(this.deps.store.db, live.runId);
            if (
                !latest ||
                isTerminalAutomationRunState(latest.run.state) ||
                latest.run.state === 'waiting_user' ||
                latest.run.state === 'stopping'
            ) {
                return;
            }
            // On some systems a timer goes on while the computer sleeps, and then it is early.
            if (latest.run.workMs + this.workSinceSaved(latest.run, this.now()) < maxMs) {
                this.armWorkTimer(live);
                return;
            }
            const reason = `Automation run exceeded its work time limit of ${maxMs} ms`;
            this.persistTimeoutIntention(live.runId, reason);
            live.controller.abort(new TimeLimitError(reason));
            for (const script of live.activeScripts.values()) script.kill();
            this.wake(live);
        }, remaining);
        live.workTimer.unref?.();
    }

    /**
     * Unified stopping state machine for cancel, `automation stop`, timeout, and fatal errors.
     * Keeps the run visibly in `stopping` and never finalizes until every script process tree and
     * every chat session (including descendants) is confirmed stopped.
     */
    private async finishStoppingRun(
        live: LiveAutomationRun,
        intention:
            | { kind: 'cancel'; reason: string }
            | { kind: 'stop'; stop: AutomationPendingStop }
            | { kind: 'timeout'; reason: string }
            | { kind: 'error'; reason: string }
    ): Promise<void> {
        const { runId } = live;
        const at = this.now();
        this.deps.store.tx(() => {
            const current = getStoredAutomationRun(this.deps.store.db, runId);
            if (current && !isTerminalAutomationRunState(current.run.state)) {
                // The other reasons are saved by whoever asked for the stop.
                if (intention.kind === 'error') current.run.error = intention.reason;
                this.enterStoppingStateInTx(current, at);
            }
        });

        for (const script of live.activeScripts.values()) script.kill();
        await this.killSurvivingScriptsOfRun(live, runId);

        if (this.isForceCancelled(live)) {
            this.finalizeRun(runId, 'cancelled', {
                error: live.forceCancelReason ?? 'Cancelled while stopping: something may still be running',
                abandoned: true,
            });
            return;
        }

        if (intention.kind === 'stop') {
            const { stop } = intention;
            const callingTree = new Set<string>();
            if (stop.chatId) {
                callingTree.add(stop.chatId);
                for (const desc of listChatDescendants(this.deps.store.db, stop.chatId)) {
                    if (desc.chat.automationRunId === runId) {
                        callingTree.add(desc.chat.id);
                    }
                }
            }

            await this.stopChatsOfRun(live, runId, stop.reason, callingTree);

            if (stop.chatId && !this.isForceCancelled(live)) {
                await this.waitOrCancelCallingChatTree(live, stop.chatId, stop.reason, stop.requestedAt);
            }

            if (!this.isForceCancelled(live)) {
                await this.stopChatsOfRun(live, runId, stop.reason, new Set());
            }
            if (this.isForceCancelled(live)) {
                this.finalizeRun(runId, 'cancelled', {
                    error: live.forceCancelReason ?? 'Cancelled while stopping: something may still be running',
                    abandoned: true,
                });
                return;
            }
            this.finalizeRun(runId, stop.failed ? 'failed' : 'succeeded', {
                ...(stop.failed ? { error: stop.reason } : { result: stop.reason }),
            });
            return;
        }

        await this.stopChatsOfRun(live, runId, intention.reason, new Set());
        if (this.isForceCancelled(live)) {
            this.finalizeRun(runId, 'cancelled', {
                error: live.forceCancelReason ?? 'Cancelled while stopping: something may still be running',
                abandoned: true,
            });
            return;
        }
        if (intention.kind === 'cancel') {
            this.finalizeRun(runId, 'cancelled', { error: intention.reason });
        } else {
            this.finalizeRun(runId, 'failed', { error: intention.reason });
        }
    }

    private async killSurvivingScriptsOfRun(live: LiveAutomationRun, runId: AutomationRunId): Promise<void> {
        const stored = getStoredAutomationRun(this.deps.store.db, runId);
        if (!stored) return;
        for (const active of Object.values(stored.runtimeState.activeSteps)) {
            if (active.kind !== 'script' || !active.process) continue;
            const res = await killInterruptedScript(active.process, this.deps.config.timings.killGraceMs, {
                signal: live.forceStopController.signal,
                pollMs: this.stoppingPollMs,
                liveness: this.processLiveness,
                onWaiting: pid => this.setWaitingReason(runId, `Waiting for the process ${pid} to end`),
            });
            if (!res.stopped) {
                if (this.isShuttingDown(live)) throw new ShutdownError();
                if (this.isForceCancelled(live)) return;
            }
            this.deps.store.tx(() => {
                const current = getStoredAutomationRun(this.deps.store.db, runId);
                const step = current?.runtimeState.activeSteps[active.stepId];
                if (!current || !step) return;
                delete step.process;
                updateAutomationRun(this.deps.store.db, current);
            });
        }
    }

    private rootChatIdsOfRun(stored: StoredAutomationRun): Set<string> {
        const rootIds = new Set<string>();
        if (stored.run.rootChatId) rootIds.add(stored.run.rootChatId);
        for (const ref of Object.values(stored.runtimeState.agentChats)) rootIds.add(ref.chatId);
        for (const step of stored.run.steps) {
            if (step.chatId) rootIds.add(step.chatId);
        }
        return rootIds;
    }

    private allChatIdsOfRun(stored: StoredAutomationRun, excludeChatIds: ReadonlySet<string> = new Set()): Set<string> {
        const all = new Set<string>();
        for (const id of this.rootChatIdsOfRun(stored)) {
            if (!excludeChatIds.has(id)) all.add(id);
            for (const desc of listChatDescendants(this.deps.store.db, id)) {
                if (desc.chat.automationRunId !== stored.run.id) continue;
                if (!excludeChatIds.has(desc.chat.id)) all.add(desc.chat.id);
            }
        }
        return all;
    }

    /** Removes queued automation messages belonging to `runId` while keeping every person message and pause state. */
    private dropQueuedMessagesOfRunInTx(runId: AutomationRunId, chatIds: Iterable<string>): void {
        const db = this.deps.store.db;
        for (const chatId of chatIds) {
            const chat = getChat(db, chatId);
            if (!chat) continue;
            const ownIds = queueOf(chat)
                .filter(item => item.from?.kind === 'automation' && item.from.runId === runId)
                .map(item => item.id);
            for (const itemId of ownIds) {
                try {
                    this.deps.queue.remove(chatId, itemId);
                } catch {
                    // Already steering or removed.
                }
            }
        }
    }

    private purgePendingNoticesAndWorkflows(runId: AutomationRunId, chatIds: Iterable<string>, reason: string): void {
        const ids = [...chatIds];
        if (ids.length === 0) return;
        const db = this.deps.store.db;
        this.deps.store.tx(() => {
            const stored = getStoredAutomationRun(db, runId);
            const ownedWorkflows = new Set(stored?.runtimeState.ownedWorkflowRunIds ?? []);

            this.dropQueuedMessagesOfRunInTx(runId, ids);

            for (const chatId of ids) {
                if (ownedWorkflows.size > 0) {
                    this.deps.workflows?.cancelForChat(chatId, reason, ownedWorkflows);
                }
                db.query(
                    `DELETE FROM thread_notices
                     WHERE parent_chat_id = ?
                       AND thread_id IN (SELECT id FROM chats WHERE automation_run_id = ?)`
                ).run(chatId, runId);
                const chat = getChat(db, chatId);
                if (!chat) continue;
                const dropThreads = new Set<string>();
                for (const item of queueOf(chat)) {
                    if (item.from?.kind !== 'threadNotice') continue;
                    for (const notice of item.from.threads) {
                        const thread = getChat(db, notice.chatId);
                        if (thread?.automationRunId === runId) {
                            dropThreads.add(notice.chatId);
                        }
                    }
                }
                for (const threadId of dropThreads) {
                    this.deps.queue.dropNotice(chatId, threadId);
                }
            }
        });
    }

    /**
     * Cancels any non-terminal runs and workflows in `chatIds`, purges pending thread notices of `runId`,
     * and returns the first run ID that is still live or has not unwound its session (`undefined` once stopped).
     */
    private cancelAndFindLiveSession(
        runId: AutomationRunId,
        chatIds: Iterable<string>,
        reason: string
    ): string | undefined {
        const ids = [...chatIds];
        this.purgePendingNoticesAndWorkflows(runId, ids, reason);
        let firstLiveRunId: string | undefined;
        for (const chatId of ids) {
            const chat = getChat(this.deps.store.db, chatId);
            if (!chat?.orchestratorRunId) continue;
            const run = getRun(this.deps.store.db, chat.orchestratorRunId);
            if (!run) continue;
            if (!isTerminalRunStatus(run.status)) {
                firstLiveRunId ??= run.id;
                try {
                    this.deps.store.tx(() => {
                        const currentRun = getRun(this.deps.store.db, run.id);
                        if (currentRun && !isTerminalRunStatus(currentRun.status)) {
                            this.deps.runs.cancel(run.id, reason);
                        }
                        this.deps.queue.pause(chatId, 'stopped');
                    });
                } catch {
                    // Already terminal or removed.
                }
            } else if (!this.deps.driver.canHandOffSession(run.id)) {
                firstLiveRunId ??= run.id;
            }
        }
        return firstLiveRunId;
    }

    private async stopThreadsBelow(live: LiveAutomationRun, chatId: string, signal: AbortSignal): Promise<void> {
        const reason = 'The thread above it failed';
        for (;;) {
            this.checkSignal(live, signal);
            const stored = getStoredAutomationRun(this.deps.store.db, live.runId);
            if (!stored) return;
            const { own } = threadsBelow(this.deps.store.db, stored, chatId);
            const working = this.cancelAndFindLiveSession(live.runId, own, reason);
            // A report of theirs would set the failed thread to work again.
            this.purgePendingNoticesAndWorkflows(live.runId, [chatId], reason);
            if (!working) return;
            await this.waitForWake(live, signal, 50);
        }
    }

    private sleepDuringStop(ms: number, live: LiveAutomationRun): Promise<void> {
        const signal = live.forceStopController.signal;
        if (ms <= 0 || signal.aborted) return Promise.resolve();
        return new Promise(resolve => {
            const done = () => {
                clearTimeout(timer);
                signal.removeEventListener('abort', done);
                resolve();
            };
            const timer = setTimeout(done, ms);
            timer.unref?.();
            signal.addEventListener('abort', done, { once: true });
        });
    }

    private async waitOrCancelCallingChatTree(
        live: LiveAutomationRun,
        chatId: string,
        reason: string,
        requestedAt: number
    ): Promise<void> {
        const runOwnedIds = () => [
            chatId,
            ...listChatDescendants(this.deps.store.db, chatId)
                .filter(d => d.chat.automationRunId === live.runId)
                .map(d => d.chat.id),
        ];
        const treeInactive = () => {
            const work = isChatWorking(this.deps, chatId);
            const ownWorkingThreads = work.workingThreads.filter(thread => thread.automationRunId === live.runId);
            return !work.ownWorking && !work.ownUnwinding && ownWorkingThreads.length === 0 && !work.workingWorkflows;
        };

        const graceDeadline = requestedAt + this.stopGraceMs;
        while (this.now() < graceDeadline) {
            if (this.isShuttingDown(live)) throw new ShutdownError();
            if (this.isForceCancelled(live)) return;
            if (treeInactive()) {
                this.purgePendingNoticesAndWorkflows(live.runId, runOwnedIds(), reason);
                return;
            }
            await this.sleepDuringStop(25, live);
        }

        if (treeInactive()) {
            this.purgePendingNoticesAndWorkflows(live.runId, runOwnedIds(), reason);
            return;
        }

        let waitingReported = false;
        const fastUntil = Date.now() + Math.max(50, this.deps.config.timings.killGraceMs);
        for (;;) {
            if (this.isShuttingDown(live)) throw new ShutdownError();
            if (this.isForceCancelled(live)) return;
            const ids = runOwnedIds();
            const liveRunId = this.cancelAndFindLiveSession(live.runId, ids, reason);
            if (!liveRunId) {
                this.purgePendingNoticesAndWorkflows(live.runId, ids, reason);
                return;
            }
            if (!waitingReported && Date.now() >= fastUntil) {
                waitingReported = true;
                this.setWaitingReason(live.runId, this.waitingSessionReason(liveRunId));
            }
            await this.sleepDuringStop(waitingReported ? this.stoppingPollMs : 25, live);
        }
    }

    private waitingSessionReason(liveRunId: string): string {
        const chatId = getRun(this.deps.store.db, liveRunId)?.chatId;
        const title = chatId ? getChat(this.deps.store.db, chatId)?.title : undefined;
        return title ? `Waiting for "${title}" to stop` : 'Waiting for the active session to end';
    }

    private async stopChatsOfRun(
        live: LiveAutomationRun,
        runId: AutomationRunId,
        reason: string,
        excludeChatIds: ReadonlySet<string>
    ): Promise<void> {
        let waitingReported = false;
        const fastUntil = Date.now() + Math.max(50, this.deps.config.timings.killGraceMs);

        for (;;) {
            if (this.isShuttingDown(live)) throw new ShutdownError();
            if (this.isForceCancelled(live)) return;

            const stored = getStoredAutomationRun(this.deps.store.db, runId);
            if (!stored) return;

            const allChats = this.allChatIdsOfRun(stored, excludeChatIds);
            const liveRunId = this.cancelAndFindLiveSession(runId, allChats, reason);
            if (!liveRunId) {
                this.purgePendingNoticesAndWorkflows(runId, allChats, reason);
                return;
            }
            if (!waitingReported && Date.now() >= fastUntil) {
                waitingReported = true;
                this.setWaitingReason(runId, this.waitingSessionReason(liveRunId));
            }
            await this.sleepDuringStop(waitingReported ? this.stoppingPollMs : 25, live);
        }
    }

    private raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
        if (signal.aborted) {
            return Promise.reject(signal.reason instanceof Error ? signal.reason : new CancelledError());
        }
        return new Promise<T>((resolve, reject) => {
            const onAbort = () => {
                reject(signal.reason instanceof Error ? signal.reason : new CancelledError());
            };
            signal.addEventListener('abort', onAbort, { once: true });
            promise.then(
                value => {
                    signal.removeEventListener('abort', onAbort);
                    resolve(value);
                },
                error => {
                    signal.removeEventListener('abort', onAbort);
                    reject(error);
                }
            );
        });
    }

    /* -------------------------------- Helpers -------------------------------- */

    /** Whether a step works in a chat that `stepId` wants. The locks are gone after a restart, and the open steps are not. */
    private isHeldByOtherStep(runId: AutomationRunId, stepId: string, chatId: string): boolean {
        const holders = Object.values(
            getStoredAutomationRun(this.deps.store.db, runId)?.runtimeState.activeSteps ?? {}
        ).filter(step => step.chatId === chatId && step.phase !== 'starting');
        return holders.length > 0 && !holders.some(step => step.stepId === stepId);
    }

    private async withChatLock<T>(
        live: LiveAutomationRun,
        stepId: string,
        chatId: string,
        signal: AbortSignal,
        work: () => Promise<T>
    ): Promise<T> {
        while (this.isHeldByOtherStep(live.runId, stepId, chatId)) {
            await this.waitForWake(live, signal, 250);
            this.checkSignal(live, signal);
        }
        const previous = live.chatLocks.get(chatId) ?? Promise.resolve();
        let release!: () => void;
        const current = new Promise<void>(resolve => {
            release = resolve;
        });
        const tail = previous.then(() => current);
        live.chatLocks.set(chatId, tail);
        try {
            await this.raceAbort(previous, signal);
            this.checkSignal(live, signal);
            return await work();
        } finally {
            release();
            if (live.chatLocks.get(chatId) === tail) live.chatLocks.delete(chatId);
        }
    }

    private isShuttingDown(live: LiveAutomationRun): boolean {
        return live.mode === 'shutdown' || this.stopped;
    }

    private isForceCancelled(live: LiveAutomationRun): boolean {
        return live.mode === 'force_cancelled';
    }

    private checkSignal(live: LiveAutomationRun, signal?: AbortSignal): void {
        if (this.isShuttingDown(live)) throw new ShutdownError();
        if (live.mode === 'cancelling') {
            throw live.controller.signal.reason instanceof Error ? live.controller.signal.reason : new CancelledError();
        }
        if (live.controller.signal.aborted) {
            throw live.controller.signal.reason instanceof Error ? live.controller.signal.reason : new CancelledError();
        }
        if (signal?.aborted) {
            throw signal.reason instanceof Error ? signal.reason : new CancelledError();
        }
    }

    private waitForWake(live: LiveAutomationRun, signal: AbortSignal, maxWaitMs = 5_000): Promise<void> {
        return new Promise<void>(resolve => {
            if (signal.aborted || live.controller.signal.aborted) {
                resolve();
                return;
            }
            const done = () => {
                clearTimeout(timer);
                live.wakeups.delete(done);
                signal.removeEventListener('abort', done);
                live.controller.signal.removeEventListener('abort', done);
                resolve();
            };
            const timer = setTimeout(done, maxWaitMs);
            timer.unref?.();
            live.wakeups.add(done);
            signal.addEventListener('abort', done, { once: true });
            live.controller.signal.addEventListener('abort', done, { once: true });
        });
    }

    private wake(live: LiveAutomationRun): void {
        for (const fn of [...live.wakeups]) fn();
    }

    private wakeAll(): void {
        for (const live of this.active.values()) this.wake(live);
    }

    /** Cloud has to know a thread as the run's before the thread changes anything there. */
    private threadStarted({ id, parentChatId, automationRunId }: Chat): void {
        const live = automationRunId === undefined ? undefined : this.active.get(automationRunId);
        if (!live || parentChatId === undefined || live.toldThreads?.has(id)) return;
        live.toldThreads = new Set(live.toldThreads).add(id);
        this.tellAgain(id);
    }

    /** A link to a pull request and a thread are part of what is told about a run, so a new one is news of the run. */
    private tellAgain(chatId: string): void {
        const { store } = this.deps;
        for (const runId of this.active.keys()) {
            const stored = getStoredAutomationRun(store.db, runId);
            if (!stored || isTerminalAutomationRunState(stored.run.state)) continue;
            if (!chatIdsOfSteps(store.db, stored.run.steps).has(chatId)) continue;
            store.tx(() =>
                this.publishEvent(
                    stored,
                    appendAutomationRunEvent(store.db, runId, 'run.updated', stored.run, this.now())
                )
            );
        }
    }

    private removeOldLogs(): void {
        const ended = automationRunsEndedBefore(this.deps.store.db, this.now() - LOG_RETENTION_DAYS * DAY_MS);
        removeScriptLogs(this.deps.config.dataDir, new Set(ended));
    }

    /** The short copy of a run for Cloud. */
    report(runId: AutomationRunId): AutomationRunReport | undefined {
        const stored = getStoredAutomationRun(this.deps.store.db, runId);
        return stored && automationRunReport(this.deps.store.db, stored, this.now());
    }

    private publishEvent(stored: StoredAutomationRun, event: AutomationProgressEvent): void {
        this.deps.store.emit(
            stored.run.projectId,
            { type: 'automation.run.upserted', run: event.run },
            `automation:${stored.run.id}`,
            stored.actAs
        );
        this.deps.store.afterCommit(() => {
            for (const listener of [...this.listeners]) {
                try {
                    listener(event);
                } catch (error) {
                    console.warn(`[clowdy] automation progress listener error: ${errorMessage(error)}`);
                }
            }
        });
    }
}
