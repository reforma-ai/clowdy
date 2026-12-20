import { COMMAND_TOOLS, isRecord, toolKey } from './toolView';

export interface ShellCommandSpec {
    /** Canonical executable name placed at `argv[0]`. */
    name: string;
    /** Matches the leading executable (and optional wrapper prefix) in a command string. */
    prefix: RegExp;
    /** Normalizes a provider-split argument vector, returning `undefined` when it is another executable. */
    matchVector: (command: readonly string[]) => string[] | undefined;
    /** Whether a `<<'EOF'` heredoc with non-empty lines is valid for a file-reading flag in `argv`. */
    allowsFileHeredoc?: (argv: readonly string[]) => boolean;
    /** Allow literal newlines inside single or double quotes (for example multiline commit messages). */
    allowQuotedNewlines?: boolean;
    /** Allow `~` and `^` inside a non-empty unquoted token (for git refs such as `HEAD~1` or `HEAD^`). */
    allowMidWordRefChars?: boolean;
    /** Backslashes inside single quotes are literal in POSIX shells. */
    allowLiteralBackslashes?: boolean;
    /** Transform a command string before tokenization (for example unwrapping `$(cat <<'EOF' ...)`). */
    preprocess?: (command: string) => string | undefined;
}

/** Pulls the raw command string or argument vector from a shell tool invocation. */
export function extractShellCommand(name: string, input: unknown): string | readonly string[] | undefined {
    if (!COMMAND_TOOLS.includes(toolKey(name))) return undefined;
    const command =
        typeof input === 'string'
            ? input
            : isRecord(input)
              ? (input.command ?? input.cmd ?? input.CommandLine)
              : undefined;
    if (typeof command === 'string') return command;
    if (Array.isArray(command) && command.every(part => typeof part === 'string')) return command;
    return undefined;
}

