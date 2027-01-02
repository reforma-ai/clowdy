import {
    AUTOMATION_RUN_ANSWER_OPERATION,
    AUTOMATION_RUN_MESSAGE_OPERATION,
    AUTOMATION_RUN_RETRY_OPERATION,
    AUTOMATION_RUN_START_OPERATION,
    AUTOMATION_RUNS_PROGRESS_OPERATION,
    AUTOMATION_RUNS_STOP_OPERATION,
    type AutomationRunAnswer,
    type AutomationRunAnswered,
    type AutomationRunMessage,
    type AutomationRunMessaged,
    type AutomationRunReport,
    type AutomationRunRetry,
    type AutomationRunStart,
    type AutomationRunsProgress,
    type AutomationRunsReported,
    type AutomationRunsStop,
    type AutomationRunsStopped,
    type AutomationRunTaken,
    type AutomationTriggerData,
    automationRunAnswerSchema,
    automationRunMessageSchema,
    automationRunRetrySchema,
    automationRunStartSchema,
    automationRunsProgressSchema,
    automationRunsStopSchema,
    isTerminalAutomationRunState,
    MAX_AUTOMATION_PROGRESS_BYTES,
    validateAutomationDocument,
} from '@clowdy/protocol';

import { type ActorContext, actingFor, actorChatOwner, canAccessProject } from '../../actor';
import { takeMessage } from '../../automations/messages';
import { chatIdsOfSteps, questionKey } from '../../automations/report';
import { automationAnswer } from '../../db/automationAnswers';
import {
    type CloudAutomationRun,
    cloudAutomationRun,
    insertCloudAutomationRun,
    markCloudAutomationRunStopped,
} from '../../db/automationCloudRuns';
import { getChat } from '../../db/chats';
import { findQuestion } from '../../db/items';
import { CommandError, errorMessage } from '../../errors';
import { refreshSpaceSettings } from './settings';

import type { Services } from '../../commands';
import type { WorkerMembership } from './store';

/** Answers `undefined` for an operation that is not about runs, and `null` for a body it does not know. */
export type AutomationRunsHandler = (
    operation: string,
    body: unknown,
    membership: WorkerMembership,
    actor: ActorContext,
    signal: AbortSignal
) => Promise<object | null | undefined>;

const refused = (
    reason: Extract<AutomationRunTaken, { taken: false }>['reason'],
    later = false
): AutomationRunTaken => ({
    taken: false,
    later,
    reason,
});

/**
 * The device's side of a run that Cloud starts. Every start is written down with the backend and the Space it came from, and everything asked later is answered only for
 * those, so Cloud never sees or stops a run of the device's own. Nothing waits here for Cloud: a start is done now or not at all.
 */
