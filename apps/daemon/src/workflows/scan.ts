import type { AgentOptions } from './types';

/**
 * A light read of a script's text for `workflow_validate`: it finds the `agent(...)` calls whose options name their agent with string literals, so the
 * selection can be checked against the installed agents without running anything. It is not a parser. It understands strings, template strings, comments
 * and brackets well enough to cut a call's arguments apart, and it checks a call only when every selection option in it is a plain string literal: a
 * value that is computed, or a spread, leaves the call to be checked when it runs.
 */
export type LiteralSelection = Pick<AgentOptions, 'role' | 'engine' | 'model' | 'effort'> & {
    /** The line of the `agent(` in the file. */
    line: number;
};

/** The most `agent(` calls looked at: a script with more is checked when it runs. */
const MAX_CALLS = 500;

const SELECTION_KEYS: Record<string, 'role' | 'engine' | 'model' | 'effort'> = {
    role: 'role',
    engine: 'engine',
    provider: 'engine',
    model: 'model',
    effort: 'effort',
    reasoningLevel: 'effort',
};

const IDENTIFIER = /[A-Za-z0-9_$]/;

/** The index after the string or template that starts at `start`, or `-1` when it never ends. */
function skipQuoted(text: string, start: number): number {
    const quote = text[start];

    for (let at = start + 1; at < text.length; at += 1) {
        const char = text[at];

        if (char === '\\') {
            at += 1;
        } else if (char === quote) {
            return at + 1;
        } else if (char === '\n' && quote !== '`') {
            return -1;
        }
    }

    return -1;
}

/** The index after the comment that starts at `start`, or `start` when there is none. */
function skipComment(text: string, start: number): number {
    if (text[start] !== '/') {
        return start;
    }

    if (text[start + 1] === '/') {
        const end = text.indexOf('\n', start);

        return end === -1 ? text.length : end;
    }

    if (text[start + 1] === '*') {
        const end = text.indexOf('*/', start + 2);

        return end === -1 ? text.length : end + 2;
    }

    return start;
}

const OPENERS: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

/** Cuts the text between the bracket at `open` and its partner at the top level of commas. Returns the parts and the index after the closing bracket. */
function splitArguments(text: string, open: number): { parts: string[]; end: number } | undefined {
    const stack: string[] = [OPENERS[text[open]]];
    const parts: string[] = [];
    let from = open + 1;

    for (let at = open + 1; at < text.length; at += 1) {
        const char = text[at];

        if (char === '"' || char === "'" || char === '`') {
            const end = skipQuoted(text, at);

            if (end === -1) {
                return undefined;
            }

            at = end - 1;
        } else if (char === '/' && (text[at + 1] === '/' || text[at + 1] === '*')) {
            at = skipComment(text, at) - 1;
        } else if (OPENERS[char]) {
            stack.push(OPENERS[char]);
        } else if (char === ')' || char === ']' || char === '}') {
            if (stack.pop() !== char) {
                return undefined;
            }

            if (stack.length === 0) {
                parts.push(text.slice(from, at));

                return { parts, end: at + 1 };
            }
        } else if (char === ',' && stack.length === 1) {
            parts.push(text.slice(from, at));
            from = at + 1;
        }
    }

    return undefined;
}

/** The value of a string literal with no escapes and no substitutions, or `undefined` for anything else: a selection is a plain word. */
function stringLiteral(source: string): string | undefined {
    const text = source.trim();
    const quote = text[0];

    if ((quote !== '"' && quote !== "'" && quote !== '`') || skipQuoted(text, 0) !== text.length) {
        return undefined;
    }

    const inner = text.slice(1, -1);

    return inner.includes('\\') || inner.includes('\n') || (quote === '`' && inner.includes('${')) ? undefined : inner;
}

/** The selection a literal options object names, or `undefined` when it names none or names one the scan cannot read. */
function selectionOf(source: string): Omit<LiteralSelection, 'line'> | undefined {
    const text = source.trim();

    if (!text.startsWith('{')) {
        return undefined;
    }

    const body = splitArguments(text, 0);

    if (!body || body.end !== text.length) {
        return undefined;
    }

    const selection: Omit<LiteralSelection, 'line'> = {};
    let named = false;

    for (const property of body.parts) {
        const entry = property.trim();

        if (entry === '') {
            continue;
        }

        if (entry.startsWith('...')) {
            return undefined;
        }

        const colon = entry.indexOf(':');
        const key = (colon === -1 ? entry : entry.slice(0, colon)).trim().replace(/^(['"`])(.*)\1$/, '$2');
        const target = SELECTION_KEYS[key];

        if (!target) {
            continue;
        }

        const value = colon === -1 ? undefined : stringLiteral(entry.slice(colon + 1));

        if (value === undefined) {
            return undefined;
        }

        (selection as Record<string, string>)[target] = value;
        named = true;
    }

    return named ? selection : undefined;
}

/** Every `agent(prompt, { ... })` of the script that names its agent with literals, with the line it starts on. */
export function literalSelections(body: string): LiteralSelection[] {
    const found: LiteralSelection[] = [];
    let line = 1;
    let calls = 0;

    for (let at = 0; at < body.length && calls < MAX_CALLS; at += 1) {
        const char = body[at];

        if (char === '\n') {
            line += 1;
        } else if (char === '"' || char === "'" || char === '`') {
            const end = skipQuoted(body, at);

            if (end === -1) {
                break;
            }

            line += body.slice(at, end).split('\n').length - 1;
            at = end - 1;
        } else if (char === '/' && (body[at + 1] === '/' || body[at + 1] === '*')) {
            const end = skipComment(body, at);

            line += body.slice(at, end).split('\n').length - 1;
            at = end - 1;
        } else if (
            char === 'a' &&
            body.startsWith('agent', at) &&
            !IDENTIFIER.test(body[at - 1] ?? ' ') &&
            body[at - 1] !== '.'
        ) {
            const open = body.slice(at + 5).match(/^\s*\(/);

            if (!open) {
                continue;
            }

            calls += 1;

            const call = splitArguments(body, at + 5 + open[0].length - 1);
            const selection = call && call.parts.length >= 2 ? selectionOf(call.parts[1]) : undefined;

            if (selection) {
                found.push({ ...selection, line });
            }
        }
    }

    return found;
}
