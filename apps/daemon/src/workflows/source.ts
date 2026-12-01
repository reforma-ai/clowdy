import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import { assertSchema } from './schema';

import type { JsonSchema, JsonValue, WorkflowMeta, WorkflowPhase } from './types';

export { checkWorkflowBody } from './sandbox';

/** The largest workflow source, in UTF-8 bytes (spec section 3.1). */
export const MAX_SOURCE_BYTES = 512 * 1024;

/** The deepest nesting of `meta`: it is read by recursion, so a hostile file must not be able to choose how far. */
const MAX_META_DEPTH = 64;

const NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_NAME_LENGTH = 64;

/** A problem in a workflow's source, with the line it is on (the first line is 1). */
export class WorkflowSourceError extends Error {
    constructor(
        message: string,
        readonly line: number
    ) {
        super(message);
        this.name = 'WorkflowSourceError';
    }
}

/** Whether `name` can name a workflow: lower-case kebab-case, 1 to 64 characters, no slash. */
export function isWorkflowName(name: string): boolean {
    return name.length > 0 && name.length <= MAX_NAME_LENGTH && NAME_PATTERN.test(name);
}

// Control characters other than tab, newline and carriage return, and the bidirectional overrides that make code read differently from how it runs.
// biome-ignore lint/suspicious/noControlCharactersInRegex: finding control characters is the point of this pattern
const HIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * The line of an offset. QuickJS counts a line only at `\n`, and a script's errors are reported by QuickJS, so every line number here counts the
 * same way: a file with bare carriage returns or U+2028 reads as fewer lines than an editor shows, and one with `\r\n` as the editor does.
 */
function lineIndex(source: string): (offset: number) => number {
    const breaks: number[] = [];

    for (let at = source.indexOf('\n'); at !== -1; at = source.indexOf('\n', at + 1)) {
        breaks.push(at);
    }

    return offset => {
        let low = 0;
        let high = breaks.length;

        while (low < high) {
            const middle = (low + high) >> 1;

            if (breaks[middle] < offset) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }

        return low + 1;
    };
}

