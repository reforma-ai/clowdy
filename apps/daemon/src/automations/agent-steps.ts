import {
    AUTOMATION_MAX_CRASH_RETRIES,
    AUTOMATION_MAX_REMINDERS,
    DEFAULT_AUTOMATION_SCRIPT_MINUTES,
    isTerminalAutomationRunState,
    isTerminalRunStatus,
} from '@clowdy/protocol';

import { cachedSpaceBranchPrefix } from '../backend/worker/settings';
import {
    type DelegationSnapshot,
    delegatedSnapshot,
    deleteDelegationSnapshot,
    readBranchPrefix,
    readThreadLimits,
    setDelegationSnapshot,
} from '../db/appSettings';
import {
    type AutomationActiveStepState,
    getStoredAutomationRun,
    isAskedByParent,
    isChatAbandonedByForceCancel,
    isFlowTurn,
    type StoredAutomationRun,
    updateAutomationRun,
} from '../db/automationRuns';
import { getChat, listChildChats, setChatAutomation } from '../db/chats';
import { lastUserItem, lastUserItemOfChat, lastUserSeq, listOpenQuestions } from '../db/items';
import { getRun, setRunWork } from '../db/runs';
import { countWorkflowRuns } from '../db/workflowRuns';
import { listWorkspacesOfProject } from '../db/workspaces';
import { chatDepth, createChat, requireChat, saveChat } from '../domain/chats';
import { requireProject } from '../domain/projects';
import { queueOf } from '../domain/queue';
import { createStandaloneWorktree, samePlace } from '../domain/workspaces';
import { conflict, invalid } from '../errors';
import { waitsForCi } from '../runs/ciRuns';
import { sendMessage } from '../runs/messages';
import { isAtRest } from '../runs/queue';
import { projectRoles, requireReceivedRoles, roleSnapshot } from '../runs/roles';
import { lastTurnText } from '../runs/threads';
import { STOPPED_TO_SEND_REASON } from '../runs/transitions';
import {
    agentStepPrompt,
    automationChatPolicy,
    crashRetryPrompt,
    openStepReminderPrompt,
    restartResumePrompt,
    runStepDisplayName,
    stepDisplayName,
} from './prompts';

import type { Database } from 'bun:sqlite';
import type {
    AutomationAgentStep,
    AutomationRun,
    AutomationRunId,
    Chat,
    MessageSource,
    Project,
    Run,
} from '@clowdy/protocol';
import type { AutomationServiceDeps, LaneContext, LiveAutomationRun, StepRuntime } from './service';

const STOPPED_WITHOUT_RESULT_REASON = 'stopped without a result';

