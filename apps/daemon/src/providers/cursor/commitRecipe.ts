import { GenerateFailure } from '../generate';
import { CursorGenerationError, generateWithCursor } from './generate';

import type { GenerateTarget } from '../generate';

export async function cursorCommitMessage(
    target: GenerateTarget,
    prompt: string,
    signal: AbortSignal,
    timeoutMs: number,
    beforeStart?: () => void
): Promise<string> {
    try {
        return await generateWithCursor(
            target,
            `You write git commit messages. Reply with the single line asked for, nothing else.\n\n${prompt}`,
            signal,
            timeoutMs,
            beforeStart
        );
    } catch (error) {
        signal.throwIfAborted();
        if (error instanceof CursorGenerationError)
            throw new GenerateFailure(error.reason === 'timed_out' ? 'timed_out' : 'failed');
        throw error;
    }
}
