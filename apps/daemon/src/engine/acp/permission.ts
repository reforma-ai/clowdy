import type { ApprovalDecision, ApprovalSubject } from '@clowdy/protocol';
import type { ApprovalRequest } from '../types';

/** One option an agent offers in a permission request. */
export interface PermissionOption {
    optionId: string;
    kind: string;
}

/**
 * The parts of an agent's `session/request_permission` the daemon reads. Both protocol layers send the same shape, so the host takes it as it
 * comes, and nothing here depends on an SDK type.
 */
export interface PermissionParams {
    toolCall: {
        toolCallId?: string;
        title?: string | null;
        kind?: string | null;
        name?: string | null;
        rawInput?: unknown;
        locations?: readonly { path: string }[] | null;
        content?: readonly unknown[] | null;
        _meta?: unknown;
    };
    options: readonly PermissionOption[];
}

/** The longest text of an input that a card is given as detail. */
const DETAIL_CHARS = 200;

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value : undefined);

/** The first of `keys` that holds text in `input`. */
const firstText = (input: unknown, keys: string[]): string | undefined =>
    isRecord(input) ? keys.map(key => text(input[key])).find(found => found !== undefined) : undefined;

/** The command an input names: text, or a list of words (an argument vector) that is joined. */
export function commandOf(input: unknown): string | undefined {
    if (text(input)) {
        return (input as string).trim();
    }

    if (!isRecord(input)) {
        return undefined;
    }

    for (const key of ['command', 'cmd', 'CommandLine']) {
        const value = input[key];

        if (Array.isArray(value) && value.length > 0 && value.every(part => typeof part === 'string')) {
            return value.join(' ');
        }

        if (text(value)) {
            return (value as string).trim();
        }
    }

    return undefined;
}

/** The files a diff in a call's content is about: its own `path` (version 1), or the paths of its `changes` (version 2: a move names the old path and the new). */
function diffPaths(entry: unknown): (string | undefined)[] {
    if (!isRecord(entry) || entry.type !== 'diff') {
        return [];
    }

    const changes = Array.isArray(entry.changes)
        ? entry.changes.filter(isRecord).flatMap(change => [text(change.oldPath), text(change.path)])
        : [];

    return [text(entry.path), ...changes];
}

/** The paths a change names: the call's own locations, the files its diffs are about, and the path of its input. Each once, in the order met. */
function pathsOf({ locations, content, rawInput }: PermissionParams['toolCall']): string[] {
    const found = [
        ...(locations ?? []).map(location => text(location?.path)),
        ...(content ?? []).flatMap(diffPaths),
        firstText(rawInput, ['file_path', 'filePath', 'path', 'Path', 'notebook_path', 'notebookPath']),
    ];

    return [...new Set(found.filter((path): path is string => path !== undefined))];
}

/** The tool's own name when the agent gives one (an ACP `name`, or Claude's adapter in `_meta.claudeCode.toolName`), else the call's title. */
function toolOf(call: PermissionParams['toolCall']): string {
    const claude =
        isRecord(call._meta) && isRecord(call._meta.claudeCode) ? text(call._meta.claudeCode.toolName) : undefined;

    return text(call.name) ?? claude ?? text(call.title) ?? 'tool';
}

/** A value of an input on one line: text as it is, anything else as JSON. */
const shownValue = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));

/**
 * A short text of an input, for a card to show under the tool's name, in words and not as JSON: text as it is, a record with one text field as that
 * text (`{"Path":"/a.md"}` is `/a.md`), any other record as a line a field (`key: value`). Nothing when there is none or it is long.
 */
function detailOf(input: unknown): string | undefined {
    let shown = '';

    if (typeof input === 'string') {
        shown = input.trim();
    } else if (isRecord(input)) {
        const fields = Object.entries(input).filter(
            ([, value]) => value !== undefined && value !== null && value !== ''
        );

        shown =
            fields.length === 1 && typeof fields[0][1] === 'string'
                ? fields[0][1].trim()
                : fields.map(([key, value]) => `${key}: ${shownValue(value)}`).join('\n');
    } else if (input !== undefined && input !== null) {
        shown = JSON.stringify(input);
    }

    return shown && shown.length <= DETAIL_CHARS ? shown : undefined;
}

/** What the agent asks to do, put as one of three kinds so a card needs no knowledge of the agent: a command, a change to files, or any other tool. */
function subjectOf(call: PermissionParams['toolCall']): ApprovalSubject {
    if (call.kind === 'execute') {
        const command = commandOf(call.rawInput) ?? text(call.title);

        if (command) {
            const cwd = firstText(call.rawInput, ['cwd', 'workdir', 'Cwd']);

            return { kind: 'command', command, ...(cwd && { cwd }) };
        }
    }

    if (call.kind === 'edit' || call.kind === 'delete' || call.kind === 'move') {
        const paths = pathsOf(call);

        if (paths.length > 0) {
            return { kind: 'file_change', paths };
        }
    }

    const detail = detailOf(call.rawInput);

    return { kind: 'tool_use', tool: toolOf(call), ...(detail && { detail }) };
}

