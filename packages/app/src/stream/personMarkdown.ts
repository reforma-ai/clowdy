import { codeBlockFromText, docToPlainText, singleBacktickCode } from '@clowdy/components/RichInput';
import { isKnownFileExtension } from '@clowdy/lib';

import {
    ADJACENT_REFERENCE_RUN,
    ADJACENT_REFERENCE_RUN_SOURCE,
    CHAT_REFERENCE_SOURCE,
} from '../features/chats/attachmentReferences';
import { chipLabelFromPath, isDirectoryPath } from './markdown/chipPath';
import { isFilePathLike, normalizeFileReferencePath } from './markdown/codeCitation';

import type { StreamLinks } from './StreamLinks';

/** Where a mention may start: the start of a word, a bracket or a quote, never inside an address (`a@b.c`), a URL (`/@scope/pkg.js`) or a branch name. */
export const AT_WORD_START = '(?<![^\\s(\\[{"\'])';
export const INLINE_CODE_SPAN = `(?<![\\\\\`])(\`{2,})(?!\`).+?(?<!\`)\\1(?!\`)|${singleBacktickCode.source}|(?<![\\\\\`])\`+`;
export const FILE_MENTION = `${AT_WORD_START}@"([^"\\n]+)"|${AT_WORD_START}@(\\S+)`;
export const CHAT_ID_MENTION = `${AT_WORD_START}(${CHAT_REFERENCE_SOURCE})(?![\\w-])`;

/**
 * What changes in a line, or what is left as written, in the order the pattern tries them:
 * adjacent backticked references (separated so Markdown parses each chip), an inline code span (left alone),
 * a quoted file mention (`@"my notes.md"`), a file mention (`@src/a.ts`),
 * something shaped like a task key (`CAR-24`, not the start of `CAR-24-form`), a chat ID (`cht_...`) and a skill as an agent is asked for it (`/review`, or
 * `$review` for Codex; not the start of `/review.md` or `/review/a`, and the dot that ends a sentence is not its own).
 */
const TOKEN = new RegExp(
    `${ADJACENT_REFERENCE_RUN_SOURCE}|${INLINE_CODE_SPAN}|${FILE_MENTION}|${AT_WORD_START}([A-Z][A-Z0-9]*-\\d+)(?![\\w-])|${CHAT_ID_MENTION}|${AT_WORD_START}[/$]([A-Za-z][\\w-]*(?::[\\w-]+)?)(?![\\w/:-]|\\.\\w)`,
    'g'
);

/** A line that opens or closes a fenced block: three or more backticks or tildes. */
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;
export const QUOTE_PREFIX = /^(?:[ \t]*>[ \t]?)+/;

export interface QuoteFenceState {
    marks: string;
    quoteDepth: number;
}

/**
 * Inspect a line (after any leading `>` quote prefixes) for an opening or closing fenced code block.
 * Tracks `fence` across lines, closing only on the same fence character of at least the opening length at the same quote depth.
 */
export function scanQuotedFenceLine(
    line: string,
    fence: QuoteFenceState | undefined,
    prefix = QUOTE_PREFIX.exec(line)?.[0] ?? ''
) {
    const quoteDepth = prefix.match(/>/g)?.length ?? 0;
    const [, marks = '', rest = ''] = FENCE.exec(line.slice(prefix.length)) ?? [];
    // A backtick fence has no backtick in its info, or the line is a code span (```code```).
    const isFence = marks !== '' && !(marks[0] === '`' && rest.includes('`'));

    if (fence && quoteDepth < fence.quoteDepth) fence = undefined;
    if (fence) {
        if (
            quoteDepth === fence.quoteDepth &&
            isFence &&
            marks[0] === fence.marks[0] &&
            marks.length >= fence.marks.length &&
            rest.trim() === ''
        )
            fence = undefined;

        return { inside: true as const, fence, prefix, quoteDepth, marks, rest, isFence };
    }

    return { inside: false as const, fence: undefined, prefix, quoteDepth, marks, rest, isFence };
}

const JSON_OPEN = /^\s*(?:("(?:[^"\\]|\\.)*"\s*:)\s*)?[{[]\s*$/;
const JSON_TOKEN = /"(?:[^"\\]|\\.)*"|[{}[\]]/g;

/** Find a complete JSON object, array, or single property, without counting brackets inside strings. */
function jsonBlockAt(lines: readonly string[], start: number): { code: string; end: number } | undefined {
    const opening = JSON_OPEN.exec(lines[start] ?? '');
    if (!opening) return;

    let depth = 0;
    for (let end = start; end < lines.length; end++) {
        const line = lines[end]!;
        if (FENCE.test(line)) return;
        for (const [token] of line.matchAll(JSON_TOKEN)) {
            if (token === '{' || token === '[') depth++;
            if (token === '}' || token === ']') depth--;
        }
        if (depth > 0) continue;

        const code = lines.slice(start, end + 1).join('\n');
        try {
            JSON.parse(opening[1] ? `{${code}}` : code);
            return { code: code.replace(/^[ \t\r]*\n/gm, ''), end };
        } catch {
            return;
        }
    }
}

/** What can follow a path in a sentence without being part of it. */
const TRAILING_PUNCTUATION = /[.,;:!?)\]]+$/;

