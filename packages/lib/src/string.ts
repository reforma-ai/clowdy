/**
 * Make first letter of string uppercase
 */
export const capitalize = (str: string) => {
    if (!str || typeof str !== 'string') {
        return str;
    }

    return str[0].toUpperCase() + str.slice(1, str.length);
};

/**
 * Prefix every line of a block with the same indentation string (no trim).
 */
export function indentBlock(text: string, indent: string): string {
    return text
        .split('\n')
        .map(line => `${indent}${line}`)
        .join('\n');
}

/** Leading space/tab run on a single line (for dedent and display normalization). */
export function leadingIndentLength(line: string): number {
    return /^([ \t]*)/.exec(line)?.[1]?.length ?? 0;
}

/** Strip up to `amount` leading spaces/tabs without eating non-indent characters. */
function stripLeadingIndent(line: string, amount: number): string {
    if (amount <= 0) {
        return line;
    }

    return line.slice(Math.min(amount, leadingIndentLength(line)));
}

/**
 * Remove shared leading indentation from a multi-line string.
 * Uses the minimum indent among non-empty lines so nested excerpts stay readable in narrow UI (e.g. chat code blocks).
 *
 * When the first content line is already flush-left (common after `.trim()` on an AST
 * excerpt) but every following content line shares a positive indent, strip that indent
 * instead — unless a later line is also flush (real top-level code like a closing `}`).
 */
export function dedentText(text: string): string {
    if (!text || typeof text !== 'string') {
        return text;
    }

    const lines = text.replace(/\r\n/g, '\n').split('\n');
    const nonempty = lines.filter(line => line.trim().length > 0);

    if (nonempty.length === 0) {
        return text.trimEnd();
    }

    const indents = nonempty.map(line => leadingIndentLength(line));
    let minIndent = Math.min(...indents);

    if (minIndent === 0 && nonempty.length > 1) {
        const restIndents = indents.slice(1);
        const restMin = Math.min(...restIndents);

        if (restMin > 0) {
            minIndent = restMin;
        }
    }

    if (minIndent === 0) {
        return text.trimEnd();
    }

    return lines
        .map(line => stripLeadingIndent(line, minIndent))
        .join('\n')
        .trimEnd();
}

const RAW_APPLE_MODEL_ID = /^[A-Za-z]+\d+,\d+$/;

/** Extracts a friendly device name from a hardware model string (e.g. `MacBook Pro (16-inch, 2023)` -> `MacBook Pro`), ignoring raw Apple identifiers like `Mac14,6`. */
export function friendlyDeviceName(model: string | undefined): string | undefined {
    const trimmed = model?.trim();
    if (!trimmed) return undefined;
    const match = /^(.+?)\s*\(([^)]+)\)$/.exec(trimmed);
    const title = (match ? match[1] : trimmed)?.trim();
    if (!title || RAW_APPLE_MODEL_ID.test(title)) return undefined;
    return title;
}
