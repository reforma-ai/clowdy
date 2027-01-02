import {
    AUTOMATION_MAX_CRASH_RETRIES,
    AUTOMATION_MAX_REMINDERS,
    DEFAULT_AUTOMATION_RUN_MINUTES,
    DEFAULT_AUTOMATION_SCRIPT_MINUTES,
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

import { getChatOwner, LOCAL_OWNER_ACTOR, memberActor } from '../actor';
import { cachedSpaceBranchPrefix } from '../backend/worker/settings';
import { readBranchPrefix, readThreadLimits } from '../db/appSettings';
import {
    type AutomationActiveStepState,
    type AutomationPendingStop,
    type AutomationRunQuery,
    type AutomationRuntimeState,
    appendAutomationRunEvent,
    countAutomationRuns,
    getStoredAutomationRun,
    insertAutomationRun,
    latestSubjectRootChat,
    listActiveAutomationRuns,
    listAutomationRunEventsSince,
    listAutomationRuns,
    type StoredAutomationRun,
    updateAutomationRun,
    updateAutomationStep,
} from '../db/automationRuns';
import { getChat, listChatDescendants, listChildChats, setChatAutomation } from '../db/chats';
import { lastUserSeq, listItems, listOpenQuestions } from '../db/items';
import { getRun, setRunWork } from '../db/runs';
import { countWorkflowRuns } from '../db/workflowRuns';
import { listWorkspacesOfProject } from '../db/workspaces';
import { chatDepth, createChat, requireChat, saveChat } from '../domain/chats';
import { requireProject } from '../domain/projects';
import { queueOf } from '../domain/queue';
import { createStandaloneWorktree, samePlace } from '../domain/workspaces';
import { conflict, errorMessage, invalid, notFound } from '../errors';
import { waitsForCi } from '../runs/ciRuns';
import { sendMessage } from '../runs/messages';
import { describeItem, lastTurnText } from '../runs/threads';
import { STOPPED_TO_SEND_REASON } from '../runs/transitions';
import {
    agentStepPrompt,
    automationChatPolicy,
    crashRetryPrompt,
    openStepReminderPrompt,
    restartResumePrompt,
    scriptFailurePrompt,
} from './prompts';
import { killInterruptedScript, readScriptLog, runAutomationScript, scriptLogPath } from './scripts';

import type {
    AutomationAgentStep,
    AutomationDocument,
    AutomationFlowItem,
    AutomationProgressEvent,
    AutomationProgressEventType,
    AutomationRun,
    AutomationRunId,
    AutomationRunState,
    AutomationRunsPage,
    AutomationScriptStep,
    AutomationStepLog,
    AutomationStepRun,
    AutomationTriggerData,
    Chat,
    MessageSource,
    Project,
} from '@clowdy/protocol';
import type { ChatOwner } from '../actor';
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

export type AutomationProgressListener = (event: AutomationProgressEvent) => void;

export interface StartAutomationRunInput {
    /** Caller-supplied unique run ID. Starting the same ID twice returns the existing run and never starts twice. */
    runId: AutomationRunId;
    projectId: string;
    document: AutomationDocument;
    /** Resolved folder ID in `projectId`; defaults to the project's main folder. */
    folderId?: string;
    trigger: AutomationTriggerData;
    /** Who the run acts as (`undefined` = local machine owner, or a `ChatOwner` from Part 2). */
    actAs?: ChatOwner;
    /** Subject key for `chat: same` and overlap rules; defaults to `document.name`. */
    subject?: string;
    /** Optional mapping of step ID -> resolved delegation role ID. */
    roleIds?: Record<string, string>;
}

export interface AutomationServiceDeps {
    store: Store;
    config: Config;
    runs: RunService;
    driver: RunDriver;
    queue: ChatQueue;
    attachments: AttachmentsService;
    agents: AgentRegistry;
    threads: ThreadService;
    notices: ThreadNotices;
    gitNetwork?: GitNetwork;
    autopilot?: Autopilot;
    ciRuns?: CiRuns;
    prTriage?: PrTriageService;
}

export interface AutomationServiceOptions {
    now?: () => number;
    /** Delay between crash retry attempts in the same chat (default 2000 ms). */
    retryDelayMs?: number;
    /** Override run active-work time limit in ms (for deterministic tests). */
    runTimeoutMs?: number;
    /** Override script step timeout in ms (for deterministic tests). */
    scriptTimeoutMs?: number;
    /** Delay before checking if an idle agent needs a reminder (default 50 ms so queue/notices settle). */
    reminderSettleMs?: number;
    /** Grace period given to an agent that called `automation stop` to finish its turn before cancelling it (default 2000 ms). */
    stopGraceMs?: number;
}

interface LaneContext {
    folderPath: string;
    workspaceId?: string;
    /** Earlier agent IDs visible in this lane (for default `if_fails` target). */
    recentAgents: string[];
}

interface LiveAutomationRun {
    runId: AutomationRunId;
    controller: AbortController;
    mode: 'running' | 'cancelling' | 'shutdown';
    workTimer?: ReturnType<typeof setTimeout>;
    activeScripts: Map<string, { kill: () => void }>;
    chatLocks: Map<string, Promise<void>>;
    wakeups: Set<() => void>;
    done: Promise<void>;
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
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;
const STOPPED_WITHOUT_RESULT_REASON = 'stopped without a result';
export const SCRIPT_RESTART_INTERRUPTED_REASON = 'interrupted by a restart, it may have done a part of its work';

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
        // Invalid cursor handled below.
    }
    throw invalid('Invalid cursor');
}

function slugBranchPart(raw: string, maxLen: number): string {
    const clean = raw
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, maxLen)
        .replace(/-+$/, '');
    return clean || 'step';
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
    if (ms <= 0) {
        if (signal.aborted) return Promise.reject(signal.reason ?? new CancelledError());
        return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(signal.reason ?? new CancelledError());
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal.reason ?? new CancelledError());
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        timer.unref?.();
        signal.addEventListener('abort', onAbort, { once: true });
    });
}

/**
 * Durable local execution engine for Clowdy automations.
 * Runs the four blocks (agent, script, in order, parallel lanes), persists every state transition and progress event,
 * handles overlap/same-chat/retry/cancel/timeouts, and recovers across daemon restarts.
 */
export class AutomationService {
    private readonly now: () => number;
    private readonly retryDelayMs: number;
    private readonly runTimeoutMsOverride?: number;
    private readonly scriptTimeoutMsOverride?: number;
    private readonly reminderSettleMs: number;
    private readonly stopGraceMs: number;

    private readonly listeners = new Set<AutomationProgressListener>();
    private readonly active = new Map<AutomationRunId, LiveAutomationRun>();
    private readonly unsubscribeStore: () => void;
    private readonly previousNoticeFlushed: (parentChatId: string) => void;
    private readonly previousSuppressFailure: (chatId: string) => boolean;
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