/** What a grant is keyed by: the same key is the same thing asked again, whatever call carried it. */
function keyOf(subject: ApprovalSubject, title: string): string {
    switch (subject.kind) {
        case 'command':
            return `command:${subject.command}`;
        case 'file_change':
            return `file:${[...subject.paths].sort().join('\n')}`;
        case 'tool_use':
            return `tool:${subject.tool}:${title}`;
        case 'site':
            return `site:${subject.origin}`;
    }
}

/**
 * The answers a request can be given: `reject` stands for both of the agent's refusals, and `allow_always` (Allow for session) is Clowdy's own grant, so
 * it is offered whenever the agent offers any allow option, whether or not it has a lasting one of its own.
 */
function decisionsOf(options: readonly PermissionOption[]): ApprovalDecision[] {
    const kinds = new Set(options.map(option => option.kind));
    const allows = kinds.has('allow_once') || kinds.has('allow_always');

    return [
        ...(kinds.has('allow_once') ? ['allow_once' as const] : []),
        ...(allows ? ['allow_always' as const] : []),
        ...(kinds.has('reject_once') || kinds.has('reject_always') ? ['reject' as const] : []),
    ];
}

/**
 * A version 2 request, which has no tool call of its own: it says what it is about in a `subject`, either a tool call or a command, and a `title` for the
 * prompt. Read as the version 1 shape the classifier takes.
 */
export function paramsOfV2({
    title,
    subject,
    options,
}: {
    title: string;
    subject?: unknown;
    options: readonly PermissionOption[];
}): PermissionParams {
    if (isRecord(subject) && subject.type === 'tool_call' && isRecord(subject.toolCall)) {
        const call = subject.toolCall as PermissionParams['toolCall'];

        return { toolCall: { ...call, title: text(call.title) ?? title }, options };
    }

    if (isRecord(subject) && subject.type === 'command' && text(subject.command)) {
        return {
            toolCall: {
                ...(text(subject.toolCallId) && { toolCallId: subject.toolCallId as string }),
                title,
                kind: 'execute',
                rawInput: { command: subject.command, cwd: subject.cwd },
            },
            options,
        };
    }

    return { toolCall: { title }, options };
}

/** A permission request as the run puts it to the person. */
export function classify({ toolCall, options }: PermissionParams): ApprovalRequest {
    const subject = subjectOf(toolCall);
    const title =
        text(toolCall.title) ??
        (subject.kind === 'command' ? subject.command : subject.kind === 'tool_use' ? subject.tool : 'Change files');

    return {
        ...(toolCall.toolCallId && { toolCallId: toolCall.toolCallId }),
        title,
        subject,
        decisions: decisionsOf(options),
        key: keyOf(subject, title),
    };
}

const UNQUOTED_SHELL_OPERATORS = new Set([';', '&', '|', '<', '>', '`', '(', ')']);
const WIN32_SHELL_OPERATORS = new Set([';', '&', '|', '<', '>', '`', '(', ')', '$', '^']);
const POSIX_CLI_VARS = new Set(['$CLOWDY_CLI', '${CLOWDY_CLI}']);

function isAllowedClowdyExecutable(
    token: string,
    shimCommand: string | undefined,
    platform: NodeJS.Platform,
    singleQuoted = false
): boolean {
    if (!token) return false;
    if (platform === 'win32') {
        const lower = token.toLowerCase();
        if (lower === 'clowdy' || lower === 'clowdy.cmd' || lower === '%clowdy_cli%') return true;
        return shimCommand !== undefined && lower === shimCommand.toLowerCase();
    }
    if (token === 'clowdy') return true;
    if (!singleQuoted && POSIX_CLI_VARS.has(token)) return true;
    return shimCommand !== undefined && token === shimCommand;
}

function isBoundary(text: string, index: number): boolean {
    return index >= text.length || text[index] === ' ' || text[index] === '\t';
}

function isSafeWin32ClowdyCommand(trimmed: string, shimCommand: string | undefined): boolean {
    let inQuotes = false;
    let inToken0 = true;
    let token0 = '';

    for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i]!;
        if (ch === '"') {
            inQuotes = !inQuotes;
            continue;
        }
        if (!inQuotes) {
            if (ch === ' ' || ch === '\t') {
                if (inToken0) {
                    inToken0 = false;
                    if (!isAllowedClowdyExecutable(token0, shimCommand, 'win32')) return false;
                }
                continue;
            }
            if (WIN32_SHELL_OPERATORS.has(ch)) return false;
            if (ch === '%') {
                if (
                    inToken0 &&
                    token0 === '' &&
                    trimmed.slice(i, i + 12).toUpperCase() === '%CLOWDY_CLI%' &&
                    isBoundary(trimmed, i + 12)
                ) {
                    token0 = '%CLOWDY_CLI%';
                    i += 11;
                    continue;
                }
                return false;
            }
            if (inToken0) token0 += ch;
            continue;
        }

        if (ch === '`' || ch === '$') return false;
        if (ch === '%') {
            if (inToken0 && token0 === '' && trimmed.slice(i, i + 13).toUpperCase() === '%CLOWDY_CLI%"') {
                token0 = '%CLOWDY_CLI%';
                i += 11;
                continue;
            }
            return false;
        }
        if (inToken0) token0 += ch;
    }

    if (inQuotes) return false;
    if (inToken0) return isAllowedClowdyExecutable(token0, shimCommand, 'win32');
    return true;
}