/** Parse a quoted (`@"my notes.md"`) or bare (`@src/a.ts.`) file mention into its normalized path and trailing punctuation. */
export function resolveFileMention(
    quoted: string | undefined,
    bare: string | undefined,
    { allowFolderPath = false }: { allowFolderPath?: boolean } = {}
): { path: string; trailing: string } | undefined {
    const raw = quoted ?? bare ?? '';

    if (!raw || raw.includes('`')) return undefined;

    // `@src/a.ts.` ends a sentence; the dot is not the path's.
    const trailing = quoted === undefined ? (TRAILING_PUNCTUATION.exec(raw)?.[0] ?? '') : '';
    const path = normalizeFileReferencePath(trailing ? raw.slice(0, -trailing.length) : raw);

    if (!path) return undefined;

    // A quoted path may hold spaces, which no chip takes; `allowFolderPath` also accepts folders with spaces as long as a visible label remains.
    const isPath =
        quoted === undefined
            ? isFilePathLike(path)
            : isKnownFileExtension(path) ||
              isDirectoryPath(path) ||
              (allowFolderPath && chipLabelFromPath(path) !== '');

    return isPath ? { path, trailing } : undefined;
}

type Lookups = Pick<StreamLinks, 'taskOfKey' | 'skillOfName' | 'chatOfId'>;

function chipText(
    match: string,
    multiBacktickSpan: string | undefined,
    singleBacktickSpan: string | undefined,
    quoted: string | undefined,
    bare: string | undefined,
    key: string | undefined,
    chatId: string | undefined,
    skill: string | undefined,
    { taskOfKey, skillOfName, chatOfId }: Lookups
): string {
    if (multiBacktickSpan !== undefined || singleBacktickSpan !== undefined) return match;
    if (match.startsWith('`')) {
        if (ADJACENT_REFERENCE_RUN.test(match)) {
            const tokens = match.slice(1, -1).split('``');
            return tokens.some(token => !token.startsWith('cht_') || chatOfId?.(token))
                ? tokens.map(token => `\`${token}\``).join(' ')
                : match;
        }

        return '\\`'.repeat(match.length);
    }

    if (key !== undefined) {
        return taskOfKey?.(key) ? `\`${key}\`` : match;
    }

    if (chatId !== undefined) {
        return chatOfId?.(chatId) ? `\`${chatId}\`` : match;
    }

    // Both spellings are shown as the person picked the skill: `/review`.
    if (skill !== undefined) return skillOfName?.(skill) ? `\`/${skill}\`` : match;

    const file = resolveFileMention(quoted, bare);

    return file ? `\`${file.path}\`${file.trailing}` : match;
}

/**
 * What a person wrote, ready for Markdown: files they mentioned, tasks of the project they named, chats of the project they named and skills they have become
 * inline code, which the stream shows as chips. Match the composer's same-line fences and literal backticks.
 */
export function personMarkdown(text: string, lookups: Lookups = {}): string {
    // The fence that is open: only the same character, at least as long, closes it.
    let fence: QuoteFenceState | undefined;
    let jsonEnd = -1;
    const lines = text.split('\n');
    const quotePrefixes = lines.map(line => QUOTE_PREFIX.exec(line)?.[0] ?? '');
    const lastContentLine = lines.findLastIndex(line => line.trim() !== '');
    const longestBacktickCloseAfter: number[] = [];
    let longestBacktickClose = 0;
    for (let index = lines.length - 1; index >= 0; index--) {
        longestBacktickCloseAfter[index] = longestBacktickClose;
        const candidate = lines[index]!.slice(quotePrefixes[index]!.length).trim();
        if (/^`{4,}$/.test(candidate)) longestBacktickClose = Math.max(longestBacktickClose, candidate.length);
    }

    return lines
        .flatMap((line, index) => {
            if (index <= jsonEnd) return [];
            const scanned = scanQuotedFenceLine(line, fence, quotePrefixes[index]!);
            fence = scanned.fence;
            if (scanned.inside) return line;
            const { prefix, quoteDepth, marks, rest, isFence } = scanned;

            const trailingBackticks = marks.startsWith('`') && index === lastContentLine;
            if (isFence && trailingBackticks && marks === '```' && rest.trim() && !prefix) {
                // With no body, the Markdown parser would hide the whole line as fence metadata.
                return `\`\`\`\n${rest}\n\`\`\``;
            }

            const unmatchedLongFence =
                marks.startsWith('`') && marks.length > 3 && marks.length > longestBacktickCloseAfter[index]!;
            if (isFence && !trailingBackticks && !unmatchedLongFence) {
                fence = { marks, quoteDepth };

                return line;
            }

            const block = marks === '```' && codeBlockFromText(line.trim());
            if (block) return docToPlainText({ type: 'doc', content: [block] });

            const json = jsonBlockAt(lines, index);
            if (json) {
                jsonEnd = json.end;
                return docToPlainText({
                    type: 'doc',
                    content: [
                        {
                            type: 'codeBlock',
                            attrs: { language: 'json' },
                            content: [{ type: 'text', text: json.code }],
                        },
                    ],
                });
            }

            return line.replace(TOKEN, (match, multiSpan, singleSpan, quoted, bare, key, chatId, skill) =>
                chipText(match, multiSpan, singleSpan, quoted, bare, key, chatId, skill, lookups)
            );
        })
        .join('\n');
}
