import { z } from 'zod';

import { messageWithFiles } from '../attachments/message';
import { withResultFiles } from '../engine/tool-result';
import { defineTool } from './tool-kit';

import type { Run } from '@clowdy/protocol';
import type { ToolDefinition } from '../engine/types';
import type { ToolDeps } from './tool-kit';

export const ASK_USER = 'ask_user';

/**
 * Cursor's title for the question call. It never sends the tool's name, only this, with empty input, and the turn stops
 * for the card before a later update could name it. Left in the stream, that update is closed as a failed tool.
 */
export const CURSOR_QUESTION_TOOL = 'MCP: tool';

/** A call that is the question card, not a tool in the stream: `ask_user`, or Cursor's unnamed report of it. */
export function isQuestionTool(name: string): boolean {
    return name === ASK_USER || name === CURSOR_QUESTION_TOOL;
}

/** Orchestrators in the default mode ask the user through a question card and wait for the answer. */
export function askUserTool({ runs, pauseQuestion }: ToolDeps, run: Run): ToolDefinition {
    return defineTool(
        ASK_USER,
        'Asks the user one question and waits for the answer. Offer concrete options the user can weigh, and mark the one you recommend. Only for significant forks; decide routine things yourself.',
        z.object({
            question: z.string().min(1),
            options: z
                .array(z.object({ id: z.string(), label: z.string(), consequence: z.string().optional() }))
                .min(1),
            recommended: z.string().optional().describe('The id of the option you recommend'),
        }),
        async (input, signal) => {
            if (pauseQuestion) {
                pauseQuestion(run.id, { text: input.question, options: input.options, recommended: input.recommended });
                return await new Promise<never>((_, reject) => {
                    if (signal.aborted) reject(signal.reason);
                    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                });
            }
            const { words, files } = await runs.ask(
                run.id,
                { text: input.question, options: input.options, recommended: input.recommended },
                signal
            );
            const option = input.options.find(candidate => candidate.id === words);

            // What the person put beside their words is read as a message's files are: after a blank line, or alone when they wrote nothing.
            return withResultFiles({ answer: messageWithFiles(option?.label ?? words, files) }, files);
        }
    );
}
