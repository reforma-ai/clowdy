import { z } from 'zod';

import { messageWithFiles } from '../attachments/message';
import { withResultFiles } from '../engine/tool-result';
import { defineTool } from './tool-kit';

import type { Run } from '@clowdy/protocol';
import type { ToolDefinition } from '../engine/types';
import type { ToolDeps } from './tool-kit';

export const ASK_USER = 'ask_user';

/** A question tool's canonical name or a title declared by the provider. */
export function isQuestionTool(name: string, titles: readonly string[] = []): boolean {
    return name === ASK_USER || titles.includes(name);
}

/** Orchestrators in the default mode ask the user through a question card and wait for the answer. */
export function askUserTool({ runs, pauseQuestion, directQuestionDefault }: ToolDeps, run: Run): ToolDefinition {
    return defineTool(
        ASK_USER,
        'Asks the user one question and waits for the answer. Offer concrete options the user can weigh, and mark the one you recommend. Only for significant forks; decide routine things yourself.',
        z.object({
            title: z
                .string()
                .trim()
                .min(1)
                .regex(/^[^\r\n]+$/)
                .describe('A short, plain-text question title'),
            description: z.string().optional().describe('Context in Markdown, when needed'),
            options: z
                .array(z.object({ id: z.string(), label: z.string(), consequence: z.string().optional() }))
                .min(1),
            recommended: z.string().optional().describe('The id of the option you recommend'),
        }),
        async (input, signal, directQuestion) => {
            if (pauseQuestion && (directQuestion ?? directQuestionDefault ?? true)) {
                pauseQuestion(run.id, {
                    title: input.title,
                    description: input.description,
                    options: input.options,
                    recommended: input.recommended,
                });
                return await new Promise<never>((_, reject) => {
                    if (signal.aborted) reject(signal.reason);
                    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
                });
            }
            const { words, files } = await runs.ask(
                run.id,
                {
                    title: input.title,
                    description: input.description,
                    options: input.options,
                    recommended: input.recommended,
                },
                signal
            );
            const option = input.options.find(candidate => candidate.id === words);

            // What the person put beside their words is read as a message's files are: after a blank line, or alone when they wrote nothing.
            return withResultFiles({ answer: messageWithFiles(option?.label ?? words, files) }, files);
        }
    );
}
