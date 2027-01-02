import {
    ACTIVE_RUN_STATUSES,
    autopilotPermissionTier,
    clampAutopilotPolicyForLevel,
    defaultAutopilotPolicy,
    isTerminalRunStatus,
    resolveAutopilotPolicy,
    STOPPED_TOOL,
    STOPPED_TOOL_MESSAGE,
} from '@clowdy/protocol';

import { actorOfOwner, type ChatOwner, getChatOwner, getRunOwner } from '../actor';
import { toAttachment } from '../attachments/service';
import { readBrowserSiteAccess, readLocalWork, readRunConcurrency, writeRunConcurrency } from '../db/appSettings';
import { getChat } from '../db/chats';
import { deleteQuestionDrafts } from '../db/clientState';
import {
    canReusePendingSession,
    findApproval,
    findQuestion,
    lastQuestion,
    listOpenApprovals,
    listOpenAssistantMessages,
    listOpenQuestions,
    listOpenThoughts,
    listPendingQuestionAnswers,
    listRunningTools,
    nextSeq,
} from '../db/items';
import { effectiveAutopilotProfiles, getProject } from '../db/projects';
import {
    activeSubtree,
    clearAwaitingUser,
    countActiveRuns,
    countRunsWithRole,
    getRun,
    getRunStatus,
    getRunWork,
    listActiveRuns,
    listEnginePauses,
    listRunsWithProcess,
    refreshRunMessages,
    saveEnginePause,
    setRunWork,
    toldPolicyAfterCut,
    upsertRun,
    withRunAttentionSeq,
} from '../db/runs';
import { recordUsage } from '../db/usage';
import { countWorkflowRuns } from '../db/workflowRuns';
import { appendItem, publishItemFlags, updateItem } from '../domain/items';
import { assertChatAvailable, assertNotBeingCloned, assertWorkspaceAvailable, runPlace } from '../domain/workspaces';
import { hasOpenWorkPlanSteps } from '../engine/acp/work-plan';
import { conflict, errorMessage, invalid, notFound, unavailable } from '../errors';
import { newId } from '../ids';
import { EngineLimits } from './limits';
import { killSurvivor, linuxProcessStart, mayBeSameProcess, signalProcess } from './processes';
import { QUEUE_REASON, Scheduler } from './scheduler';
import { sessionReconstructionPrefix } from './sessionReconstruction';
import { canTransition, NEEDS_REASON } from './transitions';

import type {
    ApprovalDecision,
    AutoAnswerCountdown,
    AutopilotPolicy,
    BackgroundItem,
    Chat,
    ChatMode,
    EngineId,
    MessageAuthor,
    Project,
    QuestionEntryAnswer,
    QuestionNoteInput,
    Run,
    RunConcurrency,
    RunContext,
    RunStatus,
    RunUsage,
    StreamItem,
    UsageTotals,
    WorkPlan,
} from '@clowdy/protocol';
import type { AgentFile } from '../attachments/message';
import type { AttachmentsService } from '../attachments/service';
import type { Config } from '../config';
import type { AttachmentRecord } from '../db/attachments';
import type { RunProcess } from '../db/runs';
import type { AgentRegistry } from '../engine/acp/registry';
import type { ApprovalRequest, EngineRegistry, EngineUsage } from '../engine/types';
import type { Store } from '../store';
import type { AskQuestionPayload } from './tool-kit';
import type { WorkerResults } from './worker-tools';

const CANCEL_REASON = 'Cancelled by user';
const NO_RECOMMENDATION_ANSWER = 'No option was marked recommended — decide on your own';

export function formatAutoAnswerNote(minutes: number | undefined): string {
    const duration = minutes !== undefined ? ` after ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}` : '';
    return `Auto-answered${duration} because there was no user response; recommended options were selected where provided.`;
}

/** What the person answered a question: their words (the option's label, or their own) and the files they put with them, as the agent will read them. */
export interface QuestionAnswer {
    words: string;
    files: AgentFile[];
    byQuestion?: Record<string, { words: string; files: AgentFile[]; note?: { text: string; files: AgentFile[] } }>;
    note?: { text: string; files: AgentFile[] };
    autoAnsweredAfterMinutes?: number;
    /** The person who answered, when that is not the owner of the chat. */
    answeredBy?: MessageAuthor;
}

export interface QuestionAnswerInput {
    answer?: string;
    attachmentIds?: readonly string[];
    answers?: Record<string, { answer: string; attachmentIds?: readonly string[]; note?: QuestionNoteInput }>;
    note?: QuestionNoteInput;
}

/** A run the driver drives: a chat's orchestrator. A native sub-agent is made by `createNative`. */
export interface NewRun {
    project: Project;
    role: 'orchestrator';
    summary: string;
    chatId?: string;
    engine?: EngineId;
    model?: string;
    /** The reasoning level, in the engine's own spelling. */
    effort?: string;
    fast?: boolean;
    /** Where the engine works; absent, the folder its chat works in, else the project's main folder (`workingFolder` in `domain/places.ts`). */
    cwd?: string;
    /** What the run's first turn is told. */
    nextPrompt?: string;
    nextAttachments?: string[];
}

export interface StatusOptions {
    reason?: string;
    usageLimitUntil?: number;
    result?: string;
    error?: string;
    /** Why a failed run failed, as the engine classed it (`Run.failureCode`). */
    failureCode?: string;
    /** Clears any retained turn checklist when starting a new turn. */
    clearWorkPlan?: boolean;
}

const isActive = (status: RunStatus) => ACTIVE_RUN_STATUSES.includes(status);

const measured = (value: number | undefined) =>
    value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined;

const countdownOf = (ms: number): AutoAnswerCountdown => {
    const from = Date.now();
    return { from, at: from + ms };
};

/** The part of a question item that shows the files of its answer: nothing for an answer of words alone. */
const attached = (files: readonly AttachmentRecord[]) =>
    files.length > 0 ? { attachments: files.map(toAttachment) } : {};

/** What one report of an agent added to the totals. A number it did not give is absent, which is not the same as zero. */
export type CountedUsage = Partial<Pick<UsageTotals, 'inputTokens' | 'cacheReadTokens' | 'outputTokens' | 'costUsd'>>;

/** Everything about a run's life that is not the engine conversation: creation, the status machine, slots, waiting, cancelling. */
export class RunService {
    readonly limits: EngineLimits;
    /** Records dependent state inside the status transaction. */
    onOrchestratorStatusInTransaction: (run: Run) => void = () => undefined;
    /** Called after the commit in which a chat's orchestrator changed status, with the run as it is now. */
    onOrchestratorStatus: (run: Run) => void = () => undefined;
    /** Takes what a workflow worker submits with `workflow_result` (`worker-tools.ts`); set by `WorkflowWorkers`, which owns the calls the workers answer. Absent where no workflow host is built. */
    workerResults?: WorkerResults;
    /** Starts a new turn after a durable question is answered. */
    onDurableAnswer: (runId: string) => void = () => undefined;
    /**
     * Prepares the request that asks the live session which owns the native sub-agent `run` to end it alone (the driver sets it), with the reason its run
     * will show. Answers the function that sends it, or `undefined` when the request cannot be made: the session is not live, cannot end that sub-agent, or
     * has not got it open. It sends nothing itself: the caller sends once its transaction has committed (`stopAlone`), because the agent hears of it and a
     * rollback cannot take that back. The sub-agent's run ends later, through the engine's own `subagent` event, not here.
     */
    stopNative: (run: Run, reason: string) => (() => void) | undefined = () => undefined;
    /**
     * Prepares the request that asks the live session of the run `runId` to end its background command `itemId` alone (the driver sets it). Answers the
     * function that sends it, or `undefined` when the request cannot be made (the session is not live, cannot end that command, or has not got it open).
     * It sends nothing itself: the caller sends once its transaction has committed (`stopBackground`), as for a sub-agent.
     */
    stopCommand: (runId: string, itemId: string) => (() => void) | undefined = () => undefined;
    private scheduler: Scheduler;
    private concurrencyOverrides: Partial<RunConcurrency>;
    private controllers = new Map<string, AbortController>();
    private answers = new Map<string, (answer: QuestionAnswer) => void>();
    /** Runs with a question card open: a run asks one question at a time, because a reply wakes the run and a second open card could no longer be answered. */
    private asking = new Set<string>();
    /** The daemon is going away, and what it aborts now goes on with the next start. */
    private isStopping = false;
    private questionCalls = new Map<string, { controller: AbortController; turnEnded: boolean }>();
    /**
     * What each run waits on the person for: how many questions and approvals are open, and whether the run is parked (`waiting_user`, which frees its
     * slot) on their account. The run goes back to work, taking a slot again, when the last one ends.
     */
    private waits = new Map<string, { open: number; parked: boolean }>();
    /** The approvals waiting for a decision, by id: what their grant is keyed by and how to hand the decision to the agent's request. */
    private approvals = new Map<string, { key: string; resolve: (decision: ApprovalDecision | undefined) => void }>();
    /** The requests the person allowed for the rest of the run (`allow_always`), by run: the same request is answered at once, with no card. Kept in memory, so a restart forgets them. */
    private grants = new Map<string, Set<string>>();
    private siteGrants = new Map<string, Set<string>>();
    private siteQueues = new Map<string, Promise<void>>();
    private ladders = new Set<ReturnType<typeof setTimeout>>();
    private questionTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private serverUpdater?: { pid: number; started: string };

    constructor(
        private store: Store,
        private config: Config,
        private engines: EngineRegistry,
        readonly attachments: AttachmentsService,
        agents: AgentRegistry
    ) {
        this.concurrencyOverrides = readRunConcurrency(store.db);
        this.limits = new EngineLimits(config.engineCaps, {
            defaultCap: config.defaultEngineCap,
            store: {
                pauses: listEnginePauses(store.db),
                save: (engine, until) => saveEnginePause(store.db, engine, until),
            },
            jitterMs: config.timings.pauseJitterMs,
        });
        this.limits.setProviderCap(this.savedProviderCap);
        this.scheduler = new Scheduler(
            store,
            () => this.maxRuns,
            this.limits,
            agents,
            runId => this.setStatus(runId, 'running'),
            (runId, reason, usageLimitUntil) => this.setStatus(runId, 'queued', { reason, usageLimitUntil })
        );
    }

