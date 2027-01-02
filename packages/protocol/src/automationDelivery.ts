import { z } from 'zod';

import {
    AUTOMATION_START_WINDOW_MS,
    MAX_AUTOMATION_ANSWER_TEXT,
    MAX_AUTOMATION_ANSWERS_SHOWN,
    MAX_AUTOMATION_COPY_TEXT,
    MAX_AUTOMATION_QUESTIONS,
} from './automationStore';
import {
    AUTOMATION_RUN_ID_PATTERN,
    AUTOMATION_RUN_STATES,
    AUTOMATION_STEP_ID_PATTERN,
    AUTOMATION_STEP_STATES,
    MAX_AUTOMATION_STEPS,
} from './automations';

import type { MessageAuthor } from './domain';

/**
 * What Cloud and a device say to each other about a run. Cloud always asks and the device answers, over the connection of `automationDevices.ts`, so a report can
 * only come from the device Cloud asked. Nothing is kept for a device that is away: a start reaches it live or not at all.
 */

export const AUTOMATION_RUN_START_OPERATION = 'automation-run-start';
export const AUTOMATION_RUN_RETRY_OPERATION = 'automation-run-retry';
export const AUTOMATION_RUN_ANSWER_OPERATION = 'automation-run-answer';
export const AUTOMATION_RUN_MESSAGE_OPERATION = 'automation-run-message';
export const AUTOMATION_RUNS_PROGRESS_OPERATION = 'automation-runs-progress';
/** The only one that works after the access of the Organization to the device is gone. */
export const AUTOMATION_RUNS_STOP_OPERATION = 'automation-runs-stop';

/** How long a device holds a question about progress when it has nothing new. */
export const MAX_AUTOMATION_PROGRESS_WAIT_MS = 25_000;
/** A device answers with fewer reports rather than with more than this, and Cloud asks again at once. */
export const MAX_AUTOMATION_PROGRESS_BYTES = 2 * 1024 * 1024;
/** Cloud reads no more of an answer than this. One report with every text at its longest and each character escaped is smaller than `taken`. */
export const MAX_AUTOMATION_ANSWER_BYTES = {
    taken: 3 * 1024 * 1024,
    progress: MAX_AUTOMATION_PROGRESS_BYTES + 3 * 1024 * 1024,
    stopped: 128 * 1024,
    messaged: 16 * 1024,
    readiness: 256 * 1024,
    command: 1024 * 1024,
} as const;
export const MAX_AUTOMATION_RUNS_ASKED = 600;
/** An answer with every text at its longest and each character escaped. */
export const MAX_AUTOMATION_ANSWER_BODY_BYTES = 3 * 1024 * 1024;

/** The chats of a run a report names. */
export const MAX_AUTOMATION_CHATS = 500;

const runId$ = z.string().regex(AUTOMATION_RUN_ID_PATTERN);
const stepId$ = z.string().regex(AUTOMATION_STEP_ID_PATTERN);
const id$ = z.string().min(1).max(200);
const time$ = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const count$ = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** A longer text is cut and never a reason to refuse the report it came in. */
const text$ = z.string().transform(text => text.slice(0, MAX_AUTOMATION_COPY_TEXT));
const name$ = z.string().transform(name => name.slice(0, 200));

/** The person behind a request of a `member` or an answer, as Cloud knows them. A name is shown and told to an agent, so it has no control character. */
export const messageAuthorSchema = z.object({
    userId: z.string().min(1).max(200),
    name: z
        .string()
        .transform(name =>
            name
                .replace(/\p{Cc}+/gu, ' ')
                .trim()
                .slice(0, 200)
        )
        .pipe(z.string().min(1)),
}) satisfies z.ZodType<MessageAuthor>;

