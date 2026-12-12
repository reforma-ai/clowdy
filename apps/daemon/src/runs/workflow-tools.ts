import { isTerminalRunStatus } from '@clowdy/protocol';
import { z } from 'zod';

import { getChatOwner, LOCAL_OWNER_ACTOR, memberActor } from '../actor';
import { readThreadLimits } from '../db/appSettings';
import { getChat } from '../db/chats';
import { chatDepth, inSameTree, requireChat } from '../domain/chats';
import { requireWorkflowRun } from '../domain/workflowRuns';
import { conflict, errorMessage, invalid } from '../errors';
import { MAX_CALL_PAGE, MAX_RUN_PAGE } from '../workflows/views';
import { defineTool } from './tool-kit';

import type { Run, WorkflowRun } from '@clowdy/protocol';
import type { ToolDefinition } from '../engine/types';
import type { JsonValue } from '../workflows/types';
import type { ToolDeps } from './tool-kit';

/** What the daemon does when a run ends, as the tools that start and read runs tell it. */
const NOTICE =
    'A run is asynchronous: the daemon sends you one message when it ends (succeeded, failed, cancelled or interrupted) with its result or its error, and starts a turn of yours for it when you are at rest. So go on with other work, or end your turn; never poll workflow_status in a loop.';

/** Where the format of a script is taught. */
const SKILL = 'The format of a script is in the clowdy:workflows skill: read it before you write one.';

