import {
    isTerminalAutomationRunState,
    MAX_AUTOMATION_ANSWERS_SHOWN,
    MAX_AUTOMATION_CHATS,
    MAX_AUTOMATION_COPY_TEXT,
    MAX_AUTOMATION_QUESTIONS,
} from '@clowdy/protocol';

import { listAutomationAnswers } from '../db/automationAnswers';
import { automationRunWaitingSince } from '../db/automationRuns';
import { listChatPullRequestLinks } from '../db/chatPullRequests';
import { getChat, listChatDescendants } from '../db/chats';
import { listOpenQuestions } from '../db/items';
import { getRun } from '../db/runs';
import { runReason, stepReason } from './reasons';

import type { Database } from 'bun:sqlite';
import type {
    AutomationPullRequest,
    AutomationRunReport,
    AutomationStepRun,
    AutomationUsage,
    QuestionEntry,
} from '@clowdy/protocol';
import type { StoredAutomationRun } from '../db/automationRuns';

const MAX_PULL_REQUESTS = 50;

const short = (text: string) => text.slice(0, MAX_AUTOMATION_COPY_TEXT);

/** The short copy of a run that Cloud keeps, as of its last number. It names no folder, worktree or log file of the device. */
export function automationRunReport(db: Database, stored: StoredAutomationRun, now: number): AutomationRunReport {
    const { run } = stored;
    const steps = run.steps.map(step => stepCopy(db, stored, step));
    const usage = totalUsage(run.steps, steps);
    const pullRequests = pullRequestsOf(db, run.steps);
    const chatIds = [...chatIdsOfSteps(db, run.steps)].slice(-MAX_AUTOMATION_CHATS);
    const answered = listAutomationAnswers(db, run.id, MAX_AUTOMATION_ANSWERS_SHOWN);
    // Other lanes may work while one waits for a person.
    const isWaiting =
        run.state === 'waiting_user' ||
        (run.waitingStepId !== undefined && run.state !== 'stopping' && !isTerminalAutomationRunState(run.state));
    return {
        runId: run.id,
        seq: run.seq,
        state: run.state,
        projectId: run.projectId,
        steps,
        ...(chatIds.length > 0 && { chatIds }),
        ...(isWaiting && { wait: waitOf(db, stored, now) }),
        ...(answered.length > 0 && { answered: answered }),
        ...(run.result !== undefined && { result: short(run.result) }),
        ...(run.error !== undefined && { error: short(runReason(stored, run.error)) }),
        ...(run.git && { git: run.git }),
        pullRequests,
        ...(usage && { usage }),
        workMs: Math.round(run.workMs),
        ...(run.startedAt !== undefined && { startedAt: run.startedAt }),
        ...(run.finishedAt !== undefined && { finishedAt: run.finishedAt }),
    };
}

function stepCopy(
    db: Database,
    stored: StoredAutomationRun,
    step: AutomationStepRun
): AutomationRunReport['steps'][number] {
    const usage = step.usage && {
        ...step.usage,
        ...((step.usage.incomplete || isUncounted(db, step)) && { incomplete: true as const }),
    };
    return {
        stepId: step.stepId,
        kind: step.kind,
        ...(step.name !== undefined && { name: step.name.slice(0, 200) }),
        state: step.state,
        ...(step.chatId !== undefined && step.kind === 'agent' && { chatId: step.chatId }),
        ...(step.exitCode !== undefined && { exitCode: step.exitCode }),
        ...(step.targetAgentId !== undefined && { handedTo: step.targetAgentId }),
        ...(step.result !== undefined && { result: short(step.result) }),
        ...(step.error !== undefined && { error: short(stepReason({ ...step, error: step.error }, stored)) }),
        attempts: step.attempts,
        ...(usage && { usage }),
        ...(step.startedAt !== undefined && { startedAt: step.startedAt }),
        ...(step.finishedAt !== undefined && { finishedAt: step.finishedAt }),
    };
}

/** Whether something in the chats of a step worked and was not counted: an attempt that broke off, or an agent that tells nothing. */
function isUncounted(db: Database, step: AutomationStepRun): boolean {
    if (step.kind !== 'agent' || !step.chatId) return false;
    if (step.attempts > 1) return true;
    const own = getChat(db, step.chatId);
    return [...(own ? [own] : []), ...listChatDescendants(db, step.chatId).map(({ chat }) => chat)].some(chat => {
        const run = chat.orchestratorRunId ? getRun(db, chat.orchestratorRunId) : undefined;
        return run !== undefined && run.status !== 'queued' && run.status !== 'running' && run.usage === undefined;
    });
}

