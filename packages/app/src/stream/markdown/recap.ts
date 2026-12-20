const RECAP_OPEN = ':::recap';
const RECAP_CLOSE = ':::';

type Fence = { marker: string; listIndent: number };

function stepFence(line: string, current: Fence | undefined): { fence: Fence | undefined; fenced: boolean } {
    let fence = current;
    // A fence opened inside a list item ends when the Markdown leaves that item.
    if (fence?.listIndent && line.trim() && line.search(/\S/) < fence.listIndent) fence = undefined;
    if (fence) {
        const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line.slice(fence.listIndent))?.[1];
        if (close?.[0] === fence.marker[0] && close.length >= fence.marker.length) fence = undefined;
        return { fence, fenced: true };
    }

    const opening = /^( {0,3}((?:[-+*]|\d{1,9}[.)])[ \t]+)?)(`{3,}|~{3,})(.*)$/.exec(line);
    if (opening && (opening[3][0] === '~' || !opening[4].includes('`'))) {
        return { fence: { marker: opening[3], listIndent: opening[2] ? opening[1].length : 0 }, fenced: true };
    }
    return { fence: undefined, fenced: false };
}

/** A single trailing recap. Delimiters in fenced code are part of the message. */
export function extractRecap(
    text: string,
    streaming: boolean
): { body: string; recap: string; open: boolean } | undefined {
    if (!text.includes(RECAP_OPEN)) return;

    const lines = text.trimEnd().split(/\r?\n/);
    let fence: Fence | undefined;
    let start = -1;
    let end = lines.length;
    for (const [index, line] of lines.entries()) {
        const next = stepFence(line, fence);
        fence = next.fence;
        if (next.fenced) continue;

        const marker = line.trimEnd();
        if (marker === RECAP_OPEN) start = index;
        if (marker === RECAP_CLOSE && start !== -1) {
            if (index === lines.length - 1) end = index;
            else start = -1;
        }
    }

    const open = end === lines.length;
    if (start === -1 || (open && !streaming)) return;
    if (open && !fence && /^:{1,2}$/.test(lines[end - 1])) end--;
    return {
        body: lines.slice(0, start).join('\n').trimEnd(),
        recap: lines.slice(start + 1, end).join('\n'),
        open,
    };
}

export type RecapStatus = 'todo' | 'progress' | 'done';
export type RecapStep = { status: RecapStatus; text: string };
export type RecapBlock = { type: 'steps'; steps: RecapStep[] } | { type: 'markdown'; text: string };

const STATUS_MAP: Record<string, RecapStatus> = {
    done: 'done',
    x: 'done',
    progress: 'progress',
    '~': 'progress',
    todo: 'todo',
    ' ': 'todo',
};

const STATUS_TOKENS = Object.keys(STATUS_MAP);
const STEP_LINE_RE = /^[ \t]*(?:[-+*][ \t]*)?\[(done|progress|todo|[ ~x])\][ \t]+(\S.*)$/i;

function isPartialBracket(text: string): boolean {
    if (!text.startsWith('[')) return false;
    if (text === '[') return true;
    const inner = (text.endsWith(']') ? text.slice(1, -1) : text.slice(1)).toLowerCase();
    return text.endsWith(']') ? inner in STATUS_MAP : STATUS_TOKENS.some(token => token.startsWith(inner));
}

function isPartialStepMarker(line: string): boolean {
    const trimmed = line.trim();
    if (!trimmed) return false;
    const bullet = /^[-+*](?:[ \t]+(.*))?$/.exec(trimmed);
    if (bullet) return !bullet[1] || isPartialBracket(bullet[1]);
    return isPartialBracket(trimmed);
}

/** Split a recap into checklist runs (rendered with status icons) and surrounding Markdown blocks. */
export function recapBlocks(recap: string, streaming: boolean): RecapBlock[] {
    const trimmed = recap.trimEnd();
    if (!trimmed) return [];

    const lines = trimmed.split(/\r?\n/);
    const blocks: RecapBlock[] = [];
    let steps: RecapStep[] = [];
    let markdown: string[] = [];
    let fence: Fence | undefined;

    const flushSteps = () => {
        if (steps.length === 0) return;
        blocks.push({ type: 'steps', steps });
        steps = [];
    };

    const flushMarkdown = () => {
        while (markdown.length > 0 && !markdown[0].trim()) markdown.shift();
        while (markdown.length > 0 && !markdown.at(-1)!.trim()) markdown.pop();
        if (markdown.length > 0) blocks.push({ type: 'markdown', text: markdown.join('\n') });
        markdown = [];
    };

    for (const [index, line] of lines.entries()) {
        const next = stepFence(line, fence);
        fence = next.fence;
        if (next.fenced) {
            flushSteps();
            markdown.push(line);
            continue;
        }

        const step = STEP_LINE_RE.exec(line);
        if (step) {
            flushMarkdown();
            steps.push({ status: STATUS_MAP[step[1].toLowerCase()], text: step[2] });
            continue;
        }

        // Avoid flashing a partial checklist marker before its row text finishes streaming.
        if (streaming && index === lines.length - 1 && isPartialStepMarker(line)) continue;

        // Blank lines between checklist items keep them in one list; before prose they drop cleanly.
        if (!line.trim() && steps.length > 0) continue;

        flushSteps();
        markdown.push(line);
    }

    flushSteps();
    flushMarkdown();
    return blocks;
}
