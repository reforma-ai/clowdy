import { z } from 'zod';

import { MAX_WAIT_SECONDS, WAIT_SECONDS } from './threads';
import { defineTool, taskRef } from './tool-kit';

import type { Run } from '@clowdy/protocol';
import type { ToolDefinition } from '../engine/types';
import type { Spawned } from './threads';
import type { ToolDeps } from './tool-kit';

/** `thread_log` shows this many lines unless asked for another number, and never more than `MAX_LOG_LINES`. */
const LOG_LINES = 20;
const MAX_LOG_LINES = 100;

const thread = z
    .string()
    .min(1)
    .describe('The threadId (a chat id such as cht_...) that thread_spawn or thread_list gave');

const STATES =
    "state is one word: working, asking (waits for the user's answer), idle (its turn is over; open lists background work it still has running), failed, stopped, interrupted (a restart cut it off) or new.";

/** What the daemon does when a thread stops, as the tools that start and read threads tell it. */
const NOTICES =
    'Each time a thread of yours stops (its turn ends with an answer, it fails, or a restart interrupts it) the daemon sends you a message with its final answer, which starts a turn of yours when you are at rest; a thread that still has background work running says so and reports again when that work is done.';

/** What `thread_spawn`'s `worktree` does, for the model that chooses it. */
const WORKTREE =
    "Gives the thread a git worktree of its own, so it works and commits without touching your files or another thread's: the daemon makes it on a new branch, started from the configured worktree start branch (the project's checkout by default, or its configured Base branch). To build on commits in your own worktree, give its branch explicitly with base. The branch is called <prefix>/<name> using the configured Branch prefix, the name made of the thread's title (a title in English words), or the one you give with branch. The thread starts at the last commit of its base as it stands when its first turn makes the worktree, so commit what it needs first (uncommitted changes are not in it). The answer has the worktree's path and branch. Bringing the branch back is your job, with git: merge it into your branch once the thread reports. The worktree stays with the thread's chat. Needs the project's folder to be the root of a git repository. Not together with cwd";

/** What the parent is told when its thread has a worktree of its own: where, on which branch, and what is left to it. */
function worktreeNote({ path, branch, base }: NonNullable<Spawned['worktree']>): string {
    return `The thread works in its own git worktree at ${path}${branch ? `, on the branch ${branch}` : ''}${base ? `, started from ${base}` : ''}. Bringing the work back is yours: when it reports done, check it, then merge the branch into yours with git. Leave the worktree where it is: it stays with the thread's chat.`;
}

/**
 * The thread tools of a chat's orchestrator. A thread is a chat below the caller's with an agent of its own; the caller starts it, messages it, stops it
 * and reads it here. Each tool is also a shell command for the agent (`ToolDefinition.cli`), so the inputs are flat.
 */
