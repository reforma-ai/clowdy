import type { StreamItem, StreamItemBody } from '@clowdy/protocol';

/**
 * A card's question is a title, then paragraphs after blank lines: the facts and the "My pick: ..." line
 * (the question card protocol). A question without blank lines is all title.
 */
export function splitQuestion(text: string): { title: string; paragraphs: string[] } {
    const [title = '', ...paragraphs] = text
        .split(/\n\s*\n/)
        .map(part => part.trim())
        .filter(Boolean);

    return { title, paragraphs };
}

/** Render the first paragraph as a heading while leaving explicit Markdown blocks alone. */
export function questionMarkdown(text: string): string {
    const match = text.match(/^(\s*)([^\n]+(?:\n(?![ \t]*\n)[^\n]+)*)([\s\S]*)$/);

    if (!match) return text;

    const [, leading, title, rest] = match;

    if (/^(?:#{1,6}\s|>|[-*+]\s|\d+[.)]\s|```|~~~)/.test(title.trimStart())) return text;

    return `${leading}#### ${title.replace(/\n/g, ' ')}${rest}`;
}

/** What the Skip button gives the agent: the person chose not to answer, and the agent decides the point itself. */
export const SKIPPED_ANSWER = 'Skipped';

type QuestionItem = StreamItem & { body: Extract<StreamItemBody, { kind: 'question' }> };

/** The question the run waits on: the newest one that has neither an answer nor a state (stopped, withdrawn, expired). */
export function openQuestion(items: readonly StreamItem[]): QuestionItem['body'] | undefined {
    return items.findLast(
        (item): item is QuestionItem =>
            item.body.kind === 'question' && item.body.answer === undefined && item.body.state === undefined
    )?.body;
}
