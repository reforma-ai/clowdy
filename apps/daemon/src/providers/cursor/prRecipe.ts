import { PullRequestDescriptionError } from '../descriptionError';
import { CursorGenerationError, generateWithCursor } from './generate';

import type { GenerateTarget } from '../recipe';

export async function cursorPullRequest(
    prompt: string,
    target: GenerateTarget,
    signal: AbortSignal,
    timeoutMs: number
): Promise<string> {
    try {
        return await generateWithCursor(target, prompt, signal, timeoutMs);
    } catch (error) {
        signal.throwIfAborted();
        if (error instanceof CursorGenerationError) throw new PullRequestDescriptionError(error.reason);
        throw new PullRequestDescriptionError('failed');
    }
}
