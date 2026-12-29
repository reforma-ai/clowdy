import { MAX_QUOTE_CHARS, type QuoteReference, quoteDisplayLabel, quoteReferenceSchema } from '@clowdy/protocol';

import type { ComposerMentionAttrs } from '@clowdy/components/RichInput';
import type { SelectedLines } from '@clowdy/file-manager/react';

/** The language a fence names for a path: its extension, as the highlighter knows languages by it; none for a file with no extension. */
function languageOf(path: string): string {
    return /\.([a-z0-9+#_-]{1,16})$/i.exec(path)?.[1]?.toLowerCase() ?? '';
}

/** A fence one backtick longer than the longest run in the text, so the text can never close it, and at least three. */
function fenceOf(text: string): string {
    const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map(run => run[0].length));

    return '`'.repeat(Math.max(3, longest + 1));
}

/** The text up to its last whole line that fits in `MAX_QUOTE_CHARS`, or its first characters when one line is longer than that. */
function cutText(text: string): string {
    const end = text.lastIndexOf('\n', MAX_QUOTE_CHARS);

    return text.slice(0, end > 0 ? end : MAX_QUOTE_CHARS);
}

/** Trim leading blank lines and trailing whitespace, capping long selections at a whole-line boundary. */
function normalizeSelection({
    from,
    to,
    text,
}: SelectedLines): { from: number; to: number; text: string; originalTo?: number } | undefined {
    const cut = text.length > MAX_QUOTE_CHARS;
    const quoted = cut ? cutText(text) : text;
    const last = cut ? from + (quoted.match(/\n/g)?.length ?? 0) : to;
    // Trailing blank space is no part of the code, and a leading line break would open the fence on an empty line.
    const code = quoted.replace(/^(?:[ \t]*\n)+/, '').trimEnd();

    if (!code) return undefined;

    return {
        from,
        to: Math.max(from, last),
        text: code,
        ...(cut && { originalTo: Math.max(from, to) }),
    };
}

function nextQuoteId(): string {
    return `qt_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/** Build a structured quote reference from a file or diff selection. */
export function fileQuoteReference(path: string, selected: SelectedLines): QuoteReference | undefined {
    const normalized = normalizeSelection(selected);

    if (!normalized) return undefined;

    return {
        id: nextQuoteId(),
        kind: 'file',
        path,
        ...normalized,
    };
}

/** Build a structured quote reference from a terminal selection. */
export function terminalQuoteReference(
    source: { label: string; terminalId?: string; path?: string },
    selected: SelectedLines
): QuoteReference | undefined {
    const normalized = normalizeSelection(selected);
    const label = source.label.trim();

    if (!normalized || !label) return undefined;

    return {
        id: nextQuoteId(),
        kind: 'terminal',
        label,
        ...(source.terminalId && { terminalId: source.terminalId }),
        ...(source.path && { path: source.path }),
        ...normalized,
    };
}

/** Convert a structured quote reference into a composer inline mention atom. */
export function quoteMention(quote: QuoteReference): ComposerMentionAttrs {
    return {
        id: `quote:${quote.id}`,
        label: quoteDisplayLabel(quote),
        kind: 'quote',
        trigger: '',
        data: quote,
    };
}

/** Validate untrusted mention data from a draft or clipboard paste as a quote reference. */
export function parseQuoteReference(data: unknown): QuoteReference | undefined {
    const parsed = quoteReferenceSchema.safeParse(data);
    return parsed.success ? parsed.data : undefined;
}

/**
 * The words of a selection in code, formatted as a Markdown citation + fenced block.
 */
export function codeQuote(path: string, { from, to, text }: SelectedLines): string {
    const cut = text.length > MAX_QUOTE_CHARS;
    const quoted = cut ? cutText(text) : text;
    const last = cut ? from + (quoted.match(/\n/g)?.length ?? 0) : to;
    const range = from === last ? `${from}` : `${from}-${last}`;
    const fence = fenceOf(quoted);
    // Trailing blank space is no part of the code, and a leading line break would open the fence on an empty line.
    const code = quoted.replace(/^(?:[ \t]*\n)+/, '').trimEnd();
    const rest = cut ? `\n… the selection goes on to line ${to}` : '';

    return `\`${path}:${range}\`\n${fence}${languageOf(path)}\n${code}\n${fence}${rest}`;
}