/** `3_600_000` as `1 hour`, `86_400_000` as `24 hours`, `90_000` as `2 minutes`: a limit as the description of a tool says it. */
function spokenLimit(ms: number): string {
    const hours = ms / 3_600_000;

    if (hours >= 1) {
        return `${Math.round(hours)} hour${Math.round(hours) === 1 ? '' : 's'}`;
    }

    const minutes = Math.max(1, Math.round(ms / 60_000));

    return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/** A model sends an empty string for an option it leaves out. */
const given = (text: string | undefined): string | undefined =>
    text === undefined || text.trim() === '' ? undefined : text;

const run = z.string().min(1).describe('The runId (wfr_...) that workflow_run or workflow_list gave');

/** Where a script comes from: exactly one of the three, as the service checks. */
const sourceFields = {
    script: z
        .string()
        .optional()
        .describe(
            "The script itself, as text. From the shell: --script-file - with a heredoc. Give exactly one of script, scriptPath and name; none of them only for a resume, which takes the old run's script"
        ),
    scriptPath: z
        .string()
        .optional()
        .describe(
            'A file with the script: a path relative to the folder you work in (your worktree when you have one), or an absolute path inside it. At most 512 KiB of UTF-8 text'
        ),
    name: z
        .string()
        .optional()
        .describe(
            'The name of a script kept in the project: the file .clowdy/workflows/<name>.js of the folder you work in. Lower-case words joined with dashes, no slash'
        ),
};

const argsField = (what: string) =>
    z
        .string()
        .optional()
        .describe(
            `${what}, as JSON text (the script reads it as args), for example '{"areas":["api","ui"]}'; a bad JSON is refused. From the shell quote it, or use --args-file`
        );

/** The JSON of `--args`, or an error that names the field. */
function parseArgs(text: string | undefined): JsonValue | undefined {
    const source = given(text);

    if (source === undefined) {
        return undefined;
    }

    try {
        return JSON.parse(source) as JsonValue;
    } catch (error) {
        throw invalid(
            `args is not valid JSON (${errorMessage(error)}): give it as JSON text, such as {"areas":["api"]}`
        );
    }
}

/**
 * The workflow tools of a chat's orchestrator (spec section 9): it validates a script, starts a run, reads it and stops it. Each tool is also a shell command
 * (`clowdy workflow ...`), so the inputs are flat. The service returns the bounded forms of what it reads, so a tool passes them through. The origin of a run is
 * the caller's chat; a run may be read or stopped by the chats of the origin's thread tree only.
 */
export function workflowTools(deps: ToolDeps, caller: Run): ToolDefinition[] {
    const { store, runs, workflows, config } = deps;
    const chatId = caller.chatId as string;
    const limits = `At most ${config.workflowMaxAgentCalls} agent calls per run, the worker concurrency set in Delegation, ${spokenLimit(config.workflowRunTimeoutMs)} per run and ${spokenLimit(config.workflowCallTimeoutMs)} per call (the daemon's settings, copied into each run when it starts).`;

    /** A run started by a chat of the caller's thread tree: the caller's own chat, a thread of it, its parent or a sibling. */
    const ownRun = (runId: string): WorkflowRun => {
        const found = requireWorkflowRun(store, runId);
        const origin = getChat(store.db, found.originChatId);

        if (!origin || !inSameTree(store, requireChat(store, chatId), origin)) {
            throw invalid(
                `Workflow run ${runId} was not started by a chat of your thread tree. workflow_list shows your runs.`
            );
        }

        return found;
    };

    return [
        defineTool(
            'workflow_validate',
            `Checks a workflow script without running it: its meta, the syntax of its body, its schemas and the agents it names, and answers every problem with its line number. Give exactly one of script (the source), scriptPath (a file of the folder you work in) or name (a script kept in the project). Answers { ok, name, description, phases, errors: [{ line, message }] }; fix what the errors say and validate again before workflow_run, which refuses the same scripts. With args (JSON text) they are checked against the script's inputSchema too. ${SKILL}`,
            z.object({ ...sourceFields, args: argsField('The arguments you mean to run it with') }),
            input =>
                workflows.validate({
                    originChatId: chatId,
                    script: given(input.script),
                    scriptPath: given(input.scriptPath),
                    name: given(input.name),
                    args: parseArgs(input.args),
                }),
            { cli: {} }
        ),

        defineTool(
            'workflow_run',
            `Starts a workflow: a JavaScript script that holds the control flow of multi-agent work (what fans out, what runs after what, what is verified, what is returned), where each agent() call is carried out by a worker chat of its own and the run goes on after a restart of the daemon without repeating the calls that finished. Give exactly one of script, scriptPath or name, as for workflow_validate, and args as JSON text when the script reads them. It validates the script and answers at once with { runId, state, note }; the run goes on by itself. ${NOTICE} With resume, the runId of a run of this project that is over, the new run replays that run's finished calls while nothing before them changed and runs the rest live; it takes the old run's script and args unless you give others. The workers are threads of this chat: they work where you do (your worktree, when you have one), in autopilot, with the tools and permissions of a thread of yours; they are left out of thread_list unless you ask for them, and they do not wake you. A restart of the daemon runs a call that was running again, so write calls that can be repeated. ${limits} ${SKILL}`,
            z.object({
                ...sourceFields,
                args: argsField('The arguments of the run'),
                resume: z
                    .string()
                    .optional()
                    .describe(
                        'The runId of a run of this project that is over (succeeded, failed, cancelled or interrupted): replay its finished calls; without a script, take its script and args'
                    ),
            }),
            async input => {
                const current = runs.require(caller.id);

                if (isTerminalRunStatus(current.status)) {
                    throw conflict(`${current.name} is ${current.status} and cannot start a workflow`);
                }

                const depth = chatDepth(store, requireChat(store, chatId));
                const { maxThreadDepth } = readThreadLimits(store.db, config);

                if (depth + 1 > maxThreadDepth) {
                    throw conflict(
                        `Threads nest ${maxThreadDepth} levels deep at most, counting the chat the user started, and this chat is level ${depth}: it cannot start the workers of a workflow. Do this work yourself or with your own sub-agents.`
                    );
                }

                const started = await workflows.start({
                    originChatId: chatId,
                    script: given(input.script),
                    scriptPath: given(input.scriptPath),
                    name: given(input.name),
                    args: parseArgs(input.args),
                    resume: given(input.resume),
                });

                return {
                    ...started,
                    note: `The daemon sends you one message when this run ends, with its result, and starts a turn of yours for it when you are at rest. Do not poll workflow_status or wait in a loop: go on with other work, or end your turn if you have none.`,
                };
            },
            { cli: {} }
        ),

        defineTool(
            'workflow_status',
            `Reads one workflow run: its state (queued, running, succeeded, failed, cancelled or interrupted), its phase, how many calls are live, replayed, failed and queued, how many restarts it has had, whether you were told that it ended, its error, and for a run that succeeded its result cut at 4,000 characters with its whole size. Use it when the message that ended the run was cut or is missing, or to say how far a run has got when the user asks. It does not wait. ${NOTICE} Reads only runs started by a chat of your thread tree.`,
            z.object({ run }),
            input => workflows.status(ownRun(input.run).id),
            { cli: { positional: ['run'] } }
        ),

        defineTool(
            'workflow_history',
            `Reads the calls of a workflow run, a page at a time, by number: label, phase, state, whether the call was replayed from an earlier run, attempts, the ids of its worker chats, its error and a 300-character preview of its result. limit is 1 to ${MAX_CALL_PAGE} (default 20); pass the nextCursor of a page as cursor to read the next one. With call (a call's number) it answers that one call in full instead: its options, its prompt and its result, each cut at 20,000 characters. Use it to see why a run failed or what a worker answered; thread_log reads a worker's own chat.`,
            z.object({
                run,
                cursor: z
                    .string()
                    .optional()
                    .describe('The nextCursor of the previous page, unchanged; leave it out for the first page'),
                limit: z
                    .number()
                    .int()
                    .min(1)
                    .max(MAX_CALL_PAGE)
                    .optional()
                    .describe(`How many calls, 1 to ${MAX_CALL_PAGE}; default 20`),
                call: z
                    .number()
                    .int()
                    .min(0)
                    .optional()
                    .describe("A call's number: read that one call in full instead of a page"),
            }),
            input => {
                const found = ownRun(input.run);

                return input.call === undefined
                    ? workflows.history(found.id, { cursor: given(input.cursor), limit: input.limit })
                    : workflows.call(found.id, input.call);
            },
            { cli: { positional: ['run'] } }
        ),

        defineTool(
            'workflow_list',
            `Lists the workflow runs this chat started, newest first, compact: id, name, state, phase, how many calls and how many failed, and the error of a run that failed. With all, the runs of the whole project, whoever started them. limit is 1 to ${MAX_RUN_PAGE} (default 20); pass the nextCursor of a page as cursor to read the next one. Use it to find a runId again, or to see what is running before you start more.`,
            z.object({
                all: z
                    .boolean()
                    .optional()
                    .describe('The runs of the whole project, not only the ones this chat started'),
                cursor: z
                    .string()
                    .optional()
                    .describe('The nextCursor of the previous page, unchanged; leave it out for the first page'),
                limit: z
                    .number()
                    .int()
                    .min(1)
                    .max(MAX_RUN_PAGE)
                    .optional()
                    .describe(`How many runs, 1 to ${MAX_RUN_PAGE}; default 20`),
            }),
            input => {
                const owner = getChatOwner(deps.store.db, chatId);
                const actor = owner
                    ? memberActor(owner.backendId, owner.userId, new Set([caller.projectId]))
                    : LOCAL_OWNER_ACTOR;
                return workflows.list({
                    ...(input.all === true ? { projectId: caller.projectId, actor } : { chatId }),
                    cursor: given(input.cursor),
                    limit: input.limit,
                });
            },
            { cli: {} }
        ),

        defineTool(
            'workflow_stop',
            "Cancels a workflow run that is not over, as the user's Stop does: the calls that wait are cancelled, the workers that are running are stopped, the script gets no more answers, and the run ends cancelled. What the workers already did is not undone. The calls that finished stay readable with workflow_history, and workflow_run with resume replays them. Stopping a run that is over changes nothing and says so. Ending your own turn does not stop your workflows. Answers { runId, state, changed, message }.",
            z.object({ run }),
            input => workflows.stop(ownRun(input.run).id),
            { cli: { positional: ['run'] } }
        ),
    ];
}