    private get maxRuns(): number {
        return Math.min(this.concurrencyOverrides.maxRuns ?? this.config.maxRuns, this.config.maxProcesses);
    }

    private get savedProviderCap(): number | undefined {
        const saved = this.concurrencyOverrides.maxRunsPerProvider;
        return saved === undefined ? undefined : Math.min(saved, this.config.maxProcesses);
    }

    get runConcurrency(): RunConcurrency & { maxProcesses: number } {
        return {
            maxRuns: this.maxRuns,
            maxRunsPerProvider:
                this.savedProviderCap ?? Math.min(this.config.defaultEngineCap, this.config.maxProcesses),
            maxProcesses: this.config.maxProcesses,
        };
    }

    setRunConcurrency(key: keyof RunConcurrency, value: number): number {
        if (value > this.config.maxProcesses) {
            throw invalid(`This device allows up to ${this.config.maxProcesses} agent processes`);
        }
        writeRunConcurrency(this.store.db, key, value);
        this.store.afterCommit(() => {
            this.concurrencyOverrides[key] = value;
            if (key === 'maxRunsPerProvider') this.limits.setProviderCap(value);
            this.scheduler.tick();
        });
        return value;
    }

    require(runId: string): Run {
        const run = getRun(this.store.db, runId);

        if (!run) {
            throw notFound('Run', runId);
        }

        return run;
    }

    /** `require(runId).status`, with nothing else of the run read. */
    statusOf(runId: string): RunStatus {
        const status = getRunStatus(this.store.db, runId);

        if (status === undefined) {
            throw notFound('Run', runId);
        }

        return status;
    }

    /* -------------------------------- Creating -------------------------------- */

    /** The engine a new run uses: an explicit choice, then the daemon's default. */
    resolveEngine(_project: Project, preferred?: EngineId): EngineId {
        const engine = preferred ?? this.config.engine;

        if (!this.engines.has(engine)) {
            throw unavailable(`The ${engine} engine is not available in this daemon`, undefined, {
                key: 'daemon_deb8a98497c8',
                values: { value0: engine },
            });
        }

        return engine;
    }

    /** The files of a repository that is being cloned are not in its folder yet, so no agent starts there before it ends. */
    private assertPlaceReady(run: Pick<Run, 'projectId' | 'chatId'>, cwd: string | undefined): void {
        const place = runPlace(this.store, run, cwd);
        if (place !== undefined) assertNotBeingCloned(this.store, place);
    }

    /** Inserts a queued root run with its task links. The caller launches it. */
    createRun(input: NewRun): Run {
        return this.store.tx(() => {
            this.assertRunAdmission();
            const { project } = input;
            if (input.chatId) assertChatAvailable(this.store, input.chatId);
            if (input.cwd !== undefined) assertWorkspaceAvailable(this.store, input.cwd);
            this.assertPlaceReady({ projectId: project.id, chatId: input.chatId }, input.cwd);
            const id = newId('run');
            const number = countRunsWithRole(this.store.db, project.id, input.role) + 1;
            const engine = this.resolveEngine(project, input.engine);
            const { model, effort, fast } = input;
            const run: Run = {
                id,
                projectId: project.id,
                rootRunId: id,
                ...(input.chatId && { chatId: input.chatId }),
                role: input.role,
                name: `Orchestrator ${String(number).padStart(2, '0')}`,
                summary: input.summary,
                status: 'queued',
                statusReason: QUEUE_REASON,
                engine,
                ...(model && { model }),
                ...(effort && { effort }),
                ...(fast && { fast: true }),
                createdAt: Date.now(),
            };

            upsertRun(this.store.db, run);
            setRunWork(this.store.db, id, {
                cwd: input.cwd,
                nextPrompt: input.nextPrompt,
                nextAttachments: input.nextAttachments,
            });
            recordUsage(this.store.db, { projectId: run.projectId, at: run.createdAt, runs: 1 });
            this.store.emit(project.id, { type: 'run.upserted', run });

            return run;
        });
    }

    /**
     * A sub-agent inside `parent`'s engine session, shown as a child run. It starts `running` without a slot: the
     * parent's process does its work. It ends with the parent's turn at the latest. `parentToolCallId` is the parent's call that started it, when
     * the engine said, so the parent's stream can draw that call as the child's card. `canStopAlone` says the session can end it alone, which the app
     * reads to offer a Stop for it (`Run.canStopAlone`).
     */
    createNative(
        parent: Run,
        input: { name: string; summary: string; parentToolCallId?: string; canStopAlone?: boolean }
    ): Run {
        return this.store.tx(() => {
            this.assertRunAdmission();
            const id = newId('run');
            const now = Date.now();
            const run: Run = {
                id,
                projectId: parent.projectId,
                parentRunId: parent.id,
                rootRunId: parent.rootRunId,
                role: 'executor',
                origin: 'native',
                ...(input.parentToolCallId && { parentToolCallId: input.parentToolCallId }),
                ...(input.canStopAlone && { canStopAlone: true }),
                name: input.name,
                summary: input.summary,
                status: 'running',
                engine: parent.engine,
                ...(parent.model && { model: parent.model }),
                ...(parent.effort && { effort: parent.effort }),
                createdAt: now,
                startedAt: now,
                activeSince: now,
            };

            upsertRun(this.store.db, run);
            recordUsage(this.store.db, { projectId: run.projectId, at: run.createdAt, runs: 1 });
            this.store.emit(run.projectId, { type: 'run.upserted', run });

            return run;
        });
    }

    /** The mode of the chat a run belongs to, which decides whether its orchestrator may ask the user. A thread never asks, whatever its chat says: it reports to its parent. */
    modeOf(run: Run): ChatMode {
        const chatId = run.chatId ?? getRun(this.store.db, run.rootRunId)?.chatId;
        const chat = chatId ? getChat(this.store.db, chatId) : undefined;

        return chat?.parentChatId ? 'autopilot' : (chat?.mode ?? 'autopilot');
    }

    /**
     * Effective Autopilot policy of `run`: root chats resolve their saved `autopilotPolicy` (`Off / Safe / Full`); threads always run autonomously
     * (falling back to `safe` when the root chat is `off`) and inherit the root chat's `review` and safety boundaries.
     */
    policyOf(run: Run): AutopilotPolicy {
        const chatId = run.chatId ?? getRun(this.store.db, run.rootRunId)?.chatId;
        const chat = chatId ? getChat(this.store.db, chatId) : undefined;
        if (!chat) return defaultAutopilotPolicy('safe');
        const profiles = effectiveAutopilotProfiles(this.store.db, chat.projectId);
        const resolveRootPolicy = (target: Chat): AutopilotPolicy =>
            target.automationRunId !== undefined && target.autopilotPolicy
                ? resolveAutopilotPolicy(target.autopilotPolicy, target.mode)
                : resolveAutopilotPolicy(target.autopilotPolicy, target.mode, profiles);
        if (!chat.parentChatId) return resolveRootPolicy(chat);

        let root: Chat = chat;
        const seen = new Set<string>([root.id]);
        while (root.parentChatId && !seen.has(root.parentChatId)) {
            const parent = getChat(this.store.db, root.parentChatId);
            if (!parent) break;
            seen.add(parent.id);
            root = parent;
        }
        const rootPolicy = resolveRootPolicy(root);
        if (rootPolicy.level === 'off') {
            return clampAutopilotPolicyForLevel({ ...rootPolicy, level: 'safe', grill: false });
        }
        return rootPolicy;
    }

