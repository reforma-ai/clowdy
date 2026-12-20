import * as m from '@clowdy/i18n/messages';
/**
 * What a thought of the agent's is called in the stream: `Thinking…` while it goes on, then `Thought 3s` for the time it took (`Thought 1m 5s` past a
 * minute), and plain `Thought` when it took under a second or its time is unknown.
 */
export function thoughtLabel(done: boolean, durationMs?: number): string {
    if (!done) return m.desktop_conversation_thinking();

    if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 1000)
        return m.desktop_conversation_thought();

    const seconds = Math.round(durationMs / 1000);

    if (seconds < 60) return m.desktop_conversation_thought_value0_s({ value0: seconds });

    const minutes = Math.floor(seconds / 60);

    if (minutes < 60)
        return seconds % 60 === 0
            ? m.desktop_conversation_thought_value0_m({ value0: minutes })
            : m.desktop_conversation_thought_value0_m_value1_s({ value0: minutes, value1: seconds % 60 });

    const hours = Math.floor(minutes / 60);

    return minutes % 60 === 0
        ? m.desktop_conversation_thought_value0_h({ value0: hours })
        : m.desktop_conversation_thought_value0_h_value1_m({ value0: hours, value1: minutes % 60 });
}

/**
 * Puts an opening heading in place of the word `Thought`, keeping the time that follows it (`Checking tests 2s`).
 * The heading is copied as text, so a `$` in it stays as it was written.
 */
export function headingLabel(fallback: string, title: string): string {
    const word = m.desktop_conversation_thought();

    return fallback.startsWith(word) ? title + fallback.slice(word.length) : fallback;
}

/** Extract a standalone opening bold heading, leaving all other Markdown untouched. */
export function splitThought(text: string): { title?: string; body: string } {
    const match = /^\s*\*\*([^\n*]+)\*\*(?=\s*(?:\r?\n|$))[^\S\r\n]*(?:\r?\n)?/.exec(text);

    if (!match || !match[1].trim()) return { body: text };

    return { title: match[1].trim(), body: text.slice(match[0].length).trimStart() };
}
