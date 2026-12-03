import { GenerateFailure } from '../generate';
import { CursorGenerationError, generateWithCursor } from './generate';

import type { GenerateTarget } from '../generate';

/** A run of Cursor for a piece of text: the instructions come first in the prompt, since a run of Cursor has no system prompt of its own to put them in. */
export const cursorText =
    (instructions: string) =>
    async (
        target: GenerateTarget,
        prompt: string,
        signal: AbortSignal,
        timeoutMs: number,
        beforeStart?: () => void
    ): Promise<string> => {
        try {
            return await generateWithCursor(target, `${instructions}\n\n${prompt}`, signal, timeoutMs, beforeStart);
        } catch (error) {
            signal.throwIfAborted();
            if (error instanceof CursorGenerationError)
                throw new GenerateFailure(error.reason === 'timed_out' ? 'timed_out' : 'failed');
            throw error;
        }
    };

export const cursorCommitMessage = cursorText(
    'You write git commit messages. Reply with the single line asked for, nothing else.'
);