export function threadTools({ threads }: ToolDeps, run: Run): ToolDefinition[] {
    return [
        defineTool(
            'task_start',
            'Starts an existing task in an independent root chat with no parent or automatic reports. Use only when the user explicitly asks you to start a separate root chat. Supply the full authorized scope in prompt, including commit restrictions and attribution overrides; conversation history is not copied. Defaults to your actual provider, model and effort. A worktree path is planned: preparation happens on the first turn and failures stay visible and retryable. Active tasks are refused. Backend-linked tasks are unsupported.',
            z.object({
                task: taskRef,
                prompt: z.string().trim().min(1),
                title: z.string().optional(),
                engine: z.string().optional(),
                model: z.string().optional(),
                effort: z.string().optional(),
                cwd: z.string().optional(),
                worktree: z.boolean().optional(),
                base: z.string().optional(),
                branch: z.string().optional(),
            }),
            input => threads.startTask(run, input),
            { cli: { positional: ['task'] } }
        ),

        defineTool(
            'thread_spawn',
            `Starts a thread: a new chat below yours with an agent of its own, which works on the prompt while you go on with yours. Use it for a piece that needs its own owner or chat. Give it a brief with the goal, scope, decisions, checks and report. The thread starts fresh by default. Set forkFrom when it needs the conversation up to a specific answer as reference. On a fresh start, the role selects the configured agent, model and effort; explicit arguments override them. It cannot ask the user: what it cannot decide it reports to you. It works where you do (in your worktree, when you have one) unless you give it a folder of its own with cwd or a worktree of its own with worktree. Returns the new threadId, title and state. ${NOTICES} So do not poll it or check on it in a loop: go on with other work, or end your turn. ${STATES}`,
            z.object({
                role: z
                    .string()
                    .min(1)
                    .optional()
                    .describe(
                        `The configured role ID; omit for Default. Roles: ${JSON.stringify(threads.roleCatalog())}`
                    ),
                prompt: z
                    .string()
                    .min(1)
                    .describe('The assignment, including any relevant facts from after the fork point'),
                forkFrom: z
                    .string()
                    .trim()
                    .min(1)
                    .optional()
                    .describe(
                        'Fork this chat at a forkable assistant item ID from chat read, or use latest for the last available point. The fork keeps your agent, model, effort and folder. The role still supplies instructions and restrictions. Omit engine, model, effort, cwd and worktree'
                    ),
                title: z
                    .string()
                    .optional()
                    .describe('A short name for the thread; default the first words of the prompt'),
                engine: z
                    .string()
                    .optional()
                    .describe(
                        'The id of an installed agent (claude, codex, cursor, ...); overrides the role setting. Leave unset unless the user asked or you have a strong reason'
                    ),
                model: z
                    .string()
                    .optional()
                    .describe(
                        "The model in the agent's own spelling; override only at the user's request or for a strong reason"
                    ),
                effort: z.string().optional().describe("The reasoning level, in the agent's own spelling"),
                tasks: z
                    .array(taskRef)
                    .optional()
                    .describe(
                        'Tasks the thread works on: it is assigned to them and can read their dependencies as context'
                    ),
                cwd: z
                    .string()
                    .optional()
                    .describe(
                        'Absolute path of an existing folder the thread works in (a git worktree you made, say); default the folder this chat works in. Not together with worktree'
                    ),
                worktree: z.boolean().optional().describe(WORKTREE),
                base: z
                    .string()
                    .optional()
                    .describe(
                        "With worktree: the branch the thread's worktree starts from (a local branch, or a remote's as origin/main); defaults to the configured worktree start branch; give your own worktree branch explicitly if needed"
                    ),
                branch: z
                    .string()
                    .optional()
                    .describe(
                        "With worktree: the name of the thread's branch after the configured Branch prefix/, lower-case words joined with dashes, such as fix-login-redirect; default made of title when you give one in English words, else the thread's id. Refused when a branch of that name exists"
                    ),
            }),
            async (input, signal) => {
                const { worktree, ...spawned } = await threads.spawn(run, input, signal);

                return {
                    ...spawned,
                    ...(worktree && { worktree }),
                    note: `The daemon sends you a message each time this thread stops, with its final answer, and starts a turn of yours for it when you are at rest. Do not poll it or wait for it in a loop: go on with your own work, or end your turn if you have none.${worktree ? ` ${worktreeNote(worktree)}` : ''}`,
                };
            },
            { cli: {} }
        ),

        defineTool(
            'thread_tell',
            'Sends a message to another chat of your thread tree: a thread you started, a thread of theirs, your parent or a sibling. A chat at rest starts a turn on it. A busy one takes it into its running turn when its agent can (mode steer, the default), or as its next turn (mode queue, or when its agent cannot take it now). The receiver sees who sent it. Use it to give a thread new instructions or facts it needs. Do not send acknowledgements or thanks, and do not ask a thread for its result: its final answer reaches its parent when it stops. Returns delivery: started (a turn began on it) or queued (the thread was busy; do not send it again).',
            z.object({
                thread,
                message: z.string().min(1).describe('What to tell it'),
                mode: z
                    .enum(['steer', 'queue'])
                    .optional()
                    .describe('steer (default) joins a running turn when the agent can; queue waits for the next turn'),
            }),
            input => threads.tell(run, input),
            { cli: { positional: ['thread', 'message'], stdin: 'message' } }
        ),

        defineTool(
            'thread_stop',
            "Stops a thread below you as the user's Stop does: its running turn and the work it has open in the background end, and messages waiting for it are held. Threads below it are not stopped; stop each one you want stopped. Use it when the work is no longer needed or went wrong. The thread is not restarted by itself; a thread_tell starts it again. Returns stopped: false, with its state, when its work was over already.",
            z.object({
                thread,
            }),
            input => threads.stop(run, input.thread),
            { cli: { positional: ['thread'] } }
        ),

        defineTool(
            'thread_archive',
            'Archives a finished or stopped thread below you (along with its child threads) so it leaves the active chat list and frees any worktree it occupied. Refused while the thread, a thread below it, or one of their workflows is still working. Its history stays in Archive and its worktree on disk is untouched. Returns threadId, title and archived: true.',
            z.object({
                thread,
            }),
            input => threads.archive(run, input.thread),
            { cli: { positional: ['thread'] } }
        ),

        defineTool(
            'thread_wait',
            `Waits until a thread below you stops working (its turn ends, it asks the user, fails or is stopped), or until the timeout, then answers like thread_output plus timedOut. A thread that is not working answers at once. While you wait you hold your slot and do nothing else, so prefer ending your turn: the daemon wakes you each time a thread stops. Use it only for a short wait when you have nothing else to do. When the thread is idle, failed or interrupted, what it answers replaces the message about that thread that has not reached you yet: you are not told it again. ${STATES}`,
            z.object({
                thread,
                timeoutSeconds: z
                    .number()
                    .int()
                    .min(1)
                    .max(MAX_WAIT_SECONDS)
                    .optional()
                    .describe(`How long to wait at most, 1 to ${MAX_WAIT_SECONDS} seconds; default ${WAIT_SECONDS}`),
            }),
            (input, signal) => threads.wait(run, input, signal),
            { cli: { positional: ['thread'] } }
        ),

        defineTool(
            'thread_output',
            `Reads what a chat of your thread tree said in its latest turn (its complete final answer), how it stands, what it still has open in the background (then its answer is not final yet), and for a failed one the error. It does not wait. Use it when you need an answer again, or one that never reached you. Reading one of your own threads while it is idle, failed or interrupted replaces the message about it that has not reached you yet. ${STATES}`,
            z.object({
                thread,
            }),
            input => threads.output(run, input.thread),
            { cli: { positional: ['thread'] } }
        ),

        defineTool(
            'thread_log',
            `Shows the last lines of a chat of your thread tree, oldest first, one short line each with its number: who wrote each message (the user, or a thread), how the threads in a notice stopped, what the agent said, the tools it called and how they went. Use it to see what a thread is doing or why it failed, not for routine checks. Default ${LOG_LINES} lines.`,
            z.object({
                thread,
                limit: z
                    .number()
                    .int()
                    .min(1)
                    .max(MAX_LOG_LINES)
                    .optional()
                    .describe(`How many lines, 1 to ${MAX_LOG_LINES}; default ${LOG_LINES}`),
            }),
            input => threads.log(run, input.thread, input.limit ?? LOG_LINES),
            { cli: { positional: ['thread'] } }
        ),

        defineTool(
            'thread_list',
            `Lists your threads, the ones you started, or with all every thread below you (depth 1 is yours, 2 one of theirs). Each comes with its threadId, title, parent, state, agent and model, what it has open in the background, and when its chat last had a message. The workers of workflow runs you started are threads too, but they are left out unless you ask for them with workers, and the answer says how many it left out. ${STATES}`,
            z.object({
                all: z.boolean().optional().describe('Also the threads of your threads'),
                workers: z
                    .boolean()
                    .optional()
                    .describe('Also the workers of the workflow runs you started, which are left out by default'),
            }),
            input => threads.list(run, input.all ?? false, input.workers ?? false),
            { cli: {} }
        ),
    ];
}
