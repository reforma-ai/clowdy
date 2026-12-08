/**
 * Prepares the source of a persistent computer script.
 *
 * Every call runs as one global script, so a top-level `let` or `const` is a global lexical binding: a later call that declares the same name is a
 * `SyntaxError`, and a call that failed before it set the name leaves it unusable. A top-level `let` or `const` becomes `var`, which any call can declare
 * again. A top-level `return` at the end of the script gives the call its result, as a final expression does. Line numbers do not change.
 */

interface Token {
    text: string;
    start: number;
    end: number;
    kind: 'word' | 'value' | 'punct';
    /** The token follows a line break. */
    newline: boolean;
    /** How many brackets enclose it: 0 for the statements of the script itself. */
    depth: number;
}

/** Names the script's global scope owns: `var` would not declare them again but be ignored, so the engine's own refusal stays. */
const RESERVED = new Set([
    'tab',
    'cua',
    'log',
    'nodeRepl',
    'host',
    'globalThis',
    'undefined',
    'NaN',
    'Infinity',
    'Math',
    'JSON',
    'eval',
    'Function',
]);
/** A word after which a `/` starts a regular expression, not a division. */
const BEFORE_EXPRESSION = new Set([
    'return',
    'typeof',
    'case',
    'do',
    'else',
    'in',
    'of',
    'new',
    'delete',
    'void',
    'throw',
    'instanceof',
    'yield',
    'await',
]);

const isBreak = (ch: string | undefined) => ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
const isStart = (ch: string | undefined) => ch !== undefined && /[\p{ID_Start}$_]/u.test(ch);
const isPart = (ch: string | undefined) => ch !== undefined && /[\p{ID_Continue}$‌‍]/u.test(ch);

function skipString(source: string, from: number): number {
    const quote = source[from];
    let i = from + 1;
    while (i < source.length && source[i] !== quote && !isBreak(source[i])) i += source[i] === '\\' ? 2 : 1;
    return Math.min(source.length, i + (source[i] === quote ? 1 : 0));
}

function skipComment(source: string, from: number): number {
    if (source[from + 1] === '/') {
        let i = from;
        while (i < source.length && !isBreak(source[i])) i++;
        return i;
    }
    const end = source.indexOf('*/', from + 2);
    return end < 0 ? source.length : end + 2;
}

/** The end of a `${ ... }` of a template, from the first character after `${`. */
function skipSubstitution(source: string, from: number): number {
    let depth = 1;
    let i = from;
    while (i < source.length) {
        const ch = source[i];
        if (ch === '"' || ch === "'") i = skipString(source, i);
        else if (ch === '`') i = skipTemplate(source, i);
        else if (ch === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) i = skipComment(source, i);
        else {
            if (ch === '{') depth++;
            else if (ch === '}' && --depth === 0) return i + 1;
            i++;
        }
    }
    return i;
}

function skipTemplate(source: string, from: number): number {
    let i = from + 1;
    while (i < source.length) {
        const ch = source[i];
        if (ch === '\\') i += 2;
        else if (ch === '`') return i + 1;
        else if (ch === '$' && source[i + 1] === '{') i = skipSubstitution(source, i + 2);
        else i++;
    }
    return source.length;
}

function skipRegex(source: string, from: number): number {
    let i = from + 1;
    let inClass = false;
    while (i < source.length && !isBreak(source[i])) {
        const ch = source[i];
        if (ch === '\\') i += 2;
        else if (ch === '[') {
            inClass = true;
            i++;
        } else if (ch === ']') {
            inClass = false;
            i++;
        } else if (ch === '/' && !inClass) {
            i++;
            break;
        } else i++;
    }
    while (isPart(source[i])) i++;
    return Math.min(source.length, i);
}

function regexAllowed(previous: Token | undefined): boolean {
    if (!previous) return true;
    if (previous.kind === 'word') return BEFORE_EXPRESSION.has(previous.text);
    if (previous.kind === 'value') return false;
    return !')]}'.includes(previous.text);
}

function tokenize(source: string): Token[] {
    const tokens: Token[] = [];
    let depth = 0;
    let newline = false;
    let i = 0;
    const add = (kind: Token['kind'], start: number, end: number) => {
        const text = source.slice(start, end);
        if (kind === 'punct' && ')]}'.includes(text)) depth = Math.max(0, depth - 1);
        tokens.push({ text, start, end, kind, newline, depth });
        if (kind === 'punct' && '([{'.includes(text)) depth++;
        newline = false;
        i = end;
    };
    while (i < source.length) {
        const ch = source[i];
        if (isBreak(ch)) {
            newline = true;
            i++;
        } else if (/\s/.test(ch)) i++;
        else if (ch === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) {
            const end = skipComment(source, i);
            if (/[\n\r\u2028\u2029]/.test(source.slice(i, end))) newline = true;
            i = end;
        } else if (ch === '"' || ch === "'") add('value', i, skipString(source, i));
        else if (ch === '`') add('value', i, skipTemplate(source, i));
        else if (ch === '/' && regexAllowed(tokens.at(-1))) add('value', i, skipRegex(source, i));
        else if (isStart(ch)) {
            let end = i + 1;
            while (isPart(source[end])) end++;
            add('word', i, end);
        } else if (/[0-9]/.test(ch)) {
            let end = i + 1;
            while (/[\w.]/.test(source[end] ?? '')) end++;
            add('value', i, end);
        } else add('punct', i, i + 1);
    }
    return tokens;
}

/** A statement can begin here: after nothing, a `;`, a `}`, or a line break that automatic semicolon insertion ends a statement at. */
function startsStatement(previous: Token | undefined, token: Token): boolean {
    if (!previous || previous.text === ';' || previous.text === '}') return true;
    return token.newline && (previous.kind !== 'punct' || previous.text === ')' || previous.text === ']');
}

export function prepareComputerScript(source: string): string {
    const tokens = tokenize(source);
    const edits: { start: number; end: number; text: string }[] = [];
    const returns: number[] = [];
    for (let n = 0; n < tokens.length; n++) {
        const token = tokens[n];
        const previous = tokens[n - 1];
        if (token.kind !== 'word' || token.depth !== 0 || previous?.text === '.') continue;
        if (token.text === 'return') {
            returns.push(n);
            continue;
        }
        if (token.text !== 'let' && token.text !== 'const') continue;
        const next = tokens[n + 1];
        if (!startsStatement(previous, token) || !next) continue;
        const declares =
            next.text === '[' ||
            next.text === '{' ||
            (next.kind === 'word' && !['in', 'of', 'instanceof'].includes(next.text) && !RESERVED.has(next.text));
        if (declares) edits.push({ start: token.start, end: token.end, text: 'var' });
    }
    if (returns.length) {
        const n = returns[0];
        let end = n + 1;
        while (end < tokens.length && !(tokens[end].depth === 0 && tokens[end].text === ';')) end++;
        if (returns.length > 1 || !startsStatement(tokens[n - 1], tokens[n]) || end < tokens.length - 1)
            throw new Error(
                'A return at the top level of a computer script must be its last statement; leave a final expression instead, or put the code in an async function and call it'
            );
        const last = tokens[end - 1];
        if (end === n + 1) edits.push({ start: tokens[n].start, end: tokens[n].end, text: 'undefined' });
        else {
            edits.push({ start: tokens[n].start, end: tokens[n].end, text: '(' });
            edits.push({ start: last.end, end: last.end, text: ')' });
        }
    }
    let result = source;
    for (const edit of edits.sort((a, b) => b.start - a.start || b.end - a.end))
        result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
    return result;
}
