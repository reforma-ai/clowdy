import { type QuoteFenceState, scanQuotedFenceLine } from '../personMarkdown';

/** An ordered list item that does not start at 1, at most three spaces in: `3. Text`, `12) Text`. */
const LATE_ORDERED_ITEM = /^ {0,3}(?!0*1[.)])\d{1,3}[.)][ \t]+\S/;
/** A list item of any kind: the lines below it belong to its list. */
const LIST_ITEM = /^[ \t]*(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
/** The first line of something other than a plain paragraph: indented text, HTML or a quote. */
const NOT_PARAGRAPH = /^(?:[ \t]|[<>])/;

/**
 * Lets a numbered list that continues an earlier one start right under a line of text, as agents write it:
 *
 * ```md
 * **Section two**
 * 3. Third item
 * ```
 *
 * Markdown lets only a list starting at 1 interrupt a paragraph, so `3.` and the items after it would join the bold line as one run of text. A blank line goes
 * in before such an item when the lines above it, back to the last blank line, are a plain paragraph: not a list, indented text, HTML, a quote or code.
 */
export function separateOrderedLists(text: string): string {
    if (!/\n {0,3}\d{1,3}[.)][ \t]/.test(text)) return text;

    const out: string[] = [];
    let fence: QuoteFenceState | undefined;
    let above: 'blank' | 'paragraph' | 'other' = 'blank';

    for (const line of text.split('\n')) {
        const scanned = scanQuotedFenceLine(line, fence);
        // A fence is at most three spaces in; a deeper one is code or text, and never closes a block.
        const isFence = scanned.isFence && /^ {0,3}\S/.test(line.slice(scanned.prefix.length));

        if (scanned.inside) {
            if (isFence || scanned.fence) fence = scanned.fence;
            // After the closing fence the next line starts a block of its own.
            above = fence ? 'other' : 'blank';
        } else if (isFence) {
            fence = { marks: scanned.marks, quoteDepth: scanned.quoteDepth };
            above = 'other';
        } else if (line.trim() === '') {
            above = 'blank';
        } else {
            if (above === 'paragraph' && LATE_ORDERED_ITEM.test(line)) out.push('');
            if (LIST_ITEM.test(line) || (above === 'blank' && NOT_PARAGRAPH.test(line))) above = 'other';
            else if (above === 'blank') above = 'paragraph';
        }

        out.push(line);
    }

    return out.join('\n');
}
