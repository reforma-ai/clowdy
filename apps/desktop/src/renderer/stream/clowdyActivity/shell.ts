const EXECUTABLE =
    /^(?:clowdy(?:\.exe)?|"\$CLOWDY_CLI"|'\$CLOWDY_CLI'|(?:\/|[A-Za-z]:[\\/])\S*[/\\]clowdy(?:\.exe)?)(?=\s|$)/i;

function isClowdyExecutable(token: string): boolean {
    return (
        /^(?:clowdy(?:\.exe)?|\$CLOWDY_CLI|"\$CLOWDY_CLI"|'\$CLOWDY_CLI')$/i.test(token) ||
        /^(?:\/|[A-Za-z]:[\\/]).*[/\\]clowdy(?:\.exe)?$/i.test(token)
    );
}

/** Decode a single literal script argument from a shell wrapper, without evaluating shell syntax. */
function loginShellScript(command: string): string | undefined {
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

/** A shell string, or an argument vector whose boundaries the provider already split. */
export function commandArgv(command: string | readonly string[]): string[] | undefined {
    if (typeof command === 'string') return shellWords(loginShellScript(command) ?? command);
    if (command.length < 1 || command.length > 200) return undefined;
    if (command.some(part => part.length > 32_000 || /[\r\n]/.test(part))) return undefined;
    if (!isClowdyExecutable(command[0] ?? '')) return undefined;
    return ['clowdy', ...command.slice(1)];
}

/** Recognize a single quoted heredoc; without a file flag only an empty body is safe to summarize. */
function shellWords(command: string): string[] | undefined {
    if (!/[\r\n]/.test(command)) return words(command);
    if (command.length > 32_000 || command.includes('\r')) return undefined;
    const lines = command.split('\n');
    const first = lines.shift() ?? '';
    const match = /^(.*?)\s+<<\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\2\s*$/.exec(first);
    if (!match) return undefined;
    const terminator = lines.indexOf(match[3]);
    if (terminator < 0 || lines.slice(terminator + 1).some(line => line !== '')) return undefined;
    const argv = words(match[1]);
    if (!argv) return undefined;
    const fileInput = argv.some((arg, index) => /^--[^=]+-file$/.test(arg) && argv[index + 1] === '-');
    if (!fileInput && lines.slice(0, terminator).some(line => line !== '')) return undefined;
    return argv;
}

/** A deliberately small shell grammar: no expansion, operators, redirects or escaped syntax. */
function words(command: string): string[] | undefined {
    if (command.length > 32_000 || /[\r\n]/.test(command)) return undefined;
    const prefix = EXECUTABLE.exec(command.trimStart());
    if (!prefix) return undefined;
    if (/^(?:\/|[A-Za-z]:[\\/])/.test(prefix[0]) && /[;&|<>$`(){}*?[\]#~!%^]/.test(prefix[0])) return undefined;
    const rest = command.trimStart().slice(prefix[0].length);
    const result = ['clowdy'];
    let word = '';
    let quote = '';
    let started = false;
    for (const char of rest) {
        if (quote) {
            if (char === quote) quote = '';
            else if (char === '\\' || (quote === '"' && /[$`]/.test(char))) return undefined;
            else word += char;
            continue;
        }
        if (char === '"' || char === "'") {
            quote = char;
            started = true;
        } else if (/\s/.test(char)) {
            if (started) result.push(word);
            word = '';
            started = false;
        } else if (/[;&|<>$`\\(){}*?[\]#~!%^]/.test(char) || (char === '=' && !started)) return undefined;
        else {
            word += char;
            started = true;
        }
    }
    if (quote) return undefined;
    if (started) result.push(word);
    return result;
}
