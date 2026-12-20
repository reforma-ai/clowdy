import type { ShellAction } from './shellActivity';

interface Match {
    path: string;
    line: string;
    text: string;
}

export type ShellResult =
    | { kind: 'matches'; matches: Match[]; count: number }
    | { kind: 'patch'; lines: string[] }
    | { kind: 'stat'; files: number; added: number; removed: number }
    | { kind: 'tests'; passed?: number; failed?: number; skipped?: number };

const MATCH = /^((?:[A-Za-z]:[\\/])?[^:\p{Cc}]+):([1-9]\d{0,8}):(.*)$/u;

function matchLines(output: string): ShellResult | undefined {
    const lines = output.trimEnd().split('\n');
    const matches: Match[] = [];
    for (const line of lines) {
        const match = MATCH.exec(line);
        // With one input file rg may omit the filename, leaving a line number first.
        if (!match || /^\d+$/.test(match[1])) return undefined;
        const [, path, number, text] = match;
        if (matches.length < 8) matches.push({ path, line: number, text });
    }
    return { kind: 'matches', matches, count: lines.length };
}

function testCounts(output: string): ShellResult | undefined {
    const lines = output.split('\n');
    // In a multi-package run, several independent summaries can share stdout.
    const vitest = lines.filter(line => /^\s*Tests\s+\d.*\(\d+\)\s*$/.test(line));
    const bun = lines.filter(line => /^\s*\d+ (?:pass|fail|skip)\s*$/.test(line));
    if (vitest.length === 1 && !bun.length) {
        const count = (kind: string) => {
            const text = new RegExp(`(?:^|\\s)(\\d+) ${kind}(?:\\s|$)`).exec(vitest[0])?.[1];
            return text === undefined ? undefined : Number(text);
        };
        const passed = count('passed');
        const failed = count('failed');
        const skipped = count('skipped');
        if (passed !== undefined || failed !== undefined || skipped !== undefined)
            return { kind: 'tests', passed, failed, skipped };
    }
    const counts = new Map<string, number>();
    for (const line of bun) {
        const [value, kind] = line.trim().split(' ');
        if (counts.has(kind)) return undefined;
        counts.set(kind, Number(value));
    }
    if (!vitest.length && counts.has('pass') && counts.has('fail'))
        return { kind: 'tests', passed: counts.get('pass'), failed: counts.get('fail'), skipped: counts.get('skip') };
    return undefined;
}

/** Summaries are drawn only from one command's captured output. The raw text is always retained. */
export function shellResult(action: ShellAction, output: unknown): ShellResult | undefined {
    if (
        typeof output !== 'string' ||
        !output ||
        output.length > 64_000 ||
        /\p{Cc}/u.test(output.replace(/[\r\n\t]/g, ''))
    )
        return undefined;
    const text = output.replaceAll('\r\n', '\n');
    if (action.kind === 'search' && action.numberedMatches) return matchLines(text);
    if (
        action.kind === 'git-patch' &&
        text.startsWith('diff --git ') &&
        /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m.test(text)
    ) {
        const lines = output.split('\n');
        if (lines.length <= 500) return { kind: 'patch', lines };
    }
    if (action.kind === 'git-stat') {
        const match =
            /(?:^|\n) (\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?\s*$/.exec(text);
        if (match)
            return {
                kind: 'stat',
                files: Number(match[1]),
                added: Number(match[2] ?? 0),
                removed: Number(match[3] ?? 0),
            };
    }
    if (action.kind === 'test') return testCounts(text);
    return undefined;
}