/** Decode a single literal script argument from a shell wrapper, without evaluating shell syntax. */
export function loginShellScript(command: string): string | undefined {
    const match = /^(?:(?:\/usr)?\/bin\/)?(?:zsh|bash|sh)\s+-l?c\s+([\s\S]+)$/.exec(command.trim());
    if (!match) return undefined;
    const argument = match[1];
    if (argument.length > 32_000) return undefined;
    let script = '';
    let quote = '';
    let started = false;
    for (let index = 0; index < argument.length; index++) {
        const char = argument[index];
        if (quote) {
            if (char === quote) quote = '';
            else if (quote === '"' && /[$`\\]/.test(char)) return undefined;
            else script += char;
        } else if (char === "'" || char === '"') {
            quote = char;
            started = true;
        } else if (char === '\\' && argument[index + 1] === "'") {
            script += "'";
            index++;
            started = true;
        } else return undefined;
    }
    return started && !quote ? script : undefined;
}

export type ShellOperator = ';' | '&&' | '||' | '|';

const isPosixShell = (path: string) => /^(?:(?:\/usr)?\/bin\/)?(?:zsh|bash|sh)$/.test(path);

/** Find top-level operators. Each resulting segment still has to pass the literal command parser. */
export function splitShellChain(command: string): { command: string; after?: ShellOperator }[] | undefined {
    if (command.length > 32_000 || command.includes('\r')) return undefined;
    const segments: { command: string; after?: ShellOperator }[] = [];
    let quote = '';
    let start = 0;
    for (let index = 0; index < command.length; index++) {
        const char = command[index];
        if (quote === "'") {
            if (char === quote) quote = '';
            continue;
        }
        if (char === '\\') {
            index++;
            continue;
        }
        if (quote) {
            if (char === quote) quote = '';
            continue;
        }
        if (char === "'" || char === '"') {
            quote = char;
            continue;
        }
        const next = command[index + 1];
        if (char === '|' && next === '&') return undefined;
        const after =
            char === ';' || char === '\n'
                ? ';'
                : char === '&' && next === '&'
                  ? '&&'
                  : char === '|'
                    ? next === '|'
                        ? '||'
                        : '|'
                    : undefined;
        if (!after) continue;
        const part = command.slice(start, index).trim();
        if (!part || segments.length >= 7) return undefined;
        segments.push({ command: part, after });
        index += after.length - 1;
        while (index + 1 < command.length && /[ \t\n]/.test(command[index + 1])) index++;
        start = index + 1;
    }
    const last = command.slice(start).trim();
    if (quote || segments.length === 0) return undefined;
    if (!last) {
        const end = segments.at(-1)!;
        if (segments.length < 2 || end.after !== ';') return undefined;
        delete end.after;
        return segments;
    }
    return [...segments, { command: last }];
}

/** Only a known shell with one literal script argument is interpreted as a command string. */
export function shellScript(command: string | readonly string[]): string | readonly string[] {
    if (typeof command === 'string') return loginShellScript(command) ?? command;
    if (command.length === 3 && isPosixShell(command[0]) && /^-l?c$/.test(command[1])) return command[2];
    return command;
}

/** Parse a single shell command or argument vector matching `spec`, rejecting compounds and expansions. */
export function parseShellCommand(command: string | readonly string[], spec: ShellCommandSpec): string[] | undefined {
    if (typeof command === 'string') {
        const unwrapped = loginShellScript(command) ?? command;
        const normalized = spec.preprocess ? spec.preprocess(unwrapped) : unwrapped;
        return normalized === undefined ? undefined : shellWords(normalized, spec);
    }
    if (command.length < 1 || command.length > 200) return undefined;
    if (command.some(part => part.length > 32_000 || (!spec.allowQuotedNewlines && /[\r\n]/.test(part))))
        return undefined;
    return spec.matchVector(command);
}

/** Recognize a single quoted heredoc; without a file flag only an empty body is safe to summarize. */
function shellWords(command: string, spec: ShellCommandSpec): string[] | undefined {
    if (!/[\r\n]/.test(command)) return words(command, spec);
    if (command.length > 32_000 || command.includes('\r')) return undefined;
    const lines = command.split('\n');
    const first = lines[0] ?? '';
    const match = /^(.*?)\s+<<\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\2\s*$/.exec(first);
    if (match) {
        const body = lines.slice(1);
        const terminator = body.indexOf(match[3]);
        if (terminator < 0 || body.slice(terminator + 1).some(line => line !== '')) return undefined;
        const argv = words(match[1], spec);
        if (!argv) return undefined;
        const fileInput = spec.allowsFileHeredoc?.(argv) ?? false;
        if (!fileInput && body.slice(0, terminator).some(line => line !== '')) return undefined;
        return argv;
    }
    return spec.allowQuotedNewlines ? words(command, spec) : undefined;
}

/** A deliberately small shell grammar: no expansion, operators, redirects or escaped syntax. */
function words(command: string, spec: ShellCommandSpec): string[] | undefined {
    if (command.length > 32_000 || (!spec.allowQuotedNewlines && /[\r\n]/.test(command))) return undefined;
    const trimmed = command.trimStart();
    const prefix = spec.prefix.exec(trimmed);
    if (!prefix || /[\r\n]/.test(prefix[0])) return undefined;
    if (
        prefix[0]
            .trim()
            .split(/\s+/)
            .some(token => /^(?:\/|[A-Za-z]:[\\/])/.test(token) && /[;&|<>$`(){}*?[\]#~!%^]/.test(token))
    )
        return undefined;
    const rest = trimmed.slice(prefix[0].length);
    const result = [spec.name];
    let word = '';
    let quote = '';
    let started = false;
    for (const char of rest) {
        if (quote) {
            if (char === quote) quote = '';
            else if (
                (char === '\\' && !(quote === "'" && spec.allowLiteralBackslashes)) ||
                (quote === '"' && /[$`]/.test(char))
            )
                return undefined;
            else word += char;
            continue;
        }
        if (char === '\r' || char === '\n') return undefined;
        if (char === '"' || char === "'") {
            quote = char;
            started = true;
        } else if (/\s/.test(char)) {
            if (started) result.push(word);
            word = '';
            started = false;
        } else if (
            (/[;&|<>$`\\(){}*?[\]#~!%^]/.test(char) &&
                !(spec.allowMidWordRefChars && started && (char === '~' || char === '^'))) ||
            (char === '=' && !started)
        )
            return undefined;
        else {
            word += char;
            started = true;
        }
    }
    if (quote) return undefined;
    if (started) result.push(word);
    return result;
}
