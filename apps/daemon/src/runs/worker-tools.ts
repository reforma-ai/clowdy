import { z } from 'zod';

import { getChat } from '../db/chats';
import { getWorkflowCall } from '../db/workflowRuns';
import { defineTool } from './tool-kit';

import type { Run } from '@clowdy/protocol';
import type { ToolDefinition } from '../engine/types';
import type { ToolDeps } from './tool-kit';

/** The tool a worker of a structured call answers with. */
export const WORKFLOW_RESULT = 'workflow_result';

/**
 * What `workflow_result` hands the value to: the host that carries out the workflow's calls (`WorkflowWorkers`), which knows the attempt the worker belongs to,
 * the schema it answers, and how many wrong values it had. It is read from `RunService.workerResults`, so the tool needs nothing else wired.
 */
export interface WorkerResults {
    /**
     * Checks `value` against the schema of the call the chat `chatId` works on and keeps it for the attempt. Throws an `Error` whose message the worker reads: the
     * validation errors so it can correct the value in the same turn, or the reason the call has failed or is over.
     */
    submit(chatId: string, value: unknown): void;
}

/**
 * The tools of a workflow worker: `workflow_result`, only for a chat that is a worker (`Chat.workflowRunId`) of a call that asked for a structured result, which the call's
 * row says (`WorkflowCall.options.schema`, written before the worker starts). A worker of a text call, and every other chat, has no such tool, so there is nothing for
 * it to call by mistake; `worktree-tools.ts` is the other tool that exists only when the chat's row says so.
 */
export function workerTools(deps: ToolDeps, run: Run): ToolDefinition[] {
    const chat = run.chatId ? getChat(deps.store.db, run.chatId) : undefined;

    if (chat?.workflowRunId === undefined || chat.workflowCall === undefined) {
        return [];
    }

    const call = getWorkflowCall(deps.store.db, chat.workflowRunId, chat.workflowCall);

    return call?.options.schema === undefined ? [] : [workflowResultTool(deps, chat.id)];
}

/** `workflow_result` of the worker chat `chatId`, whether or not its call is waiting for a value now (`submit` says when it is not). */
export function workflowResultTool({ runs }: ToolDeps, chatId: string): ToolDefinition {
    return defineTool(
        WORKFLOW_RESULT,
        'Submits the value this workflow call asks for: it is what the script receives from you, and it must match the JSON Schema in your assignment. Call it once the value is final. When it does not match, the tool fails with the errors: correct the value and call it again in the same turn. After it is accepted, end your turn with one short line; your final message is not the result of this call.',
        z.object({
            value: z.unknown().describe('The result, as a JSON value that matches the schema of your assignment'),
        }),
        ({ value }) => {
            if (!runs.workerResults) {
                throw new Error('No workflow is waiting for a value from this chat');
            }

            runs.workerResults.submit(chatId, value);

            return { accepted: true, note: 'The value was accepted. End your turn now with one short line.' };
        }
    );
}