/** The `clowdy` commands that send something to the repository's host. */
const PUBLISHES =
    /(?:clowdy(?:\.cmd)?|CLOWDY_CLI\}?%?)\s+git[\s-]+(?:carry|pr-create|pr-comment|pr-merge|workflow-run)\b/i;

/**
 * Reports whether `command` is a single, unchained invocation of Clowdy's own CLI (`clowdy`, `$CLOWDY_CLI`, or `shimCommand`),
 * rejecting shell chaining, redirections, command substitutions, and newlines so permission prompts can safely skip it.
 */
export function isSafeClowdyCommand(
    command: string,
    shimCommand?: string,
    platform: NodeJS.Platform = process.platform
): boolean {
    const trimmed = command.trim();
    if (!trimmed || /[\0\r\n]/.test(trimmed)) return false;
    // What leaves the device is asked about like `git push`, `gh pr create` and `gh pr merge`, however its words are quoted.
    if (PUBLISHES.test(trimmed.replace(/["'\\]/g, ''))) return false;
    if (platform === 'win32') return isSafeWin32ClowdyCommand(trimmed, shimCommand);

    let quote: "'" | '"' | null = null;
    let inToken0 = true;
    let token0 = '';
    let token0SingleQuoted = false;

    for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i]!;

        if (quote === "'") {
            if (ch === "'") {
                quote = null;
            } else if (inToken0) {
                token0 += ch;
            }
            continue;
        }

        if (quote === '"') {
            if (ch === '"') {
                quote = null;
                continue;
            }
            if (ch === '\\') {
                if (i + 1 >= trimmed.length) return false;
                i++;
                if (inToken0) token0 += trimmed[i]!;
                continue;
            }
            if (ch === '`') return false;
            if (ch === '$') {
                if (inToken0 && token0 === '') {
                    const envVar = trimmed.startsWith('$CLOWDY_CLI"', i)
                        ? '$CLOWDY_CLI'
                        : trimmed.startsWith('${CLOWDY_CLI}"', i)
                          ? '${CLOWDY_CLI}'
                          : undefined;
                    if (envVar) {
                        token0 = envVar;
                        i += envVar.length - 1;
                        continue;
                    }
                }
                return false;
            }
            if (inToken0) token0 += ch;
            continue;
        }

        if (ch === ' ' || ch === '\t') {
            if (inToken0) {
                inToken0 = false;
                if (!isAllowedClowdyExecutable(token0, shimCommand, platform, token0SingleQuoted)) return false;
            }
            continue;
        }
        if (ch === "'") {
            quote = "'";
            if (inToken0) token0SingleQuoted = true;
            continue;
        }
        if (ch === '"') {
            quote = '"';
            continue;
        }
        if (ch === '\\') {
            if (i + 1 >= trimmed.length) return false;
            const next = trimmed[i + 1]!;
            if (!inToken0 && (UNQUOTED_SHELL_OPERATORS.has(next) || next === '$')) return false;
            i++;
            if (inToken0) token0 += next;
            continue;
        }
        if (UNQUOTED_SHELL_OPERATORS.has(ch)) return false;
        if (ch === '$') {
            if (inToken0 && token0 === '') {
                const envVar =
                    trimmed.startsWith('$CLOWDY_CLI', i) && isBoundary(trimmed, i + '$CLOWDY_CLI'.length)
                        ? '$CLOWDY_CLI'
                        : trimmed.startsWith('${CLOWDY_CLI}', i) && isBoundary(trimmed, i + '${CLOWDY_CLI}'.length)
                          ? '${CLOWDY_CLI}'
                          : undefined;
                if (envVar) {
                    token0 = envVar;
                    i += envVar.length - 1;
                    continue;
                }
            }
            return false;
        }
        if (inToken0) token0 += ch;
    }

    if (quote !== null) return false;
    if (inToken0) return isAllowedClowdyExecutable(token0, shimCommand, platform, token0SingleQuoted);
    return true;
}

/** The kinds of option that answer a decision, best first: a missing one-time option is made up for by the lasting one and the other way round, a refusal by either refusal. */
const KINDS: Record<ApprovalDecision, string[]> = {
    allow_once: ['allow_once', 'allow_always'],
    allow_always: ['allow_always', 'allow_once'],
    reject: ['reject_once', 'reject_always'],
};

/** The option that answers `decision`: the agent's first of the kind. `undefined` when it has none that fits, which the agent is told as a cancel. */
export function optionFor(options: readonly PermissionOption[], decision: ApprovalDecision): string | undefined {
    for (const kind of KINDS[decision]) {
        const option = options.find(candidate => candidate.kind === kind);

        if (option) {
            return option.optionId;
        }
    }

    return undefined;
}