function totalUsage(
    steps: readonly AutomationStepRun[],
    copies: AutomationRunReport['steps']
): AutomationUsage | undefined {
    const counted = copies.flatMap(({ usage }) => (usage ? [usage] : []));
    if (counted.length === 0) return undefined;
    const sum = (field: 'inputTokens' | 'cacheReadTokens' | 'outputTokens' | 'costUsd') =>
        counted.reduce((total, usage) => total + usage[field], 0);
    const isIncomplete =
        counted.some(({ incomplete }) => incomplete) ||
        steps.some(
            ({ kind, finishedAt, state, usage }) => kind === 'agent' && finishedAt && state !== 'skipped' && !usage
        );
    return {
        inputTokens: sum('inputTokens'),
        cacheReadTokens: sum('cacheReadTokens'),
        outputTokens: sum('outputTokens'),
        costUsd: sum('costUsd'),
        ...(isIncomplete && { incomplete: true }),
    };
}

/** The chats of the run with the threads below them. */
export function chatIdsOfSteps(db: Database, steps: readonly AutomationStepRun[]): Set<string> {
    const ids = new Set<string>();
    for (const { chatId } of steps) {
        if (!chatId || ids.has(chatId)) continue;
        ids.add(chatId);
        for (const { chat } of listChatDescendants(db, chatId)) ids.add(chat.id);
    }
    return ids;
}

function pullRequestsOf(db: Database, steps: readonly AutomationStepRun[]): AutomationPullRequest[] {
    const byUrl = new Map<string, AutomationPullRequest>();
    for (const chatId of chatIdsOfSteps(db, steps))
        for (const { url, number, repo, provider } of listChatPullRequestLinks(db, chatId)) {
            if (byUrl.has(url) || url.length > 2048 || !/^https?:\/\//.test(url)) continue;
            byUrl.set(url, { url, number, ...(repo && { repo }), ...(provider && { provider }), chatId });
        }
    return [...byUrl.values()].slice(0, MAX_PULL_REQUESTS);
}

function waitOf(
    db: Database,
    { run, runtimeState }: StoredAutomationRun,
    now: number
): NonNullable<AutomationRunReport['wait']> {
    const question = run.waitingChatId ? questionOf(db, run.waitingChatId) : undefined;
    return {
        since:
            (run.waitingStepId && runtimeState.activeSteps[run.waitingStepId]?.waitingSince) ||
            (automationRunWaitingSince(db, run.id) ?? now),
        ...(run.waitingReason && { text: short(run.waitingReason) }),
        ...(run.waitingStepId && { stepId: run.waitingStepId }),
        ...(run.waitingChatId && { chatId: run.waitingChatId }),
        ...(question && { question }),
    };
}

/** The open card of a chat, with the run of the agent that asked. One that is not ready to be answered yet is none. */
export function openQuestionOf(db: Database, chatId: string) {
    const runId = getChat(db, chatId)?.orchestratorRunId;
    const body = runId ? listOpenQuestions(db, runId).at(-1)?.body : undefined;
    return runId && body?.kind === 'question' && body.state === undefined ? { runId, body } : undefined;
}

/** The words for one question of a card. An agent names its questions as it likes, so Cloud knows them by their place. */
export const questionKey = (index: number) => `q${index + 1}`;

/** The card a chat waits with, in words. One that is too long to be answered in Cloud is left to the chat. */
function questionOf(db: Database, chatId: string): NonNullable<AutomationRunReport['wait']>['question'] {
    const body = openQuestionOf(db, chatId)?.body;
    if (!body) return undefined;
    const asked: Pick<QuestionEntry, 'prompt' | 'description' | 'options' | 'multiSelect'>[] = body.questions?.length
        ? body.questions
        : [{ prompt: body.title, description: body.description, options: body.options }];
    if (asked.length > MAX_AUTOMATION_QUESTIONS) return undefined;
    return {
        questionId: body.questionId,
        title: short(body.title),
        questions: asked.map(({ prompt, description, options, multiSelect }, index) => ({
            id: questionKey(index),
            prompt: short(prompt),
            ...(description && { description: short(description) }),
            options: options.slice(0, 20).map(({ label }) => label.slice(0, 200)),
            ...(multiSelect && { multiSelect: true as const }),
        })),
    };
}
