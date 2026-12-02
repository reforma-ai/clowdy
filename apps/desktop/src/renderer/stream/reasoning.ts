/**
 * What a thought of the agent's is called in the stream: `Thinking…` while it goes on, then `Thought 3s` for the time it took (`Thought 1m 5s` past a
 * minute), and plain `Thought` when it took under a second or its time is unknown.
 */
export function thoughtLabel(done: boolean, durationMs?: number): string {
    if (!done) return 'Thinking…';

    if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 1000) return 'Thought';

    const seconds = Math.round(durationMs / 1000);

    if (seconds < 60) return `Thought ${seconds}s`;

    const minutes = Math.floor(seconds / 60);

    if (minutes < 60) return seconds % 60 === 0 ? `Thought ${minutes}m` : `Thought ${minutes}m ${seconds % 60}s`;

    const hours = Math.floor(minutes / 60);

    return minutes % 60 === 0 ? `Thought ${hours}h` : `Thought ${hours}h ${minutes % 60}m`;
}

/**
 * Puts an opening heading in place of the word `Thought`, keeping the time that follows it (`Checking tests 2s`).
 * The heading is copied as text, so a `$` in it stays as it was written.
 */
export function headingLabel(fallback: string, title: string): string {
    const word = 'Thought';

    return fallback.startsWith(word) ? title + fallback.slice(word.length) : fallback;
}

/** Extract a standalone opening bold heading, leaving all other Markdown untouched. */
export function splitThought(text: string): { title?: string; body: string } {
    const match = /^\s*\*\*([^\n*]+)\*\*(?=\s*(?:\r?\n|$))[^\S\r\n]*(?:\r?\n)?/.exec(text);

    if (!match || !match[1].trim()) return { body: text };

    return { title: match[1].trim(), body: text.slice(match[0].length).trimStart() };
}
