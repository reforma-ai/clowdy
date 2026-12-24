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
