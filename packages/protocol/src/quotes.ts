import { z } from 'zod';

/** Most quoted selections one message may carry. */
export const MAX_MESSAGE_QUOTES = 20;

/** Most characters one quoted selection holds before being truncated at a line boundary. */
export const MAX_QUOTE_CHARS = 100_000;

/** Combined character budget across all quotes in one message so remote workspace tunnel requests stay under 1 MiB. */
export const MAX_MESSAGE_QUOTES_TOTAL_CHARS = 500_000;

export const QUOTE_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
export const QUOTE_REFERENCE_SOURCE = 'quote:[a-zA-Z0-9_-]+';
export const QUOTE_REFERENCE = /^quote:([a-zA-Z0-9_-]+)$/;

// Reject ASCII control characters (including newlines, tabs, CR, NUL, DEL) in quote metadata used in prompt headers and titles.
function hasControlChars(value: string): boolean {
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f) return true;
    }
    return false;
}

const quoteId = z.string().min(1).max(128).regex(QUOTE_ID_PATTERN);
const lineNumber = z.number().int().positive();
const quotePath = z
    .string()
    .min(1)
    .max(8192)
    .refine(value => !hasControlChars(value), 'Quote path must not contain control characters');
const quoteText = z.string().min(1).max(MAX_QUOTE_CHARS);

const baseQuoteFields = {
    id: quoteId,
    from: lineNumber,
    to: lineNumber,
    text: quoteText,
    originalTo: lineNumber.optional(),
};

const validLines = (quote: { from: number; to: number; originalTo?: number }) =>
    quote.to >= quote.from && (quote.originalTo === undefined || quote.originalTo >= quote.to);

/** A quoted selection from Terminal, Files, or Changes referenced by an inline chip (`quote:<id>`). */
export const quoteReferenceSchema = z
    .discriminatedUnion('kind', [
        z
            .object({
                ...baseQuoteFields,
                kind: z.literal('terminal'),
                /** Active terminal tab name when quoted (`zsh`, `zsh 2`, or a preview server name). */
                label: z
                    .string()
                    .refine(value => !hasControlChars(value), 'Quote label must not contain control characters')
                    .trim()
                    .min(1)
                    .max(200),
                /** Terminal session id so clicking the chip opens and selects that shell while it still exists. */
                terminalId: z.string().min(1).max(200).optional(),
                /** Absolute path of the daemon's terminal log file when available. */
                path: quotePath.optional(),
            })
            .strict(),
        z
            .object({
                ...baseQuoteFields,
                kind: z.literal('file'),
                /** File path relative to the chat's place, or absolute when quoted from another place. */
                path: quotePath,
            })
            .strict(),
    ])
    .refine(validLines, { message: 'Quote line numbers must be ordered' });

export const quoteReferencesSchema = z
    .array(quoteReferenceSchema)
    .max(MAX_MESSAGE_QUOTES)
    .refine(quotes => quotes.reduce((total, quote) => total + quote.text.length, 0) <= MAX_MESSAGE_QUOTES_TOTAL_CHARS, {
        message: 'Quoted snippets exceed the combined message size limit',
    });

export type QuoteReference = z.infer<typeof quoteReferenceSchema>;

/** `10-12` for multiple lines, or `10` for a single line. */
export function quoteLineRange({ from, to }: Pick<QuoteReference, 'from' | 'to'>): string {
    return from === to ? `${from}` : `${from}-${to}`;
}

function fileBaseName(path: string): string {
    const trimmed = path.trim().replace(/[/\\]+$/, '');
    const parts = trimmed.split(/[/\\]/).filter(Boolean);
    return parts.at(-1) ?? trimmed;
}

/** Human-readable chip label: `zsh (548-552)` for terminals, `App.tsx (12-20)` for files. */
export function quoteDisplayLabel(quote: QuoteReference): string {
    const range = quoteLineRange(quote);
    const name = quote.kind === 'terminal' ? quote.label : fileBaseName(quote.path);
    return `${name} (${range})`;
}

/** The language a fence names for a path: its extension, or empty when none. */
function languageOf(path: string | undefined): string {
    if (!path) return '';
    return /\.([a-z0-9+#_-]{1,16})$/i.exec(path)?.[1]?.toLowerCase() ?? '';
}

/** A backtick fence longer than any run in `text`, and at least `min` backticks. */
function fenceOf(text: string, min = 3): string {
    const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map(run => run[0].length));
    return '`'.repeat(Math.max(min, longest + 1));
}

/** Safely wrap an untrusted label or path in a Markdown inline code span that backticks inside it cannot break out of. */
function inlineCode(text: string): string {
    const ticks = fenceOf(text, 1);
    const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
    return `${ticks}${pad}${text}${pad}${ticks}`;
}

/** Format quoted selections for the prompt sent to the agent. */
export function formatQuotesPrompt(quotes: readonly QuoteReference[]): string {
    if (quotes.length === 0) return '';

    const blocks = quotes.map(quote => {
        const range = quoteLineRange(quote);
        const fence = fenceOf(quote.text);
        const language = quote.kind === 'terminal' ? languageOf(quote.path) || 'log' : languageOf(quote.path);
        const header =
            quote.kind === 'terminal'
                ? quote.path
                    ? `[quote:${quote.id}] Terminal ${inlineCode(quote.label)} (${inlineCode(`${quote.path}:${range}`)}):`
                    : `[quote:${quote.id}] Terminal ${inlineCode(quote.label)} (${quote.from === quote.to ? `line ${range}` : `lines ${range}`}):`
                : `[quote:${quote.id}] File ${inlineCode(`${quote.path}:${range}`)}:`;
        const rest =
            quote.originalTo !== undefined && quote.originalTo > quote.to
                ? `\n… the selection goes on to line ${quote.originalTo}`
                : '';

        return `${header}\n${fence}${language}\n${quote.text}\n${fence}${rest}`;
    });

    return `Quoted snippets:\n\n${blocks.join('\n\n')}`;
}

/** Replace inline `` `quote:<id>` `` tokens with their display labels for titles and plain previews. */
export function replaceQuoteTokens(text: string, quotes: readonly QuoteReference[]): string {
    if (!quotes.length) return text;
    const byId = new Map(quotes.map(quote => [quote.id, quote]));
    return text.replace(/`quote:([a-zA-Z0-9_-]+)`/g, (match, id: string) => {
        const quote = byId.get(id);
        return quote ? quoteDisplayLabel(quote) : match;
    });
}