    async approveSite(run: Run, origin: string, signal: AbortSignal): Promise<boolean> {
        if (!run.chatId || signal.aborted) return false;
        const chatId = run.chatId;
        const key = `${chatId}\n${origin}`;
        const previous = this.siteQueues.get(key) ?? Promise.resolve();
        let release!: () => void;
        const current = new Promise<void>(resolve => {
            release = resolve;
        });
        const tail = previous.then(() => current);
        this.siteQueues.set(key, tail);
        try {
            await previous;
            if (signal.aborted) return false;
            const policy = this.policyOf(run);
            if (
                readBrowserSiteAccess(this.store.db) === 'allow' ||
                (policy.level !== 'off' && autopilotPermissionTier(policy) === 'full') ||
                policy.review.visual
            ) {
                return true;
            }
            if (this.siteGrants.get(chatId)?.has(origin)) return true;
            const url = new URL(origin);
            const host = url.hostname.toLowerCase();
            if (
                host === 'localhost' ||
                host.endsWith('.localhost') ||
                host === '[::1]' ||
                /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(host) ||
                /^127(?:\.\d{1,3}){3}$/.test(host)
            )
                return true;
            const rows = this.store.db
                .query<{ text: string }, [string]>(
                    "SELECT json_extract(s.body, '$.text') AS text FROM stream_items s JOIN runs r ON r.id = s.run_id WHERE r.chat_id = ? AND json_extract(s.body, '$.kind') = 'user' AND json_extract(s.body, '$.from') IS NULL"
                )
                .all(chatId);
            for (const row of rows) {
                for (const match of (row.text ?? '').matchAll(/https?:\/\/[^\s<>"']+/gi)) {
                    try {
                        if (new URL(match[0]!).origin === origin) return true;
                    } catch {
                        /* Not a URL. */
                    }
                }
            }
            const decision = await this.askApproval(
                run.id,
                {
                    key: `site:${origin}`,
                    title: 'Use this site',
                    subject: { kind: 'site', origin },
                    decisions: ['allow_once', 'allow_always', 'reject'],
                },
                signal
            );
            if (signal.aborted || !decision || decision === 'reject') return false;
            if (decision === 'allow_always')
                this.siteGrants.set(chatId, (this.siteGrants.get(chatId) ?? new Set()).add(origin));
            return true;
        } finally {
            release();
            if (this.siteQueues.get(key) === tail) this.siteQueues.delete(key);
        }
    }

    /* ------------------------------ Status machine ----------------------------- */

    /** The only place a run's status changes: validates the transition, stamps times and publishes. */
    setStatus(runId: string, status: RunStatus, options: StatusOptions = {}): Run {
        return this.store.tx(() => {
            const run = this.require(runId);
            if (!isActive(run.status) && isActive(status)) this.assertRunAdmission();
            const reason = options.reason ?? (status === 'queued' ? QUEUE_REASON : undefined);

            if (
                run.status === status &&
                run.statusReason === reason &&
                run.usageLimitUntil === options.usageLimitUntil &&
                !(options.clearWorkPlan && run.workPlan !== undefined)
            ) {
                return run;
            }

            if (!canTransition(run.status, status)) {
                throw new Error(`Illegal run transition ${run.status} -> ${status} for ${runId}`);
            }

            if (NEEDS_REASON.includes(status) && !reason) {
                throw new Error(`A run in ${status} needs a status reason (${runId})`);
            }

            const now = Date.now();
            const next: Run = { ...run, status };

            if (options.clearWorkPlan) {
                delete next.workPlan;
            }

            if (reason) {
                next.statusReason = reason;
            } else {
                delete next.statusReason;
            }

            if (options.usageLimitUntil !== undefined) {
                next.usageLimitUntil = options.usageLimitUntil;
            } else {
                delete next.usageLimitUntil;
            }

            if (status === 'running') {
                next.startedAt ??= now;
                next.activeSince ??= now;
            }

            if (isTerminalRunStatus(status)) {
                next.finishedAt = now;
                // A run that ended has nothing open: its session is gone, and so is what it had running in the background and what it asked the person.
                delete next.background;
                delete next.awaitingUser;
                delete next.autoAnswer;

                if (options.result !== undefined) {
                    next.result = options.result;
                }

                if (options.error !== undefined) {
                    next.error = options.error;
                }

                if (options.failureCode !== undefined) {
                    next.failureCode = options.failureCode;
                }
            } else if (isTerminalRunStatus(run.status)) {
                delete next.activeSince;
                delete next.finishedAt;
                delete next.result;
                delete next.error;
                delete next.failureCode;
            }

            refreshRunMessages(next);
            upsertRun(this.store.db, next);
            if (status === 'running' && run.activeSince === undefined) {
                // After the first slot, the prompt may reach the provider: only a normal rewind remains safe.
                setRunWork(this.store.db, runId, { pendingEditItemId: null });
            }
            this.store.emit(run.projectId, { type: 'run.upserted', run: next });

            if (status === 'cancelled' && next.activeSince === undefined) {
                const { pendingEditItemId } = getRunWork(this.store.db, runId);
                if (pendingEditItemId && canReusePendingSession(this.store.db, runId, pendingEditItemId)) {
                    publishItemFlags(this.store, next, pendingEditItemId);
                }
            }

            if (run.origin !== 'native' && (run.status === 'running' || status === 'queued')) {
                this.store.afterCommit(() => this.scheduler.tick());
            }

            // Only a chat's orchestrator has a chat of its own, and with it the queue of what the person wrote while it worked.
            if (run.chatId) {
                this.onOrchestratorStatusInTransaction(next);
                this.store.afterCommit(() => this.onOrchestratorStatus(next));
            }

            return next;
        });
    }

    /** Puts a finished or waiting run back in the queue for its next turn. `message` identifies a single own prompt in the stream, never a batch. */
    resume(runId: string, prompt?: string, attachmentIds?: string[], message?: StreamItem): Run {
        return this.store.tx(() => {
            const run = this.require(runId);
            if (run.chatId) assertChatAvailable(this.store, run.chatId);
            const { cwd, pendingEditItemId, lostBackground } = getRunWork(this.store.db, runId);
            if (cwd !== undefined) assertWorkspaceAvailable(this.store, cwd);
            this.assertPlaceReady(run, cwd);

            // An own message that starts a fresh turn on an existing session may have no rewind point before it.
            // Until this turn gets its first slot, we can still replace that one pending prompt without touching the session.
            const candidate =
                isTerminalRunStatus(run.status) &&
                run.role === 'orchestrator' &&
                run.chatId !== undefined &&
                run.sessionId &&
                !sessionReconstructionPrefix(run.sessionId) &&
                this.store.forkable(run.engine) &&
                !lostBackground?.length &&
                message?.body.kind === 'user' &&
                !message.body.from &&
                !message.canEdit
                    ? message.id
                    : null;

            setRunWork(this.store.db, runId, {
                nextPrompt: prompt ?? null,
                nextAttachments: attachmentIds?.length ? attachmentIds : null,
                pendingEditItemId: candidate,
            });

            const next = this.setStatus(runId, 'queued', {
                ...(prompt !== undefined && !hasOpenWorkPlanSteps(run.workPlan) && { clearWorkPlan: true }),
            });
            // A new turn invalidates the older stopped, undelivered message's exceptional edit flag.
            if (run.status === 'cancelled' && run.activeSince === undefined && pendingEditItemId) {
                publishItemFlags(this.store, next, pendingEditItemId);
            }

            return next;
        });
    }

    /* ---------------------------- Slots and waiting ---------------------------- */

    /** Moves the run to `queued` if needed and resolves once the scheduler gave it a slot (`running`). */
    async acquireSlot(runId: string, signal: AbortSignal): Promise<void> {
        signal.throwIfAborted();

        const run = this.require(runId);

        if (run.status === 'running') {
            return;
        }

        if (isTerminalRunStatus(run.status)) {
            throw new Error(`Run ${runId} is already ${run.status}`);
        }

        if (run.status !== 'queued') {
            this.setStatus(runId, 'queued');
        }

        await this.scheduler.wait(runId, run.projectId, signal);
    }

    /** Re-evaluates slots, for example after a project's limit changed. */
    tick(): void {
        this.scheduler.tick();
    }

    /* -------------------------------- Questions -------------------------------- */

    prepareDurableQuestion(runId: string, question: AskQuestionPayload): string {
        return this.store.tx(() => {
            for (const item of listOpenQuestions(this.store.db, runId)) {
                if (item.body.kind === 'question' && !item.body.durable && !this.answers.has(item.body.questionId)) {
                    updateItem(this.store, runId, item.seq, { ...item.body, state: 'expired' });
                } else {
                    throw conflict('Another question is already open', undefined, { key: 'daemon_8df42c45fd56' });
                }
            }
            const questionId = newId('qst');
            appendItem(this.store, runId, {
                kind: 'question',
                questionId,
                ...question,
                acceptsNote: true,
                acceptsQuestionNotes: true,
                durable: true,
                state: 'preparing',
            });
            return questionId;
        });
    }

    activateDurableQuestion(runId: string, questionId: string): void {
        let scheduled: { minutes: number; ms: number } | undefined;
        this.store.tx(() => {
            const previousAttentionSeq = this.require(runId).attentionSeq;
            const item = findQuestion(this.store.db, runId, questionId);
            if (!item || item.body.kind !== 'question' || item.body.state !== 'preparing')
                throw conflict('Question is no longer pending', undefined, { key: 'daemon_6faae8143d8a' });
            const timeout = this.questionTimeout(runId);
            const { state: _state, autoAnswerAt: _autoAnswerAt, ...baseBody } = item.body;
            const autoAnswer = timeout && countdownOf(timeout.ms);
            const body = autoAnswer ? { ...baseBody, autoAnswerAt: autoAnswer.at } : baseBody;
            updateItem(this.store, runId, item.seq, body);
            if (this.statusOf(runId) !== 'waiting_user') {
                this.setStatus(runId, 'waiting_user', { reason: 'Waiting for your answer' });
            }
            this.setAwaitingUser(runId, true, { value: previousAttentionSeq });
            this.setAutoAnswer(runId, autoAnswer);
            if (timeout) {
                scheduled = timeout;
                this.store.afterCommit(() =>
                    this.scheduleQuestionTimeout(runId, questionId, scheduled!.minutes, scheduled!.ms)
                );
            }
        });
    }

    cancelPreparedQuestion(runId: string, questionId: string): void {
        this.clearQuestionTimeout(questionId);
        const item = findQuestion(this.store.db, runId, questionId);
        if (item?.body.kind === 'question' && item.body.state === 'preparing') {
            const { autoAnswerAt: _autoAnswerAt, ...rest } = item.body;
            updateItem(this.store, runId, item.seq, { ...rest, state: 'cancelled' });
        }
    }

    /** Transfers an unanswered live call to a durable question when its agent moves on. */
    prepareLiveQuestion(runId: string): string | undefined {
        const call = this.questionCalls.get(runId);
        if (!call) return undefined;
        const item = listOpenQuestions(this.store.db, runId).find(
            candidate => candidate.body.kind === 'question' && this.answers.has(candidate.body.questionId)
        );
        if (!item || item.body.kind !== 'question' || item.body.durable) return undefined;
        const { autoAnswerAt: _autoAnswerAt, ...baseBody } = item.body;
        updateItem(this.store, runId, item.seq, { ...baseBody, durable: true, state: 'preparing' });
        this.setAutoAnswer(runId, undefined);
        this.clearQuestionTimeout(item.body.questionId);
        call.turnEnded = true;
        call.controller.abort();
        return item.body.questionId;
    }

    /**
     * Puts a question card into the run's stream, parks the run in `waiting_user` until `answerQuestion` delivers
     * the user's reply, then takes a slot again. Returns the reply: the words, and where the files that came with them are.
     */
    async ask(runId: string, question: AskQuestionPayload, signal: AbortSignal): Promise<QuestionAnswer> {
        if (this.asking.has(runId)) {
            throw new Error(
                'Another question is waiting for the user. Ask one question at a time and wait for its answer.'
            );
        }

        // A turn the agent starts by itself while the run waits has no way to park the run for an answer (`waiting_background` does not lead to `waiting_user`).
        if (this.statusOf(runId) === 'waiting_background') {
            throw new Error("Can't ask a question while the run waits for background work");
        }

        const questionId = newId('qst');
        const withdrawn = new AbortController();
        const call = { controller: withdrawn, turnEnded: false };
        const questionSignal = AbortSignal.any([signal, withdrawn.signal]);
        const timeout = this.questionTimeout(runId);
        const autoAnswer = timeout && countdownOf(timeout.ms);
        let counted = false;
        let parked = false;
        let answer: QuestionAnswer = { words: '', files: [] };

        this.asking.add(runId);
        this.questionCalls.set(runId, call);

        let failure: unknown;
        try {
            // A question parks the run for certain: a run that cannot be parked has no business asking, so the change of status is not skipped as an approval's is.
            this.waitForPerson(
                runId,
                'Waiting for your answer',
                () =>
                    appendItem(this.store, runId, {
                        kind: 'question',
                        questionId,
                        ...question,
                        acceptsNote: true,
                        acceptsQuestionNotes: true,
                        ...(autoAnswer && { autoAnswerAt: autoAnswer.at }),
                    }),
                true
            );
            counted = true;
            this.setAutoAnswer(runId, autoAnswer);
            if (timeout) {
                this.scheduleQuestionTimeout(runId, questionId, timeout.minutes, timeout.ms);
            }

            answer = await new Promise<QuestionAnswer>((resolve, reject) => {
                this.answers.set(questionId, resolve);
                if (questionSignal.aborted) reject(questionSignal.reason);
                else questionSignal.addEventListener('abort', () => reject(questionSignal.reason), { once: true });
            });
        } catch (error) {
            failure = error;
            const item = findQuestion(this.store.db, runId, questionId);
            if (
                item?.body.kind === 'question' &&
                item.body.answer === undefined &&
                item.body.state === undefined &&
                // The next start keeps this card open (`recover`).
                !(this.isStopping && this.isOfAutomation(this.require(runId)))
            ) {
                const { autoAnswerAt: _autoAnswerAt, ...rest } = item.body;
                updateItem(this.store, runId, item.seq, { ...rest, state: 'cancelled' });
            }
        } finally {
            this.clearQuestionTimeout(questionId);
            this.answers.delete(questionId);
            this.asking.delete(runId);
            this.questionCalls.delete(runId);

            if (counted) {
                this.setAutoAnswer(runId, undefined);
                parked = this.endWait(runId);
            }
        }

        if (parked && !call.turnEnded) {
            const liveSignal = failure === undefined ? signal : this.controllers.get(runId)?.signal;
            if (liveSignal && !liveSignal.aborted) await this.acquireSlot(runId, liveSignal);
        }

        if (failure !== undefined) throw failure;

        return answer;
    }

    /** The agent ended its turn without waiting for its question. */
    withdrawQuestion(runId: string): void {
        const call = this.questionCalls.get(runId);
        if (call) {
            call.turnEnded = true;
            call.controller.abort();
        }
    }

    /** Ends an open question and parks its orchestrator until the user sends a message. */
    cancelQuestion(runId: string, questionId: string): void {
        this.store.tx(() => {
            const run = this.require(runId);
            const item = findQuestion(this.store.db, runId, questionId);
            if (!item || item.body.kind !== 'question') throw notFound('Question', questionId);
            if (run.status !== 'waiting_user' || item.body.state !== undefined || item.body.answer !== undefined)
                throw conflict('This question is no longer open', undefined, { key: 'daemon_6017ec92f788' });
            const { autoAnswerAt: _autoAnswerAt, ...rest } = item.body;
            updateItem(this.store, runId, item.seq, { ...rest, state: 'dismissed' });
            this.setAwaitingUser(runId, false);
            this.setStatus(runId, 'cancelled', { reason: 'Question cancelled' });
            this.store.afterCommit(() => {
                this.clearQuestionTimeout(questionId);
                this.controllers.get(runId)?.abort();
            });
        });
    }

    /** Stops the auto-answer countdown for an open question when the user begins interacting with it. */
    cancelQuestionTimeout(runId: string, questionId: string): void {
        this.store.tx(() => {
            const run = this.require(runId);
            const item = findQuestion(this.store.db, runId, questionId);
            if (!item || item.body.kind !== 'question') throw notFound('Question', questionId);
            if (run.status !== 'waiting_user' || item.body.state !== undefined || item.body.answer !== undefined) {
                return;
            }
            if (item.body.autoAnswerAt !== undefined) {
                const { autoAnswerAt: _autoAnswerAt, ...rest } = item.body;
                updateItem(this.store, runId, item.seq, rest);
            }
            this.setAutoAnswer(runId, undefined);
            this.store.afterCommit(() => this.clearQuestionTimeout(questionId));
        });
    }

    private questionTimeout(runId: string): { minutes: number; ms: number } | undefined {
        const run = getRun(this.store.db, runId);
        if (!run) return undefined;
        const minutes = this.policyOf(run).grillTimeoutMinutes ?? 0;
        if (minutes <= 0) return undefined;
        const unitMs = this.config.timings.questionTimeoutMinuteMs ?? 60_000;
        return { minutes, ms: minutes * unitMs };
    }

    private scheduleQuestionTimeout(runId: string, questionId: string, minutes: number, delayMs: number): void {
        this.clearQuestionTimeout(questionId);
        const timer = setTimeout(() => {
            this.questionTimers.delete(questionId);
            try {
                this.autoAnswerQuestion(runId, questionId, minutes);
            } catch (error) {
                console.warn(`[clowdy] auto-answering question ${questionId} failed: ${errorMessage(error)}`);
            }
        }, delayMs);
        timer.unref?.();
        this.questionTimers.set(questionId, timer);
    }

    private clearQuestionTimeout(questionId: string): void {
        const timer = this.questionTimers.get(questionId);
        if (!timer) return;
        clearTimeout(timer);
        this.questionTimers.delete(questionId);
    }

    private autoAnswerQuestion(runId: string, questionId: string, timeoutMinutes: number): void {
        this.store.tx(() => {
            const run = getRun(this.store.db, runId);
            if (!run || run.status !== 'waiting_user') return;
            const item = findQuestion(this.store.db, runId, questionId);
            if (!item || item.body.kind !== 'question') return;
            if (
                item.body.state !== undefined ||
                item.body.answer !== undefined ||
                item.body.autoAnswerAt === undefined
            ) {
                return;
            }
            const resolve = this.answers.get(questionId);
            if (!item.body.durable && !resolve) return;

            const { autoAnswerAt: _autoAnswerAt, ...baseBody } = item.body;
            const questions = baseBody.questions;
            let words: string;
            let storedAnswers: Record<string, QuestionEntryAnswer> | undefined;
            let byQuestion: Record<string, { words: string; files: AgentFile[] }> | undefined;

            if (questions?.length) {
                storedAnswers = {};
                byQuestion = {};
                for (const question of questions) {
                    const recommended = question.options.filter(
                        option =>
                            option.recommended === true ||
                            (questions.length === 1 && baseBody.recommended === option.id)
                    );
                    const picked = question.multiSelect
                        ? recommended.map(option => option.label).join(', ')
                        : recommended[0]?.label;
                    const text = picked || NO_RECOMMENDATION_ANSWER;
                    storedAnswers[question.id] = { answer: text };
                    byQuestion[question.id] = { words: text, files: [] };
                }
                words =
                    questions.length === 1
                        ? storedAnswers[questions[0]!.id]!.answer
                        : questions.map(q => `${q.prompt}: ${storedAnswers![q.id]!.answer}`).join('\n');
            } else {
                const recommended = baseBody.options.find(
                    option => option.recommended === true || baseBody.recommended === option.id
                );
                words = recommended?.label ?? NO_RECOMMENDATION_ANSWER;
            }

            updateItem(this.store, runId, item.seq, {
                ...baseBody,
                answer: words,
                ...(storedAnswers && { answers: storedAnswers }),
                autoAnswered: true,
                autoAnsweredAfterMinutes: timeoutMinutes,
            });
            if (run.chatId) deleteQuestionDrafts(this.store, run.chatId, questionId);

            if (baseBody.durable) {
                this.setAwaitingUser(runId, false);
                this.resume(runId);
                this.store.afterCommit(() => this.onDurableAnswer(runId));
                return;
            }

            this.store.afterCommit(() =>
                resolve!({
                    words,
                    files: [],
                    ...(byQuestion && { byQuestion }),
                    autoAnsweredAfterMinutes: timeoutMinutes,
                })
            );
        });
    }

    /**
     * Puts an agent's permission request to the person: an `approval` item in the run's stream, the run parked in `waiting_user` while it waits (several
     * can be open at once, and a question beside them), and the decision as the answer. A request the person allowed for the rest of the run (`allow_always`
     * of an earlier one with the same key) is answered `allow_once` at once, with no item. `undefined` when the request was withdrawn: `signal` ended
     * (a Stop, the session closing, the agent taking the request back), and its item is marked `cancelled`; a request with no answer the person could
     * give (the agent's options have no kind that maps to a decision) is not put to anyone and is withdrawn the same way. Never rejects.
     */
    async askApproval(
        runId: string,
        request: ApprovalRequest,
        signal: AbortSignal
    ): Promise<ApprovalDecision | undefined> {
        if (signal.aborted || request.decisions.length === 0) {
            return undefined;
        }

        // A durable question is being opened only after the agent has stopped; no new approval may outlive that stop.
        if (
            listOpenQuestions(this.store.db, runId).some(
                item => item.body.kind === 'question' && item.body.durable && item.body.state === 'preparing'
            )
        ) {
            return undefined;
        }

        if (this.grants.get(runId)?.has(request.key)) {
            return 'allow_once';
        }

        const approvalId = newId('apv');
        const { key, decisions, ...shown } = request;
        const { promise: decided, resolve: settle } = Promise.withResolvers<ApprovalDecision | undefined>();
        const withdraw = () => settle(undefined);
        const forget = () => {
            this.approvals.delete(approvalId);
            signal.removeEventListener('abort', withdraw);
        };

        this.approvals.set(approvalId, { key, resolve: settle });
        signal.addEventListener('abort', withdraw, { once: true });

        try {
            this.waitForPerson(runId, 'Waiting for your approval', () =>
                appendItem(this.store, runId, {
                    kind: 'approval',
                    approvalId,
                    ...(shown.toolCallId && { toolCallId: shown.toolCallId }),
                    title: shown.title,
                    subject: shown.subject,
                    decisions,
                    state: 'open',
                })
            );
        } catch (error) {
            forget();
            console.warn(`[clowdy] an approval of run ${runId} could not be put to the person: ${errorMessage(error)}`);

            return undefined;
        }

        const decision = await decided;

        forget();

        if (decision === undefined) {
            this.cancelApproval(runId, approvalId);
        }

        const parked = this.endWait(runId);

        if (parked && !signal.aborted) {
            await this.acquireSlot(runId, signal).catch(() => undefined);
        }

        return decision;
    }

    /**
     * Parks `runId` in `waiting_user` while waiting for an external user decision (such as a daemon sudo password prompt),
     * freeing its slot and setting `awaitingUser`, then restores the slot once `work` settles.
     */
    async withUserWait<T>(runId: string, reason: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
        let counted = false;
        try {
            this.waitForPerson(runId, reason, () => {});
            counted = true;
        } catch (error) {
            console.warn(`[clowdy] wait for ${runId} could not park the run: ${errorMessage(error)}`);
        }

        let result!: T;
        let failure: unknown;
        let failed = false;
        try {
            result = await work();
        } catch (error) {
            failure = error;
            failed = true;
        }

        const parked = counted ? this.endWait(runId) : false;

        if (parked && !signal.aborted) {
            await this.acquireSlot(runId, signal).catch(() => undefined);
        }

        if (failed) throw failure;
        return result;
    }

    /**
     * Records the user's answer on the question item and wakes the run. The answer is words, files or both, as a message is: the files are uploaded to the
     * run's project and not sent yet, and are claimed as a message's are (`AttachmentsService.claim`), so an unknown, foreign or already sent file is refused
     * and the question stays open. The item keeps the words in `answer` and the files in `attachments`; the agent reads the words and then the list of
     * where the files are (`messageWithFiles`), on the live path (`ask`) and on the durable one (the prompt of the turn the answer starts). A note has
     * its own text and files, claimable only in the same transaction as the answer.
     */
    answerQuestion(runId: string, questionId: string, input: QuestionAnswerInput, answeredBy?: MessageAuthor): void {
        if (input.answers === undefined) {
            const words = (input.answer ?? '').trim();
            const ids = input.attachmentIds ?? [];

            if (!words && ids.length === 0) {
                throw invalid('The answer is empty', undefined, { key: 'daemon_59a74f053cdf' });
            }
        }

        this.store.tx(() => {
            const run = this.require(runId);
            const item = findQuestion(this.store.db, runId, questionId);

            if (!item || item.body.kind !== 'question') {
                throw notFound('Question', questionId);
            }

            if (item.body.state !== undefined) {
                throw conflict('This question is no longer open', undefined, { key: 'daemon_6017ec92f788' });
            }

            if (item.body.answer !== undefined) {
                throw conflict('This question has already been answered', undefined, { key: 'daemon_b46ec22ea9ae' });
            }

            const resolve = this.answers.get(questionId);

            if (item.body.durable) {
                if (run.status !== 'waiting_user')
                    throw conflict('The run is not waiting for an answer', undefined, { key: 'daemon_4ad4086fa761' });
            } else if (run.status !== 'waiting_user' || !resolve) {
                throw conflict('The run is not waiting for an answer', undefined, { key: 'daemon_4ad4086fa761' });
            }

            const questions = item.body.questions;
            let words: string;
            let allFiles: AttachmentRecord[];
            const claimedIds = new Set<string>();
            let storedAnswers: Record<string, QuestionEntryAnswer> | undefined;
            let byQuestion:
                | Record<string, { words: string; files: AgentFile[]; note?: { text: string; files: AgentFile[] } }>
                | undefined;

            if (input.answers !== undefined) {
                if (!questions?.length) {
                    throw invalid('This question does not take per-question answers', undefined, {
                        key: 'daemon_33a385cb9c1e',
                    });
                }
                const expectedIds = new Set(questions.map(q => q.id));
                for (const key of Object.keys(input.answers)) {
                    if (!expectedIds.has(key))
                        throw invalid(`Unknown question: ${key}`, undefined, {
                            key: 'daemon_5d30b2d214cc',
                            values: { value0: key },
                        });
                }
                storedAnswers = {};
                byQuestion = {};
                allFiles = [];

                for (const question of questions) {
                    const entry = input.answers[question.id];
                    if (!entry)
                        throw invalid(`Missing answer for question: ${question.id}`, undefined, {
                            key: 'daemon_c64e326830fd',
                            values: { value0: question.id },
                        });
                    const entryWords = entry.answer.trim();
                    const entryIds = entry.attachmentIds ?? [];
                    if (!entryWords && entryIds.length === 0) {
                        throw invalid('The answer is empty', undefined, { key: 'daemon_59a74f053cdf' });
                    }
                    for (const fileId of entryIds) {
                        if (claimedIds.has(fileId))
                            throw invalid('A file cannot be attached to more than one question', undefined, {
                                key: 'daemon_674a0b243542',
                            });
                        claimedIds.add(fileId);
                    }
                    const claimed = this.claimAnswerFiles(run, entryIds);
                    allFiles.push(...claimed);

                    const entryNoteText = entry.note?.text.trim() ?? '';
                    const entryNoteIds = entry.note?.attachmentIds ?? [];
                    for (const fileId of entryNoteIds) {
                        if (claimedIds.has(fileId)) throw invalid('A file is listed more than once');
                        claimedIds.add(fileId);
                    }
                    const entryNoteFiles = entryNoteIds.length ? this.claimAnswerFiles(run, entryNoteIds) : [];
                    const entryNote =
                        entryNoteText || entryNoteFiles.length > 0
                            ? { text: entryNoteText, ...attached(entryNoteFiles) }
                            : undefined;

                    storedAnswers[question.id] = {
                        answer: entryWords,
                        ...attached(claimed),
                        ...(entryNote && { note: entryNote }),
                    };
                    byQuestion[question.id] = {
                        words: entryWords,
                        files: claimed.map(file => this.attachments.agentFile(file)),
                        ...(entryNote && {
                            note: {
                                text: entryNoteText,
                                files: entryNoteFiles.map(file => this.attachments.agentFile(file)),
                            },
                        }),
                    };
                }

                words =
                    questions.length === 1
                        ? storedAnswers[questions[0]!.id]!.answer
                        : questions
                              .map(q => {
                                  const entry = storedAnswers![q.id]!;
                                  const fileNames = entry.attachments?.map(file => file.name).join(', ');
                                  const text = entry.answer || (fileNames ? `[files: ${fileNames}]` : '');
                                  return `${q.prompt}: ${text}`;
                              })
                              .join('\n');
            } else {
                if ((questions?.length ?? 0) > 1) {
                    throw invalid('Answer every question', undefined, { key: 'daemon_12cf8c66080b' });
                }
                words = (input.answer ?? '').trim();
                allFiles = this.claimAnswerFiles(run, input.attachmentIds ?? []);
                for (const file of allFiles) claimedIds.add(file.id);
                if (questions?.length === 1) {
                    const only = questions[0]!;
                    storedAnswers = { [only.id]: { answer: words, ...attached(allFiles) } };
                    byQuestion = {
                        [only.id]: { words, files: allFiles.map(file => this.attachments.agentFile(file)) },
                    };
                }
            }

            const noteText = input.note?.text.trim() ?? '';
            const noteIds = input.note?.attachmentIds ?? [];
            if (noteIds.some(fileId => claimedIds.has(fileId))) throw invalid('A file is listed more than once');
            const noteFiles = noteIds.length ? this.claimAnswerFiles(run, noteIds) : [];

            const { autoAnswerAt: _autoAnswerAt, ...baseBody } = item.body;
            updateItem(this.store, runId, item.seq, {
                ...baseBody,
                answer: words,
                ...(answeredBy && { answeredBy }),
                ...(storedAnswers && { answers: storedAnswers }),
                ...((noteText || noteFiles.length > 0) && { note: { text: noteText, ...attached(noteFiles) } }),
                ...attached(allFiles),
            });
            if (run.chatId) deleteQuestionDrafts(this.store, run.chatId, questionId);

            this.store.afterCommit(() => this.clearQuestionTimeout(questionId));

            if (item.body.durable) {
                this.setAwaitingUser(runId, false);
                this.resume(runId);
                this.store.afterCommit(() => this.onDurableAnswer(runId));
                return;
            }

            this.store.afterCommit(() =>
                resolve!({
                    words,
                    files: allFiles.map(file => this.attachments.agentFile(file)),
                    ...(byQuestion && { byQuestion }),
                    ...((noteText || noteFiles.length > 0) && {
                        note: { text: noteText, files: noteFiles.map(file => this.attachments.agentFile(file)) },
                    }),
                    ...(answeredBy && { answeredBy }),
                })
            );
        });
    }

    /** The files an answer carries, claimed as a message's are and sent with the run's chat, so deleting the chat takes them. Call it in the transaction that records the answer. */
    private claimAnswerFiles(run: Run, ids: readonly string[]): AttachmentRecord[] {
        const owner = run.chatId ? getChatOwner(this.store.db, run.chatId) : getRunOwner(this.store.db, run.id);
        const actor = actorOfOwner(owner, run.projectId);
        const files = this.attachments.claim(run.projectId, ids, undefined, actor);

        if (files.length > 0) {
            if (!run.chatId) {
                throw invalid('This run has no chat to keep files in', undefined, { key: 'daemon_71fa98c2368d' });
            }

            this.attachments.markSent(files, run.chatId, run.id);
        }

        return files;
    }

    /**
     * Records the person's decision on an approval item and lets the agent's request go on. The decision must be one the agent offered (`decisions`), and
     * the request must still be waiting (not withdrawn by a Stop, not lost with the session). `allow_always` also makes later requests with the same key
     * be answered at once for the rest of the run.
     */
    decide(runId: string, approvalId: string, decision: ApprovalDecision): void {
        this.store.tx(() => {
            this.require(runId);

            const item = findApproval(this.store.db, runId, approvalId);

            if (!item || item.body.kind !== 'approval') {
                throw notFound('Approval', approvalId);
            }

            if (item.body.state !== 'open') {
                throw conflict('This approval has already been decided or withdrawn', undefined, {
                    key: 'daemon_7edcf690407d',
                });
            }

            if (!item.body.decisions.includes(decision)) {
                throw invalid('The agent did not offer that answer', undefined, { key: 'daemon_39fdf2f9b60c' });
            }

            const waiting = this.approvals.get(approvalId);

            if (!waiting) {
                throw conflict('The agent is no longer waiting for this approval', undefined, {
                    key: 'daemon_925d854cfbb9',
                });
            }

            updateItem(this.store, runId, item.seq, { ...item.body, state: 'decided', decision });
            this.store.afterCommit(() => {
                if (decision === 'allow_always' && item.body.kind === 'approval' && item.body.subject.kind !== 'site') {
                    this.grants.set(runId, (this.grants.get(runId) ?? new Set()).add(waiting.key));
                }

                waiting.resolve(decision);
            });
        });
    }

    /** Marks an approval item that is still open `cancelled`, for a request that ended without a decision. The store may be gone already when the daemon stops. */
    private cancelApproval(runId: string, approvalId: string): void {
        try {
            this.store.tx(() => {
                const item = findApproval(this.store.db, runId, approvalId);

                if (item?.body.kind === 'approval' && item.body.state === 'open') {
                    updateItem(this.store, runId, item.seq, { ...item.body, state: 'cancelled' });
                }
            });
        } catch (error) {
            console.warn(
                `[clowdy] approval ${approvalId} of run ${runId} could not be marked cancelled: ${errorMessage(error)}`
            );
        }
    }

    /**
     * Writes what the run waits on (`write`, in the same transaction) and counts it: the run is parked in `waiting_user` when it is `running`, which frees
     * its slot. A run in any other state (an agent's own turn while the run waits for background work) keeps its state and still shows the card, unless `strict`.
     */
    private waitForPerson(runId: string, reason: string, write: () => void, strict = false): void {
        const parked = this.store.tx(() => {
            const previousAttentionSeq = this.require(runId).attentionSeq;
            for (const item of listOpenQuestions(this.store.db, runId)) {
                if (item.body.kind === 'question' && !this.answers.has(item.body.questionId)) {
                    updateItem(this.store, runId, item.seq, { ...item.body, state: 'expired' });
                }
            }
            write();

            const { status } = this.require(runId);

            // Already parked by another card of the run: it stays so. Otherwise a running run is parked, and a run in any other state is only parked by a caller that insists.
            if (status !== 'waiting_user' && (status === 'running' || strict)) {
                this.setStatus(runId, 'waiting_user', { reason });
            }

            // Whatever the status, the run now has something open to the person: a run that keeps `waiting_background` is still told apart by it.
            this.setAwaitingUser(runId, true, { value: previousAttentionSeq });

            return this.statusOf(runId) === 'waiting_user';
        });
        const entry = this.waits.get(runId) ?? { open: 0, parked: false };

        entry.open++;
        entry.parked ||= parked;
        this.waits.set(runId, entry);
    }

    /** One thing the run waited on ended. Whether the run is parked for it and nothing else is open, so the caller takes its slot again. */
    private endWait(runId: string): boolean {
        const entry = this.waits.get(runId);

        if (!entry) {
            return false;
        }

        entry.open--;

        if (entry.open > 0) {
            return false;
        }

        this.waits.delete(runId);
        this.setAwaitingUser(runId, false);

        return entry.parked && getRun(this.store.db, runId)?.status === 'waiting_user';
    }

    /**
     * Keeps `Run.awaitingUser`: set while the run has a question or a request open to the person, cleared when the last one ends. Nothing is written when
     * it already stands so, and a run that is over keeps none. It never throws: it runs where a wait ends, and the store may be gone when the daemon stops.
     */
    private setAwaitingUser(runId: string, awaiting: boolean, previous?: { value?: number }): void {
        try {
            const run = getRun(this.store.db, runId);
            if (!run || (awaiting && isTerminalRunStatus(run.status))) return;
            const unchangedGeneration = !previous || previous.value === run.attentionSeq;
            if ((run.awaitingUser === true) === awaiting && unchangedGeneration) return;

            this.update(runId, current => {
                if (awaiting && current.awaitingUser) return current;
                const { awaitingUser: _awaiting, autoAnswer: _autoAnswer, attentionSeq: _seq, ...rest } = current;
                return awaiting ? { ...rest, awaitingUser: true } : rest;
            });
        } catch (error) {
            console.warn(
                `[clowdy] run ${runId} could not be marked ${awaiting ? 'as waiting for' : 'as no longer waiting for'} the person: ${errorMessage(error)}`
            );
        }
    }

    /** Keeps `Run.autoAnswer` in step with the timer of the open question. Like `setAwaitingUser`, it never throws. */
    private setAutoAnswer(runId: string, autoAnswer: AutoAnswerCountdown | undefined): void {
        try {
            const run = getRun(this.store.db, runId);
            if (!run || run.autoAnswer?.at === autoAnswer?.at || (autoAnswer && isTerminalRunStatus(run.status)))
                return;

            this.update(runId, ({ autoAnswer: _previous, ...rest }) => (autoAnswer ? { ...rest, autoAnswer } : rest));
        } catch (error) {
            console.warn(`[clowdy] the countdown of run ${runId} could not be kept: ${errorMessage(error)}`);
        }
    }

    /* --------------------------------- Cancel --------------------------------- */

    /** The abort signal of a run's live work; cancelling the run aborts it. */
    register(runId: string): AbortSignal {
        const controller = new AbortController();

        this.controllers.set(runId, controller);

        return controller.signal;
    }

    unregister(runId: string): void {
        this.limits.consumeRetry(runId);
        this.controllers.delete(runId);
    }

    /** Aborts everything in flight without touching statuses; used when the daemon stops. */
    abortAll(): void {
        this.isStopping = true;
        for (const timer of this.ladders) {
            clearTimeout(timer);
        }

        this.ladders.clear();

        for (const timer of this.questionTimers.values()) {
            clearTimeout(timer);
        }

        this.questionTimers.clear();

        for (const controller of this.controllers.values()) {
            controller.abort();
        }
    }

    /**
     * Cancels the run and its active descendants, children first. History stays. Returns the cancelled run ids;
     * a run that is already finished cancels nothing. A sub-agent inside a session is stopped alone when its session can end it (`stopNative`): the
     * answer is its id (and those of the sub-agents it started, which the agent does not end with it), but the runs end a moment later, through the engine's
     * own events, and with what the agent says (one may have finished meanwhile); its parent and the other sub-agents go on. When the session cannot, only the parent's cancel ends it, and this is refused.
     */
    cancel(runId: string, reason = CANCEL_REASON): string[] {
        return this.store.tx(() => {
            const run = this.require(runId);

            if (run.origin === 'native' && isActive(run.status)) {
                if (!this.stopAlone(run, reason)) {
                    throw conflict('A sub-agent runs inside its parent run; cancel the parent run instead', undefined, {
                        key: 'daemon_a9c4ab97dc43',
                    });
                }

                // Claude's adapter ends that sub-agent and leaves the ones it started working, so each of them is asked too: the Stop is of the whole branch.
                const below = activeSubtree(this.store.db, runId).filter(
                    id => id !== runId && this.stopAlone(this.require(id), reason)
                );

                return [runId, ...below];
            }

            const ids = activeSubtree(this.store.db, runId);

            for (const id of ids) {
                for (const item of listOpenQuestions(this.store.db, id)) {
                    if (item.body.kind === 'question' && item.body.durable) {
                        const { autoAnswerAt: _autoAnswerAt, ...rest } = item.body;
                        updateItem(this.store, id, item.seq, { ...rest, state: 'cancelled' });
                        const qId = item.body.questionId;
                        this.store.afterCommit(() => this.clearQuestionTimeout(qId));
                    }
                }
                for (const item of listPendingQuestionAnswers(this.store.db, id)) {
                    if (item.body.kind === 'question')
                        updateItem(this.store, id, item.seq, { ...item.body, abandoned: true });
                }
                this.setStatus(id, 'cancelled', { reason });
            }

            this.store.afterCommit(() => {
                for (const id of ids) {
                    this.controllers.get(id)?.abort();
                    this.escalate(id);
                }
            });

            return ids;
        });
    }

    /**
     * Stops the sub-agents below `runId` and leaves `runId` itself going on, in one step: every sub-agent inside the session that can be stopped alone
     * (`Run.canStopAlone`) is asked to stop. A sub-agent that cannot be stopped alone is left (only its parent's cancel ends it). Returns the ids it asked
     * to stop, the deepest first. The run is not cancelled and a chat's queue is not held: the agent hears what happened from what the engine says of its
     * sub-agents (Claude Code tells its parent itself) and goes on. Everything is decided in one transaction, so no sub-agent starts or ends between the
     * choice and the request.
     */
    stopAgents(runId: string, reason = CANCEL_REASON): string[] {
        return this.store.tx(() => {
            this.require(runId);

            // Each sub-agent is asked once, the ones a sub-agent started first (`activeSubtree` is the deepest first): the agent ends only the one it is asked
            // about, so nothing is stopped twice.
            return activeSubtree(this.store.db, runId)
                .filter(id => id !== runId)
                .map(id => this.require(id))
                .filter(run => run.origin === 'native' && this.stopAlone(run, reason))
                .map(run => run.id);
        });
    }

    /**
     * Stops one background command of the orchestrator `runId` and nothing else: the run goes on, its other work too, and its chat's queue is not held. The
     * item is the one the run lists with the agent's permission to end it alone (`BackgroundItem.canStopAlone`) and the run's session is live and has it
     * open; the request to the agent goes out once the transaction commits, so a rollback asks nothing of it, and the command's end comes back as the
     * engine's own snapshot without it. Answers whether a request is made or already on its way for that command, so a repeated press is one request and
     * answers the same; `false` for an item that is gone, cannot be stopped alone, or has no live session.
     */
    stopBackground(runId: string, itemId: string): boolean {
        return this.store.tx(() => {
            const run = this.require(runId);
            const item = run.background?.find(candidate => candidate.id === itemId);

            if (!isActive(run.status) || !item?.canStopAlone || item.kind === 'subagent') {
                return false;
            }

            const send = this.stopCommand(runId, itemId);

            if (send) {
                this.store.afterCommit(send);
            }

            return send !== undefined;
        });
    }

    /**
     * Asks the session to end the native sub-agent `run` alone, and answers whether it will: the run is active and was made stoppable, and its session is
     * live and has it open. The request goes out once the transaction commits (like the abort of a cancelled run), so a Stop that rolls back asks nothing of
     * the agent, and each call is one request.
     */
    private stopAlone(run: Run, reason: string): boolean {
        const send = run.canStopAlone && isActive(run.status) ? this.stopNative(run, reason) : undefined;

        if (send) {
            this.store.afterCommit(send);
        }

        return send !== undefined;
    }

    /**
     * A cancelled run's engine that does not stop when asked gets SIGTERM for its process group, then SIGKILL. It is
     * the process recorded now: the run may be resumed meanwhile, and its next turn's process is not this one.
     */
    private escalate(runId: string): void {
        const target = getRunWork(this.store.db, runId).process;

        if (!target) {
            return;
        }

        const { killGraceMs } = this.config.timings;
        const stillRecorded = () => getRunWork(this.store.db, runId).process?.pid === target.pid;
        const term = setTimeout(() => {
            this.ladders.delete(term);

            if (!stillRecorded()) {
                return;
            }

            signalProcess(target, 'SIGTERM');

            const kill = setTimeout(() => {
                this.ladders.delete(kill);

                if (stillRecorded()) {
                    signalProcess(target, 'SIGKILL');
                }
            }, killGraceMs);

            this.ladders.add(kill);
        }, killGraceMs);

        this.ladders.add(term);
    }

    /**
     * At startup nothing is running any more. Engine processes that outlived the daemon are killed (when their pid still
     * belongs to the process that was recorded), and runs that were mid-turn come back `interrupted`, the calls their turn left running failed as
     * `TurnWriter.finish` would have done (a crash never got to it). A run that waits for background work (`waiting_background`) has a live session
     * too, which no restart keeps, so it is interrupted whether or not a process was recorded for it, and the items it had open are kept in its work
     * record until its next message tells the agent they are lost. Runs that only wait (queued, blocked) are launched again by the driver.
     */
    async recover(): Promise<number> {
        // At the same time: each may take the whole grace period, and the server does not listen until they are gone.
        await Promise.all(
            listRunsWithProcess(this.store.db).map(({ process: survivor }) =>
                killSurvivor(survivor, this.config.timings.killGraceMs)
            )
        );

        // Asked of the OS before the transaction, which does not wait on a process the daemon does not control.
        const recorded = listRunsWithProcess(this.store.db);
        const mayLive = new Set(recorded.filter(entry => mayBeSameProcess(entry.process)).map(entry => entry.runId));

        return this.store.tx(() => {
            // What the sessions had open to the person is gone with them, wherever its run now rests.
            clearAwaitingUser(this.store.db);

            const withProcess = new Set(recorded.map(entry => entry.runId));
            const durableWaiting = new Set(
                listActiveRuns(this.store.db)
                    .filter(
                        run =>
                            run.status === 'waiting_user' &&
                            !withProcess.has(run.id) &&
                            listOpenQuestions(this.store.db, run.id).some(
                                item =>
                                    item.body.kind === 'question' &&
                                    item.body.durable === true &&
                                    item.body.state === undefined
                            )
                    )
                    .map(run => run.id)
            );
            // Nobody watches an automation, and its question may have an answer on the way from Cloud, so the card outlives the session that asked. An answer the session may not
            // have read goes to the turn that continues the work.
            for (const run of listActiveRuns(this.store.db)) {
                if (mayLive.has(run.id) || !this.isOfAutomation(run)) continue;
                const item = lastQuestion(this.store.db, run.id);
                if (item?.body.kind !== 'question' || item.body.durable || item.body.state !== undefined) continue;
                if (item.body.answer === undefined) {
                    if (['running', 'waiting_user'].includes(run.status))
                        updateItem(this.store, run.id, item.seq, { ...item.body, durable: true, state: 'preparing' });
                } else if (
                    nextSeq(this.store.db, run.id) === item.seq + 1 &&
                    ['queued', 'running', 'waiting_user'].includes(run.status)
                ) {
                    updateItem(this.store, run.id, item.seq, { ...item.body, durable: true });
                    setRunWork(this.store.db, run.id, { process: null });
                    withProcess.delete(run.id);
                    this.closeOpenItems(run.id);
                    if (run.status === 'running')
                        this.setStatus(run.id, 'waiting_user', { reason: 'Waiting for your answer' });
                    if (run.status !== 'queued') this.setStatus(run.id, 'queued');
                }
            }
            // A crash may land between preparing the card and confirming the session stopped. Open it only once recovery can prove the recorded process is gone.
            for (const run of listActiveRuns(this.store.db)) {
                if (!['running', 'waiting_user'].includes(run.status)) continue;
                if (mayLive.has(run.id)) continue;
                const pending = listOpenQuestions(this.store.db, run.id).find(
                    item =>
                        item.body.kind === 'question' && item.body.durable === true && item.body.state === 'preparing'
                );
                if (!pending || pending.body.kind !== 'question') continue;
                const previous = getRunWork(this.store.db, run.id).lostBackground ?? [];
                const seen = new Set<string>();
                const lostBackground = [...previous, ...(run.background ?? [])].filter(item => {
                    const key = JSON.stringify([item.kind, item.id, item.title]);
                    if (seen.has(key)) return false;
                    seen.add(key);
                    return true;
                });
                setRunWork(this.store.db, run.id, { process: null, ...(lostBackground.length && { lostBackground }) });
                if (run.background?.length) {
                    this.note(run.id, 'Background work stopped while waiting for your answer');
                    this.setBackground(run.id, []);
                }
                const { state: _state, autoAnswerAt: _autoAnswerAt, ...body } = pending.body;
                updateItem(this.store, run.id, pending.seq, body);
                this.closeOpenItems(run.id);
                if (run.status === 'running')
                    this.setStatus(run.id, 'waiting_user', { reason: 'Waiting for your answer' });
                durableWaiting.add(run.id);
            }
            for (const runId of durableWaiting) {
                for (const item of listOpenQuestions(this.store.db, runId)) {
                    if (item.body.kind === 'question' && item.body.autoAnswerAt !== undefined) {
                        const { autoAnswerAt: _autoAnswerAt, ...rest } = item.body;
                        updateItem(this.store, runId, item.seq, rest);
                    }
                }
                this.setAwaitingUser(runId, true);
            }
            const dead = listActiveRuns(this.store.db).filter(
                run =>
                    !durableWaiting.has(run.id) &&
                    (['running', 'waiting_user', 'waiting_background'].includes(run.status) || withProcess.has(run.id))
            );

            for (const run of dead) {
                // `setStatus` clears what a run had open in the background, since a run that ended has nothing open; what the restart cost it is kept first,
                // for the next turn's message (`lostBackgroundMessage`).
                setRunWork(this.store.db, run.id, {
                    ...(mayLive.has(run.id) ? {} : { process: null }),
                    lostBackground: run.background,
                });
                this.setStatus(run.id, 'interrupted', { reason: 'Daemon restarted' });

                this.closeOpenItems(run.id);

                for (const { seq, body } of listOpenQuestions(this.store.db, run.id)) {
                    if (body.kind === 'question') updateItem(this.store, run.id, seq, { ...body, state: 'expired' });
                }
            }

            const grouped = new Map<string, { projectId: string; owner?: ChatOwner; count: number }>();

            for (const run of dead) {
                const owner = run.chatId ? getChatOwner(this.store.db, run.chatId) : getRunOwner(this.store.db, run.id);
                const ownerKey = owner ? `${owner.backendId}\0${owner.userId}` : 'owner';
                const groupKey = `${run.projectId}\0${ownerKey}`;
                const entry = grouped.get(groupKey);
                if (entry) entry.count++;
                else grouped.set(groupKey, { projectId: run.projectId, owner, count: 1 });
            }

            for (const { projectId, owner, count } of grouped.values()) {
                this.store.emit(
                    projectId,
                    {
                        type: 'notice',
                        level: 'warn',
                        text: `The daemon restarted; ${count} ${count === 1 ? 'run was' : 'runs were'} interrupted`,
                        textMessage: { key: 'daemon_restarted', values: { count } },
                    },
                    undefined,
                    owner,
                    true
                );
            }

            return dead.length;
        });
    }

    private isOfAutomation({ chatId }: Run): boolean {
        return chatId !== undefined && getChat(this.store.db, chatId)?.automationRunId !== undefined;
    }

    /** Ends what a session that is gone left open: its tools, its thoughts, its message and the approvals it waited for. */
    private closeOpenItems(runId: string): void {
        const { db } = this.store;
        for (const { seq, body } of listRunningTools(db, runId))
            if (body.kind === 'tool')
                updateItem(this.store, runId, seq, {
                    ...body,
                    state: 'error',
                    error: STOPPED_TOOL,
                    errorMessage: STOPPED_TOOL_MESSAGE,
                });
        // A thought the crash cut short is over: the app shows an open one as still going.
        for (const { seq, body } of listOpenThoughts(db, runId))
            if (body.kind === 'reasoning') updateItem(this.store, runId, seq, { ...body, done: true });
        for (const { seq, body } of listOpenAssistantMessages(db, runId))
            if (body.kind === 'assistant') updateItem(this.store, runId, seq, { ...body, done: true });
        // An approval the agent was waiting on is lost with its process: the card says so instead of offering buttons that do nothing.
        for (const { seq, body } of listOpenApprovals(db, runId))
            if (body.kind === 'approval') updateItem(this.store, runId, seq, { ...body, state: 'expired' });
    }

    /** Holds admission across the idle check and restart, for as long as this updater process is alive. */
    reserveForServerUpdate(pid: number): boolean {
        const started = linuxProcessStart(pid);
        if (!started || !this.isIdle()) return false;
        if (
            this.hasServerUpdateReservation() &&
            (this.serverUpdater?.pid !== pid || this.serverUpdater.started !== started)
        ) {
            return false;
        }
        this.serverUpdater = { pid, started };
        return true;
    }

    hasServerUpdateReservation(): boolean {
        const updater = this.serverUpdater;
        return updater !== undefined && linuxProcessStart(updater.pid) === updater.started;
    }

    assertRunAdmission(): void {
        if (this.hasServerUpdateReservation()) throw unavailable('Try again after this device finishes updating');
        if (!readLocalWork(this.store.db)) throw unavailable('Work on this computer is switched off');
    }

    /** No agent works here, and none is about to go on by itself. */
    isIdle(): boolean {
        return (
            this.activeCount() === 0 &&
            countWorkflowRuns(this.store.db, { states: ['queued', 'running'] }) === 0 &&
            !this.store.db.query('SELECT 1 FROM chats WHERE autopilot_pending = 1 LIMIT 1').get()
        );
    }

    /** How many runs are queued, running, waiting or blocked. */
    activeCount(): number {
        return countActiveRuns(this.store.db);
    }

    /* ----------------------------- Session details ----------------------------- */

    setSessionId(runId: string, sessionId: string): void {
        this.update(runId, run => ({ ...run, sessionId }));
    }

    /**
     * Takes a chat's orchestrator, at rest, back to the conversation as it stands after an edit of a message cut its stream: `sessionId` is the agent's copy of
     * the session cut at the point before the edited message, the unchanged session of an undelivered message, or none for the first message of the chat. What the
     * dropped part left on the run is forgotten: the reading of the context window, what its session had lost in the background, a message not sent yet.
     * Usage stays (it is what was spent). The result and the error are cleared by the turn that follows (`resume`).
     */
    rewind(runId: string, sessionId: string | undefined): void {
        this.store.tx(() => {
            this.update(runId, run => {
                const { sessionId: _session, context: _context, workPlan: _workPlan, ...rest } = run;

                return sessionId ? { ...rest, sessionId } : rest;
            });
            setRunWork(this.store.db, runId, {
                nextPrompt: null,
                nextAttachments: null,
                lostBackground: null,
                pendingEditItemId: null,
                toldPolicy: toldPolicyAfterCut(getRunWork(this.store.db, runId).toldPolicy),
            });
        });
    }

    /** Changes the provider session behind the same stream and task links, keeping accrued usage. */
    handOffSession(
        runId: string,
        choice?: Pick<Run, 'engine' | 'model' | 'effort' | 'fast'>,
        resetStatus = false
    ): Run {
        this.update(runId, run => {
            const {
                sessionId: _session,
                context: _context,
                workPlan: _workPlan,
                error: _error,
                failureCode: _failureCode,
                statusReason: _statusReason,
                statusReasonMessage: _statusReasonMessage,
                result: _result,
                ...rest
            } = run;
            return {
                ...rest,
                ...(resetStatus
                    ? { status: 'succeeded' as const }
                    : {
                          ...(run.error !== undefined && { error: run.error }),
                          ...(run.failureCode !== undefined && { failureCode: run.failureCode }),
                          ...(run.statusReason !== undefined && { statusReason: run.statusReason }),
                          ...(run.statusReasonMessage !== undefined && {
                              statusReasonMessage: run.statusReasonMessage,
                          }),
                          ...(run.result !== undefined && { result: run.result }),
                      }),
                ...choice,
            };
        });
        setRunWork(this.store.db, runId, {
            nextPrompt: null,
            nextAttachments: null,
            lostBackground: null,
            pendingEditItemId: null,
            ...(choice && { strictModel: null }),
        });
        this.store.afterCommit(() => this.grants.delete(runId));
        return this.require(runId);
    }

    /** Remembers the engine process of a run, for killing it after a cancel or a crash. */
    setProcess(runId: string, engineProcess: RunProcess | null): void {
        setRunWork(this.store.db, runId, { process: engineProcess });
    }

    /** Told of everything that is counted, in the same transaction and with the numbers of the Usage page. Automations add them up by step. */
    onUsage: (run: Run, usage: CountedUsage) => void = () => {};

    addUsage(runId: string, usage: Omit<EngineUsage, 'type'>): void {
        const inputTokens = measured(usage.inputTokens);
        const outputTokens = measured(usage.outputTokens);
        const cacheInputTokens = measured(usage.cache?.inputTokens);
        const cacheReadTokens = measured(usage.cache?.readTokens);
        const cacheWriteTokens = measured(usage.cache?.writeTokens);
        const costUsd = measured(usage.costUsd);
        if (
            [inputTokens, outputTokens, cacheInputTokens, cacheReadTokens, cacheWriteTokens, costUsd].every(
                value => value === undefined
            )
        ) {
            return;
        }

        this.update(runId, run => {
            recordUsage(this.store.db, {
                projectId: run.projectId,
                at: Date.now(),
                engine: run.engine,
                model: usage.model,
                inputTokens,
                cacheInputTokens,
                cacheReadTokens,
                outputTokens,
                costUsd,
            });
            this.onUsage(run, { inputTokens, cacheReadTokens, outputTokens, costUsd });
            const previous = run.usage;
            const total: RunUsage = {
                inputTokens: (previous?.inputTokens ?? 0) + (inputTokens ?? 0),
                outputTokens: (previous?.outputTokens ?? 0) + (outputTokens ?? 0),
            };
            if (
                previous?.cache ||
                cacheInputTokens !== undefined ||
                cacheReadTokens !== undefined ||
                cacheWriteTokens !== undefined
            ) {
                total.cache = {
                    inputTokens: (previous?.cache?.inputTokens ?? 0) + (cacheInputTokens ?? 0),
                    readTokens: (previous?.cache?.readTokens ?? 0) + (cacheReadTokens ?? 0),
                    writeTokens: (previous?.cache?.writeTokens ?? 0) + (cacheWriteTokens ?? 0),
                };
            }
            if (previous?.costUsd !== undefined || costUsd !== undefined) {
                total.costUsd = (previous?.costUsd ?? 0) + (costUsd ?? 0);
            }
            return { ...run, usage: total };
        });
    }

    /** Sets the model and level the run's next turn applies (the run's chat changed its choice); `undefined` leaves the engine's own. */
    setChoice(runId: string, choice: { model?: string; effort?: string; fast?: boolean }): void {
        const current = this.require(runId);

        if (current.model === choice.model && current.effort === choice.effort && current.fast === choice.fast) {
            return;
        }

        this.update(runId, run => {
            const { model: _model, effort: _effort, fast: _fast, ...rest } = run;

            return {
                ...rest,
                ...(choice.model && { model: choice.model }),
                ...(choice.effort && { effort: choice.effort }),
                ...(choice.fast && { fast: true }),
            };
        });
    }

    /**
     * Keeps the latest reading of the session's context window. Agents report it with every message, so a reading is written when it moved by a percent of
     * the window (or the window changed) and, with `settled`, whenever it differs: the turn ended, and the number a person sees is the final one.
     */
    setContext(runId: string, context: RunContext, settled = false): void {
        const current = this.require(runId).context;
        const step = settled ? 1 : context.size / 100;

        if (current?.size === context.size && Math.abs(context.used - current.used) < step) {
            return;
        }

        this.update(runId, run => ({ ...run, context }));
    }

    /**
     * Keeps what the agent has open in the background, as the engine's latest complete list (a `background` event repeats the whole list whenever it
     * changes). Nothing is written when the list is the same, and an empty one clears it. A run that ended keeps none: `setStatus` cleared it, and
     * what its session still reports while it shuts down is not open any more.
     */
    setBackground(runId: string, items: BackgroundItem[]): void {
        // Only the protocol's fields are kept, so whatever else an engine put on an item does not reach the row or the clients. The list and each title
        // are bounded: a command's title may be a whole script, and the list rides in every `run.upserted` that the event log keeps.
        const kept = items.slice(0, MAX_BACKGROUND_ITEMS).map(({ id, kind, title, canStopAlone }) => ({
            id,
            kind,
            title: title.slice(0, MAX_BACKGROUND_TITLE),
            ...(canStopAlone === true && { canStopAlone: true as const }),
        }));
        const run = this.require(runId);

        if (isTerminalRunStatus(run.status) || sameItems(run.background ?? [], kept)) {
            return;
        }

        this.update(runId, run => {
            const { background: _background, ...rest } = run;

            return kept.length > 0 ? { ...rest, background: kept } : rest;
        });
    }

    /** Replaces the visible checklist. Clearing another provider checklist leaves this one alone. */
    setWorkPlan(runId: string, workPlan: WorkPlan): void {
        const run = this.require(runId);
        if (isTerminalRunStatus(run.status)) return;

        const current = run.workPlan;
        if (
            workPlan.steps.length === 0
                ? !current || current.id !== workPlan.id
                : JSON.stringify(current) === JSON.stringify(workPlan)
        ) {
            return;
        }

        this.update(runId, ({ workPlan: _previous, ...rest }) =>
            workPlan.steps.length > 0 ? { ...rest, workPlan } : rest
        );
    }

    /** Changes the run's one-line description. */
    describe(runId: string, summary: string): void {
        this.update(runId, run => ({ ...run, summary }));
    }

    private update(runId: string, change: (run: Run) => Run): void {
        this.store.tx(() => {
            const next = withRunAttentionSeq(this.store.db, change(this.require(runId)));

            upsertRun(this.store.db, next);
            this.store.emit(next.projectId, { type: 'run.upserted', run: next });
        });
    }

    /** A line in the stream, such as "Background command finished: bun test". */
    note(runId: string, text: string): void {
        appendItem(this.store, runId, { kind: 'note', text });
    }

    projectOf(run: Run): Project {
        const project = getProject(this.store.db, run.projectId);

        if (!project) {
            throw invalid(`Space ${run.projectId} of run ${run.id} is gone`, undefined, {
                key: 'daemon_79faa5fe8ced',
                values: { value0: run.projectId, value1: run.id },
            });
        }

        return project;
    }
}

/** The most background items a run keeps, and the longest title of one. */
const MAX_BACKGROUND_ITEMS = 50;
const MAX_BACKGROUND_TITLE = 200;

function sameItems(a: BackgroundItem[], b: BackgroundItem[]): boolean {
    return (
        a.length === b.length &&
        a.every(
            (item, index) =>
                item.id === b[index].id &&
                item.kind === b[index].kind &&
                item.title === b[index].title &&
                item.canStopAlone === b[index].canStopAlone
        )
    );
}
