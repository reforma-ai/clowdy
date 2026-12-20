const RECAP_OPEN = ':::recap';
const RECAP_CLOSE = ':::';

/** A single trailing recap. Delimiters in fenced code are part of the message. */
export function extractRecap(
    text: string,
    streaming: boolean
): { body: string; recap: string; open: boolean } | undefined {
    if (!text.includes(RECAP_OPEN)) return;

    const lines = text.trimEnd().split(/\r?\n/);
    let fence: { marker: string; listIndent: number } | undefined;
    let start = -1;
    let end = lines.length;
    for (const [index, line] of lines.entries()) {
        // A fence opened inside a list item ends when the Markdown leaves that item.
        if (fence?.listIndent && line.trim() && line.search(/\S/) < fence.listIndent) fence = undefined;
        if (fence) {
            const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line.slice(fence.listIndent))?.[1];
            if (close?.[0] === fence.marker[0] && close.length >= fence.marker.length) fence = undefined;
            continue;
        }

        const opening = /^( {0,3}((?:[-+*]|\d{1,9}[.)])[ \t]+)?)(`{3,}|~{3,})(.*)$/.exec(line);
        if (opening && (opening[3][0] === '~' || !opening[4].includes('`'))) {
            fence = { marker: opening[3], listIndent: opening[2] ? opening[1].length : 0 };
            continue;
        }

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

export type RecapStatus = ' ' | '~' | 'x';

/** The checklist form is one status and a Markdown label per line. */
export function recapSteps(recap: string, streaming: boolean) {
    const lines = recap
        .trimEnd()
        .split(/\r?\n/)
        .filter(line => line.trim());
    // Avoid flashing the Markdown for a new row before its marker and text finish arriving.
    if (streaming && /^[ \t]*(?:[-+*](?:[ \t]*\[?(?:[ ~x]\]?)?)?|\[(?:[ ~x]\]?)?)[ \t]*$/i.test(lines.at(-1) ?? ''))
        lines.pop();

    const steps = [];
    for (const line of lines) {
        const step = /^[ \t]*(?:[-+*][ \t]*)?\[([ ~x])\][ \t]+(\S.*)$/i.exec(line);
        if (!step) return undefined;
        steps.push({ status: step[1].toLowerCase() as RecapStatus, text: step[2] });
    }
    return steps;
}
