import {
    AUTOMATION_MAX_CRASH_RETRIES,
    AUTOMATION_MAX_REMINDERS,
    isTerminalAutomationRunState,
    isTerminalRunStatus,
} from '@clowdy/protocol';

import { cachedSpaceBranchPrefix } from '../backend/worker/settings';
import { readBranchPrefix, readThreadLimits } from '../db/appSettings';
import {
    type AutomationActiveStepState,
    appendAutomationRunEvent,
    getStoredAutomationRun,
    type StoredAutomationRun,
    updateAutomationRun,
    updateAutomationStep,
} from '../db/automationRuns';
import { getChat, listChildChats, setChatAutomation } from '../db/chats';
import { lastUserSeq, listOpenQuestions } from '../db/items';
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
import { lastTurnText } from '../runs/threads';
import { STOPPED_TO_SEND_REASON } from '../runs/transitions';
import {
    agentStepPrompt,
    automationChatPolicy,
    crashRetryPrompt,
    openStepReminderPrompt,
    restartResumePrompt,
} from './prompts';

import type {
    AutomationAgentStep,
    AutomationRun,
    AutomationRunId,
    Chat,
    MessageSource,
    Project,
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
    roleName: string | undefined,
    preResolved?: string
): string | undefined {
    if (preResolved) return preResolved;
    if (!roleName) return undefined;
    const catalog = deps.threads.roleCatalog();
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
    // Clear any leftover queue pause on this automation chat before sending a step/retry/reminder message.
    if (chat.queuePaused !== undefined) {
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
    const from: MessageSource = {
        kind: 'automation',
        runId: run.id,
        automationName: run.automationName,
        stepId,
    };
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

/** Resumes a chat whose turn was interrupted by a daemon restart if the step is still open. */
export function resumeInterruptedChatIfNeeded(
    runtime: StepRuntime,
    runId: AutomationRunId,
    stepId: string,
    chatId: string,
    activeStep: AutomationActiveStepState
): void {
    if (activeStep.phase === 'awaiting_notice' || activeStep.acceptedResult !== undefined) return;
    const chat = getChat(runtime.deps.store.db, chatId);
    const run = chat?.orchestratorRunId ? getRun(runtime.deps.store.db, chat.orchestratorRunId) : undefined;
    if (!run || run.status !== 'interrupted') return;

    const prompt = restartResumePrompt(stepId);
    runtime.deps.store.tx(() => {
        const current = getStoredAutomationRun(runtime.deps.store.db, runId);
        const active = current?.runtimeState.activeSteps[stepId];
        if (!current || !active) return;
        const delivery = deliverAutomationMessageInTx(runtime.deps, runtime.now, current.run, stepId, chatId, prompt);
        active.afterSeq = delivery.afterSeq;
        active.queuedMessageId = delivery.queuedMessageId;
        updateAutomationRun(runtime.deps.store.db, current);
    });
}

function sendRetryOrReminder(
    runtime: StepRuntime,
    live: LiveAutomationRun,
    stepId: string,
    chatId: string,
    prompt: string,
    opts: { incrementAttempt?: boolean; reminders?: number }
): void {
    const { runId } = live;
    runtime.deps.store.tx(() => {
        const current = getStoredAutomationRun(runtime.deps.store.db, runId);
        const row = current?.run.steps.find(candidate => candidate.stepId === stepId);
        const active = current?.runtimeState.activeSteps[stepId];
        if (!current || !row || !active) return;

        const at = runtime.now();
        const delivery = deliverAutomationMessageInTx(runtime.deps, runtime.now, current.run, stepId, chatId, prompt);
        row.state = 'running';
        if (opts.incrementAttempt) row.attempts += 1;
        if (opts.reminders !== undefined) row.reminders = opts.reminders;
        delete row.error;
        updateAutomationStep(runtime.deps.store.db, runId, row);

        active.phase = active.kind === 'script' ? 'telling_agent' : 'running';
        active.afterSeq = delivery.afterSeq;
        active.queuedMessageId = delivery.queuedMessageId;
        runtime.recomputeRunStateInTx(current, at);
        updateAutomationRun(runtime.deps.store.db, current);
        const event = appendAutomationRunEvent(runtime.deps.store.db, runId, 'step.updated', current.run, at, row);
        runtime.publishEvent(current, event);
    });
    runtime.armWorkTimer(live);
}

function startAgentChatTurn(
    runtime: StepRuntime,
    stored: StoredAutomationRun,
    step: AutomationAgentStep,
    place: { folderPath: string; workspaceId?: string }
): { chatId: string; parentChatId?: string; folderPath: string; workspaceId?: string } {
    const { store, config } = runtime.deps;
    const runId = stored.run.id;

    return store.tx(() => {
        const current = getStoredAutomationRun(store.db, runId)!;
        const project = requireProject(store, current.run.projectId);
        const at = runtime.now();
        const roleId = resolveRoleId(runtime.deps, step.role, current.runtimeState.roleIds?.[step.agent]);
        const selection = selectAgent(runtime.deps, project, roleId);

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
        const delivery = deliverAutomationMessageInTx(
            runtime.deps,
            runtime.now,
            current.run,
            step.agent,
            chat.id,
            prompt
        );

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
        runtime.publishEvent(current, event);

        return { chatId: chat.id, parentChatId, folderPath, workspaceId };
    });
}

function somethingExplainsRest(deps: AutomationServiceDeps, chat: Chat, runId: string): boolean {
    const db = deps.store.db;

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
    if (waitsForCi(deps.store, chat)) return true;

    // 4. Waiting message in queue (unpaused)
    if (queueOf(chat).length > 0 && chat.queuePaused === undefined) return true;

    // 5. Open question
    if (listOpenQuestions(db, runId).length > 0) return true;

    return false;
}

function hasPendingThreadNotice(deps: AutomationServiceDeps, parentChatId: string, threadChatId: string): boolean {
    return Boolean(
        deps.store.db
            .query('SELECT 1 FROM thread_notices WHERE parent_chat_id = ? AND thread_id = ?')
            .get(parentChatId, threadChatId)
    );
}

/** Whether a crashed automation thread still has retries remaining (suppressing premature parent failure notices). */
export function willRetryCrashedThread(deps: AutomationServiceDeps, chatId: string): boolean {
    const chat = getChat(deps.store.db, chatId);
    if (!chat?.automationRunId || !chat.parentChatId) return false;
    const stored = getStoredAutomationRun(deps.store.db, chat.automationRunId);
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

/** Waits on a root or continuing agent step (or script-failure agent handoff) until `done`, `stop`, or failure. */
export async function waitForRootOrContinueStep(
    runtime: StepRuntime,
    live: LiveAutomationRun,
    stepId: string,
    chatId: string,
    signal: AbortSignal
): Promise<void> {
    const { runId } = live;

    for (;;) {
        runtime.checkSignal(live, signal);

        const stored = getStoredAutomationRun(runtime.deps.store.db, runId);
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

        const chat = getChat(runtime.deps.store.db, chatId);
        if (!chat || chat.archivedAt !== undefined) {
            throw new Error(`Chat ${chatId} was deleted or archived while step "${stepId}" was open`);
        }
        const agentRun = chat.orchestratorRunId ? getRun(runtime.deps.store.db, chat.orchestratorRunId) : undefined;

        // If `done` was already called, wait until the calling turn has fully unwound (terminal AND session handoff-ready)
        // so the next step never starts in the same folder while this turn is still working.
        if (activeStep.acceptedResult !== undefined) {
            const turnGone =
                !agentRun ||
                (isTerminalRunStatus(agentRun.status) && runtime.deps.driver.canHandOffSession(agentRun.id));
            if (turnGone) {
                runtime.completeStepRow(live, stepId, activeStep.acceptedResult);
                return;
            }
            await runtime.waitForWake(live, signal, 50);
            continue;
        }

        // If our prompt is still waiting in the chat queue (e.g. behind a threadNotice turn), wait for it to dispatch.
        if (activeStep.queuedMessageId) {
            const stillQueued = queueOf(chat).some(item => item.id === activeStep.queuedMessageId);
            if (stillQueued) {
                await runtime.waitForWake(live, signal);
                continue;
            }
            runtime.deps.store.tx(() => {
                const current = getStoredAutomationRun(runtime.deps.store.db, runId);
                const active = current?.runtimeState.activeSteps[stepId];
                if (!current || !active) return;
                delete active.queuedMessageId;
                if (agentRun) active.afterSeq = lastUserSeq(runtime.deps.store.db, agentRun.id);
                updateAutomationRun(runtime.deps.store.db, current);
            });
            continue;
        }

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

        // Active work or usage limit wait (`blocked` is NOT a crash!).
        if (
            agentRun.status === 'queued' ||
            agentRun.status === 'running' ||
            agentRun.status === 'blocked' ||
            agentRun.status === 'waiting_background'
        ) {
            if (stepRow.state === 'waiting_user') {
                runtime.leaveWaitingUser(live, stepId);
            }
            await runtime.waitForWake(live, signal);
            continue;
        }

        // Agent crashed: retry up to 2 times in the same chat.
        if (agentRun.status === 'failed') {
            const error = agentRun.error ?? 'The agent failed without saying why';
            if (stepRow.attempts < 1 + AUTOMATION_MAX_CRASH_RETRIES) {
                const retryNum = stepRow.attempts;
                runtime.markStepRetrying(live, stepId, error);
                await sleepAbortable(runtime.retryDelayMs, signal);
                runtime.checkSignal(live, signal);
                const prompt = crashRetryPrompt(stepId, error, retryNum, AUTOMATION_MAX_CRASH_RETRIES);
                sendRetryOrReminder(runtime, live, stepId, chatId, prompt, { incrementAttempt: true });
                continue;
            }
            runtime.failStepRow(live, stepId, error);
            throw new Error(error);
        }

        // Interrupted by restart while running: resume seamlessly in the same chat.
        if (agentRun.status === 'interrupted') {
            const prompt = restartResumePrompt(stepId);
            sendRetryOrReminder(runtime, live, stepId, chatId, prompt, {});
            continue;
        }

        // Cancelled.
        if (agentRun.status === 'cancelled') {
            if (agentRun.statusReason === STOPPED_TO_SEND_REASON) {
                await runtime.waitForWake(live, signal);
                continue;
            }
            const reason = agentRun.statusReason ?? 'The agent was stopped';
            runtime.failStepRow(live, stepId, reason);
            throw new Error(reason);
        }

        // `agentRun.status === 'succeeded'`: turn ended without `done` or `stop`.
        if (stepRow.state === 'waiting_user' && activeStep.phase === 'waiting_user') {
            // Already waiting for a person after 3 reminders; wait for `personWrote(chatId)`.
            await runtime.waitForWake(live, signal);
            continue;
        }

        // Allow a brief settle window so ChatQueue/ThreadNotices/child threads finish committing.
        if (runtime.reminderSettleMs > 0) {
            await sleepAbortable(runtime.reminderSettleMs, signal);
        }

        // Re-check fresh state after settle window.
        const freshStored = getStoredAutomationRun(runtime.deps.store.db, runId);
        const freshActive = freshStored?.runtimeState.activeSteps[stepId];
        if (!freshStored || !freshActive) return;
        if (freshActive.acceptedResult !== undefined || freshActive.stopRequested) continue;

        const freshChat = getChat(runtime.deps.store.db, chatId);
        const freshRun = freshChat?.orchestratorRunId
            ? getRun(runtime.deps.store.db, freshChat.orchestratorRunId)
            : undefined;
        if (!freshChat || !freshRun || freshRun.status !== 'succeeded') continue;

        if (somethingExplainsRest(runtime.deps, freshChat, freshRun.id)) {
            await runtime.waitForWake(live, signal, 250);
            continue;
        }

        const freshStep = freshStored.run.steps.find(candidate => candidate.stepId === stepId)!;
        if (freshStep.reminders < AUTOMATION_MAX_REMINDERS) {
            const nextReminder = freshStep.reminders + 1;
            const prompt = openStepReminderPrompt(stepId, nextReminder, AUTOMATION_MAX_REMINDERS);
            sendRetryOrReminder(runtime, live, stepId, chatId, prompt, { reminders: nextReminder });
            continue;
        }

        // 3 reminders sent with no result -> wait for a person.
        runtime.enterWaitingUser(live, stepId, chatId, STOPPED_WITHOUT_RESULT_REASON);
        await runtime.waitForWake(live, signal);
    }
}

async function waitForThreadStep(
    runtime: StepRuntime,
    live: LiveAutomationRun,
    stepId: string,
    chatId: string,
    parentChatId: string,
    signal: AbortSignal
): Promise<void> {
    const { runId } = live;

    for (;;) {
        runtime.checkSignal(live, signal);

        const stored = getStoredAutomationRun(runtime.deps.store.db, runId);
        if (!stored) throw runtime.cancelledError('Automation run removed');
        const stepRow = stored.run.steps.find(candidate => candidate.stepId === stepId)!;
        const activeStep = stored.runtimeState.activeSteps[stepId];
        if (!activeStep) return;

        // Waiting for ThreadNotices to deliver the thread's report to its parent before parent continues.
        if (activeStep.phase === 'awaiting_notice') {
            if (hasPendingThreadNotice(runtime.deps, parentChatId, chatId)) {
                await runtime.waitForWake(live, signal, 50);
                continue;
            }
            if (stepRow.state === 'failed') {
                runtime.deps.store.tx(() => {
                    const current = getStoredAutomationRun(runtime.deps.store.db, runId);
                    if (!current) return;
                    delete current.runtimeState.activeSteps[stepId];
                    updateAutomationRun(runtime.deps.store.db, current);
                });
                return;
            }
            runtime.completeStepRow(live, stepId, activeStep.acceptedResult ?? '');
            return;
        }

        const chat = getChat(runtime.deps.store.db, chatId);
        if (!chat || chat.archivedAt !== undefined) {
            throw new Error(`Thread chat ${chatId} was deleted or archived while step "${stepId}" was running`);
        }
        const threadRun = chat.orchestratorRunId ? getRun(runtime.deps.store.db, chat.orchestratorRunId) : undefined;
        if (!threadRun) {
            await runtime.waitForWake(live, signal);
            continue;
        }

        if (
            threadRun.status === 'queued' ||
            threadRun.status === 'running' ||
            threadRun.status === 'blocked' ||
            threadRun.status === 'waiting_background' ||
            threadRun.status === 'waiting_user'
        ) {
            await runtime.waitForWake(live, signal);
            continue;
        }

        if (threadRun.status === 'succeeded') {
            const text = threadRun.result?.trim() || lastTurnText(runtime.deps.store.db, threadRun.id) || '';
            runtime.deps.store.tx(() => {
                const current = getStoredAutomationRun(runtime.deps.store.db, runId);
                const active = current?.runtimeState.activeSteps[stepId];
                if (!current || !active) return;
                active.phase = 'awaiting_notice';
                active.acceptedResult = text;
                updateAutomationRun(runtime.deps.store.db, current);
            });
            continue;
        }

        if (threadRun.status === 'failed') {
            const error = threadRun.error ?? 'The thread failed without saying why';
            if (stepRow.attempts < 1 + AUTOMATION_MAX_CRASH_RETRIES) {
                const retryNum = stepRow.attempts;
                runtime.markStepRetrying(live, stepId, error);
                await sleepAbortable(runtime.retryDelayMs, signal);
                runtime.checkSignal(live, signal);
                const prompt = crashRetryPrompt(stepId, error, retryNum, AUTOMATION_MAX_CRASH_RETRIES);
                sendRetryOrReminder(runtime, live, stepId, chatId, prompt, { incrementAttempt: true });
                continue;
            }
            // Retries exhausted: failure notice was NOT suppressed and is on its way to parent.
            runtime.deps.store.tx(() => {
                const current = getStoredAutomationRun(runtime.deps.store.db, runId);
                const row = current?.run.steps.find(candidate => candidate.stepId === stepId);
                const active = current?.runtimeState.activeSteps[stepId];
                if (!current || !row || !active) return;
                const at = runtime.now();
                row.state = 'failed';
                row.error = error;
                row.finishedAt = at;
                updateAutomationStep(runtime.deps.store.db, runId, row);
                active.phase = 'awaiting_notice';
                updateAutomationRun(runtime.deps.store.db, current);
                const event = appendAutomationRunEvent(
                    runtime.deps.store.db,
                    runId,
                    'step.updated',
                    current.run,
                    at,
                    row
                );
                runtime.publishEvent(current, event);
            });
            continue;
        }

        if (threadRun.status === 'interrupted') {
            const prompt = restartResumePrompt(stepId);
            sendRetryOrReminder(runtime, live, stepId, chatId, prompt, {});
            continue;
        }

        if (threadRun.status === 'cancelled') {
            if (threadRun.statusReason === STOPPED_TO_SEND_REASON) {
                await runtime.waitForWake(live, signal);
                continue;
            }
            const reason = threadRun.statusReason ?? 'The thread was stopped';
            runtime.failStepRow(live, stepId, reason);
            throw new Error(reason);
        }
    }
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
        if (step.folder === 'own copy') {
            const project = requireProject(runtime.deps.store, stored.run.projectId);
            const branchPrefix =
                cachedSpaceBranchPrefix(runtime.deps.config.dataDir, project.id) ??
                readBranchPrefix(runtime.deps.store.db);
            const branchName = `auto-${slugBranchPart(runId.slice(-6), 10)}-${slugBranchPart(step.agent, 20)}-${(runtime.now() % 10_000).toString(36)}`;
            const created = await createStandaloneWorktree(
                runtime.deps.store,
                runtime.deps.config,
                project,
                {
                    folderId: stored.run.folderId,
                    branchName: branchName.slice(0, 48).replace(/-+$/, ''),
                    branchPrefix,
                    sourcePath: lane.folderPath,
                    ...(runtime.deps.gitNetwork && { network: runtime.deps.gitNetwork }),
                },
                stored.actAs
            );
            const wsRecord = listWorkspacesOfProject(runtime.deps.store.db, project.id).find(ws =>
                samePlace(ws.path, created.path)
            );
            stepFolderPath = created.path;
            stepWorkspaceId = wsRecord?.id;
        }

        runtime.checkSignal(live, signal);

        const started = startAgentChatTurn(runtime, stored, step, {
            folderPath: stepFolderPath,
            workspaceId: stepWorkspaceId,
        });
        chatId = started.chatId;
        parentChatId = started.parentChatId;
        stepFolderPath = started.folderPath;
        stepWorkspaceId = started.workspaceId;
    } else if (existingActive) {
        resumeInterruptedChatIfNeeded(runtime, runId, step.agent, chatId, existingActive);
    } else {
        // Retry of a previously failed step that still has an existing unarchived chat: continue in that chat.
        const existingChat = getChat(runtime.deps.store.db, chatId);
        if (existingChat && existingChat.archivedAt === undefined) {
            const prompt = agentStepPrompt(stored.run, step, {
                isThread: existingChat.parentChatId !== undefined,
                isContinue: true,
            });
            runtime.deps.store.tx(() => {
                const current = getStoredAutomationRun(runtime.deps.store.db, runId)!;
                const row = current.run.steps.find(candidate => candidate.stepId === step.agent)!;
                const at = runtime.now();
                const resumed = deliverAutomationMessageInTx(
                    runtime.deps,
                    runtime.now,
                    current.run,
                    step.agent,
                    existingChat.id,
                    prompt
                );
                row.state = 'running';
                row.attempts = Math.max(1, row.attempts + 1);
                row.startedAt = row.startedAt ?? at;
                delete row.error;
                delete row.finishedAt;
                updateAutomationStep(runtime.deps.store.db, runId, row);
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
                updateAutomationRun(runtime.deps.store.db, current);
                const event = appendAutomationRunEvent(
                    runtime.deps.store.db,
                    runId,
                    'step.updated',
                    current.run,
                    at,
                    row
                );
                runtime.publishEvent(current, event);
            });
        } else {
            const restarted = startAgentChatTurn(runtime, stored, step, {
                folderPath: stepFolderPath,
                workspaceId: stepWorkspaceId,
            });
            chatId = restarted.chatId;
            parentChatId = restarted.parentChatId;
            stepFolderPath = restarted.folderPath;
            stepWorkspaceId = restarted.workspaceId;
        }
    }

    const resolvedChat = getChat(runtime.deps.store.db, chatId);
    const chatIsThread = isThread || resolvedChat?.parentChatId !== undefined;
    parentChatId = parentChatId ?? resolvedChat?.parentChatId;

    if (chatIsThread) {
        await waitForThreadStep(runtime, live, step.agent, chatId, parentChatId!, signal);
    } else {
        await waitForRootOrContinueStep(runtime, live, step.agent, chatId, signal);
    }

    return {
        folderPath: step.folder === 'own copy' ? stepFolderPath : lane.folderPath,
        workspaceId: step.folder === 'own copy' ? stepWorkspaceId : lane.workspaceId,
        recentAgents: [...lane.recentAgents, step.agent],
    };
}