function checkSourceText(source: string, lineOf: (offset: number) => number): void {
    const size = Buffer.byteLength(source, 'utf8');

    if (size > MAX_SOURCE_BYTES) {
        throw new WorkflowSourceError(`The workflow source is ${size} bytes, over the limit of ${MAX_SOURCE_BYTES}`, 1);
    }

    const hidden = HIDDEN.exec(source);

    if (hidden) {
        const code = hidden[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');

        throw new WorkflowSourceError(`The workflow source has the control character U+${code}`, lineOf(hidden.index));
    }

    const lone = LONE_SURROGATE.exec(source);

    if (lone) {
        throw new WorkflowSourceError('The workflow source is not well-formed Unicode text', lineOf(lone.index));
    }
}

/** One value of the `meta` literal, with where it stands, so a problem found later is reported at its own line. */
interface Literal {
    value: JsonValue;
    line: number;
    fields?: Map<string, { keyLine: number; node: Literal }>;
    items?: Literal[];
}

const ESCAPES: Readonly<Record<string, string>> = {
    n: '\n',
    t: '\t',
    r: '\r',
    b: '\b',
    f: '\f',
    v: '\v',
    '0': '\0',
};

const NUMBER = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
const IDENTIFIER = /[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*/uy;
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;
// What can continue the statement `export const meta = {...}` on the next line instead of ending it.
const CONTINUES = /^(?:[([`+\-*/%.,?:=<>&|^]|!=|in\b|instanceof\b)/;

/** Reads the `meta` literal without running anything: strings, numbers, booleans, `null`, arrays, objects with plain keys, and comments. */
class MetaReader {
    pos = 0;

    constructor(
        private readonly text: string,
        private readonly lineOf: (offset: number) => number
    ) {}

    fail(message: string, at = this.pos): never {
        throw new WorkflowSourceError(message, this.lineOf(at));
    }

    /** Skips whitespace and comments; tells whether a line break was among them. */
    skip(): boolean {
        let broke = false;

        for (;;) {
            const char = this.text[this.pos];

            if (char === undefined) {
                return broke;
            }

            if (char === '/' && this.text[this.pos + 1] === '/') {
                while (this.pos < this.text.length && !LINE_TERMINATOR.test(this.text[this.pos])) {
                    this.pos += 1;
                }
            } else if (char === '/' && this.text[this.pos + 1] === '*') {
                const end = this.text.indexOf('*/', this.pos + 2);

                if (end === -1) {
                    this.fail('This comment is never closed');
                }

                broke ||= this.text.slice(this.pos, end).includes('\n');
                this.pos = end + 2;
            } else if (/\s/.test(char) || char === '\uFEFF') {
                broke ||= LINE_TERMINATOR.test(char);
                this.pos += 1;
            } else {
                return broke;
            }
        }
    }

    /** Reads the word at the cursor, or an empty string. */
    word(): string {
        IDENTIFIER.lastIndex = this.pos;

        return IDENTIFIER.exec(this.text)?.[0] ?? '';
    }

    expect(word: string): void {
        if (this.word() !== word) {
            this.fail('A workflow starts with `export const meta = { ... }`');
        }

        this.pos += word.length;
        this.skip();
    }

    value(depth: number): Literal {
        const line = this.lineOf(this.pos);
        const char = this.text[this.pos];

        if (depth > MAX_META_DEPTH) {
            this.fail(`meta nests deeper than ${MAX_META_DEPTH} levels`);
        }

        if (char === '{') {
            return this.object(depth);
        }

        if (char === '[') {
            return this.array(depth);
        }

        if (char === "'" || char === '"') {
            return { value: this.string(char), line };
        }

        if (char === '`') {
            return { value: this.template(), line };
        }

        if (char !== undefined && /[\d.+-]/.test(char)) {
            return { value: this.number(), line };
        }

        const word = this.word();

        if (word === 'true' || word === 'false' || word === 'null') {
            this.pos += word.length;

            return { value: word === 'null' ? null : word === 'true', line };
        }

        if (word) {
            this.fail(`meta must be a plain literal: ${word} is a name, not a value`);
        }

        return this.fail(
            char === undefined
                ? 'meta is never closed'
                : `meta must be a plain literal: unexpected ${JSON.stringify(char)}`
        );
    }

    number(): number {
        NUMBER.lastIndex = this.pos;

        const match = NUMBER.exec(this.text);

        if (!match) {
            this.fail('This is not a number meta can hold');
        }

        const value = Number(match[0]);

        if (!Number.isFinite(value)) {
            this.fail('This number is too large');
        }

        this.pos += match[0].length;

        // `0x10`, `1n` and `1_000` start like a number and are not one meta can hold.
        if (/[\w$]/.test(this.text[this.pos] ?? '')) {
            this.fail('This is not a number meta can hold');
        }

        return value;
    }

    /** Reads one escape after a backslash; `quote` marks the end of a plain string. */
    escape(): string {
        const char = this.text[this.pos];

        this.pos += 1;

        if (char === undefined) {
            this.fail('This text is never closed');
        }

        if (char in ESCAPES) {
            return ESCAPES[char];
        }

        if (char === 'x' || char === 'u') {
            const braced = char === 'u' && this.text[this.pos] === '{';
            const end = braced ? this.text.indexOf('}', this.pos) : this.pos + (char === 'x' ? 2 : 4);
            const digits = braced ? this.text.slice(this.pos + 1, end) : this.text.slice(this.pos, end);

            if (!/^[0-9a-fA-F]+$/.test(digits) || (braced && (end === -1 || Number.parseInt(digits, 16) > 0x10ffff))) {
                this.fail('This escape is not valid');
            }

            this.pos = braced ? end + 1 : end;

            return String.fromCodePoint(Number.parseInt(digits, 16));
        }

        if (char === '\r') {
            if (this.text[this.pos] === '\n') {
                this.pos += 1;
            }

            return '';
        }

        // A backslash before a line break continues the text; before any other character it stands for that character.
        return LINE_TERMINATOR.test(char) ? '' : char;
    }

    string(quote: string): string {
        const start = this.pos;
        let out = '';

        this.pos += 1;

        for (;;) {
            const char = this.text[this.pos];

            if (char === undefined || char === '\n' || char === '\r') {
                this.fail('This text is never closed', start);
            }

            this.pos += 1;

            if (char === quote) {
                return out;
            }

            out += char === '\\' ? this.escape() : char;
        }
    }

    template(): string {
        const start = this.pos;
        let out = '';

        this.pos += 1;

        for (;;) {
            const char = this.text[this.pos];

            if (char === undefined) {
                this.fail('This text is never closed', start);
            }

            if (char === '$' && this.text[this.pos + 1] === '{') {
                this.fail('meta cannot use ${...} in a template string');
            }

            this.pos += 1;

            if (char === '`') {
                return out;
            }

            if (char === '\\') {
                out += this.escape();
            } else if (char === '\r') {
                // A template string reads a line break as `\n`, whichever way the file writes it.
                out += '\n';

                if (this.text[this.pos] === '\n') {
                    this.pos += 1;
                }
            } else {
                out += char;
            }
        }
    }

    array(depth: number): Literal {
        const line = this.lineOf(this.pos);
        const items: Literal[] = [];

        this.pos += 1;

        for (;;) {
            this.skip();

            if (this.text[this.pos] === ']') {
                this.pos += 1;

                return { value: items.map(item => item.value), line, items };
            }

            if (this.text.startsWith('...', this.pos)) {
                this.fail('meta cannot use a spread');
            }

            if (this.text[this.pos] === ',') {
                this.fail('meta cannot have an empty array slot');
            }

            items.push(this.value(depth + 1));
            this.separator(']', 'an array');
        }
    }

    object(depth: number): Literal {
        const line = this.lineOf(this.pos);
        const fields = new Map<string, { keyLine: number; node: Literal }>();
        const value: { [key: string]: JsonValue } = {};

        this.pos += 1;

        for (;;) {
            this.skip();

            if (this.text[this.pos] === '}') {
                this.pos += 1;

                return { value, line, fields };
            }

            const keyAt = this.pos;
            const key = this.key();

            if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
                this.fail(`meta cannot have the key ${JSON.stringify(key)}`, keyAt);
            }

            if (fields.has(key)) {
                this.fail(`The key ${JSON.stringify(key)} is written twice`, keyAt);
            }

            this.skip();

            if (this.text[this.pos] !== ':') {
                this.fail(`meta must write ${JSON.stringify(key)} as \`key: value\``, keyAt);
            }

            this.pos += 1;
            this.skip();

            const node = this.value(depth + 1);

            fields.set(key, { keyLine: this.lineOf(keyAt), node });
            value[key] = node.value;
            this.separator('}', 'an object');
        }
    }

    key(): string {
        const char = this.text[this.pos];

        if (char === "'" || char === '"') {
            return this.string(char);
        }

        if (char === '[') {
            this.fail('meta cannot use a computed key');
        }

        if (this.text.startsWith('...', this.pos)) {
            this.fail('meta cannot use a spread');
        }

        const word = this.word();

        if (!word) {
            this.fail(
                char === undefined ? 'meta is never closed' : `meta needs a key here, found ${JSON.stringify(char)}`
            );
        }

        this.pos += word.length;

        return word;
    }

    /** After an element: a comma, or the closing bracket (left for the loop), with nothing else between. */
    separator(close: string, what: string): void {
        this.skip();

        const char = this.text[this.pos];

        if (char === ',') {
            this.pos += 1;
        } else if (char !== close) {
            this.fail(
                char === undefined
                    ? 'meta is never closed'
                    : `Expected "," or "${close}" in ${what}, found ${JSON.stringify(char)}`
            );
        }
    }

    /** Reads `export const meta = {...}` and returns the literal and the offset where the statement ends. */
    statement(): { meta: Literal; end: number } {
        this.skip();
        this.expect('export');
        this.expect('const');
        this.expect('meta');

        if (this.text[this.pos] !== '=') {
            this.fail('A workflow starts with `export const meta = { ... }`');
        }

        this.pos += 1;
        this.skip();

        if (this.text[this.pos] !== '{') {
            this.fail('meta must be an object literal: `export const meta = { ... }`');
        }

        const meta = this.value(0);
        const after = this.pos;
        const broke = this.skip();
        const char = this.text[this.pos];

        if (char === ';') {
            return { meta, end: this.pos + 1 };
        }

        if (char !== undefined) {
            if (!broke) {
                this.fail('Expected ";" or a line break after meta');
            }

            if (CONTINUES.test(this.text.slice(this.pos, this.pos + 12))) {
                this.fail('The line after meta continues the statement: end meta with ";"');
            }
        }

        return { meta, end: after };
    }
}

function problem(node: Literal, message: string): never {
    throw new WorkflowSourceError(message, node.line);
}

function stringField(node: Literal, path: string, oneLine = false): string {
    if (typeof node.value !== 'string' || node.value.trim() === '') {
        problem(node, `${path} must be a non-empty string`);
    }

    if (oneLine && /[\n\r]/.test(node.value)) {
        problem(node, `${path} must be one line`);
    }

    return node.value;
}

function schemaField(node: Literal, path: string): JsonSchema {
    try {
        assertSchema(node.value, path);
    } catch (error) {
        problem(node, error instanceof Error ? error.message : String(error));
    }

    return node.value as JsonSchema;
}

function phasesField(node: Literal): WorkflowPhase[] {
    if (!node.items) {
        problem(node, 'meta.phases must be a list');
    }

    const titles = new Set<string>();

    return node.items.map((item, index) => {
        const path = `meta.phases[${index}]`;

        if (!item.fields) {
            problem(item, `${path} must be an object with a title`);
        }

        for (const [key, { keyLine }] of item.fields) {
            if (key !== 'title' && key !== 'detail') {
                const hint = key === 'model' ? ': pass model to agent() instead' : '';

                throw new WorkflowSourceError(`${path}.${key} is not supported${hint}`, keyLine);
            }
        }

        const titleNode = item.fields.get('title')?.node;

        if (!titleNode) {
            problem(item, `${path}.title is missing`);
        }

        const title = stringField(titleNode, `${path}.title`);

        if (titles.has(title)) {
            problem(titleNode, `${path}.title repeats the phase ${JSON.stringify(title)}`);
        }

        titles.add(title);

        const detailNode = item.fields.get('detail')?.node;

        return detailNode ? { title, detail: stringField(detailNode, `${path}.detail`) } : { title };
    });
}

function readMeta(root: Literal): WorkflowMeta {
    const fields = root.fields ?? new Map();
    const known = ['name', 'description', 'whenToUse', 'phases', 'inputSchema', 'outputSchema'];

    for (const [key, { keyLine }] of fields) {
        if (!known.includes(key)) {
            throw new WorkflowSourceError(
                `meta.${key} is not a known field; the fields are ${known.join(', ')}`,
                keyLine
            );
        }
    }

    const nameNode = fields.get('name')?.node;
    const descriptionNode = fields.get('description')?.node;

    if (!nameNode) {
        problem(root, 'meta.name is missing');
    }

    if (!descriptionNode) {
        problem(root, 'meta.description is missing');
    }

    const name = stringField(nameNode, 'meta.name');

    if (!isWorkflowName(name)) {
        problem(nameNode, 'meta.name must be lower-case kebab-case, such as review-change, up to 64 characters');
    }

    const meta: WorkflowMeta = {
        name,
        description: stringField(descriptionNode, 'meta.description', true),
        phases: [],
    };
    const whenToUse = fields.get('whenToUse')?.node;
    const phases = fields.get('phases')?.node;
    const inputSchema = fields.get('inputSchema')?.node;
    const outputSchema = fields.get('outputSchema')?.node;

    if (whenToUse) {
        meta.whenToUse = stringField(whenToUse, 'meta.whenToUse');
    }

    if (phases) {
        meta.phases = phasesField(phases);
    }

    if (inputSchema) {
        meta.inputSchema = schemaField(inputSchema, 'meta.inputSchema');
    }

    if (outputSchema) {
        meta.outputSchema = schemaField(outputSchema, 'meta.outputSchema');
    }

    return meta;
}

/**
 * Reads a workflow script without running it (spec section 3.1): the literal `meta` at its head, and the rest as the body of an async function.
 * The body is the source with the `meta` statement blanked out, so every line of it keeps the number it has in the file and an error in it points
 * at the right line. Throws a `WorkflowSourceError` with that line. It does not compile the body: `checkWorkflowBody` does.
 */
export function parseWorkflow(source: string): { meta: WorkflowMeta; body: string } {
    const lineOf = lineIndex(source);

    checkSourceText(source, lineOf);

    const { meta, end } = new MetaReader(source, lineOf).statement();
    const body = source.slice(0, end).replace(/[^\n]/g, ' ') + source.slice(end);

    if (body.trim() === '') {
        throw new WorkflowSourceError('The workflow has no code after meta', lineOf(end));
    }

    return { meta: readMeta(meta), body };
}

/** What a caller asks for: exactly one of the three. */
export interface SourceRequest {
    script?: string;
    scriptPath?: string;
    name?: string;
}

/** The text of a workflow, and the file it came from (absent for `script`). */
export interface ResolvedSource {
    source: string;
    path?: string;
}

function inside(root: string, candidate: string): boolean {
    const way = relative(root, candidate);

    return way === '' || (way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way));
}

async function readSource(file: string, shown: string): Promise<string> {
    // Without `O_NONBLOCK`, opening a named pipe waits for a writer that may never come, and holds a thread of the file system for ever. `file` is a real path
    // already, so `O_NOFOLLOW` only matters when its last part was swapped for a link after it was checked: that open is refused instead of followed.
    const handle = await open(
        file,
        constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0)
    ).catch((error: NodeJS.ErrnoException) => {
        throw error.code === 'ELOOP' ? new Error(`${shown} leads outside the folder the workflow runs in`) : error;
    });

    try {
        const info = await handle.stat();

        if (!info.isFile()) {
            throw new Error(`${shown} is not a file`);
        }

        if (info.size > MAX_SOURCE_BYTES) {
            throw new Error(`${shown} is ${info.size} bytes, over the limit of ${MAX_SOURCE_BYTES}`);
        }

        // One byte more than the limit is read, so a file that grew after the check is still refused.
        const bytes = Buffer.alloc(MAX_SOURCE_BYTES + 1);
        let length = 0;

        while (length < bytes.length) {
            const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);

            if (bytesRead === 0) {
                break;
            }

            length += bytesRead;
        }

        if (length > MAX_SOURCE_BYTES) {
            throw new Error(`${shown} is over the limit of ${MAX_SOURCE_BYTES} bytes`);
        }

        try {
            return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
        } catch {
            throw new Error(`${shown} is not valid UTF-8 text`);
        }
    } finally {
        await handle.close();
    }
}

