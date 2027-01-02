import { z } from 'zod';

import { AUTOMATION_START_WINDOW_MS, MAX_AUTOMATION_COPY_TEXT } from './automationStore';
import {
    AUTOMATION_RUN_ID_PATTERN,
    AUTOMATION_RUN_STATES,
    AUTOMATION_STEP_ID_PATTERN,
    AUTOMATION_STEP_STATES,
    MAX_AUTOMATION_STEPS,
} from './automations';

/**
 * What Cloud and a device say to each other about a run. Cloud always asks and the device answers, over the connection of `automationDevices.ts`, so a report can
 * only come from the device Cloud asked. Nothing is kept for a device that is away: a start reaches it live or not at all.
 */

export const AUTOMATION_RUN_START_OPERATION = 'automation-run-start';
export const AUTOMATION_RUN_RETRY_OPERATION = 'automation-run-retry';
export const AUTOMATION_RUNS_PROGRESS_OPERATION = 'automation-runs-progress';
/** The only one that works after the access of the Organization to the device is gone. */
export const AUTOMATION_RUNS_STOP_OPERATION = 'automation-runs-stop';

/** How long a device holds a question about progress when it has nothing new. */
export const MAX_AUTOMATION_PROGRESS_WAIT_MS = 25_000;
/** A device answers with fewer reports rather than with more than this, and Cloud asks again at once. */
export const MAX_AUTOMATION_PROGRESS_BYTES = 2 * 1024 * 1024;
export const MAX_AUTOMATION_RUNS_ASKED = 600;

const runId$ = z.string().regex(AUTOMATION_RUN_ID_PATTERN);
const stepId$ = z.string().regex(AUTOMATION_STEP_ID_PATTERN);
const id$ = z.string().min(1).max(200);
const time$ = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const count$ = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** A longer text is cut and never a reason to refuse the report it came in. */
const text$ = z.string().transform(text => text.slice(0, MAX_AUTOMATION_COPY_TEXT));
const name$ = z.string().transform(name => name.slice(0, 200));

export const automationRunStartSchema = z.strictObject({
    /** Cloud's ID of the run. The same one starts nothing twice. */
    runId: runId$,
    /** The device's own project for the Space, and its own folder there. */
    projectId: id$,
    folderId: id$.optional(),
    document: z.unknown(),
    roleIds: z.record(stepId$, id$),
    /** What is "the same" for `chat: same` and `overlap: cancel`. */
    subject: id$,
    trigger: z.strictObject({
        type: z.enum(['manual', 'schedule']),
        firedAt: time$,
        actor: name$.optional(),
    }),
    /** The start is good for this long after it arrived. Later it never runs, whatever it waited for. */
    validMs: z.number().int().min(1).max(AUTOMATION_START_WINDOW_MS),
});
export type AutomationRunStart = z.infer<typeof automationRunStartSchema>;

export const automationRunRetrySchema = z.strictObject({ runId: runId$ });
export type AutomationRunRetry = z.infer<typeof automationRunRetrySchema>;

const usage$ = z.strictObject({
    inputTokens: count$,
    cacheReadTokens: count$,
    outputTokens: count$,
    costUsd: z.number().min(0).max(1e9),
    incomplete: z.literal(true).optional(),
});

const step$ = z.strictObject({
    stepId: stepId$,
    kind: z.enum(['agent', 'script']),
    name: name$.optional(),
    state: z.enum(AUTOMATION_STEP_STATES),
    chatId: id$.optional(),
    exitCode: z.number().int().optional(),
    result: text$.optional(),
    error: text$.optional(),
    attempts: count$,
    usage: usage$.optional(),
    startedAt: time$.optional(),
    finishedAt: time$.optional(),
});

/** The whole short copy of a run as of `seq`, so one that was lost or came twice needs no repair. Strict, so a path nobody decided to send is refused. */
export const automationRunReportSchema = z.strictObject({
    runId: runId$,
    /** The number of the engine, which only grows. */
    seq: count$,
    state: z.enum(AUTOMATION_RUN_STATES),
    projectId: id$,
    steps: z.array(step$).max(MAX_AUTOMATION_STEPS),
    wait: z
        .strictObject({
            since: time$,
            text: text$.optional(),
            stepId: stepId$.optional(),
            chatId: id$.optional(),
            question: z
                .strictObject({
                    questionId: id$,
                    title: text$,
                    questions: z.array(z.strictObject({ prompt: text$, options: z.array(name$).max(20) })).max(20),
                })
                .optional(),
        })
        .optional(),
    result: text$.optional(),
    error: text$.optional(),
    pullRequests: z
        .array(
            z.strictObject({
                url: z.url({ protocol: /^https?$/ }).max(2048),
                number: count$,
                repo: name$.optional(),
                provider: z.enum(['github', 'gitlab']).optional(),
                chatId: id$.optional(),
            })
        )
        .max(50),
    usage: usage$.optional(),
    workMs: count$,
    startedAt: time$.optional(),
    finishedAt: time$.optional(),
});
export type AutomationRunReport = z.infer<typeof automationRunReportSchema>;

/** Why a device did not take a start or a retry. `later`: it may take it at another time. The device's own words stay on the device. */
export const automationRunTakenSchema = z.union([
    z.strictObject({ taken: z.literal(true), report: automationRunReportSchema }),
    z.strictObject({
        taken: z.literal(false),
        later: z.boolean(),
        reason: z.enum(['stopped', 'expired', 'invalid', 'busy', 'not_found', 'failed']),
    }),
]);
export type AutomationRunTaken = z.infer<typeof automationRunTakenSchema>;

export const automationRunsProgressSchema = z.strictObject({
    /** `after`: the last number Cloud has of each. */
    runs: z
        .array(z.strictObject({ runId: runId$, after: count$ }))
        .min(1)
        .max(MAX_AUTOMATION_RUNS_ASKED),
    waitMs: z.number().int().min(0).max(MAX_AUTOMATION_PROGRESS_WAIT_MS),
});
export type AutomationRunsProgress = z.infer<typeof automationRunsProgressSchema>;

export const automationRunsReportedSchema = z.strictObject({
    /** Only the runs with something newer. */
    reports: z.array(automationRunReportSchema).max(MAX_AUTOMATION_RUNS_ASKED),
    /** The device does not know these, or no longer. */
    unknown: z.array(runId$).max(MAX_AUTOMATION_RUNS_ASKED),
});
export type AutomationRunsReported = z.infer<typeof automationRunsReportedSchema>;

export const automationRunsStopSchema = z.strictObject({
    runs: z
        .array(z.strictObject({ runId: runId$, reason: z.string().min(1).max(500) }))
        .min(1)
        .max(MAX_AUTOMATION_RUNS_ASKED),
});
export type AutomationRunsStop = z.infer<typeof automationRunsStopSchema>;

/** The stop is written down on the device, also for a run it does not know: a start with that ID is refused from then on. */
export const automationRunsStoppedSchema = z.strictObject({ stopped: z.array(runId$).max(MAX_AUTOMATION_RUNS_ASKED) });
export type AutomationRunsStopped = z.infer<typeof automationRunsStoppedSchema>;