function slugBranchPart(raw: string, maxLen: number): string {
    const cleaned = raw
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    return (cleaned || 'step').slice(0, maxLen);
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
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

function resolveRoleId(
    deps: AutomationServiceDeps,
    projectId: string,
    roleName: string | undefined,
    preResolved?: string
): string | undefined {
    if (preResolved) return preResolved;
    if (!roleName) return undefined;
    const catalog = deps.threads.roleCatalog(projectId);
    const needle = roleName.trim().toLowerCase();
    const exact = catalog.find(role => role.id.toLowerCase() === needle || role.label.toLowerCase() === needle);
    return exact?.id ?? roleName;
}

function selectAgent(deps: AutomationServiceDeps, project: Project, roleId: string | undefined) {
    const defaultEngine = deps.runs.resolveEngine(project);
    return deps.threads.resolveSelection({ engine: defaultEngine }, project, {
        ...(roleId !== undefined && { role: roleId }),
    });
}

/**
 * Resolves only a role's label, instructions, and restrictions without selecting a new agent or checking
 * model pools. Used when continuing an existing chat or reusing a `chat: same` chat whose agent is already chosen.
 */
function resolveRoleProfile(
    deps: AutomationServiceDeps,
    projectId: string,
    roleId: string | undefined
): { delegationRole: NonNullable<Chat['delegationRole']>; profile?: DelegationSnapshot } {
    if (roleId !== undefined) requireReceivedRoles(deps, projectId);
    const profile = projectRoles(deps, projectId).find(candidate => candidate.id === (roleId ?? 'default'));
    if (!profile) throw invalid(`Unknown delegation role: ${roleId}`);
    const snapshot = roleSnapshot(profile);
    return { delegationRole: { id: profile.id, label: profile.label }, ...(snapshot && { profile: snapshot }) };
}

/** Unarchives `chatId` and every archived ancestor chat above it so thread notices can be delivered. */
export function unarchiveChatChain(
    store: AutomationServiceDeps['store'],
    chatId: string,
    at: number
): Chat | undefined {
    const chain: Chat[] = [];
    let cursor = getChat(store.db, chatId);
    while (cursor) {
        chain.push(cursor);
        cursor = cursor.parentChatId ? getChat(store.db, cursor.parentChatId) : undefined;
    }
    let result: Chat | undefined;
    for (let i = chain.length - 1; i >= 0; i--) {
        const entry = chain[i]!;
        if (entry.archivedAt !== undefined) {
            const { archivedAt: _archived, ...restored } = entry;
            const saved = saveChat(store, { ...restored, updatedAt: at });
            if (entry.id === chatId) result = saved;
        } else if (entry.id === chatId) {
            result = entry;
        }
    }
    return result;
}

/** Sends a step, retry, or reminder message into an automation chat inside an open store transaction. */
export function deliverAutomationMessageInTx(
    deps: AutomationServiceDeps,
    now: () => number,
    run: AutomationRun,
    stepId: string,
    chatId: string,
    content: string
): { afterSeq?: number; queuedMessageId?: string } {
    const chat = requireChat(deps.store, chatId);
    const from: MessageSource = {
        kind: 'automation',
        runId: run.id,
        automationName: run.automationName,
        stepId,
    };

    // Only a pause by a person (`stopped`) holds the queue and makes the automation step wait behind it.
    // A pause caused by a crash or restart (`failed`) is lifted so the step's message goes first and any
    // queued person message follows right after it.
    if (chat.queuePaused === 'stopped' && queueOf(chat).length > 0 && chat.orchestratorRunId) {
        const existingRun = getRun(deps.store.db, chat.orchestratorRunId);
        if (existingRun) {
            const queued = deps.queue.enqueue(chat, existingRun, {
                mode: 'queue',
                text: content,
                content,
                files: [],
                from,
            });
            return { queuedMessageId: queued.id };
        }
    }

    // Clear a crash/restart pause (`failed`) or any stale empty pause before sending.
    if (chat.queuePaused === 'failed' || (chat.queuePaused !== undefined && queueOf(chat).length === 0)) {
        const { queuePaused: _paused, ...unpaused } = chat;
        saveChat(deps.store, { ...unpaused, updatedAt: now() });
    }
    // If reusing a chat whose prior turn was cancelled before opening a session, drop its stale unsent prompt.
    if (chat.orchestratorRunId) {
        const existingRun = getRun(deps.store.db, chat.orchestratorRunId);
        if (existingRun && existingRun.status === 'cancelled' && existingRun.sessionId === undefined) {
            setRunWork(deps.store.db, existingRun.id, { nextPrompt: null, nextAttachments: null });
        }
    }

    const sent = sendMessage(
        {
            store: deps.store,
            runs: deps.runs,
            driver: deps.driver,
            attachments: deps.attachments,
            agents: deps.agents,
            queue: deps.queue,
            dataDir: deps.config.dataDir,
            autopilot: deps.autopilot,
            ciRuns: deps.ciRuns,
            prTriage: deps.prTriage,
        },
        chatId,
        { text: content, content, mode: 'queue', from }
    );
    if (sent.delivery === 'queued') {
        const updatedChat = getChat(deps.store.db, chatId);
        const queuedId = updatedChat?.queue?.at(-1)?.id;
        return { ...(queuedId && { queuedMessageId: queuedId }) };
    }
    return { afterSeq: lastUserSeq(deps.store.db, sent.runId) };
}

function sendRetryOrReminder(
    runtime: StepRuntime,
    live: LiveAutomationRun,
    stepId: string,
    chatId: string,
    prompt: string,
    opts: { incrementAttempt?: boolean; reminders?: number }
): void {
    runtime.changeStep(live, stepId, ({ stored, row, active, at }) => {
        if (!active) return false;
        const delivery = deliverAutomationMessageInTx(runtime.deps, runtime.now, stored.run, stepId, chatId, prompt);
        row.state = 'running';
        if (opts.incrementAttempt) {
            row.attempts += 1;
            row.startedAt = at;
        }
        if (opts.reminders !== undefined) row.reminders = opts.reminders;
        delete row.error;

        active.phase = active.kind === 'script' ? 'telling_agent' : 'running';
        active.afterSeq = delivery.afterSeq;
        active.queuedMessageId = delivery.queuedMessageId;
        delete active.waitingReason;
        delete active.waitingChatId;
    });
}

/** The steps of a run that are threads of `chatId`. */
function threadStepsOf(deps: AutomationServiceDeps, run: AutomationRun, chatId: string): Set<string> {
    return new Set(
        run.steps
            .filter(step => step.chatId !== undefined && getChat(deps.store.db, step.chatId)?.parentChatId === chatId)
            .map(({ stepId }) => stepId)
    );
}

function startAgentChatTurn(
    runtime: StepRuntime,
    live: LiveAutomationRun,
    step: AutomationAgentStep,
    place: { folderPath: string; workspaceId?: string }
): { chatId: string; folderPath: string; workspaceId?: string } {
    const { store, config } = runtime.deps;
    const { runId } = live;

    return store.tx(() => {
        const current = getStoredAutomationRun(store.db, runId)!;
        const project = requireProject(store, current.run.projectId);
        const at = runtime.now();
        const roleId = resolveRoleId(runtime.deps, project.id, step.role, current.runtimeState.roleIds?.[step.agent]);

        let chat: Chat;
        let isContinue = false;
        let folderPath = place.folderPath;
        let workspaceId = place.workspaceId;

        if (step.continue !== undefined) {
            const targetRef = current.runtimeState.agentChats[step.continue];
            if (!targetRef) throw invalid(`Cannot continue unknown agent "${step.continue}"`);
            const targetChat = unarchiveChatChain(store, targetRef.chatId, at);
            if (!targetChat) {
                throw conflict(`Chat of agent "${runStepDisplayName(current.run, step.continue)}" was deleted`);
            }
            chat = targetChat;
            isContinue = true;
            folderPath = targetRef.folderPath;
            workspaceId = targetRef.workspaceId;
            // Without a role of its own, a continued step keeps the chat's existing role and never consults Default's model pool.
            if (step.role !== undefined) {
                const resolved = resolveRoleProfile(runtime.deps, project.id, roleId);
                // A role without words of its own still replaces those of the role before it.
                const profile = resolved.profile ?? { id: resolved.delegationRole.id };
                setDelegationSnapshot(
                    store.db,
                    chat.id,
                    delegatedSnapshot(store.db, chat.id, roleId, profile) ?? profile
                );
                chat = saveChat(store, { ...chat, delegationRole: resolved.delegationRole, updatedAt: at });
            }
            setChatAutomation(store.db, chat.id, runId, step.agent);
        } else if (step.thread_of !== undefined) {
            const parentRef = current.runtimeState.agentChats[step.thread_of];
            if (!parentRef) throw invalid(`Cannot start thread of unknown agent "${step.thread_of}"`);
            const parentChat = unarchiveChatChain(store, parentRef.chatId, at);
            if (!parentChat) {
                throw conflict(`Parent chat of agent "${runStepDisplayName(current.run, step.thread_of)}" was deleted`);
            }
            const depth = chatDepth(store, parentChat);
            const { maxThreadDepth } = readThreadLimits(store.db, config);
            if (depth + 1 > maxThreadDepth) {
                throw conflict(
                    `Threads nest ${maxThreadDepth} levels deep at most, and "${runStepDisplayName(current.run, step.thread_of)}" is already level ${depth}`
                );
            }
            const selection = selectAgent(runtime.deps, project, roleId);
            const snapshot = delegatedSnapshot(store.db, parentChat.id, roleId, selection.profile);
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
            if (snapshot) setDelegationSnapshot(store.db, chat.id, snapshot);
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
                // A new `chat: same` run uses the document's role (or Default when omitted) without leftovers from the previous run.
                const resolved = resolveRoleProfile(runtime.deps, project.id, roleId);
                if (resolved.profile) setDelegationSnapshot(store.db, chat.id, resolved.profile);
                else deleteDelegationSnapshot(store.db, chat.id);
                setChatAutomation(store.db, chat.id, runId, step.agent);
                chat = saveChat(store, {
                    ...chat,
                    delegationRole: resolved.delegationRole,
                    updatedAt: at,
                });
            } else {
                const selection = selectAgent(runtime.deps, project, roleId);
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
                if (selection.profile) setDelegationSnapshot(store.db, chat.id, selection.profile);
                const prevRoot = current.run.rootChatId ? getChat(store.db, current.run.rootChatId) : undefined;
                if (!prevRoot || prevRoot.archivedAt !== undefined) {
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

        updateAutomationRun(store.db, current);
        sendStep(runtime, live, step, chat, { folderPath, workspaceId, isContinue });

        return { chatId: chat.id, folderPath, workspaceId };
    });
}

/** Gives a chat its step and opens it. The chat can be new, the one of an earlier step, or the one the step had before a retry. */
function sendStep(
    runtime: StepRuntime,
    live: LiveAutomationRun,
    step: AutomationAgentStep,
    chat: Chat,
    { folderPath, workspaceId, isContinue }: { folderPath: string; workspaceId?: string; isContinue: boolean }
): void {
    runtime.changeStep(live, step.agent, ({ stored, row, at }) => {
        const prompt = agentStepPrompt(stored.run, step, {
            isThread: chat.parentChatId !== undefined,
            isContinue,
            threads: threadStepsOf(runtime.deps, stored.run, chat.id),
        });
        const delivery = deliverAutomationMessageInTx(
            runtime.deps,
            runtime.now,
            stored.run,
            step.agent,
            chat.id,
            prompt
        );
        // The prompt has the results of all other steps in it.
        const { toldFailures = [], failedThreads = [] } = stored.runtimeState;
        stored.runtimeState.toldFailures = [...new Set([...toldFailures, ...failedThreads])];
        row.state = 'running';
        row.chatId = chat.id;
        row.folderPath = folderPath;
        if (workspaceId) row.workspaceId = workspaceId;
        row.attempts += 1;
        row.reminders = 0;
        row.startedAt = at;
        delete row.error;
        delete row.finishedAt;
        stored.runtimeState.activeSteps[step.agent] = {
            stepId: step.agent,
            kind: 'agent',
            phase: 'running',
            chatId: chat.id,
            folderPath,
            ...(workspaceId && { workspaceId }),
            ...(delivery.afterSeq !== undefined && { afterSeq: delivery.afterSeq }),
            ...(delivery.queuedMessageId && { queuedMessageId: delivery.queuedMessageId }),
        };
    });
}

export interface ChatWorkingReport {
    /** True when the chat or anything under it (excluding ignored subtrees) is actively working or has reports on the way. */
    working: boolean;
    /** The chat's own turn is actively working (queued, running, or blocked — NOT waiting_user or waiting_background). */
    ownWorking: boolean;
    /** The chat's own terminal turn has not finished unwinding its session. */
    ownUnwinding: boolean;
    /** Non-ignored, non-workflow descendant threads whose turn is actively working or unwinding. */
    workingThreads: Chat[];
    /** Undelivered rows in `thread_notices` waiting to be flushed to this chat or a non-ignored descendant. */
    pendingNotices: boolean;
    /** Queued or running workflow runs started by this chat or a non-ignored descendant. */
    workingWorkflows: boolean;
    /** Completed workflow runs whose notice has not been delivered yet. */
    pendingWorkflowNotices: boolean;
    /** First live or unwinding orchestrator run ID found in the inspected tree (for stopping messages). */
    firstLiveRunId?: string;
}

/** The chats below which `chatId` waits for nothing: another lane works on an open step there, or nobody of the flow waits for them at all. */
export function chatsOfOtherSteps(
    deps: AutomationServiceDeps,
    { run, runtimeState }: StoredAutomationRun,
    chatId: string
): Set<string> {
    const ids = new Set<string>();
    for (const { chatId: other } of Object.values(runtimeState.activeSteps)) {
        const chat = other && other !== chatId ? getChat(deps.store.db, other) : undefined;
        if (chat && isFlowTurn(deps.store.db, chat)) ids.add(chat.id);
    }
    // What a thread that failed for good left at work is not work of the flow any more.
    for (const { stepId, chatId: failed } of run.steps)
        if (failed && runtimeState.failedThreads?.includes(stepId))
            for (const id of threadsBelow(deps.store.db, { run, runtimeState }, failed).others) ids.add(id);
    return ids;
}

/**
 * The threads of a run below a chat. `others` are those another open step works in, those a person asked for and those of no run: each stands for all below it, and none of
 * these is in `own`.
 */
export function threadsBelow(
    db: Database,
    { run, runtimeState }: Pick<StoredAutomationRun, 'run' | 'runtimeState'>,
    chatId: string
): { own: string[]; others: string[] } {
    const open = new Set(Object.values(runtimeState.activeSteps).map(step => step.chatId));
    const own: string[] = [];
    const others: string[] = [];
    const walk = (parentId: string) => {
        for (const thread of listChildChats(db, parentId)) {
            const asked = lastUserItemOfChat(db, parentId, thread.createdAt)?.body;
            const isPersonal = asked?.kind === 'user' && asked.from === undefined;
            if (thread.automationRunId !== run.id || open.has(thread.id) || isPersonal) {
                others.push(thread.id);
                continue;
            }
            own.push(thread.id);
            walk(thread.id);
        }
    };
    walk(chatId);
    return { own, others };
}

const isActiveTurnStatus = (status: string): boolean =>
    status === 'queued' || status === 'running' || status === 'blocked';

function collectInspectedSubtree(
    deps: AutomationServiceDeps,
    chatId: string,
    ignoreRoots?: ReadonlySet<string>
): { chat?: Chat; descendants: Chat[]; ignoredIds: Set<string> } {
    const db = deps.store.db;
    const chat = getChat(db, chatId);
    const descendants: Chat[] = [];
    const ignoredIds = new Set<string>();
    if (!chat) return { descendants, ignoredIds };

    const collectIgnored = (rootId: string): void => {
        ignoredIds.add(rootId);
        for (const child of listChildChats(db, rootId)) {
            if (!ignoredIds.has(child.id)) collectIgnored(child.id);
        }
    };
    const walk = (parentId: string): void => {
        for (const child of listChildChats(db, parentId)) {
            if (ignoreRoots?.has(child.id)) {
                collectIgnored(child.id);
                continue;
            }
            descendants.push(child);
            walk(child.id);
        }
    };
    walk(chatId);
    return { chat, descendants, ignoredIds };
}

/**
 * Question 1 — "Is it working?": the chat's own active or unwinding turn, threads below that are working,
 * and reports of threads or workflows that are still on their way.
 * Does NOT treat CI watches, open questions, queued messages, or background commands (dev servers) as working.
 * Used by `done`, thread-step completion, next run of a subject (`preparing`), and stop/cancel.
 */
export function isChatWorking(
    deps: AutomationServiceDeps,
    chatId: string,
    options: { ignoreSubtreeRoots?: ReadonlySet<string> } = {}
): ChatWorkingReport {
    const db = deps.store.db;
    const { chat, descendants, ignoredIds } = collectInspectedSubtree(deps, chatId, options.ignoreSubtreeRoots);
    if (!chat) {
        return {
            working: false,
            ownWorking: false,
            ownUnwinding: false,
            workingThreads: [],
            pendingNotices: false,
            workingWorkflows: false,
            pendingWorkflowNotices: false,
        };
    }

    let firstLiveRunId: string | undefined;
    const ownRun = chat.orchestratorRunId ? getRun(db, chat.orchestratorRunId) : undefined;
    const ownWorking = ownRun !== undefined && isActiveTurnStatus(ownRun.status);
    const ownUnwinding =
        ownRun !== undefined && isTerminalRunStatus(ownRun.status) && !deps.driver.canHandOffSession(ownRun.id);
    if (ownRun && (ownWorking || ownUnwinding)) firstLiveRunId = ownRun.id;

    const workingThreads: Chat[] = [];
    for (const thread of descendants) {
        const threadRun = thread.orchestratorRunId ? getRun(db, thread.orchestratorRunId) : undefined;
        // For threads below a chat, a background command (`waiting_background`) counts as active work.
        // For the chat itself (`ownWorking` above), a background command does not.
        const threadWorking =
            !threadRun || isActiveTurnStatus(threadRun.status) || threadRun.status === 'waiting_background';
        const threadUnwinding =
            threadRun !== undefined &&
            isTerminalRunStatus(threadRun.status) &&
            !deps.driver.canHandOffSession(threadRun.id);
        if (threadRun && (threadWorking || threadUnwinding)) {
            firstLiveRunId ??= threadRun.id;
        }
        // Workflow workers are accounted for via `workingWorkflows` rather than user-spawned threads.
        if (thread.workflowRunId !== undefined) continue;
        if (threadWorking || threadUnwinding) {
            workingThreads.push(thread);
        }
    }

    const inspectedIds = [chatId, ...descendants.map(child => child.id)];
    let pendingNotices = false;
    let workingWorkflows = false;
    let pendingWorkflowNotices = false;

    for (const id of inspectedIds) {
        if (!pendingNotices) {
            const rows = db.query('SELECT thread_id FROM thread_notices WHERE parent_chat_id = ?').all(id) as {
                thread_id: string;
            }[];
            if (rows.some(row => !ignoredIds.has(row.thread_id))) {
                pendingNotices = true;
            }
        }
        if (!workingWorkflows && countWorkflowRuns(db, { originChatId: id, states: ['queued', 'running'] }) > 0) {
            workingWorkflows = true;
        }
        if (!pendingWorkflowNotices && countWorkflowRuns(db, { originChatId: id, notices: ['pending'] }) > 0) {
            pendingWorkflowNotices = true;
        }
    }

    const working =
        ownWorking ||
        ownUnwinding ||
        workingThreads.length > 0 ||
        pendingNotices ||
        workingWorkflows ||
        pendingWorkflowNotices;

    return {
        working,
        ownWorking,
        ownUnwinding,
        workingThreads,
        pendingNotices,
        workingWorkflows,
        pendingWorkflowNotices,
        ...(firstLiveRunId && { firstLiveRunId }),
    };
}

function backgroundLimitMs(runtime: StepRuntime, run: AutomationRun): number {
    return (
        runtime.scriptTimeoutMsOverride ??
        (run.snapshot.limits?.script_minutes ?? DEFAULT_AUTOMATION_SCRIPT_MINUTES) * 60_000
    );
}

function backgroundInfo(run: Run, now: number, trackedSince?: number): { titles: string; since: number } {
    const items = run.background ?? [];
    const titles = items
        .map(item => item.title)
        .filter(Boolean)
        .join(', ');
    const since = trackedSince ?? run.activeSince ?? run.startedAt ?? run.createdAt ?? now;
    return { titles, since };
}

/**
 * Question 2 — "Is its rest explained, and why?": everything in `isChatWorking`, plus CI watches, open questions,
 * unpaused queued messages, usage limits (`blocked`), and background commands within `bgLimitMs`.
 * Returns the plain-words reason when explained, or `expiredBackground` when only an over-limit background command remains.
 * `askedIn` is the chat that waits for a person, when that is the reason. `working` is the answer to question 1.
 */
export function explainChatRest(
    deps: AutomationServiceDeps,
    chatId: string,
    options: { ignoreSubtreeRoots?: ReadonlySet<string>; now: number; bgLimitMs: number }
): { working: boolean; reason?: string; askedIn?: string; expiredBackground?: string } {
    const work = isChatWorking(deps, chatId, { ignoreSubtreeRoots: options.ignoreSubtreeRoots });
    const { working } = work;
    const db = deps.store.db;

    if (work.ownWorking || work.ownUnwinding) {
        return { working, reason: 'Waiting for the current turn to finish' };
    }
    let expiredBg: string | undefined;
    if (work.workingThreads.length > 0) {
        for (const thread of work.workingThreads) {
            const threadRun = thread.orchestratorRunId ? getRun(db, thread.orchestratorRunId) : undefined;
            if (threadRun?.status === 'waiting_background') {
                const { titles, since } = backgroundInfo(threadRun, options.now);
                if (options.now - since >= options.bgLimitMs) {
                    expiredBg ??= titles || thread.title;
                    continue;
                }
                return {
                    working,
                    reason: titles
                        ? `Waiting for thread "${thread.title}" (${titles})`
                        : `Waiting for thread "${thread.title}" background work`,
                };
            }
            return { working, reason: `Waiting for thread "${thread.title}" to finish` };
        }
    }
    if (work.pendingNotices) return { working, reason: 'Waiting for thread reports to arrive' };
    if (work.workingWorkflows || work.pendingWorkflowNotices)
        return { working, reason: 'Waiting for workflows to finish' };

    const { chat, descendants } = collectInspectedSubtree(deps, chatId, options.ignoreSubtreeRoots);
    if (!chat) return { working };

    const inspected = [chat, ...descendants];
    for (const candidate of inspected) {
        const run = candidate.orchestratorRunId ? getRun(db, candidate.orchestratorRunId) : undefined;
        if (run) {
            if (run.status === 'waiting_user' || run.awaitingUser || listOpenQuestions(db, run.id).length > 0) {
                return { working, reason: 'Waiting for your answer', askedIn: candidate.id };
            }
            if (run.status === 'blocked') {
                return { working, reason: run.statusReason ?? 'Waiting for provider usage limit' };
            }
            if (run.status === 'waiting_background') {
                const { titles, since } = backgroundInfo(run, options.now);
                if (options.now - since < options.bgLimitMs) {
                    return {
                        working,
                        reason: titles ? `Waiting for background command: ${titles}` : 'Waiting for background work',
                    };
                }
                expiredBg ??= titles || 'background work';
            }
        }
        if (waitsForCi(deps.store, candidate)) return { working, reason: 'Waiting for CI checks' };
        if (queueOf(candidate).length > 0 && candidate.queuePaused === undefined) {
            return { working, reason: 'Waiting for queued messages' };
        }
    }
    return { working, ...(expiredBg && { expiredBackground: expiredBg }) };
}

/**
 * Waits while the message of a step is still in `chat.queue`.
 * Returns `'none'` when no queued message is pending, `'waiting'` after sleeping on wake, or `'dispatched'` once cleared.
 */
async function awaitQueuedStepMessage(
    runtime: StepRuntime,
    live: LiveAutomationRun,
    stepId: string,
    chatId: string,
    activeStep: AutomationActiveStepState,
    stepRow: { state: string },
    chat: Chat,
    agentRun: Run | undefined,
    signal: AbortSignal
): Promise<'none' | 'waiting' | 'dispatched'> {
    if (!activeStep.queuedMessageId) return 'none';
    const stillQueued = queueOf(chat).some(item => item.id === activeStep.queuedMessageId);
    if (stillQueued) {
        if (agentRun && (agentRun.status === 'waiting_user' || agentRun.awaitingUser)) {
            runtime.enterWaitingUser(live, stepId, chatId, 'Waiting for your answer');
        } else if (chat.queuePaused === 'stopped') {
            runtime.enterWaitingUser(live, stepId, chatId, 'Waiting because the chat queue is paused');
        } else if (chat.queuePaused === 'failed') {
            // Queue was paused by a crash/restart, not a person: dispatch this step's message now and let person items follow.
            try {
                runtime.deps.queue.sendNow(chatId, activeStep.queuedMessageId);
                return 'waiting';
            } catch (error) {
                if ((error as { code?: string })?.code !== 'conflict') throw error;
            }
        } else {
            if (stepRow.state === 'waiting_user') {
                runtime.leaveWaitingUser(live, stepId);
            }
            runtime.setStepWaitingReason(live, stepId, 'Waiting for queued messages');
        }
        await runtime.waitForWake(live, signal);
        return 'waiting';
    }
    runtime.deps.store.tx(() => {
        const current = getStoredAutomationRun(runtime.deps.store.db, live.runId);
        const active = current?.runtimeState.activeSteps[stepId];
        if (!current || !active) return;
        delete active.queuedMessageId;
        if (agentRun) active.afterSeq = lastUserSeq(runtime.deps.store.db, agentRun.id);
        updateAutomationRun(runtime.deps.store.db, current);
    });
    if (stepRow.state === 'waiting_user') {
        runtime.leaveWaitingUser(live, stepId);
    }
    runtime.setStepWaitingReason(live, stepId, undefined);
    return 'dispatched';
}

/**
 * Ensures any pending thread reports (in `thread_notices` or waiting in `chat.queue`, even when the queue was
 * paused by a prior crash, stop, or restart) are delivered into `chatId` BEFORE a `continue` or script-failure
 * message is sent to that chat.
 */
export async function drainPendingReportsForChat(
    runtime: StepRuntime,
    live: LiveAutomationRun,
    stepId: string,
    chatId: string,
    signal: AbortSignal
): Promise<void> {
    const db = runtime.deps.store.db;
    let enteredWaiting = false;
    try {
        for (;;) {
            runtime.checkSignal(live, signal);
            if (db.query('SELECT 1 FROM thread_notices WHERE parent_chat_id = ? LIMIT 1').get(chatId)) {
                await runtime.waitForWake(live, signal, 50);
                continue;
            }
            const chat = getChat(db, chatId);
            if (!chat) return;
            const noticeItem = queueOf(chat).find(item => item.from?.kind === 'threadNotice');
            if (!noticeItem) return;

            const run = chat.orchestratorRunId ? getRun(db, chat.orchestratorRunId) : undefined;
            if (!run) return;
            if (run.status === 'waiting_user' || run.awaitingUser || listOpenQuestions(db, run.id).length > 0) {
                runtime.enterWaitingUser(live, stepId, chatId, 'Waiting for your answer');
                enteredWaiting = true;
                await runtime.waitForWake(live, signal);
                continue;
            }
            if (!isAtRest(run)) {
                if (enteredWaiting) {
                    runtime.leaveWaitingUser(live, stepId);
                    enteredWaiting = false;
                }
                await runtime.waitForWake(live, signal, 50);
                continue;
            }
            if (enteredWaiting) {
                runtime.leaveWaitingUser(live, stepId);
                enteredWaiting = false;
            }
            if (chat.archivedAt !== undefined || chat.parentChatId !== undefined) {
                runtime.deps.store.tx(() => {
                    unarchiveChatChain(runtime.deps.store, chatId, runtime.now());
                });
            }
            if (run.status === 'cancelled' && run.sessionId === undefined) {
                runtime.deps.store.tx(() => {
                    setRunWork(db, run.id, { nextPrompt: null, nextAttachments: null });
                });
            }
            try {
                runtime.deps.queue.sendNow(chatId, noticeItem.id);
            } catch (error) {
                // Only a passing conflict (e.g. steer in flight) is retried calmly; permanent errors (e.g. provider disabled) fail the step.
                if ((error as { code?: string })?.code === 'conflict') {
                    await runtime.waitForWake(live, signal, 250);
                    continue;
                }
                throw error;
            }
        }
    } finally {
        if (enteredWaiting) {
            runtime.leaveWaitingUser(live, stepId);
        }
    }
}

/** Whether the last turn of a thread only answered its parent or a person, after the thread had given its report. */
function isTalkAfterReport(db: Database, chat: Chat, { report }: AutomationActiveStepState): boolean {
    const last = chat.orchestratorRunId ? lastUserItem(db, chat.orchestratorRunId)?.body : undefined;
    if (report === undefined || last?.kind !== 'user') return false;
    return last.from === undefined || isAskedByParent(chat, last.from);
}

/**
 * Keeps what a thread of a flow said at the end of a turn, in the transaction that ends the turn. A later turn of its work brings a newer report. What it answers its parent
 * or a person after the report stands beside it and never takes its place.
 */
export function keepThreadReport(db: Database, chatId: string, text: string): void {
    const chat = getChat(db, chatId);
    const stored =
        chat?.automationRunId && chat.parentChatId ? getStoredAutomationRun(db, chat.automationRunId) : undefined;
    const active = Object.values(stored?.runtimeState.activeSteps ?? {}).find(
        step => step.kind === 'agent' && step.chatId === chatId && step.phase !== 'starting'
    );
    if (!chat || !stored || !active || queueOf(chat).some(({ id }) => id === active.queuedMessageId)) return;
    if (isTalkAfterReport(db, chat, active)) active.answers = [...(active.answers ?? []), text];
    else active.report = text;
    updateAutomationRun(db, stored);
}

/** The result of a thread: its report and what it answered after it. */
function threadResult(db: Database, run: Run, { report, answers = [] }: AutomationActiveStepState): string {
    return [report ?? (run.result?.trim() || lastTurnText(db, run.id)), ...answers].filter(Boolean).join('\n\n');
}

/**
 * Waits until an open step is over. A root chat closes its step with `done` or `stop` and is reminded of that. A thread is over when its turn and everything below it
 * ended, and when it failed for good the flow goes on with the failure as its result. A failed script that an agent was told of is closed with `done` in any chat.
 */
export async function waitForStep(
    runtime: StepRuntime,
    live: LiveAutomationRun,
    stepId: string,
    chatId: string,
    signal: AbortSignal
): Promise<void> {
    const { runId } = live;
    const { db } = runtime.deps.store;

    for (;;) {
        runtime.checkSignal(live, signal);

        const stored = getStoredAutomationRun(db, runId);
        if (!stored) throw runtime.cancelledError('Automation run removed');
        const stepRow = stored.run.steps.find(candidate => candidate.stepId === stepId)!;
        const activeStep = stored.runtimeState.activeSteps[stepId];
        if (!activeStep) return;

        if (activeStep.stopRequested) {
            throw runtime.stopRequestedError(
                activeStep.stopRequested.reason,
                activeStep.stopRequested.failed,
                chatId,
                stepId
            );
        }

        const chat = getChat(db, chatId);
        if (!chat || chat.archivedAt !== undefined) {
            throw new Error(`The chat was deleted or archived while step "${stepDisplayName(stepRow)}" was open`);
        }
        const isThread = activeStep.kind === 'agent' && chat.parentChatId !== undefined;
        const agentRun = chat.orchestratorRunId ? getRun(db, chat.orchestratorRunId) : undefined;

        // If `done` was already called, wait until the calling turn has finished working/unwinding
        // (a background command like a dev server does NOT block step completion).
        if (activeStep.acceptedResult !== undefined) {
            const work = isChatWorking(runtime.deps, chatId);
            if (!work.ownWorking && !work.ownUnwinding) {
                runtime.completeStepRow(live, stepId, activeStep.acceptedResult);
                return;
            }
            await runtime.waitForWake(live, signal, 50);
            continue;
        }

        // If our prompt is still waiting in the chat queue (e.g. behind a threadNotice turn or a person's paused queue),
        // reflect why we are waiting and wait for it to dispatch.
        const queuedState = await awaitQueuedStepMessage(
            runtime,
            live,
            stepId,
            chatId,
            activeStep,
            stepRow,
            chat,
            agentRun,
            signal
        );
        if (queuedState !== 'none') continue;

        if (!agentRun) {
            await runtime.waitForWake(live, signal);
            continue;
        }

        // Waiting on question card or approval.
        if (agentRun.status === 'waiting_user' || agentRun.awaitingUser) {
            runtime.enterWaitingUser(live, stepId, chatId, 'Waiting for your answer');
            await runtime.waitForWake(live, signal);
            continue;
        }

        // Usage limit wait (`blocked` is NOT a crash; keep `state: running` and surface why it waits).
        if (agentRun.status === 'blocked') {
            runtime.leaveWaitingUser(live, stepId);
            runtime.setStepWaitingReason(live, stepId, agentRun.statusReason ?? 'Waiting for provider usage limit');
            await runtime.waitForWake(live, signal);
            continue;
        }

        // Active turn work: clear only THIS step's waiting reason.
        if (agentRun.status === 'queued' || agentRun.status === 'running') {
            runtime.leaveWaitingUser(live, stepId);
            setBackgroundSince(runtime, runId, stepId, undefined);
            runtime.setStepWaitingReason(live, stepId, undefined);
            await runtime.waitForWake(live, signal);
            continue;
        }

        // The report is there, so an answer that broke off is no reason to do the work again.
        if (
            isThread &&
            (agentRun.status === 'failed' || agentRun.status === 'interrupted') &&
            isTalkAfterReport(db, chat, activeStep)
        ) {
            const work = isChatWorking(runtime.deps, chatId, {
                ignoreSubtreeRoots: chatsOfOtherSteps(runtime.deps, stored, chatId),
            });
            if (work.ownUnwinding || work.workingThreads.length > 0 || work.workingWorkflows) {
                await runtime.waitForWake(live, signal, 250);
                continue;
            }
            // A report from below it is still to come, and the thread goes on to hear it.
            const isReportComing =
                work.pendingNotices ||
                work.pendingWorkflowNotices ||
                queueOf(chat).some(({ from }) => from?.kind === 'threadNotice' || from?.kind === 'workflow');
            if (!isReportComing) {
                runtime.completeStepRow(live, stepId, threadResult(db, agentRun, activeStep));
                return;
            }
        }

        // Crashed: retry up to 2 times in the same chat.
        if (agentRun.status === 'failed') {
            const error = agentRun.error ?? `The ${isThread ? 'thread' : 'agent'} failed without saying why`;
            if (stepRow.attempts < 1 + AUTOMATION_MAX_CRASH_RETRIES) {
                const retryNum = stepRow.attempts;
                runtime.markStepRetrying(live, stepId, error);
                await sleepAbortable(runtime.retryDelayMs, signal);
                runtime.checkSignal(live, signal);
                const prompt = crashRetryPrompt(
                    stepDisplayName(stepRow),
                    error,
                    retryNum,
                    AUTOMATION_MAX_CRASH_RETRIES
                );
                sendRetryOrReminder(runtime, live, stepId, chatId, prompt, { incrementAttempt: true });
                continue;
            }
            if (isThread) await runtime.stopThreadsBelow(live, chatId, signal);
            runtime.failStepRow(live, stepId, error, { goesOn: isThread });
            if (isThread) return;
            throw new Error(error);
        }

        // Interrupted by restart while running: resume seamlessly in the same chat.
        if (agentRun.status === 'interrupted') {
            const prompt = restartResumePrompt(stepDisplayName(stepRow));
            sendRetryOrReminder(runtime, live, stepId, chatId, prompt, {});
            continue;
        }

        if (agentRun.status === 'cancelled') {
            if (agentRun.statusReason === STOPPED_TO_SEND_REASON) {
                await runtime.waitForWake(live, signal);
                continue;
            }
            const reason = agentRun.statusReason ?? `The ${isThread ? 'thread' : 'agent'} was stopped`;
            runtime.failStepRow(live, stepId, reason);
            throw new Error(reason);
        }

        // The turn ended (`succeeded`), or only a background command is left of it (`waiting_background`).
        // After 3 reminders nothing but a person goes on with it (`personWrote`).
        if (stepRow.state === 'waiting_user' && activeStep.waitingReason === STOPPED_WITHOUT_RESULT_REASON) {
            await runtime.waitForWake(live, signal);
            continue;
        }

        let expiredBackground: string | undefined;
        if (agentRun.status === 'waiting_background') {
            // It explains a rest only up to `script_minutes` (default 30 min), and the run shows it meanwhile.
            const now = runtime.now();
            const bg = backgroundInfo(agentRun, now, activeStep.backgroundSince);
            setBackgroundSince(runtime, runId, stepId, bg.since);
            const left = backgroundLimitMs(runtime, stored.run) - (now - bg.since);
            if (left > 0) {
                runtime.leaveWaitingUser(live, stepId);
                runtime.setStepWaitingReason(
                    live,
                    stepId,
                    bg.titles ? `Waiting for background command: ${bg.titles}` : 'Waiting for background work'
                );
                await runtime.waitForWake(live, signal, Math.min(left, 5_000));
                continue;
            }
            expiredBackground = bg.titles || 'background work';
        } else {
            // Allow a brief settle window so ChatQueue/ThreadNotices/child threads finish committing.
            if (runtime.reminderSettleMs > 0) await sleepAbortable(runtime.reminderSettleMs, signal);
            const fresh = getStoredAutomationRun(db, runId);
            const freshActive = fresh?.runtimeState.activeSteps[stepId];
            if (!fresh || !freshActive) return;
            if (freshActive.acceptedResult !== undefined || freshActive.stopRequested) continue;
            const freshRunId = getChat(db, chatId)?.orchestratorRunId;
            if (!freshRunId || getRun(db, freshRunId)?.status !== 'succeeded') continue;

            const rest = explainChatRest(runtime.deps, chatId, {
                ignoreSubtreeRoots: chatsOfOtherSteps(runtime.deps, fresh, chatId),
                now: runtime.now(),
                bgLimitMs: backgroundLimitMs(runtime, fresh.run),
            });
            if (rest.askedIn) {
                runtime.enterWaitingUser(live, stepId, chatId, rest.reason!, rest.askedIn);
                await runtime.waitForWake(live, signal);
                continue;
            }
            // A thread is over although CI or a message still waits for it.
            if (rest.reason && (rest.working || !isThread)) {
                runtime.leaveWaitingUser(live, stepId);
                runtime.setStepWaitingReason(live, stepId, rest.reason);
                await runtime.waitForWake(live, signal, 250);
                continue;
            }
            ({ expiredBackground } = rest);
        }

        if (isThread) {
            const run = getRun(db, agentRun.id) ?? agentRun;
            runtime.completeStepRow(live, stepId, threadResult(db, run, activeStep));
            return;
        }
        if (stepRow.reminders < AUTOMATION_MAX_REMINDERS) {
            const reminders = stepRow.reminders + 1;
            const prompt = openStepReminderPrompt(
                stepDisplayName(stepRow),
                reminders,
                AUTOMATION_MAX_REMINDERS,
                expiredBackground
            );
            sendRetryOrReminder(runtime, live, stepId, chatId, prompt, { reminders });
            continue;
        }
        runtime.enterWaitingUser(live, stepId, chatId, STOPPED_WITHOUT_RESULT_REASON);
        await runtime.waitForWake(live, signal);
    }
}

/** Since when the step only waits for a background command. It is written once, and forgotten when the agent works again. */
function setBackgroundSince(
    runtime: StepRuntime,
    runId: AutomationRunId,
    stepId: string,
    since: number | undefined
): void {
    runtime.deps.store.tx(() => {
        const current = getStoredAutomationRun(runtime.deps.store.db, runId);
        const active = current?.runtimeState.activeSteps[stepId];
        if (!current || !active || active.backgroundSince === since) return;
        active.backgroundSince = since;
        updateAutomationRun(runtime.deps.store.db, current);
    });
}

/** Runs one agent step (root chat, thread_of, or continue), including optional `own copy` worktree creation. */
export async function executeAgentStep(
    runtime: StepRuntime,
    live: LiveAutomationRun,
    step: AutomationAgentStep,
    lane: LaneContext,
    signal: AbortSignal
): Promise<LaneContext> {
    const { runId } = live;
    const stored = getStoredAutomationRun(runtime.deps.store.db, runId);
    if (!stored) throw runtime.cancelledError('Automation run removed');
    const stepRow = stored.run.steps.find(candidate => candidate.stepId === step.agent)!;

    // Already completed (e.g. before restart or before retry).
    if (stepRow.state === 'succeeded') {
        const ref = stored.runtimeState.agentChats[step.agent];
        return {
            folderPath: step.folder === 'own copy' && ref ? ref.folderPath : lane.folderPath,
            workspaceId: step.folder === 'own copy' && ref ? ref.workspaceId : lane.workspaceId,
            recentAgents: [...lane.recentAgents, step.agent],
        };
    }

    // The flow went on past this failure before a restart, or a later step was told of it before a retry.
    if (stepRow.state === 'failed' && stored.runtimeState.failedThreads?.includes(step.agent)) {
        return { ...lane, recentAgents: [...lane.recentAgents, step.agent] };
    }
    // It failed the run, which waited for its other lanes when the daemon ended.
    if (stepRow.state === 'failed') throw new Error(stepRow.error ?? `Step "${stepDisplayName(stepRow)}" failed`);

    const existingActive = stored.runtimeState.activeSteps[step.agent];
    const continueChatId =
        step.continue !== undefined ? stored.runtimeState.agentChats[step.continue]?.chatId : undefined;
    const lockChatId =
        step.thread_of === undefined ? (existingActive?.chatId ?? continueChatId ?? stepRow.chatId) : undefined;

    const runStep = async (): Promise<LaneContext> => {
        runtime.checkSignal(live, signal);
        const freshStored = getStoredAutomationRun(runtime.deps.store.db, runId);
        if (!freshStored) throw runtime.cancelledError('Automation run removed');
        const freshRow = freshStored.run.steps.find(candidate => candidate.stepId === step.agent)!;
        if (freshRow.state === 'succeeded') {
            const ref = freshStored.runtimeState.agentChats[step.agent];
            return {
                folderPath: step.folder === 'own copy' && ref ? ref.folderPath : lane.folderPath,
                workspaceId: step.folder === 'own copy' && ref ? ref.workspaceId : lane.workspaceId,
                recentAgents: [...lane.recentAgents, step.agent],
            };
        }

        const freshActive = freshStored.runtimeState.activeSteps[step.agent];
        let chatId =
            (freshActive && freshActive.phase !== 'starting' ? freshActive.chatId : undefined) ?? freshRow.chatId;
        let stepFolderPath = freshActive?.folderPath ?? freshRow.folderPath ?? lane.folderPath;
        let stepWorkspaceId = freshActive?.workspaceId ?? freshRow.workspaceId ?? lane.workspaceId;

        if (!chatId) {
            if (step.continue !== undefined && continueChatId) {
                await drainPendingReportsForChat(runtime, live, step.agent, continueChatId, signal);
            }
            if (step.folder === 'own copy') {
                const project = requireProject(runtime.deps.store, freshStored.run.projectId);
                const branchPrefix =
                    cachedSpaceBranchPrefix(runtime.deps.config.dataDir, project.id) ??
                    readBranchPrefix(runtime.deps.store.db);
                const branchName = `auto-${slugBranchPart(runId.slice(-6), 10)}-${slugBranchPart(step.agent, 20)}-${(runtime.now() % 10_000).toString(36)}`;
                const created = await createStandaloneWorktree(
                    runtime.deps.store,
                    runtime.deps.config,
                    project,
                    {
                        folderId: freshStored.run.folderId,
                        branchName: branchName.slice(0, 48).replace(/-+$/, ''),
                        branchPrefix,
                        sourcePath: lane.folderPath,
                        ...(runtime.deps.gitNetwork && { network: runtime.deps.gitNetwork }),
                    },
                    freshStored.actAs
                );
                const wsRecord = listWorkspacesOfProject(runtime.deps.store.db, project.id).find(ws =>
                    samePlace(ws.path, created.path)
                );
                stepFolderPath = created.path;
                stepWorkspaceId = wsRecord?.id;
            }

            runtime.checkSignal(live, signal);

            const started = startAgentChatTurn(runtime, live, step, {
                folderPath: stepFolderPath,
                workspaceId: stepWorkspaceId,
            });
            chatId = started.chatId;
            stepFolderPath = started.folderPath;
            stepWorkspaceId = started.workspaceId;
        } else if (!freshActive || freshActive.phase === 'starting') {
            // Retry of a previously failed step that still has an existing chat: continue in that chat.
            if (step.continue !== undefined) {
                await drainPendingReportsForChat(runtime, live, step.agent, chatId, signal);
            }
            const existingChat = getChat(runtime.deps.store.db, chatId);
            if (
                existingChat &&
                !isChatAbandonedByForceCancel(runtime.deps.store.db, existingChat.id) &&
                (existingChat.archivedAt === undefined || step.continue !== undefined)
            ) {
                runtime.deps.store.tx(() => {
                    unarchiveChatChain(runtime.deps.store, existingChat.id, runtime.now());
                    setChatAutomation(runtime.deps.store.db, existingChat.id, runId, step.agent);
                    sendStep(runtime, live, step, existingChat, {
                        folderPath: stepFolderPath,
                        workspaceId: stepWorkspaceId,
                        isContinue: true,
                    });
                });
            } else {
                const restarted = startAgentChatTurn(runtime, live, step, {
                    folderPath: stepFolderPath,
                    workspaceId: stepWorkspaceId,
                });
                chatId = restarted.chatId;
                stepFolderPath = restarted.folderPath;
                stepWorkspaceId = restarted.workspaceId;
            }
        }

        await waitForStep(runtime, live, step.agent, chatId, signal);

        return {
            folderPath: step.folder === 'own copy' ? stepFolderPath : lane.folderPath,
            workspaceId: step.folder === 'own copy' ? stepWorkspaceId : lane.workspaceId,
            recentAgents: [...lane.recentAgents, step.agent],
        };
    };

    if (lockChatId) {
        return runtime.withChatLock(live, step.agent, lockChatId, signal, runStep);
    }
    return runStep();
}