/**
 * Finds the text of a workflow (spec section 3.5). Exactly one of `script` (the text itself), `scriptPath` (a file inside `root`, relative to it or
 * absolute) and `name` (`<root>/.clowdy/workflows/<name>.js`) must be given. A path that leaves `root` by `..`, by an absolute path or by a symlink,
 * a missing file, a file that is not a regular file, one over 512 KiB and one that is not UTF-8 are refused with an `Error` that says which.
 */
export async function resolveSource(request: SourceRequest, root: string): Promise<ResolvedSource> {
    const given = (['script', 'scriptPath', 'name'] as const).filter(key => request[key] !== undefined);

    if (given.length !== 1) {
        throw new Error('Give exactly one of script, scriptPath and name');
    }

    const kind = given[0];
    const value = request[kind];

    if (typeof value !== 'string') {
        throw new Error(`${kind} must be a string`);
    }

    if (kind === 'script') {
        const size = Buffer.byteLength(value, 'utf8');

        if (size > MAX_SOURCE_BYTES) {
            throw new Error(`The script is ${size} bytes, over the limit of ${MAX_SOURCE_BYTES}`);
        }

        return { source: value };
    }

    if (value === '' || value.includes('\0')) {
        throw new Error(`${kind} must be a non-empty text without a NUL character`);
    }

    if (kind === 'name' && !isWorkflowName(value)) {
        throw new Error(
            `The workflow name ${JSON.stringify(value)} must be lower-case kebab-case, up to 64 characters, with no slash`
        );
    }

    let real: string;

    try {
        real = await realpath(root);
    } catch {
        throw new Error('The folder the workflow runs in does not exist');
    }

    const wanted = kind === 'name' ? join('.clowdy', 'workflows', `${value}.js`) : value;
    const candidate = resolve(root, wanted);

    // Before anything is read, so a path outside the folder is refused the same way whether or not the file is there.
    if (!inside(resolve(root), candidate) && !inside(real, candidate)) {
        throw new Error(`${value} is outside the folder the workflow runs in`);
    }

    let file: string;

    try {
        file = await realpath(candidate);
    } catch {
        throw new Error(`${kind === 'name' ? `No workflow named ${value}` : `No file at ${value}`} in the folder`);
    }

    if (!inside(real, file)) {
        throw new Error(`${value} leads outside the folder the workflow runs in`);
    }

    return { source: await readSource(file, value), path: file };
}