        this.unsubscribeStore = deps.store.subscribe(events => {
            if (this.active.size === 0) return;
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

        this.previousSuppressFailure = deps.notices.shouldSuppressFailureNotice;
        deps.notices.shouldSuppressFailureNotice = chatId => {
            if (this.previousSuppressFailure(chatId)) return true;
            return this.willRetryCrashedThread(chatId);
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

    getRun(runId: AutomationRunId): AutomationRun | undefined {
        assertRunId(runId);
        return getStoredAutomationRun(this.deps.store.db, runId)?.run;
    }

    listRuns(query: AutomationRunQuery & { limit?: number; cursor?: string } = {}): AutomationRunsPage {
        const limit = Math.max(1, Math.min(MAX_LIST_LIMIT, query.limit ?? DEFAULT_LIST_LIMIT));
        const after = decodeCursor(query.cursor);
        const filter: AutomationRunQuery = {
            ...(query.projectId !== undefined && { projectId: query.projectId }),
            ...(query.subject !== undefined && { subject: query.subject }),
            ...(query.automationName !== undefined && { automationName: query.automationName }),
            ...(query.states !== undefined && { states: query.states }),
        };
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

    getStepLog(runId: AutomationRunId, stepId: string, options: { tailLines?: number } = {}): AutomationStepLog {
        assertRunId(runId);
        assertStepId(stepId);
        const run = this.getRun(runId);
        if (!run) throw notFound('Automation run', runId);
        const step = run.steps.find(candidate => candidate.stepId === stepId);
        if (!step) throw notFound('Automation step', stepId);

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

        const existing = getStoredAutomationRun(store.db, input.runId);
        if (existing) {
            return existing.run;
        }

        runs.assertRunAdmission();

        const created = store.tx(() => {
            const dup = getStoredAutomationRun(store.db, input.runId);
            if (dup) return { run: dup.run, alreadyExisted: true };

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

            const activeOthers = listActiveAutomationRuns(store.db, project.id, subject).filter(
                other => other.run.id !== input.runId
            );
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
                workMs: 0,
                seq: 0,
                steps,
                createdAt: at,
            };

            const stored: StoredAutomationRun = {
                run,
                ...(input.actAs && { actAs: input.actAs }),
                ...(replacesRunId && { replacesRunId }),
                runtimeState: {
                    agentChats: {},
                    activeSteps: {},
                    ...(input.roleIds && { roleIds: { ...input.roleIds } }),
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

    /** Cancels an active automation run and waits until all of its scripts and agent runs have truly stopped. */
    async cancel(runId: AutomationRunId, reason = 'Cancelled'): Promise<AutomationRun> {
        assertRunId(runId);
        const stored = getStoredAutomationRun(this.deps.store.db, runId);
        if (!stored) throw notFound('Automation run', runId);
        if (isTerminalAutomationRunState(stored.run.state)) {
            return stored.run;
        }
        if (this.stopped) {
            throw conflict('The automation engine is shutting down');
        }

        const at = this.now();
        this.deps.store.tx(() => {
            const current = getStoredAutomationRun(this.deps.store.db, runId);
            if (!current || isTerminalAutomationRunState(current.run.state)) return;
            current.run.cancelRequestedAt = current.run.cancelRequestedAt ?? at;
            current.runtimeState.cancelReason = current.runtimeState.cancelReason ?? reason;
            this.enterStoppingStateInTx(current, at);
        });

        let live = this.active.get(runId);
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

            const at = this.now();
            const failedIdx = stored.run.steps.findIndex(step => step.state === 'failed');
            const timedOut = stored.run.error?.includes('work time limit') === true;

            for (let i = 0; i < stored.run.steps.length; i++) {
                const step = stored.run.steps[i]!;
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
                    delete step.finishedAt;
                    updateAutomationStep(this.deps.store.db, runId, step);
                }
            }

            stored.runtimeState.activeSteps = {};
            delete stored.runtimeState.cancelReason;
            delete stored.runtimeState.pendingStop;
            delete stored.runtimeState.timedOutReason;
            stored.run.state = 'running';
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
            // Threads finish when their turn ends and do not use done/stop.
            if (activeStep.kind === 'agent' && chat.parentChatId !== undefined) continue;
            if (activeStep.kind === 'script' && activeStep.phase !== 'telling_agent') continue;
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
                    // Abort immediately so no other step starts and other lanes/scripts stop right away.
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
     * Called from `sendMessage` when a real person writes in a chat (`!input.from`).
     * Resets the reminder streak and wakes a run that was waiting for a person with "stopped without a result".
     */
    personWrote(chatId: string): void {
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

            if (step.reminders > 0) {
                step.reminders = 0;
                touched = true;
            }
            if (step.state === 'waiting_user' && activeStep.phase === 'waiting_user') {
                step.state = 'running';
                activeStep.phase = activeStep.kind === 'script' ? 'telling_agent' : 'running';
                resumedStep = step;
                touched = true;
            }
            if (touched) updateAutomationStep(this.deps.store.db, stored.run.id, step);
        }

        if (!touched) return;

        if (stored.run.state === 'waiting_user' && stored.run.waitingChatId === chatId) {
            stored.run.state = 'running';
            delete stored.run.waitingReason;
            delete stored.run.waitingChatId;
            delete stored.run.waitingStepId;
            stored.run.workStartedAt = at;
        }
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
    }

    /* -------------------------- Lifecycle & Recovery ------------------------- */

    /**
     * Recovers every non-terminal automation run after a daemon restart.
     * Runs with a persisted cancel, stop, or timeout intention are launched first so nothing resumes or
     * reuses their chat/worktree before their termination is confirmed.
     */
    recover(): number {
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
            if (!hasStopIntention(stored)) {
                // Suppress stale `interrupted` thread notices for automation threads that we are about to resume seamlessly.
                for (const activeStep of Object.values(stored.runtimeState.activeSteps)) {
                    if (activeStep.kind === 'agent' && activeStep.parentChatId && activeStep.chatId) {
                        const chat = getChat(this.deps.store.db, activeStep.chatId);
                        const run = chat?.orchestratorRunId
                            ? getRun(this.deps.store.db, chat.orchestratorRunId)
                            : undefined;
                        if (run?.status === 'interrupted' && activeStep.phase !== 'awaiting_notice') {
                            this.deps.notices.consume(activeStep.parentChatId, activeStep.chatId);
                        }
                    }
                }
            }
            this.launchRun(stored.run.id);
        }
        return ordered.length;
    }

    /** Stops live timers and running scripts cleanly on daemon shutdown without failing runs so restart recovers them. */
    async shutdown(): Promise<void> {
        this.stopped = true;
        this.unsubscribeStore();
        this.deps.notices.onFlushed = this.previousNoticeFlushed;
        this.deps.notices.shouldSuppressFailureNotice = this.previousSuppressFailure;

        const running = [...this.active.values()];
        for (const live of running) {
            live.mode = 'shutdown';
            if (live.workTimer) clearTimeout(live.workTimer);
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
            mode: 'running',
            activeScripts: new Map(),
            chatLocks: new Map(),
            wakeups: new Set(),
            done: Promise.resolve(),
        };
        this.active.set(runId, live);
        live.done = this.driveRun(live).finally(() => {
            if (live.workTimer) clearTimeout(live.workTimer);
            this.active.delete(runId);
        });
    }

    private async driveRun(live: LiveAutomationRun): Promise<void> {
        const { runId } = live;
        try {
            const stored = getStoredAutomationRun(this.deps.store.db, runId);
            if (!stored || isTerminalAutomationRunState(stored.run.state)) return;

            // Recover persisted stop/cancel/timeout intentions FIRST without starting any work.
            if (await this.resumePersistedStoppingIntention(live, stored)) {
                return;
            }

            // Phase 1: Preparing (overlap cancellation, same-chat reuse, run worktree creation)
            if (stored.run.state === 'queued' || stored.run.state === 'preparing') {
                await this.prepareRun(live);
            }

            const ready = getStoredAutomationRun(this.deps.store.db, runId);
            if (!ready || isTerminalAutomationRunState(ready.run.state)) return;
            if (await this.resumePersistedStoppingIntention(live, ready)) {
                return;
            }

            // Ensure work timer is active while running.
            this.armWorkTimer(live);

            const initialLane: LaneContext = {
                folderPath: ready.run.worktreePath ?? ready.run.folderPath,
                ...(ready.run.workspaceId && { workspaceId: ready.run.workspaceId }),
                recentAgents: [],
            };

            await this.runSequence(live, ready.run.snapshot.flow, initialLane, live.controller.signal);

            // Check final outcome: if any step failed (e.g. an unrecovered failed thread with no follow-up step), fail the run.
            const finalStored = getStoredAutomationRun(this.deps.store.db, runId);
            if (!finalStored || isTerminalAutomationRunState(finalStored.run.state)) return;
            if (await this.resumePersistedStoppingIntention(live, finalStored)) {
                return;
            }

            const lastStep = [...finalStored.run.steps]
                .reverse()
                .find(step => step.state === 'succeeded' || step.state === 'failed');
            if (lastStep?.state === 'failed') {
                this.finalizeRun(runId, 'failed', { error: lastStep.error ?? `Step "${lastStep.stepId}" failed` });
            } else {
                const lastResult = [...finalStored.run.steps].reverse().find(step => step.result)?.result;
                this.finalizeRun(runId, 'succeeded', { ...(lastResult && { result: lastResult }) });
            }
        } catch (error) {
            if (error instanceof ShutdownError || live.mode === 'shutdown') {
                // Preserve durable DB state for recovery on next daemon start.
                this.flushActiveWorkMs(runId);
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
                await this.finishStoppingRun(live, { kind: 'error', reason });
            } catch (stopError) {
                if (stopError instanceof ShutdownError || this.isShuttingDown(live)) {
                    // Daemon is shutting down while stopping: keep run in `stopping` so next startup finishes it.
                    this.flushActiveWorkMs(runId);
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
        // Check if active work time was already exhausted before recovery.
        const maxMs = this.runLimitMsOf(stored.run);
        const activeMs =
            stored.run.workMs +
            (stored.run.workStartedAt !== undefined && stored.run.state !== 'waiting_user'
                ? Math.max(0, this.now() - stored.run.workStartedAt)
                : 0);
        if (activeMs >= maxMs) {
            const reason = `Automation run exceeded its work time limit of ${maxMs} ms`;
            this.persistTimeoutIntention(live.runId, reason);
            await this.finishStoppingRun(live, { kind: 'timeout', reason });
            return true;
        }
        if (stored.run.state === 'stopping') {
            // Left in `stopping` without a specific marker (e.g. abrupt exit during failure teardown).
            const reason = stored.run.error ?? 'Stopped';
            await this.finishStoppingRun(live, { kind: 'error', reason });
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

        if (shouldCancelPrevious) {
            const others = listActiveAutomationRuns(this.deps.store.db, projectId, subject).filter(
                other => other.run.id !== runId
            );
            for (const other of others) {
                this.checkSignal(live);
                await this.cancel(other.run.id, `Replaced by automation run ${runId}`);
            }
        }

        this.checkSignal(live);

        // Reuse unarchived root chat + worktree when `where.chat === 'same'`.
        let reusedRootChatId: string | undefined;
        let reusedWorkspaceId: string | undefined;
        let reusedWorktreePath: string | undefined;

        if (document.where?.chat === 'same') {
            const previous = latestSubjectRootChat(this.deps.store.db, projectId, subject, runId);
            if (previous) {
                const prevChat = getChat(this.deps.store.db, previous.rootChatId);
                if (prevChat && prevChat.archivedAt === undefined) {
                    reusedRootChatId = prevChat.id;
                    reusedWorkspaceId = prevChat.workspace?.id ?? previous.workspaceId;
                    reusedWorktreePath = prevChat.workspace?.path ?? previous.worktreePath;
                }
            }
        }

        this.checkSignal(live);

        // Create a dedicated worktree for the run unless `checkout: 'existing'` or reusing same-chat worktree.
        let workspaceId = reusedWorkspaceId ?? stored.run.workspaceId;
        let worktreePath = reusedWorktreePath ?? stored.run.worktreePath;

        if (!reusedRootChatId && document.where?.checkout !== 'existing' && !workspaceId) {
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
                },
                stored.actAs
            );
            const record = listWorkspacesOfProject(this.deps.store.db, project.id).find(ws =>
                samePlace(ws.path, created.path)
            );
            workspaceId = record?.id;
            worktreePath = created.path;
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
            current.run.state = 'running';
            current.run.startedAt = current.run.startedAt ?? at;
            current.run.workStartedAt = at;
            updateAutomationRun(this.deps.store.db, current);
            const event = appendAutomationRunEvent(this.deps.store.db, runId, 'run.updated', current.run, at);
            this.publishEvent(current, event);
        });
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
                currentLane = await this.executeAgentStep(live, item, currentLane, signal);
            } else if (isScriptStep(item)) {
                await this.executeScriptStep(live, item, currentLane, signal);
            } else if (isParallelBlock(item)) {
                await this.executeParallelBlock(live, item.parallel, currentLane, signal);
                // After parallel lanes finish, the flow returns to the enclosing folder; agents created inside lanes are now available.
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

    /* ----------------------------- Agent Steps ------------------------------- */

    private async executeAgentStep(
        live: LiveAutomationRun,
        step: AutomationAgentStep,
        lane: LaneContext,
        signal: AbortSignal
    ): Promise<LaneContext> {
        const { runId } = live;
        const stored = getStoredAutomationRun(this.deps.store.db, runId);
        if (!stored) throw new CancelledError('Automation run removed');
        const stepRow = stored.run.steps.find(candidate => candidate.stepId === step.agent)!;

        // Already completed (e.g. before restart or before retry).
        if (stepRow.state === 'succeeded') {
            const ref = stored.runtimeState.agentChats[step.agent];
            const nextLane: LaneContext = {
                folderPath: step.folder === 'own copy' && ref ? ref.folderPath : lane.folderPath,
                workspaceId: step.folder === 'own copy' && ref ? ref.workspaceId : lane.workspaceId,
                recentAgents: [...lane.recentAgents, step.agent],
            };
            return nextLane;
        }

        // Thread that already failed before restart/retry without failing the run.
        if (stepRow.state === 'failed' && step.thread_of !== undefined) {
            return { ...lane, recentAgents: [...lane.recentAgents, step.agent] };
        }

        const existingActive = stored.runtimeState.activeSteps[step.agent];
        let chatId = existingActive?.chatId ?? stepRow.chatId;
        let stepFolderPath = existingActive?.folderPath ?? stepRow.folderPath ?? lane.folderPath;
        let stepWorkspaceId = existingActive?.workspaceId ?? stepRow.workspaceId ?? lane.workspaceId;
        const isThread = step.thread_of !== undefined;
        let parentChatId = existingActive?.parentChatId;

        if (!chatId) {
            // Prepare own copy worktree if requested.
            if (step.folder === 'own copy') {
                const project = requireProject(this.deps.store, stored.run.projectId);
                const branchPrefix =
                    cachedSpaceBranchPrefix(this.deps.config.dataDir, project.id) ??
                    readBranchPrefix(this.deps.store.db);
                const branchName = `auto-${slugBranchPart(runId.slice(-6), 10)}-${slugBranchPart(step.agent, 20)}-${(this.now() % 10_000).toString(36)}`;
                const created = await createStandaloneWorktree(
                    this.deps.store,
                    this.deps.config,
                    project,
                    {
                        folderId: stored.run.folderId,
                        branchName: branchName.slice(0, 48).replace(/-+$/, ''),
                        branchPrefix,
                        sourcePath: lane.folderPath,
                        ...(this.deps.gitNetwork && { network: this.deps.gitNetwork }),
                    },
                    stored.actAs
                );
                const wsRecord = listWorkspacesOfProject(this.deps.store.db, project.id).find(ws =>
                    samePlace(ws.path, created.path)
                );
                stepFolderPath = created.path;
                stepWorkspaceId = wsRecord?.id;
            }

            this.checkSignal(live, signal);

            // Resolve or create chat, then send initial step prompt.
            const started = this.startAgentChatTurn(stored, step, {
                folderPath: stepFolderPath,
                workspaceId: stepWorkspaceId,
            });
            chatId = started.chatId;
            parentChatId = started.parentChatId;
            stepFolderPath = started.folderPath;
            stepWorkspaceId = started.workspaceId;
        } else if (existingActive) {
            // Resuming after daemon restart: if the chat's run was interrupted, resume it in the same chat.
            this.resumeInterruptedChatIfNeeded(runId, step.agent, chatId, existingActive);
        } else {
            // Retry of a previously failed step that still has an existing unarchived chat: continue in that chat.
            const existingChat = getChat(this.deps.store.db, chatId);
            if (existingChat && existingChat.archivedAt === undefined) {
                const prompt = agentStepPrompt(stored.run, step, {
                    isThread: existingChat.parentChatId !== undefined,
                    isContinue: true,
                });
                const resumed = this.deliverAutomationMessage(runId, step.agent, existingChat.id, prompt);
                this.deps.store.tx(() => {
                    const current = getStoredAutomationRun(this.deps.store.db, runId)!;
                    const row = current.run.steps.find(candidate => candidate.stepId === step.agent)!;
                    row.state = 'running';
                    row.attempts = Math.max(1, row.attempts + 1);
                    row.startedAt = row.startedAt ?? this.now();
                    delete row.error;
                    delete row.finishedAt;
                    updateAutomationStep(this.deps.store.db, runId, row);
                    current.runtimeState.activeSteps[step.agent] = {
                        stepId: step.agent,
                        kind: 'agent',
                        phase: 'running',
                        chatId: existingChat.id,
                        ...(existingChat.parentChatId && { parentChatId: existingChat.parentChatId }),
                        folderPath: stepFolderPath,
                        ...(stepWorkspaceId && { workspaceId: stepWorkspaceId }),
                        ...(resumed.afterSeq !== undefined && { afterSeq: resumed.afterSeq }),
                        ...(resumed.queuedMessageId && { queuedMessageId: resumed.queuedMessageId }),
                    };
                    updateAutomationRun(this.deps.store.db, current);
                    const event = appendAutomationRunEvent(
                        this.deps.store.db,
                        runId,
                        'step.updated',
                        current.run,
                        this.now(),
                        row
                    );
                    this.publishEvent(current, event);
                });
            } else {
                const restarted = this.startAgentChatTurn(stored, step, {
                    folderPath: stepFolderPath,
                    workspaceId: stepWorkspaceId,
                });
                chatId = restarted.chatId;
                parentChatId = restarted.parentChatId;
                stepFolderPath = restarted.folderPath;
                stepWorkspaceId = restarted.workspaceId;
            }
        }

        // Determine if the target chat is a thread (either explicit `thread_of` or `continue` of an earlier thread).
        const resolvedChat = getChat(this.deps.store.db, chatId);
        const chatIsThread = isThread || resolvedChat?.parentChatId !== undefined;
        parentChatId = parentChatId ?? resolvedChat?.parentChatId;

        if (chatIsThread) {
            await this.waitForThreadStep(live, step.agent, chatId, parentChatId!, signal);
        } else {
            await this.waitForRootOrContinueStep(live, step.agent, chatId, signal);
        }

        return {
            folderPath: step.folder === 'own copy' ? stepFolderPath : lane.folderPath,
            workspaceId: step.folder === 'own copy' ? stepWorkspaceId : lane.workspaceId,
            recentAgents: [...lane.recentAgents, step.agent],
        };
    }

    private startAgentChatTurn(
        stored: StoredAutomationRun,
        step: AutomationAgentStep,
        place: { folderPath: string; workspaceId?: string }
    ): { chatId: string; parentChatId?: string; folderPath: string; workspaceId?: string } {
        const { store, config, runs, threads } = this.deps;
        const runId = stored.run.id;

        return store.tx(() => {
            const current = getStoredAutomationRun(store.db, runId)!;
            const project = requireProject(store, current.run.projectId);
            const at = this.now();
            const roleId = this.resolveRoleId(step.role, current.runtimeState.roleIds?.[step.agent]);
            const selection = this.selectAgent(project, roleId);

            let chat: Chat;
            let isContinue = false;
            let parentChatId: string | undefined;
            let folderPath = place.folderPath;
            let workspaceId = place.workspaceId;

            if (step.continue !== undefined) {
                const targetRef = current.runtimeState.agentChats[step.continue];
                if (!targetRef) throw invalid(`Cannot continue unknown agent "${step.continue}"`);
                const targetChat = getChat(store.db, targetRef.chatId);
                if (!targetChat || targetChat.archivedAt !== undefined) {
                    throw conflict(`Chat of agent "${step.continue}" is archived or deleted`);
                }
                chat = targetChat;
                isContinue = true;
                parentChatId = chat.parentChatId;
                folderPath = targetRef.folderPath;
                workspaceId = targetRef.workspaceId;
                setChatAutomation(store.db, chat.id, runId, step.agent);
            } else if (step.thread_of !== undefined) {
                const parentRef = current.runtimeState.agentChats[step.thread_of];
                if (!parentRef) throw invalid(`Cannot start thread of unknown agent "${step.thread_of}"`);
                const parentChat = getChat(store.db, parentRef.chatId);
                if (!parentChat || parentChat.archivedAt !== undefined) {
                    throw conflict(`Parent chat of agent "${step.thread_of}" is archived or deleted`);
                }
                const depth = chatDepth(store, parentChat);
                const { maxThreadDepth } = readThreadLimits(store.db, config);
                if (depth + 1 > maxThreadDepth) {
                    throw conflict(
                        `Threads nest ${maxThreadDepth} levels deep at most, and "${step.thread_of}" is already level ${depth}`
                    );
                }
                parentChatId = parentChat.id;
                chat = createChat(store, {
                    projectId: project.id,
                    title: step.name ?? step.agent,
                    mode: 'autopilot',
                    engine: selection.engine,
                    model: selection.model,
                    effort: selection.effort,
                    parentChatId: parentChat.id,
                    delegationRole: selection.delegationRole,
                    folderId: current.run.folderId,
                    ...(workspaceId && { workspaceId }),
                    automationRunId: runId,
                    automationStepId: step.agent,
                    owner: current.actAs,
                });
            } else {
                // Root chat: reuse `rootChatId` on first root step of a `chat: same` run if available.
                const canReuseSameChat =
                    current.run.snapshot.where?.chat === 'same' &&
                    step.folder !== 'own copy' &&
                    current.run.rootChatId !== undefined &&
                    Object.keys(current.runtimeState.agentChats).length === 0;
                const reused = canReuseSameChat ? getChat(store.db, current.run.rootChatId!) : undefined;

                if (reused && reused.archivedAt === undefined) {
                    chat = reused;
                    isContinue = true;
                    folderPath = reused.workspace?.path ?? current.run.worktreePath ?? current.run.folderPath;
                    workspaceId = reused.workspace?.id ?? current.run.workspaceId;
                    setChatAutomation(store.db, chat.id, runId, step.agent);
                } else {
                    chat = createChat(store, {
                        projectId: project.id,
                        title: step.name ?? `${current.run.automationName}: ${step.agent}`,
                        mode: 'autopilot',
                        autopilotPolicy: automationChatPolicy(current.run.snapshot.work),
                        engine: selection.engine,
                        model: selection.model,
                        effort: selection.effort,
                        delegationRole: selection.delegationRole,
                        folderId: current.run.folderId,
                        ...(workspaceId && { workspaceId }),
                        automationRunId: runId,
                        automationStepId: step.agent,
                        owner: current.actAs,
                    });
                    if (!current.run.rootChatId) {
                        current.run.rootChatId = chat.id;
                    }
                }
            }

            current.runtimeState.agentChats[step.agent] = {
                chatId: chat.id,
                folderPath,
                ...(workspaceId && { workspaceId }),
                isThread: chat.parentChatId !== undefined,
            };

            const prompt = agentStepPrompt(current.run, step, {
                isThread: chat.parentChatId !== undefined,
                isContinue,
            });
            const delivery = this.deliverAutomationMessageInTx(current.run, step.agent, chat.id, prompt);

            const stepRow = current.run.steps.find(candidate => candidate.stepId === step.agent)!;
            stepRow.state = 'running';
            stepRow.chatId = chat.id;
            stepRow.folderPath = folderPath;
            if (workspaceId) stepRow.workspaceId = workspaceId;
            stepRow.attempts = Math.max(1, stepRow.attempts + 1);
            stepRow.reminders = 0;
            stepRow.startedAt = stepRow.startedAt ?? at;
            delete stepRow.error;
            delete stepRow.finishedAt;
            updateAutomationStep(store.db, runId, stepRow);

            current.runtimeState.activeSteps[step.agent] = {
                stepId: step.agent,
                kind: 'agent',
                phase: 'running',
                chatId: chat.id,
                ...(parentChatId && { parentChatId }),
                folderPath,
                ...(workspaceId && { workspaceId }),
                ...(delivery.afterSeq !== undefined && { afterSeq: delivery.afterSeq }),
                ...(delivery.queuedMessageId && { queuedMessageId: delivery.queuedMessageId }),
            };
            updateAutomationRun(store.db, current);
            const event = appendAutomationRunEvent(store.db, runId, 'step.updated', current.run, at, stepRow);
            this.publishEvent(current, event);

            return { chatId: chat.id, parentChatId, folderPath, workspaceId };
        });
    }

    private async waitForRootOrContinueStep(
        live: LiveAutomationRun,
        stepId: string,
        chatId: string,
        signal: AbortSignal
    ): Promise<void> {
        const { runId } = live;

        for (;;) {
            this.checkSignal(live, signal);

            const stored = getStoredAutomationRun(this.deps.store.db, runId);
            if (!stored) throw new CancelledError('Automation run removed');
            const stepRow = stored.run.steps.find(candidate => candidate.stepId === stepId)!;
            const activeStep = stored.runtimeState.activeSteps[stepId];
            if (!activeStep) return;

            if (activeStep.stopRequested) {
                throw new StopRequestedError(
                    activeStep.stopRequested.reason,
                    activeStep.stopRequested.failed,
                    chatId,
                    stepId
                );
            }

            const chat = getChat(this.deps.store.db, chatId);
            if (!chat || chat.archivedAt !== undefined) {
                throw new Error(`Chat ${chatId} was deleted or archived while step "${stepId}" was open`);
            }
            const agentRun = chat.orchestratorRunId ? getRun(this.deps.store.db, chat.orchestratorRunId) : undefined;

            // If `done` was already called, wait until the calling turn has fully unwound (terminal AND session handoff-ready)
            // so the next step never starts in the same folder while this turn is still working.
            if (activeStep.acceptedResult !== undefined) {
                const turnGone =
                    !agentRun ||
                    (isTerminalRunStatus(agentRun.status) && this.deps.driver.canHandOffSession(agentRun.id));
                if (turnGone) {
                    this.completeStepRow(live, stepId, activeStep.acceptedResult);
                    return;
                }
                await this.waitForWake(live, signal, 50);
                continue;
            }

            // If our prompt is still waiting in the chat queue (e.g. behind a threadNotice turn), wait for it to dispatch.
            if (activeStep.queuedMessageId) {
                const stillQueued = queueOf(chat).some(item => item.id === activeStep.queuedMessageId);
                if (stillQueued) {
                    // Ensure paused queue isn't stuck if the chat came to rest cleanly.
                    await this.waitForWake(live, signal);
                    continue;
                }
                // Dispatched! Record the stream seq of our prompt.
                this.deps.store.tx(() => {
                    const current = getStoredAutomationRun(this.deps.store.db, runId);
                    const active = current?.runtimeState.activeSteps[stepId];
                    if (!current || !active) return;
                    delete active.queuedMessageId;
                    if (agentRun) active.afterSeq = lastUserSeq(this.deps.store.db, agentRun.id);
                    updateAutomationRun(this.deps.store.db, current);
                });
                continue;
            }

            if (!agentRun) {
                await this.waitForWake(live, signal);
                continue;
            }

            // Waiting on question card or approval.
            if (agentRun.status === 'waiting_user' || agentRun.awaitingUser) {
                this.enterWaitingUser(live, stepId, chatId, 'Waiting for your answer');
                await this.waitForWake(live, signal);
                continue;
            }

            // Active work or usage limit wait (`blocked` is NOT a crash!).
            if (
                agentRun.status === 'queued' ||
                agentRun.status === 'running' ||
                agentRun.status === 'blocked' ||
                agentRun.status === 'waiting_background'
            ) {
                if (stepRow.state === 'waiting_user') {
                    this.leaveWaitingUser(live, stepId);
                }
                await this.waitForWake(live, signal);
                continue;
            }

            // Agent crashed: retry up to 2 times in the same chat.
            if (agentRun.status === 'failed') {
                const error = agentRun.error ?? 'The agent failed without saying why';
                if (stepRow.attempts < 1 + AUTOMATION_MAX_CRASH_RETRIES) {
                    const retryNum = stepRow.attempts;
                    this.markStepRetrying(live, stepId, error);
                    await sleepAbortable(this.retryDelayMs, signal);
                    this.checkSignal(live, signal);
                    const prompt = crashRetryPrompt(stepId, error, retryNum, AUTOMATION_MAX_CRASH_RETRIES);
                    this.sendRetryOrReminder(live, stepId, chatId, prompt, { incrementAttempt: true });
                    continue;
                }
                this.failStepRow(live, stepId, error);
                throw new Error(error);
            }

            // Interrupted by restart while running: resume seamlessly in the same chat.
            if (agentRun.status === 'interrupted') {
                const prompt = restartResumePrompt(stepId);
                this.sendRetryOrReminder(live, stepId, chatId, prompt, {});
                continue;
            }

            // Cancelled.
            if (agentRun.status === 'cancelled') {
                if (agentRun.statusReason === STOPPED_TO_SEND_REASON) {
                    await this.waitForWake(live, signal);
                    continue;
                }
                const reason = agentRun.statusReason ?? 'The agent was stopped';
                this.failStepRow(live, stepId, reason);
                throw new Error(reason);
            }

            // `agentRun.status === 'succeeded'`: turn ended without `done` or `stop`!
            if (stepRow.state === 'waiting_user' && activeStep.phase === 'waiting_user') {
                // Already waiting for a person after 3 reminders; wait for `personWrote(chatId)`.
                await this.waitForWake(live, signal);
                continue;
            }

            // Allow a brief settle window so ChatQueue/ThreadNotices/child threads finish committing.
            if (this.reminderSettleMs > 0) {
                await sleepAbortable(this.reminderSettleMs, signal);
            }

            // Re-check fresh state after settle window!
            const freshStored = getStoredAutomationRun(this.deps.store.db, runId);
            const freshActive = freshStored?.runtimeState.activeSteps[stepId];
            if (!freshStored || !freshActive) return;
            if (freshActive.acceptedResult !== undefined || freshActive.stopRequested) continue;

            const freshChat = getChat(this.deps.store.db, chatId);
            const freshRun = freshChat?.orchestratorRunId
                ? getRun(this.deps.store.db, freshChat.orchestratorRunId)
                : undefined;
            if (!freshChat || !freshRun || freshRun.status !== 'succeeded') continue;

            if (this.somethingExplainsRest(freshChat, freshRun.id)) {
                await this.waitForWake(live, signal, 250);
                continue;
            }

            const freshStep = freshStored.run.steps.find(candidate => candidate.stepId === stepId)!;
            if (freshStep.reminders < AUTOMATION_MAX_REMINDERS) {
                const nextReminder = freshStep.reminders + 1;
                const prompt = openStepReminderPrompt(stepId, nextReminder, AUTOMATION_MAX_REMINDERS);
                this.sendRetryOrReminder(live, stepId, chatId, prompt, { reminders: nextReminder });
                continue;
            }

            // 3 reminders sent with no result -> wait for a person!
            this.enterWaitingUser(live, stepId, chatId, STOPPED_WITHOUT_RESULT_REASON);
            await this.waitForWake(live, signal);
        }
    }

    private async waitForThreadStep(
        live: LiveAutomationRun,
        stepId: string,
        chatId: string,
        parentChatId: string,
        signal: AbortSignal
    ): Promise<void> {
        const { runId } = live;

        for (;;) {
            this.checkSignal(live, signal);

            const stored = getStoredAutomationRun(this.deps.store.db, runId);
            if (!stored) throw new CancelledError('Automation run removed');
            const stepRow = stored.run.steps.find(candidate => candidate.stepId === stepId)!;
            const activeStep = stored.runtimeState.activeSteps[stepId];
            if (!activeStep) return;

            // Phase: waiting for ThreadNotices to deliver the thread's report to its parent before parent continues!
            if (activeStep.phase === 'awaiting_notice') {
                if (this.hasPendingThreadNotice(parentChatId, chatId)) {
                    await this.waitForWake(live, signal, 50);
                    continue;
                }
                if (stepRow.state === 'failed') {
                    // Thread exhausted retries and failure notice has reached parent: leave step failed and let parent handle it.
                    this.deps.store.tx(() => {
                        const current = getStoredAutomationRun(this.deps.store.db, runId);
                        if (!current) return;
                        delete current.runtimeState.activeSteps[stepId];
                        updateAutomationRun(this.deps.store.db, current);
                    });
                    return;
                }
                this.completeStepRow(live, stepId, activeStep.acceptedResult ?? '');
                return;
            }

            const chat = getChat(this.deps.store.db, chatId);
            if (!chat || chat.archivedAt !== undefined) {
                throw new Error(`Thread chat ${chatId} was deleted or archived while step "${stepId}" was running`);
            }
            const threadRun = chat.orchestratorRunId ? getRun(this.deps.store.db, chat.orchestratorRunId) : undefined;
            if (!threadRun) {
                await this.waitForWake(live, signal);
                continue;
            }

            if (
                threadRun.status === 'queued' ||
                threadRun.status === 'running' ||
                threadRun.status === 'blocked' ||
                threadRun.status === 'waiting_background' ||
                threadRun.status === 'waiting_user'
            ) {
                await this.waitForWake(live, signal);
                continue;
            }

            if (threadRun.status === 'succeeded') {
                const text = threadRun.result?.trim() || lastTurnText(this.deps.store.db, threadRun.id) || '';
                this.deps.store.tx(() => {
                    const current = getStoredAutomationRun(this.deps.store.db, runId);
                    const active = current?.runtimeState.activeSteps[stepId];
                    if (!current || !active) return;
                    active.phase = 'awaiting_notice';
                    active.acceptedResult = text;
                    updateAutomationRun(this.deps.store.db, current);
                });
                continue;
            }

            if (threadRun.status === 'failed') {
                const error = threadRun.error ?? 'The thread failed without saying why';
                if (stepRow.attempts < 1 + AUTOMATION_MAX_CRASH_RETRIES) {
                    const retryNum = stepRow.attempts;
                    this.markStepRetrying(live, stepId, error);
                    await sleepAbortable(this.retryDelayMs, signal);
                    this.checkSignal(live, signal);
                    const prompt = crashRetryPrompt(stepId, error, retryNum, AUTOMATION_MAX_CRASH_RETRIES);
                    this.sendRetryOrReminder(live, stepId, chatId, prompt, { incrementAttempt: true });
                    continue;
                }
                // Retries exhausted: failure notice was NOT suppressed and is on its way to parent. Wait for notice delivery!
                this.deps.store.tx(() => {
                    const current = getStoredAutomationRun(this.deps.store.db, runId);
                    const row = current?.run.steps.find(candidate => candidate.stepId === stepId);
                    const active = current?.runtimeState.activeSteps[stepId];
                    if (!current || !row || !active) return;
                    const at = this.now();
                    row.state = 'failed';
                    row.error = error;
                    row.finishedAt = at;
                    updateAutomationStep(this.deps.store.db, runId, row);
                    active.phase = 'awaiting_notice';
                    updateAutomationRun(this.deps.store.db, current);
                    const event = appendAutomationRunEvent(
                        this.deps.store.db,
                        runId,
                        'step.updated',
                        current.run,
                        at,
                        row
                    );
                    this.publishEvent(current, event);
                });
                continue;
            }

            if (threadRun.status === 'interrupted') {
                const prompt = restartResumePrompt(stepId);
                this.sendRetryOrReminder(live, stepId, chatId, prompt, {});
                continue;
            }

            if (threadRun.status === 'cancelled') {
                if (threadRun.statusReason === STOPPED_TO_SEND_REASON) {
                    await this.waitForWake(live, signal);
                    continue;
                }
                const reason = threadRun.statusReason ?? 'The thread was stopped';
                this.failStepRow(live, stepId, reason);
                throw new Error(reason);
            }
        }
    }

    /* ----------------------------- Script Steps ------------------------------ */

    private async executeScriptStep(
        live: LiveAutomationRun,
        step: AutomationScriptStep,
        lane: LaneContext,
        signal: AbortSignal
    ): Promise<void> {
        const { runId } = live;
        const stored = getStoredAutomationRun(this.deps.store.db, runId);
        if (!stored) throw new CancelledError('Automation run removed');
        const stepRow = stored.run.steps.find(candidate => candidate.stepId === step.script)!;

        if (stepRow.state === 'succeeded') return;

        // Resuming a script failure already handed off to an agent before restart!
        const existingActive = stored.runtimeState.activeSteps[step.script];
        if (existingActive?.phase === 'telling_agent' && existingActive.chatId) {
            this.resumeInterruptedChatIfNeeded(runId, step.script, existingActive.chatId, existingActive);
            await this.withChatLock(live, existingActive.chatId, () =>
                this.waitForRootOrContinueStep(live, step.script, existingActive.chatId!, signal)
            );
            return;
        }

        // Script was running when the daemon restarted: NEVER rerun it silently!
        // First stop any surviving process tree (verifying start time so a reused PID is never touched),
        // then fail with the interrupted reason and apply the ordinary `if_fails` policy (tell agent or stop run).
        if (existingActive?.phase === 'running') {
            if (existingActive.process) {
                await killInterruptedScript(existingActive.process, this.deps.config.timings.killGraceMs);
                this.deps.store.tx(() => {
                    const current = getStoredAutomationRun(this.deps.store.db, runId);
                    const active = current?.runtimeState.activeSteps[step.script];
                    if (!current || !active) return;
                    delete active.process;
                    updateAutomationRun(this.deps.store.db, current);
                });
            }
            this.checkSignal(live, signal);

            const { content: partialTail } = readScriptLog(this.deps.config.dataDir, runId, step.script, 200);
            const logPath = scriptLogPath(this.deps.config.dataDir, runId, step.script);
            const failureMessage = `Script "${step.script}" was ${SCRIPT_RESTART_INTERRUPTED_REASON}`;
            await this.handleScriptFailure(live, step, lane, signal, {
                exitCode: null,
                timedOut: false,
                reason: `was ${SCRIPT_RESTART_INTERRUPTED_REASON}`,
                failureMessage,
                outputTail: partialTail,
                logPath,
            });
            return;
        }

        // Mark script step running.
        const priorResults: Record<string, string> = {};
        for (const candidate of stored.run.steps) {
            if (candidate.state === 'succeeded' && candidate.result !== undefined) {
                priorResults[candidate.stepId] = candidate.result;
            }
        }

        this.deps.store.tx(() => {
            const current = getStoredAutomationRun(this.deps.store.db, runId)!;
            const row = current.run.steps.find(candidate => candidate.stepId === step.script)!;
            const at = this.now();
            row.state = 'running';
            row.folderPath = lane.folderPath;
            if (lane.workspaceId) row.workspaceId = lane.workspaceId;
            row.attempts = Math.max(1, row.attempts + 1);
            row.startedAt = row.startedAt ?? at;
            delete row.error;
            delete row.finishedAt;
            updateAutomationStep(this.deps.store.db, runId, row);
            current.runtimeState.activeSteps[step.script] = {
                stepId: step.script,
                kind: 'script',
                phase: 'running',
                folderPath: lane.folderPath,
                ...(lane.workspaceId && { workspaceId: lane.workspaceId }),
            };
            updateAutomationRun(this.deps.store.db, current);
            const event = appendAutomationRunEvent(this.deps.store.db, runId, 'step.updated', current.run, at, row);
            this.publishEvent(current, event);
        });

        const timeoutMinutes =
            step.timeout_minutes ?? stored.run.snapshot.limits?.script_minutes ?? DEFAULT_AUTOMATION_SCRIPT_MINUTES;
        const timeoutMs = this.scriptTimeoutMsOverride ?? timeoutMinutes * 60_000;

        let scriptResult;
        try {
            scriptResult = await runAutomationScript({
                dataDir: this.deps.config.dataDir,
                runId,
                stepId: step.script,
                command: step.run,
                cwd: lane.folderPath,
                timeoutMs,
                graceMs: this.deps.config.timings.killGraceMs,
                context: {
                    runId,
                    automation: stored.run.automationName,
                    step: step.script,
                    subject: stored.run.subject,
                    folder: lane.folderPath,
                    trigger: stored.run.trigger,
                    results: priorResults,
                },
                signal,
                onSpawn: handle => {
                    live.activeScripts.set(step.script, { kill: handle.kill });
                    if (handle.process) {
                        this.deps.store.tx(() => {
                            const current = getStoredAutomationRun(this.deps.store.db, runId);
                            const active = current?.runtimeState.activeSteps[step.script];
                            if (!current || !active) return;
                            active.process = handle.process;
                            updateAutomationRun(this.deps.store.db, current);
                        });
                    }
                },
            });
        } finally {
            live.activeScripts.delete(step.script);
        }

        if (live.mode === 'shutdown') throw new ShutdownError();
        if (scriptResult.cancelled || signal.aborted) {
            throw signal.reason instanceof Error ? signal.reason : new CancelledError();
        }

        // Script succeeded!
        if (!scriptResult.timedOut && scriptResult.exitCode === 0) {
            this.deps.store.tx(() => {
                const current = getStoredAutomationRun(this.deps.store.db, runId);
                const row = current?.run.steps.find(candidate => candidate.stepId === step.script);
                if (!current || !row) return;
                const at = this.now();
                row.state = 'succeeded';
                row.exitCode = 0;
                row.logPath = scriptResult.logPath;
                row.outputTail = scriptResult.outputTail;
                row.result = scriptResult.outputTail || 'Exit code 0';
                row.finishedAt = at;
                updateAutomationStep(this.deps.store.db, runId, row);
                delete current.runtimeState.activeSteps[step.script];
                updateAutomationRun(this.deps.store.db, current);
                const event = appendAutomationRunEvent(this.deps.store.db, runId, 'step.updated', current.run, at, row);
                this.publishEvent(current, event);
            });
            return;
        }

        // Script failed (non-zero exit code or timed out).
        const failureMessage = scriptResult.timedOut
            ? `Script "${step.script}" timed out after ${timeoutMs} ms`
            : `Script "${step.script}" exited with code ${scriptResult.exitCode ?? 'unknown'}`;

        await this.handleScriptFailure(live, step, lane, signal, {
            exitCode: scriptResult.exitCode,
            timedOut: scriptResult.timedOut,
            failureMessage,
            outputTail: scriptResult.outputTail,
            logPath: scriptResult.logPath,
        });
    }

    private async handleScriptFailure(
        live: LiveAutomationRun,
        step: AutomationScriptStep,
        lane: LaneContext,
        signal: AbortSignal,
        outcome: {
            exitCode: number | null;
            timedOut: boolean;
            reason?: string;
            failureMessage: string;
            outputTail: string;
            logPath?: string;
        }
    ): Promise<void> {
        const { runId } = live;

        // Resolve failure policy: explicit `'stop'`, explicit `{ tell: id }`, or default tell most recent earlier agent if one exists.
        const tellAgentId = this.resolveScriptTellTarget(step, lane, runId);
        if (!tellAgentId) {
            this.deps.store.tx(() => {
                const current = getStoredAutomationRun(this.deps.store.db, runId);
                const row = current?.run.steps.find(candidate => candidate.stepId === step.script);
                if (!current || !row) return;
                const at = this.now();
                row.state = 'failed';
                row.exitCode = outcome.exitCode ?? undefined;
                if (outcome.logPath) row.logPath = outcome.logPath;
                row.outputTail = outcome.outputTail;
                row.error = outcome.failureMessage;
                row.finishedAt = at;
                updateAutomationStep(this.deps.store.db, runId, row);
                delete current.runtimeState.activeSteps[step.script];
                updateAutomationRun(this.deps.store.db, current);
                const event = appendAutomationRunEvent(this.deps.store.db, runId, 'step.updated', current.run, at, row);
                this.publishEvent(current, event);
            });
            throw new Error(outcome.failureMessage);
        }

        const latest = getStoredAutomationRun(this.deps.store.db, runId)!;
        const targetRef = latest.runtimeState.agentChats[tellAgentId];
        if (!targetRef) {
            this.failStepRow(live, step.script, `${outcome.failureMessage} (agent "${tellAgentId}" has no chat)`);
            throw new Error(outcome.failureMessage);
        }

        await this.withChatLock(live, targetRef.chatId, async () => {
            this.checkSignal(live, signal);
            const prompt = scriptFailurePrompt(latest.run, step, {
                exitCode: outcome.exitCode,
                timedOut: outcome.timedOut,
                ...(outcome.reason && { reason: outcome.reason }),
                outputTail: outcome.outputTail,
                logPath: outcome.logPath,
            });
            this.deps.store.tx(() => {
                const current = getStoredAutomationRun(this.deps.store.db, runId)!;
                const row = current.run.steps.find(candidate => candidate.stepId === step.script)!;
                const at = this.now();
                setChatAutomation(this.deps.store.db, targetRef.chatId, runId, step.script);
                const delivery = this.deliverAutomationMessageInTx(current.run, step.script, targetRef.chatId, prompt);
                row.chatId = targetRef.chatId;
                row.targetAgentId = tellAgentId;
                row.exitCode = outcome.exitCode ?? undefined;
                if (outcome.logPath) row.logPath = outcome.logPath;
                row.outputTail = outcome.outputTail;
                row.reminders = 0;
                row.attempts = 1;
                updateAutomationStep(this.deps.store.db, runId, row);
                current.runtimeState.activeSteps[step.script] = {
                    stepId: step.script,
                    kind: 'script',
                    phase: 'telling_agent',
                    chatId: targetRef.chatId,
                    targetAgentId: tellAgentId,
                    folderPath: lane.folderPath,
                    ...(lane.workspaceId && { workspaceId: lane.workspaceId }),
                    ...(delivery.afterSeq !== undefined && { afterSeq: delivery.afterSeq }),
                    ...(delivery.queuedMessageId && { queuedMessageId: delivery.queuedMessageId }),
                };
                updateAutomationRun(this.deps.store.db, current);
                const event = appendAutomationRunEvent(this.deps.store.db, runId, 'step.updated', current.run, at, row);
                this.publishEvent(current, event);
            });

            await this.waitForRootOrContinueStep(live, step.script, targetRef.chatId, signal);
        });
    }

    private resolveScriptTellTarget(
        step: AutomationScriptStep,
        lane: LaneContext,
        runId: AutomationRunId
    ): string | undefined {
        if (step.if_fails === 'stop') return undefined;
        if (step.if_fails && typeof step.if_fails === 'object') return step.if_fails.tell;
        // Default: tell the most recent earlier root agent in scope, or most recent earlier agent if any.
        const stored = getStoredAutomationRun(this.deps.store.db, runId);
        if (!stored) return undefined;
        for (let i = lane.recentAgents.length - 1; i >= 0; i--) {
            const id = lane.recentAgents[i]!;
            const ref = stored.runtimeState.agentChats[id];
            if (ref && !ref.isThread) return id;
        }
        for (let i = lane.recentAgents.length - 1; i >= 0; i--) {
            const id = lane.recentAgents[i]!;
            if (stored.runtimeState.agentChats[id]) return id;
        }
        return undefined;
    }

    /* ----------------------------- State Helpers ----------------------------- */

    private deliverAutomationMessage(
        runId: AutomationRunId,
        stepId: string,
        chatId: string,
        content: string
    ): { afterSeq?: number; queuedMessageId?: string } {
        return this.deps.store.tx(() => {
            const stored = getStoredAutomationRun(this.deps.store.db, runId)!;
            return this.deliverAutomationMessageInTx(stored.run, stepId, chatId, content);
        });
    }

    private deliverAutomationMessageInTx(
        run: AutomationRun,
        stepId: string,
        chatId: string,
        content: string
    ): { afterSeq?: number; queuedMessageId?: string } {
        const chat = requireChat(this.deps.store, chatId);
        // Clear any leftover queue pause on this automation chat before sending a step/retry/reminder message.
        if (chat.queuePaused !== undefined) {
            const { queuePaused: _paused, ...unpaused } = chat;
            saveChat(this.deps.store, { ...unpaused, updatedAt: this.now() });
        }
        // If reusing a chat whose prior turn was cancelled before opening a session, drop its stale unsent prompt.
        if (chat.orchestratorRunId) {
            const existingRun = getRun(this.deps.store.db, chat.orchestratorRunId);
            if (existingRun && existingRun.status === 'cancelled' && existingRun.sessionId === undefined) {
                setRunWork(this.deps.store.db, existingRun.id, { nextPrompt: null, nextAttachments: null });
            }
        }
        const from: MessageSource = {
            kind: 'automation',
            runId: run.id,
            automationName: run.automationName,
            stepId,
        };
        const sent = sendMessage(
            {
                store: this.deps.store,
                runs: this.deps.runs,
                driver: this.deps.driver,
                attachments: this.deps.attachments,
                agents: this.deps.agents,
                queue: this.deps.queue,
                dataDir: this.deps.config.dataDir,
                autopilot: this.deps.autopilot,
                ciRuns: this.deps.ciRuns,
                prTriage: this.deps.prTriage,
            },
            chatId,
            { text: content, content, mode: 'queue', from }
        );
        if (sent.delivery === 'queued') {
            const updatedChat = getChat(this.deps.store.db, chatId);
            const queuedId = updatedChat?.queue?.at(-1)?.id;
            return { ...(queuedId && { queuedMessageId: queuedId }) };
        }
        return { afterSeq: lastUserSeq(this.deps.store.db, sent.runId) };
    }

    private resumeInterruptedChatIfNeeded(
        runId: AutomationRunId,
        stepId: string,
        chatId: string,
        activeStep: AutomationActiveStepState
    ): void {
        if (activeStep.phase === 'awaiting_notice' || activeStep.acceptedResult !== undefined) return;
        const chat = getChat(this.deps.store.db, chatId);
        const run = chat?.orchestratorRunId ? getRun(this.deps.store.db, chat.orchestratorRunId) : undefined;
        if (!run || run.status !== 'interrupted') return;

        const prompt = restartResumePrompt(stepId);
        this.deps.store.tx(() => {
            const current = getStoredAutomationRun(this.deps.store.db, runId);
            const active = current?.runtimeState.activeSteps[stepId];
            if (!current || !active) return;
            const delivery = this.deliverAutomationMessageInTx(current.run, stepId, chatId, prompt);
            active.afterSeq = delivery.afterSeq;
            active.queuedMessageId = delivery.queuedMessageId;
            updateAutomationRun(this.deps.store.db, current);
        });
    }

    private sendRetryOrReminder(
        live: LiveAutomationRun,
        stepId: string,
        chatId: string,
        prompt: string,
        opts: { incrementAttempt?: boolean; reminders?: number }
    ): void {
        const { runId } = live;
        this.deps.store.tx(() => {
            const current = getStoredAutomationRun(this.deps.store.db, runId);
            const row = current?.run.steps.find(candidate => candidate.stepId === stepId);
            const active = current?.runtimeState.activeSteps[stepId];
            if (!current || !row || !active) return;

            const at = this.now();
            const delivery = this.deliverAutomationMessageInTx(current.run, stepId, chatId, prompt);
            row.state = 'running';
            if (opts.incrementAttempt) row.attempts += 1;
            if (opts.reminders !== undefined) row.reminders = opts.reminders;
            delete row.error;
            updateAutomationStep(this.deps.store.db, runId, row);

            active.phase = active.kind === 'script' ? 'telling_agent' : 'running';
            active.afterSeq = delivery.afterSeq;
            active.queuedMessageId = delivery.queuedMessageId;
            this.recomputeRunStateInTx(current, at);
            updateAutomationRun(this.deps.store.db, current);
            const event = appendAutomationRunEvent(this.deps.store.db, runId, 'step.updated', current.run, at, row);
            this.publishEvent(current, event);
        });
        this.armWorkTimer(live);
    }

    private markStepRetrying(live: LiveAutomationRun, stepId: string, error: string): void {
        const { runId } = live;
        this.deps.store.tx(() => {
            const current = getStoredAutomationRun(this.deps.store.db, runId);
            const row = current?.run.steps.find(candidate => candidate.stepId === stepId);
            const active = current?.runtimeState.activeSteps[stepId];
            if (!current || !row || !active) return;
            const at = this.now();
            row.state = 'retrying';
            row.error = error;
            updateAutomationStep(this.deps.store.db, runId, row);
            active.phase = 'retrying';
            this.recomputeRunStateInTx(current, at);
            updateAutomationRun(this.deps.store.db, current);
            const event = appendAutomationRunEvent(this.deps.store.db, runId, 'step.updated', current.run, at, row);
            this.publishEvent(current, event);
        });
    }

    private enterWaitingUser(live: LiveAutomationRun, stepId: string, chatId: string, reason: string): void {
        const { runId } = live;
        let changed = false;
        this.deps.store.tx(() => {
            const current = getStoredAutomationRun(this.deps.store.db, runId);
            const row = current?.run.steps.find(candidate => candidate.stepId === stepId);
            const active = current?.runtimeState.activeSteps[stepId];
            if (!current || !row || !active) return;
            if (
                row.state === 'waiting_user' &&
                current.run.waitingReason === reason &&
                current.run.waitingChatId === chatId &&
                current.run.waitingStepId === stepId
            ) {
                return;
            }
            const at = this.now();
            row.state = 'waiting_user';
            updateAutomationStep(this.deps.store.db, runId, row);
            active.phase = 'waiting_user';
            current.run.waitingReason = reason;
            current.run.waitingChatId = chatId;
            current.run.waitingStepId = stepId;
            this.recomputeRunStateInTx(current, at);
            updateAutomationRun(this.deps.store.db, current);
            const eventType: AutomationProgressEventType =
                current.run.state === 'waiting_user' ? 'run.waiting' : 'step.updated';
            const event = appendAutomationRunEvent(this.deps.store.db, runId, eventType, current.run, at, row);
            this.publishEvent(current, event);
            changed = true;
        });
        if (changed) this.armWorkTimer(live);
    }

    private leaveWaitingUser(live: LiveAutomationRun, stepId: string): void {
        const { runId } = live;
        let changed = false;
        this.deps.store.tx(() => {
            const current = getStoredAutomationRun(this.deps.store.db, runId);
            const row = current?.run.steps.find(candidate => candidate.stepId === stepId);
            const active = current?.runtimeState.activeSteps[stepId];
            if (!current || !row || !active || row.state !== 'waiting_user') return;
            const at = this.now();
            row.state = 'running';
            updateAutomationStep(this.deps.store.db, runId, row);
            active.phase = active.kind === 'script' ? 'telling_agent' : 'running';
            if (current.run.waitingStepId === stepId) {
                delete current.run.waitingReason;
                delete current.run.waitingChatId;
                delete current.run.waitingStepId;
            }
            this.recomputeRunStateInTx(current, at);
            updateAutomationRun(this.deps.store.db, current);
            const event = appendAutomationRunEvent(this.deps.store.db, runId, 'step.updated', current.run, at, row);
            this.publishEvent(current, event);
            changed = true;
        });
        if (changed) this.armWorkTimer(live);
    }

    private completeStepRow(live: LiveAutomationRun, stepId: string, result: string): void {
        const { runId } = live;
        this.deps.store.tx(() => {
            const current = getStoredAutomationRun(this.deps.store.db, runId);
            const row = current?.run.steps.find(candidate => candidate.stepId === stepId);
            if (!current || !row) return;
            const at = this.now();
            row.state = 'succeeded';
            row.result = result;
            delete row.error;
            row.finishedAt = at;
            updateAutomationStep(this.deps.store.db, runId, row);
            delete current.runtimeState.activeSteps[stepId];
            if (current.run.waitingStepId === stepId) {
                delete current.run.waitingReason;
                delete current.run.waitingChatId;
                delete current.run.waitingStepId;
            }
            this.recomputeRunStateInTx(current, at);
            updateAutomationRun(this.deps.store.db, current);
            const event = appendAutomationRunEvent(this.deps.store.db, runId, 'step.updated', current.run, at, row);
            this.publishEvent(current, event);
        });
        this.armWorkTimer(live);
    }

    private failStepRow(live: LiveAutomationRun, stepId: string, error: string): void {
        const { runId } = live;
        this.deps.store.tx(() => {
            const current = getStoredAutomationRun(this.deps.store.db, runId);
            const row = current?.run.steps.find(candidate => candidate.stepId === stepId);
            if (!current || !row) return;
            const at = this.now();
            row.state = 'failed';
            row.error = error;
            row.finishedAt = at;
            updateAutomationStep(this.deps.store.db, runId, row);
            delete current.runtimeState.activeSteps[stepId];
            updateAutomationRun(this.deps.store.db, current);
            const event = appendAutomationRunEvent(this.deps.store.db, runId, 'step.updated', current.run, at, row);
            this.publishEvent(current, event);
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

        if (nextState === 'waiting_user') {
            if (stored.run.workStartedAt !== undefined) {
                stored.run.workMs += Math.max(0, at - stored.run.workStartedAt);
                delete stored.run.workStartedAt;
            }
        } else {
            stored.run.workStartedAt = stored.run.workStartedAt ?? at;
        }
        stored.run.state = nextState;
    }

    private enterStoppingStateInTx(stored: StoredAutomationRun, at: number): void {
        if (isTerminalAutomationRunState(stored.run.state)) return;
        if (stored.run.workStartedAt !== undefined) {
            stored.run.workMs += Math.max(0, at - stored.run.workStartedAt);
            delete stored.run.workStartedAt;
        }
        const changed = stored.run.state !== 'stopping';
        stored.run.state = 'stopping';
        delete stored.run.waitingReason;
        delete stored.run.waitingChatId;
        delete stored.run.waitingStepId;
        updateAutomationRun(this.deps.store.db, stored);
        if (changed) {
            const event = appendAutomationRunEvent(this.deps.store.db, stored.run.id, 'run.updated', stored.run, at);
            this.publishEvent(stored, event);
        }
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

    private flushActiveWorkMs(runId: AutomationRunId): void {
        try {
            this.deps.store.tx(() => {
                const current = getStoredAutomationRun(this.deps.store.db, runId);
                if (!current || current.run.workStartedAt === undefined) return;
                const at = this.now();
                current.run.workMs += Math.max(0, at - current.run.workStartedAt);
                delete current.run.workStartedAt;
                updateAutomationRun(this.deps.store.db, current);
            });
        } catch {
            // Store may already be closing during shutdown.
        }
    }

    private finalizeRun(
        runId: AutomationRunId,
        state: 'succeeded' | 'failed' | 'cancelled',
        outcome: { result?: string; error?: string }
    ): void {
        this.deps.store.tx(() => {
            const current = getStoredAutomationRun(this.deps.store.db, runId);
            if (!current || isTerminalAutomationRunState(current.run.state)) return;

            const at = this.now();
            if (current.run.workStartedAt !== undefined) {
                current.run.workMs += Math.max(0, at - current.run.workStartedAt);
                delete current.run.workStartedAt;
            }

            const pendingStop = current.runtimeState.pendingStop;
            for (const step of current.run.steps) {
                const active = current.runtimeState.activeSteps[step.stepId];
                const stopChoice =
                    active?.stopRequested ??
                    (pendingStop && pendingStop.stepId === step.stepId
                        ? { reason: pendingStop.reason, failed: pendingStop.failed }
                        : undefined);
                if (stopChoice && state !== 'cancelled') {
                    step.state = stopChoice.failed ? 'failed' : 'succeeded';
                    if (stopChoice.failed) step.error = stopChoice.reason;
                    else step.result = stopChoice.reason;
                    step.finishedAt = at;
                    updateAutomationStep(this.deps.store.db, runId, step);
                    continue;
                }
                if (step.state === 'running' || step.state === 'waiting_user' || step.state === 'retrying') {
                    step.state = state === 'cancelled' || pendingStop ? 'cancelled' : 'failed';
                    if (outcome.error && !step.error && step.state === 'failed') step.error = outcome.error;
                    step.finishedAt = at;
                    updateAutomationStep(this.deps.store.db, runId, step);
                } else if (step.state === 'pending') {
                    step.state = state === 'cancelled' ? 'cancelled' : 'skipped';
                    updateAutomationStep(this.deps.store.db, runId, step);
                }
            }

            current.runtimeState.activeSteps = {};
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
        // Waiting for a person does NOT count toward the run's work time limit.
        if (stored.run.state === 'waiting_user' || stored.run.workStartedAt === undefined) return;

        const maxMs = this.runLimitMsOf(stored.run);
        const elapsed = stored.run.workMs + Math.max(0, this.now() - stored.run.workStartedAt);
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
     * Keeps the run visibly in `stopping` and NEVER finalizes until every script process tree and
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
                this.enterStoppingStateInTx(current, at);
            }
        });

        // Stop any live scripts and any surviving script processes from before a restart.
        for (const script of live.activeScripts.values()) script.kill();
        await this.killSurvivingScriptsOfRun(runId);

        if (intention.kind === 'stop') {
            const { stop } = intention;
            const callingTree = new Set<string>();
            if (stop.chatId) {
                callingTree.add(stop.chatId);
                for (const desc of listChatDescendants(this.deps.store.db, stop.chatId)) {
                    callingTree.add(desc.chat.id);
                }
            }

            // Immediately cancel and wait for all OTHER lanes/chats to stop.
            await this.stopChatsOfRun(live, runId, stop.reason, callingTree);

            // Give the calling agent (and anything below it) a short grace period to end its turn cleanly,
            // then cancel it and wait until confirmed stopped.
            if (stop.chatId) {
                await this.waitOrCancelCallingChatTree(live, stop.chatId, stop.reason, stop.requestedAt);
            }

            // Re-verify nothing else in the entire run is still live before finalizing.
            await this.stopChatsOfRun(live, runId, stop.reason, new Set());
            this.finalizeRun(runId, stop.failed ? 'failed' : 'succeeded', {
                ...(stop.failed ? { error: stop.reason } : { result: stop.reason }),
            });
            return;
        }

        await this.stopChatsOfRun(live, runId, intention.reason, new Set());
        if (intention.kind === 'cancel') {
            this.finalizeRun(runId, 'cancelled', { error: intention.reason });
        } else {
            this.finalizeRun(runId, 'failed', { error: intention.reason });
        }
    }

    private async killSurvivingScriptsOfRun(runId: AutomationRunId): Promise<void> {
        const stored = getStoredAutomationRun(this.deps.store.db, runId);
        if (!stored) return;
        for (const active of Object.values(stored.runtimeState.activeSteps)) {
            if (active.kind !== 'script' || !active.process) continue;
            await killInterruptedScript(active.process, this.deps.config.timings.killGraceMs);
            this.deps.store.tx(() => {
                const current = getStoredAutomationRun(this.deps.store.db, runId);
                const step = current?.runtimeState.activeSteps[active.stepId];
                if (!current || !step) return;
                delete step.process;
                updateAutomationRun(this.deps.store.db, current);
            });
        }
    }

    private isChatTreeStopped(rootChatId: string): boolean {
        const ids = [rootChatId, ...listChatDescendants(this.deps.store.db, rootChatId).map(d => d.chat.id)];
        for (const chatId of ids) {
            const chat = getChat(this.deps.store.db, chatId);
            if (!chat?.orchestratorRunId) continue;
            const run = getRun(this.deps.store.db, chat.orchestratorRunId);
            if (!run) continue;
            if (!isTerminalRunStatus(run.status) || !this.deps.driver.canHandOffSession(run.id)) {
                return false;
            }
        }
        return true;
    }

    private async waitOrCancelCallingChatTree(
        live: LiveAutomationRun,
        chatId: string,
        reason: string,
        requestedAt: number
    ): Promise<void> {
        const graceDeadline = requestedAt + this.stopGraceMs;
        while (this.now() < graceDeadline) {
            if (live.mode === 'shutdown' || this.stopped) throw new ShutdownError();
            if (this.isChatTreeStopped(chatId)) return;
            await Bun.sleep(25);
        }

        if (this.isChatTreeStopped(chatId)) return;

        // Grace period expired while the calling turn or its descendants are still live: cancel them and wait until confirmed stopped.
        for (;;) {
            if (live.mode === 'shutdown' || this.stopped) throw new ShutdownError();
            const ids = [chatId, ...listChatDescendants(this.deps.store.db, chatId).map(d => d.chat.id)];
            let anyLive = false;
            for (const id of ids) {
                const chat = getChat(this.deps.store.db, id);
                if (!chat?.orchestratorRunId) continue;
                const run = getRun(this.deps.store.db, chat.orchestratorRunId);
                if (!run) continue;
                if (!isTerminalRunStatus(run.status)) {
                    anyLive = true;
                    try {
                        this.deps.store.tx(() => {
                            const currentRun = getRun(this.deps.store.db, run.id);
                            if (currentRun && !isTerminalRunStatus(currentRun.status)) {
                                this.deps.runs.cancel(run.id, reason);
                            }
                            this.deps.queue.pause(id, 'stopped');
                        });
                    } catch {
                        // Already terminal or removed.
                    }
                } else if (!this.deps.driver.canHandOffSession(run.id)) {
                    anyLive = true;
                }
            }
            if (!anyLive) return;
            await Bun.sleep(25);
        }
    }

    /**
     * Cancels all chats of `runId` (and all descendants) except `excludeChatIds` and waits until every
     * cancelled run is confirmed terminal AND its engine session is unwound (`canHandOffSession === true`).
     * Never times out into a premature finalization while a session can still be alive; throws `ShutdownError`
     * only if the daemon itself shuts down, leaving the run in `stopping` for recovery.
     */
    private async stopChatsOfRun(
        live: LiveAutomationRun,
        runId: AutomationRunId,
        reason: string,
        excludeChatIds: ReadonlySet<string>
    ): Promise<void> {
        for (;;) {
            if (live.mode === 'shutdown' || this.stopped) throw new ShutdownError();

            const stored = getStoredAutomationRun(this.deps.store.db, runId);
            if (!stored) return;

            const rootIds = new Set<string>();
            if (stored.run.rootChatId) rootIds.add(stored.run.rootChatId);
            for (const ref of Object.values(stored.runtimeState.agentChats)) rootIds.add(ref.chatId);
            for (const step of stored.run.steps) {
                if (step.chatId) rootIds.add(step.chatId);
            }

            const allChats = new Set<string>();
            for (const id of rootIds) {
                if (!excludeChatIds.has(id)) allChats.add(id);
                for (const desc of listChatDescendants(this.deps.store.db, id)) {
                    if (!excludeChatIds.has(desc.chat.id)) allChats.add(desc.chat.id);
                }
            }

            let anyLive = false;
            for (const chatId of allChats) {
                const chat = getChat(this.deps.store.db, chatId);
                if (!chat?.orchestratorRunId) continue;
                const run = getRun(this.deps.store.db, chat.orchestratorRunId);
                if (!run) continue;

                if (!isTerminalRunStatus(run.status)) {
                    anyLive = true;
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
                    anyLive = true;
                }
            }

            if (!anyLive) return;
            await Bun.sleep(25);
        }
    }

    /* -------------------------------- Helpers -------------------------------- */

    private somethingExplainsRest(chat: Chat, runId: string): boolean {
        const db = this.deps.store.db;

        // 1. Working child threads or pending thread notices
        const childWorking = listChildChats(db, chat.id).some(thread => {
            const threadRun = thread.orchestratorRunId ? getRun(db, thread.orchestratorRunId) : undefined;
            return !threadRun || !isTerminalRunStatus(threadRun.status);
        });
        if (childWorking) return true;
        if (db.query('SELECT 1 FROM thread_notices WHERE parent_chat_id = ? LIMIT 1').get(chat.id)) return true;

        // 2. Working workflows or pending workflow notices
        if (countWorkflowRuns(db, { originChatId: chat.id, states: ['queued', 'running'] }) > 0) return true;
        if (countWorkflowRuns(db, { originChatId: chat.id, notices: ['pending'] }) > 0) return true;

        // 3. CI the chat is waiting for
        if (waitsForCi(this.deps.store, chat)) return true;

        // 4. Waiting message in queue (unpaused)
        if (queueOf(chat).length > 0 && chat.queuePaused === undefined) return true;

        // 5. Open question
        if (listOpenQuestions(db, runId).length > 0) return true;

        return false;
    }

    private hasPendingThreadNotice(parentChatId: string, threadChatId: string): boolean {
        return Boolean(
            this.deps.store.db
                .query('SELECT 1 FROM thread_notices WHERE parent_chat_id = ? AND thread_id = ?')
                .get(parentChatId, threadChatId)
        );
    }

    private willRetryCrashedThread(chatId: string): boolean {
        const chat = getChat(this.deps.store.db, chatId);
        if (!chat?.automationRunId || !chat.parentChatId) return false;
        const stored = getStoredAutomationRun(this.deps.store.db, chat.automationRunId);
        if (!stored || isTerminalAutomationRunState(stored.run.state)) return false;
        for (const active of Object.values(stored.runtimeState.activeSteps)) {
            if (active.chatId !== chatId || active.phase === 'awaiting_notice') continue;
            const step = stored.run.steps.find(candidate => candidate.stepId === active.stepId);
            if (step && step.attempts < 1 + AUTOMATION_MAX_CRASH_RETRIES) {
                return true;
            }
        }
        return false;
    }

    private resolveRoleId(roleName: string | undefined, preResolved?: string): string | undefined {
        if (preResolved) return preResolved;
        if (!roleName) return undefined;
        const catalog = this.deps.threads.roleCatalog();
        const needle = roleName.trim().toLowerCase();
        const exact = catalog.find(role => role.id.toLowerCase() === needle || role.label.toLowerCase() === needle);
        return exact?.id ?? roleName;
    }

    private selectAgent(project: Project, roleId: string | undefined) {
        const defaultEngine = this.deps.runs.resolveEngine(project);
        return this.deps.threads.resolveSelection({ engine: defaultEngine }, project, {
            ...(roleId !== undefined && { role: roleId }),
        });
    }

    private async withChatLock<T>(live: LiveAutomationRun, chatId: string, work: () => Promise<T>): Promise<T> {
        const previous = live.chatLocks.get(chatId) ?? Promise.resolve();
        let release!: () => void;
        const current = new Promise<void>(resolve => {
            release = resolve;
        });
        const tail = previous.then(() => current);
        live.chatLocks.set(chatId, tail);
        try {
            await previous;
            return await work();
        } finally {
            release();
            if (live.chatLocks.get(chatId) === tail) live.chatLocks.delete(chatId);
        }
    }

    private isShuttingDown(live: LiveAutomationRun): boolean {
        return live.mode === 'shutdown' || this.stopped;
    }

    private checkSignal(live: LiveAutomationRun, signal?: AbortSignal): void {
        if (live.mode === 'shutdown') throw new ShutdownError();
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

    private publishEvent(stored: StoredAutomationRun, event: AutomationProgressEvent): void {
        this.deps.store.emit(
            stored.run.projectId,
            { type: 'automation.run.upserted', run: event.run },
            `automation:${stored.run.id}`,
            stored.actAs
        );
        this.deps.store.afterCommit(() => {
            for (const listener of this.listeners) {
                try {
                    listener(event);
                } catch (error) {
                    console.error(`[clowdy] automation progress listener failed:`, error);
                }
            }
        });
    }
}