export function automationRuns(services: Services): AutomationRunsHandler {
    const { store, config, automations, runs: agents } = services;
    /** The run when this backend started it for the Space of the connection. */
    const own = (runId: string, membership: WorkerMembership, actor: ActorContext): CloudAutomationRun | undefined => {
        const known = cloudAutomationRun(store.db, runId);
        return known?.backendId === membership.backendId && known.spaceId === actor.automation?.spaceId
            ? known
            : undefined;
    };

    const start = async (
        input: AutomationRunStart,
        membership: WorkerMembership,
        actor: ActorContext,
        signal: AbortSignal
    ): Promise<AutomationRunTaken> => {
        const until = performance.now() + input.validMs;
        const spaceId = actor.automation?.spaceId;
        const { runId, projectId } = input;
        // Cloud checked the roles against the list of today, which this device may not have yet. First, since a stop can come meanwhile.
        if (Object.keys(input.roleIds ?? {}).length) await refreshSpaceSettings(config.dataDir, projectId);
        const known = cloudAutomationRun(store.db, runId);
        if (!spaceId || (known && !own(runId, membership, actor) && known.stoppedAt === undefined))
            return refused('invalid');
        if (known?.stoppedAt !== undefined) return refused('stopped');
        const existing = automations.report(runId);
        if (existing) return known ? { taken: true, report: existing } : refused('invalid');
        if (!canAccessProject(actor, projectId)) return refused('not_found', true);
        // Checked again: a device and Cloud of different versions may not read a document the same way.
        const checked = validateAutomationDocument(input.document);
        if (!checked.ok || !checked.document) return refused('invalid');
        // Nobody waits for the answer any more, or the hour is over. From here to the run itself nothing is waited for.
        if (signal.aborted || performance.now() >= until) return refused('expired');
        try {
            if (!known)
                insertCloudAutomationRun(store.db, { runId, backendId: membership.backendId, spaceId }, Date.now());
            const actAs = actorChatOwner(actor);
            await automations.start({
                runId,
                projectId,
                ...(input.folderId && { folderId: input.folderId }),
                document: checked.document,
                trigger: triggerDataOf(input.trigger),
                subject: input.subject,
                roleIds: input.roleIds,
                ...(actAs && { actAs }),
                ...(input.git && { git: input.git }),
                ...(input.checkout && { checkout: input.checkout }),
            });
        } catch (error) {
            console.warn(`[clowdy] automation run ${runId} was not started: ${errorMessage(error)}`);
            return refusalOf(error);
        }
        const report = automations.report(runId);
        return report ? { taken: true, report } : refused('failed', true);
    };

    const retry = async (
        { runId }: AutomationRunRetry,
        membership: WorkerMembership,
        actor: ActorContext
    ): Promise<AutomationRunTaken> => {
        const projectId = automations.getRun(runId)?.projectId;
        if (projectId) await refreshSpaceSettings(config.dataDir, projectId);
        const known = own(runId, membership, actor);
        if (!known || !automations.report(runId)) return refused('not_found');
        if (known.stoppedAt !== undefined) return refused('stopped');
        try {
            await automations.retry(runId);
        } catch (error) {
            return refusalOf(error);
        }
        return { taken: true, report: automations.report(runId)! };
    };

    /**
     * Takes an answer once. Who answered is written down with the answer itself, so one that Cloud sends again after a lost reply or a restart is known, and of two
     * answers from two places one counts. A question that cannot be answered this moment, as while the daemon starts, is to be asked about again.
     */
    const answer = (
        { answerId, runId, questionId, answers, note, by }: AutomationRunAnswer,
        membership: WorkerMembership,
        actor: ActorContext
    ): AutomationRunAnswered => {
        const run = own(runId, membership, actor) && automations.getRun(runId);
        const not = (
            reason: Extract<AutomationRunAnswered, { taken: false }>['reason'],
            later = false
        ): AutomationRunAnswered => {
            const report = run && automations.report(runId);
            return { taken: false, later, reason, ...(report && { report }) };
        };
        if (!run) return not('not_found');
        const known = automationAnswer(store.db, runId, questionId);
        if (known)
            return known.answerId === answerId ? { taken: true, report: automations.report(runId)! } : not('answered');
        if (run.cancelRequestedAt !== undefined || run.state === 'stopping' || isTerminalAutomationRunState(run.state))
            return not('closed');
        for (const chatId of chatIdsOfSteps(store.db, run.steps)) {
            const agentRunId = getChat(store.db, chatId)?.orchestratorRunId;
            const body = agentRunId ? findQuestion(store.db, agentRunId, questionId)?.body : undefined;
            if (!agentRunId || body?.kind !== 'question') continue;
            if (body.answer !== undefined) return not('answered');
            if (body.state === 'preparing') return not('busy', true);
            if (body.state !== undefined) return not('closed');
            const asked = body.questions?.length ? body.questions : undefined;
            const words = (asked ?? [body]).map((_, index) => answers[questionKey(index)]?.trim());
            if (words.some(each => !each)) return not('invalid');
            try {
                store.tx(() => {
                    agents.answerQuestion(
                        agentRunId,
                        questionId,
                        {
                            ...(asked
                                ? {
                                      answers: Object.fromEntries(
                                          asked.map(({ id }, index) => [id, { answer: words[index]! }])
                                      ),
                                  }
                                : { answer: words[0]! }),
                            ...(note?.trim() && { note: { text: note } }),
                        },
                        // In a Personal organization the chat is the person's own, and needs no name.
                        actorChatOwner(actor) && by
                    );
                    automations.personAnswered(chatId, { questionId, answerId, by });
                });
            } catch (error) {
                console.warn(`[clowdy] an answer to automation run ${runId} was not taken: ${errorMessage(error)}`);
                return error instanceof CommandError && error.code === 'invalid' ? not('invalid') : not('busy', true);
            }
            return { taken: true, report: automations.report(runId)! };
        }
        return not('closed');
    };

    const message = (
        input: AutomationRunMessage,
        membership: WorkerMembership,
        actor: ActorContext
    ): AutomationRunMessaged => {
        if (!own(input.runId, membership, actor)) return { taken: false, reason: 'gone' };
        try {
            return takeMessage(services, input);
        } catch (error) {
            console.warn(`[clowdy] automation run ${input.runId} did not take a message: ${errorMessage(error)}`);
            return { taken: false, reason: 'later' };
        }
    };

    const progress = async (
        { runs, waitMs }: AutomationRunsProgress,
        membership: WorkerMembership,
        actor: ActorContext,
        signal: AbortSignal
    ): Promise<AutomationRunsReported> => {
        const asked = new Map(runs.map(({ runId, after }) => [runId, after]));
        const collect = (): AutomationRunsReported => {
            const reports: AutomationRunReport[] = [];
            const unknown: string[] = [];
            let bytes = 0;
            for (const [runId, after] of asked) {
                const run = own(runId, membership, actor) && automations.getRun(runId);
                if (!run) unknown.push(runId);
                else if (run.seq > after && bytes < MAX_AUTOMATION_PROGRESS_BYTES) {
                    const report = automations.report(runId)!;
                    bytes += Buffer.byteLength(JSON.stringify(report));
                    reports.push(report);
                }
            }
            return { reports, unknown };
        };
        let wake = () => {};
        // Before the first look, so nothing that happens in between is missed.
        const unsubscribe = automations.subscribe(({ runId }) => {
            if (asked.has(runId)) wake();
        });
        try {
            const first = collect();
            if (first.reports.length > 0 || first.unknown.length > 0 || waitMs === 0 || signal.aborted) return first;
            await new Promise<void>(resolve => {
                const timer = setTimeout(resolve, waitMs);
                wake = () => {
                    clearTimeout(timer);
                    resolve();
                };
                signal.addEventListener('abort', () => wake(), { once: true });
            });
            return collect();
        } finally {
            unsubscribe();
        }
    };

    const stop = ({ runs }: AutomationRunsStop, membership: WorkerMembership): AutomationRunsStopped => {
        const stopped: string[] = [];
        for (const { runId, reason } of runs) {
            const known = cloudAutomationRun(store.db, runId);
            // A run of another backend, or of the device itself, is none of this one's. It is told the same, so it does not learn that there is one.
            if (known ? known.backendId !== membership.backendId : automations.getRun(runId)) {
                stopped.push(runId);
                continue;
            }
            if (!automations.getRun(runId)) {
                markCloudAutomationRunStopped(store.db, { runId, backendId: membership.backendId }, Date.now());
                stopped.push(runId);
                continue;
            }
            // The engine writes the intention down before it waits for anything, and goes on with it after a restart. While it shuts down it takes none.
            void automations.cancel(runId, reason).catch(error => {
                console.warn(`[clowdy] automation run ${runId} was not stopped: ${errorMessage(error)}`);
            });
            const run = automations.getRun(runId);
            if (!run || run.cancelRequestedAt !== undefined || isTerminalAutomationRunState(run.state))
                stopped.push(runId);
        }
        return { stopped };
    };

    const handle: AutomationRunsHandler = async (operation, body, membership, actor, signal) => {
        switch (operation) {
            case AUTOMATION_RUN_START_OPERATION: {
                const input = automationRunStartSchema.safeParse(body);
                return input.success ? start(input.data, membership, actor, signal) : null;
            }
            case AUTOMATION_RUN_RETRY_OPERATION: {
                const input = automationRunRetrySchema.safeParse(body);
                return input.success ? retry(input.data, membership, actor) : null;
            }
            case AUTOMATION_RUN_ANSWER_OPERATION: {
                const input = automationRunAnswerSchema.safeParse(body);
                return input.success ? answer(input.data, membership, actor) : null;
            }
            case AUTOMATION_RUN_MESSAGE_OPERATION: {
                const input = automationRunMessageSchema.safeParse(body);
                return input.success ? message(input.data, membership, actor) : null;
            }
            case AUTOMATION_RUNS_PROGRESS_OPERATION: {
                const input = automationRunsProgressSchema.safeParse(body);
                return input.success ? progress(input.data, membership, actor, signal) : null;
            }
            case AUTOMATION_RUNS_STOP_OPERATION: {
                const input = automationRunsStopSchema.safeParse(body);
                return input.success ? stop(input.data, membership) : null;
            }
            default:
                return undefined;
        }
    };
    // The work of a run is the account's, or the owner's in a Personal organization, as that of any other request.
    return (operation, body, membership, actor, signal) =>
        actingFor(actor.owner, () => handle(operation, body, membership, actor, signal), actorChatOwner(actor));
}

/** The words of people about the task or the event are data for the agent, and never a part of what it is told to do. */
const triggerDataOf = ({ task, when, event, ...trigger }: AutomationRunStart['trigger']): AutomationTriggerData => ({
    ...trigger,
    ...((task || when || event) && {
        data: { ...(task && { task }), ...(when && { conditions: when }), ...(event && { event }) },
    }),
});

/** The device's own words may name its folders, so only the kind of a refusal goes to Cloud. */
function refusalOf(error: unknown): AutomationRunTaken {
    if (!(error instanceof CommandError)) return refused('failed', true);
    if (error.code === 'invalid') return refused('invalid');
    if (error.code === 'not_found') return refused('not_found');
    return refused('busy', true);
}
