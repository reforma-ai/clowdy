import { isKnownFileExtension } from '@clowdy/lib';

import { isDirectoryPath, isWorkspaceRoot } from './chipPath';

export type CodeFenceInfo =
    | { kind: 'language'; language: string }
    | { kind: 'file'; path: string; startLine?: number; endLine?: number };

function fenceInfoString(className?: string): string | undefined {
    return className?.match(/language-(.+)/)?.[1];
}

/** Strip optional `@` prefix from chat file references (`@app/page.tsx`). */
export function normalizeFileReferencePath(text: string): string {
    return text.trim().replace(/^@+/, '');
}

export function parseCodeFenceInfo(className?: string): CodeFenceInfo {
    const info = fenceInfoString(className);

    if (!info) {
        return { kind: 'language', language: 'text' };
    }

    const rangeMatch = info.match(/^(\d+):(\d+):(.+)$/);

    if (rangeMatch) {
        return {
            kind: 'file',
            path: normalizeFileReferencePath(rangeMatch[3]),
            startLine: Number(rangeMatch[1]),
            endLine: Number(rangeMatch[2]),
        };
    }

    const path = normalizeFileReferencePath(info);

    if (isFilePathLike(path)) {
        return { kind: 'file', path };
    }

    return { kind: 'language', language: info };
}

const SHELL_LANGUAGES = new Set(['bash', 'sh', 'shell', 'zsh', 'fish', 'powershell', 'pwsh', 'ps1', 'cmd', 'bat']);

/** Whether an agent marked a fenced shell command as one the person can run with a click: ` ```bash run `. The daemon's system prompt tells agents of the mark. */
export function isRunnableFence(language: string, meta?: string): boolean {
    return SHELL_LANGUAGES.has(language.toLowerCase()) && (meta?.trim().split(/\s+/).includes('run') ?? false);
}

/**
 * The code of the fence a text ends inside of, or nothing when every fence is closed. Markdown draws both alike, so an answer that was stopped halfway through a command would look like one
 * with the whole of it. Fences in lists and quotes count at any depth.
 */
export function unclosedFence(text: string): string | undefined {
    let marker: string | undefined;
    let code: string[] = [];

    for (const line of text.split(/\r?\n/)) {
        if (marker === undefined) {
            const opening = /^\s*(?:(?:[-+*>]|\d{1,9}[.)])\s*)*(`{3,}|~{3,})(.*)$/.exec(line);

            if (opening && (opening[1]![0] === '~' || !opening[2]!.includes('`'))) {
                marker = opening[1]!;
                code = [];
            }
        } else {
            const closing = /^[\s>]*(`{3,}|~{3,})\s*$/.exec(line)?.[1];

            if (closing?.[0] === marker[0] && closing.length >= marker.length) marker = undefined;
            else code.push(line);
        }
    }

    return marker === undefined ? undefined : code.join('\n');
}

/** Whether two pieces of code are the same but for the indents and quote marks of the list or quote they stand in. */
export function isSameCode(a: string, b: string): boolean {
    const bare = (code: string) => code.replace(/[\s>]/g, '');

    return bare(a) === bare(b);
}

/** Glob path masks — inline code only, not file Chips. */
function isGlobPattern(text: string): boolean {
    return /[*?[\]{}]/.test(text);
}

/** A standalone ellipsis marks an omitted path segment. */
export function hasPathEllipsis(path: string): boolean {
    return /(?:^|[/\\])(?:\.{3}|…)(?:$|[/\\])/.test(path);
}

/** Whether streamdown should render inline/fenced path citations as file Chips. */
export function isFilePathLike(text: string): boolean {
    const trimmed = normalizeFileReferencePath(text);

    if (!trimmed || trimmed === '/') {
        return false;
    }

    const rooted = /^(?:\/|\.\.?[/\\]|~[/\\]|[A-Za-z]:[/\\])/.test(trimmed);

    // Commands that mention a path (`ls dir/`, `grep x package.json`) are not citations.
    if (/\s/.test(trimmed)) {
        return false;
    }

    // An address (`http://localhost:5173/main.ts`) is not a file of the project.
    if (/^[a-z][a-z\d+.-]*(?:\(s\))?:\/\//i.test(trimmed)) {
        return false;
    }

    if (isGlobPattern(trimmed) || hasPathEllipsis(trimmed)) {
        return false;
    }

    if (isDirectoryPath(trimmed)) {
        const stem = trimmed.replace(/[/\\]+$/, '');

        // `./`, `/`, etc. are workspace roots — keep as inline code, not Chips.
        if (!stem || isWorkspaceRoot(stem)) {
            return false;
        }

        return true;
    }

    return rooted || isKnownFileExtension(trimmed);
}
