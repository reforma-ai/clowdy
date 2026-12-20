/** Split a command line without invoking a shell or expanding variables. */
export function parseCommandLine(line: string): string[] | undefined {
    const words: string[] = [];
    let word = '';
    let started = false;
    let quote: "'" | '"' | undefined;

    for (let i = 0; i < line.length; i++) {
        const char = line[i]!;
        if (quote) {
            if (char === quote) quote = undefined;
            else if (quote === '"' && char === '\\') {
                let end = i;
                while (line[end] === '\\') end++;
                const count = end - i;
                if (line[end] === '"') {
                    word += '\\'.repeat(Math.floor(count / 2));
                    if (count % 2) word += '"';
                    else quote = undefined;
                    i = end;
                } else {
                    word += '\\'.repeat(count);
                    i = end - 1;
                }
            } else word += char;
            started = true;
        } else if (char === "'" || char === '"') {
            quote = char;
            started = true;
        } else if (/\s/.test(char)) {
            if (started) words.push(word);
            word = '';
            started = false;
        } else if (
            char === '\\' &&
            line[i + 1] &&
            /[\s'"]/.test(line[i + 1]!) &&
            !(/^\w:\\/.test(word) || word.startsWith('\\\\'))
        ) {
            word += line[++i];
            started = true;
        } else {
            word += char;
            started = true;
        }
    }
    if (quote) return undefined;
    if (started) words.push(word);
    return words;
}

/** Preserve argument boundaries when a saved command is edited. */
export function formatCommandLine(command: string, args: readonly string[]): string {
    return [command, ...args]
        .map(value => (value && !/[\s'"\\]/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`))
        .join(' ');
}