/** `organization`: the GitHub connection of the Organization. `device`: the Git of the device, with its own sign-in. */
export const AUTOMATION_GIT_ACCESS = ['organization', 'device'] as const;
export type AutomationGitAccess = (typeof AUTOMATION_GIT_ACCESS)[number];
/** A name of a branch that Git can have, and never one that a command could take for an option. */
const branch$ = z
    .string()
    .max(255)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Git has none of these in a name
    .regex(/^(?![-/.])(?!.*(?:\.\.|@\{|\/\/|\/\.|[/.]$))[^\x00-\x20\x7f~^:?*[\\]+$/);

/** The code a run is about, such as the newest commit of a pull request. */
export const automationCheckoutSchema = z.strictObject({
    /** Where `origin` has it. */
    ref: z.string().regex(/^refs\/[a-z0-9][a-z0-9/-]{0,200}$/),
    commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
    base: branch$,
    /** The branch on `origin` that a push of the run goes to. */
    branch: branch$.optional(),
    /** It comes from a fork, so it is read and never checked out. */
    isForeign: z.literal(true).optional(),
});
export type AutomationCheckout = z.infer<typeof automationCheckoutSchema>;

/** Where the repository of a device keeps that code. */
export const localAutomationRef = (ref: string) => ref.replace(/^refs\//, 'refs/clowdy/');

const git$ = z.enum(AUTOMATION_GIT_ACCESS);

export const automationRunStartSchema = z.strictObject({
    /** Cloud's ID of the run. The same one starts nothing twice. */
    runId: runId$,
    /** The device's own project for the Space, and its own folder there. */
    projectId: id$,
    folderId: id$.optional(),
    document: z.unknown(),
    /** Whose access the Git of the folder uses. Absent for a folder without a repository. */
    git: git$.optional(),
    /** Absent when the run is about no code, and then it starts from the default branch. */
    checkout: automationCheckoutSchema.optional(),
    roleIds: z.record(stepId$, id$),
    /** What is "the same" for `chat: same` and `overlap: cancel`. */
    subject: id$,
    trigger: z.strictObject({
        type: z.enum(['manual', 'schedule', 'task', 'event']),
        firedAt: time$,
        actor: name$.optional(),
        /** The task the run is about, and the conditions that fired. People of the Space wrote these words, so an agent gets them as data. */
        task: z.strictObject({ key: name$, title: text$ }).optional(),
        when: z
            .strictObject({
                status: z.array(name$).optional(),
                labels: z.array(name$).optional(),
                priority: z.array(name$).optional(),
                assignees: z.array(name$).optional(),
            })
            .optional(),
        /** The event the run is about. Strangers can have written every word of it. */
        event: z
            .strictObject({
                service: name$,
                on: name$,
                by: name$.optional(),
                outsider: z.literal(true).optional(),
                title: text$,
                url: z.string().max(2048).optional(),
                text: text$.optional(),
            })
            .optional(),
    }),
    /** The start is good for this long after it arrived. Later it never runs, whatever it waited for. */
    validMs: z.number().int().min(1).max(AUTOMATION_START_WINDOW_MS),
});
export type AutomationRunStart = z.infer<typeof automationRunStartSchema>;

export const automationRunRetrySchema = z.strictObject({ runId: runId$ });
export type AutomationRunRetry = z.infer<typeof automationRunRetrySchema>;

/** What a person answered to a question card. It is sent until the device has said what became of it, and the same `answerId` is taken once. */
export const automationRunAnswerSchema = z.strictObject({
    answerId: id$,
    runId: runId$,
    questionId: id$,
    answers: z
        .record(id$, z.string().min(1).max(MAX_AUTOMATION_ANSWER_TEXT))
        .refine(answers => Object.keys(answers).length <= MAX_AUTOMATION_QUESTIONS),
    note: z.string().max(MAX_AUTOMATION_ANSWER_TEXT).optional(),
    by: messageAuthorSchema,
});
export type AutomationRunAnswer = z.infer<typeof automationRunAnswerSchema>;

/**
 * Something that a service tells a run after its start: words that somebody wrote about its subject, or that the checks of its pull request failed. It waits in Cloud until the
 * device has said what became of it, and the same `messageId` is taken once.
 */
export const automationRunMessageSchema = z.strictObject({
    messageId: id$,
    runId: runId$,
    kind: z.enum(['tag', 'checks']),
    /** Only a run that still works takes it. Otherwise also the chat of one that has ended goes on with it. */
    isForOpenRun: z.literal(true).optional(),
    by: name$.optional(),
    /** Who wrote it is not known to be on the team. */
    outsider: z.literal(true).optional(),
    title: text$,
    url: z.string().max(2048),
    text: text$.optional(),
    /** The commit whose checks failed. */
    commit: z.string().max(100).optional(),
});
export type AutomationRunMessage = z.infer<typeof automationRunMessageSchema>;

const usage$ = z.object({
    inputTokens: count$,
    cacheReadTokens: count$,
    outputTokens: count$,
    costUsd: z.number().min(0).max(1e9),
    incomplete: z.literal(true).optional(),
});

const step$ = z.object({
    stepId: stepId$,
    kind: z.enum(['agent', 'script']),
    name: name$.optional(),
    state: z.enum(AUTOMATION_STEP_STATES),
    chatId: id$.optional(),
    exitCode: z.number().int().optional(),
    handedTo: stepId$.optional(),
    result: text$.optional(),
    error: text$.optional(),
    attempts: count$,
    usage: usage$.optional(),
    startedAt: time$.optional(),
    finishedAt: time$.optional(),
});

/**
 * The whole short copy of a run as of `seq`, so one that was lost or came twice needs no repair. A field nobody knows here is dropped, so a newer device may add one and
 * a path nobody decided to send is not kept.
 */
export const automationRunReportSchema = z.object({
    runId: runId$,
    /** The number of the engine, which only grows. */
    seq: count$,
    state: z.enum(AUTOMATION_RUN_STATES),
    projectId: id$,
    steps: z.array(step$).max(MAX_AUTOMATION_STEPS),
    /** The newest chats of the run with their threads, so Cloud knows whose change it is when an agent in one of them changes a task. */
    chatIds: z.array(id$).max(MAX_AUTOMATION_CHATS).optional(),
    wait: z
        .object({
            since: time$,
            text: text$.optional(),
            stepId: stepId$.optional(),
            chatId: id$.optional(),
            question: z
                .object({
                    questionId: id$,
                    title: text$,
                    questions: z
                        .array(
                            z.object({
                                id: id$,
                                prompt: text$,
                                description: text$.optional(),
                                options: z.array(name$).max(20),
                                multiSelect: z.literal(true).optional(),
                            })
                        )
                        .max(MAX_AUTOMATION_QUESTIONS),
                })
                .optional(),
        })
        .optional(),
    /** The newest answers that counted, wherever they were given. `answerId` is Cloud's own, and `by` is absent when somebody answered on the device itself. */
    answered: z
        .array(z.object({ questionId: id$, answerId: id$.optional(), by: messageAuthorSchema.optional(), at: time$ }))
        .max(MAX_AUTOMATION_ANSWERS_SHOWN)
        .optional(),
    result: text$.optional(),
    error: text$.optional(),
    git: git$.optional().catch(undefined),
    pullRequests: z
        .array(
            z.object({
                /** Any text. Cloud decides whether it is an address to open. */
                url: z.string().transform(url => url.slice(0, 2048)),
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
    z.object({ taken: z.literal(true), report: automationRunReportSchema }),
    z.object({
        taken: z.literal(false),
        later: z.boolean(),
        reason: z.enum(['stopped', 'expired', 'invalid', 'busy', 'not_found', 'failed']),
    }),
]);
export type AutomationRunTaken = z.infer<typeof automationRunTakenSchema>;

/**
 * What became of an answer. `later`: it is to be sent again. `answered`: somebody was first on the device. `closed`: nothing waits for it any more. The report comes with it
 * when the device has the run, so nobody has to wait for the next question about progress.
 */
export const automationRunAnsweredSchema = z.union([
    z.object({ taken: z.literal(true), report: automationRunReportSchema }),
    z.object({
        taken: z.literal(false),
        later: z.boolean(),
        reason: z.enum(['answered', 'closed', 'invalid', 'busy', 'not_found']),
        report: automationRunReportSchema.optional(),
    }),
]);
export type AutomationRunAnswered = z.infer<typeof automationRunAnsweredSchema>;

/** `later`: the run has no chat yet. `gone`: it has none any more, or has ended. `limit`: too many came in a row without a word of a person in the chat. */
export const automationRunMessagedSchema = z.union([
    z.object({ taken: z.literal(true) }),
    z.object({ taken: z.literal(false), reason: z.enum(['later', 'gone', 'limit']) }),
]);
export type AutomationRunMessaged = z.infer<typeof automationRunMessagedSchema>;

export const automationRunsProgressSchema = z.strictObject({
    /** `after`: the last number Cloud has of each. */
    runs: z
        .array(z.strictObject({ runId: runId$, after: count$ }))
        .min(1)
        .max(MAX_AUTOMATION_RUNS_ASKED),
    waitMs: z.number().int().min(0).max(MAX_AUTOMATION_PROGRESS_WAIT_MS),
});
export type AutomationRunsProgress = z.infer<typeof automationRunsProgressSchema>;

export interface AutomationRunsReported {
    /** Only the runs with something newer. Cloud reads them one by one, so one it cannot read holds up no other. */
    reports: AutomationRunReport[];
    /** The device does not know these, or no longer. */
    unknown: string[];
}

export const automationRunsStopSchema = z.strictObject({
    runs: z
        .array(z.strictObject({ runId: runId$, reason: z.string().min(1).max(500) }))
        .min(1)
        .max(MAX_AUTOMATION_RUNS_ASKED),
});
export type AutomationRunsStop = z.infer<typeof automationRunsStopSchema>;

/** The stop is written down on the device, and a run that is not named here has to be asked for again. It is written down also for a run it does not know: a start with that ID is refused from then on. */
export const automationRunsStoppedSchema = z.object({ stopped: z.array(runId$).max(MAX_AUTOMATION_RUNS_ASKED) });
export type AutomationRunsStopped = z.infer<typeof automationRunsStoppedSchema>;
