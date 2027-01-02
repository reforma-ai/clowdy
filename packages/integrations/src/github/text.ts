/*
 * What GitHub reads in a comment. Strangers write these, so the time it takes grows with the length and no faster. Reading everything as GitHub does would take its whole
 * parser, so each of the two readers errs to its safe side: a tag is heard only in plain words, and a reply leaves only code alone that is code for certain.
 */

/** The code of a list item can begin on the line of its marker. */
const FENCE = /^( {0,3}(?:(?:[-+*]|\d{1,9}[.)]) {1,4})*)(?:(`{3,})[^`]*|(~{3,}).*)$/s;
const FENCE_END = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
/** Also one in a list item. Further in it would be code, which speaks to nobody either. */
const QUOTE = /^[ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*>/;
/** What is further in after one of these begins code, since no words go on. */
const HEADING = /^[ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*#{1,6}(?:[ \t]|$)/;
const RULE = /^[ \t]*([-_*])(?:[ \t]*\1){2,}[ \t]*$/;
const EMPTY_ITEM = /^[ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*(?:[-+*]|\d{1,9}[.)])[ \t]*$/;
const UNDERLINE = /^[ \t]*(?:-+|=+)[ \t]*$/;
const MARKER = /(?:[-+*]|(\d{1,9})[.)])(?=[ \t]|$)/y;
const SPACES = /^[ \t]*/;

const linesOf = (text: string) => text.split(/(?<=\n|\r(?!\n))/);
const bare = (line: string) => line.replace(/[\r\n]+$/, '');
/** Lists that go further in than this are taken for no deeper, which bounds the time for each line. */
const MAX_DEPTH = 100;

/** The column after these spaces, which begin at column `from`. A tab goes to the next multiple of four. */
const widthOf = (spaces: string, from = 0) =>
    [...spaces].reduce((width, each) => width + (each === '\t' ? 4 - (width % 4) : 1), from);
const closes = (line: string, fence: string) => FENCE_END.exec(line)?.[1]?.startsWith(fence) === true;

/** Code between backticks: for each run of them, the next one of the same length closes it. */
function spansOf(text: string): { spans: { from: number; to: number }[]; isOpen: boolean } {
    const runs = [...text.matchAll(/`+/g)];
    const closing = new Map<number, number>();
    const later = new Map<number, number>();
    for (let at = runs.length - 1; at >= 0; at--) {
        const { length } = runs[at]![0];
        const next = later.get(length);
        if (next !== undefined) closing.set(at, next);
        later.set(length, at);
    }
    const spans = [];
    let isOpen = false;
    for (let at = 0; at < runs.length; at++) {
        const end = closing.get(at);
        if (end === undefined) isOpen = true;
        else {
            spans.push({ from: runs[at]!.index, to: runs[end]!.index + runs[end]![0].length });
            at = end;
        }
    }
    return { spans, isOpen };
}

const withoutSpans = (text: string) => {
    let words = '';
    let from = 0;
    for (const span of spansOf(text).spans) {
        words += `${text.slice(from, span.from)} `;
        from = span.to;
    }
    return words + text.slice(from);
};

/** HTML comments go first, since one can have quotes and fences in it. One inside code is code. */
function withoutComments(text: string): string {
    let kept = '';
    /** Where the words that are not kept yet begin. */
    let from = 0;
    let fence: ReturnType<typeof fenceOf>;
    const ends = /\r\n|\n|\r/g;
    /** No comment closes any more from here on, so none is looked for again. */
    let isLastOpen = false;
    for (let at = 0; at < text.length; ) {
        ends.lastIndex = at;
        const next = ends.exec(text) ? ends.lastIndex : text.length;
        const line = bare(text.slice(at, next));
        // What follows a comment in its last line begins no fence.
        if (at !== from || at === 0) {
            const before = fence;
            fence = fence ? afterLine(fence, line) : fenceOf(line);
            if (before || fence) {
                at = next;
                continue;
            }
        }
        const { spans } = line.includes('<!--') ? spansOf(line) : { spans: [] };
        let span = 0;
        let look = at;
        while (look < next) {
            // Only in this line: a search through all that follows, for every line, would take the square of the length.
            const found = line.indexOf('<!--', look - at);
            if (found === -1) break;
            const open = at + found;
            while (span < spans.length && at + spans[span]!.to <= open) span++;
            if (span < spans.length && at + spans[span]!.from <= open) {
                look = at + spans[span]!.to;
                continue;
            }
            const close = isLastOpen ? -1 : text.indexOf('-->', open + 4);
            if (close === -1) {
                isLastOpen = true;
                // At the start of a line it hides all that follows. Inside one it is four characters.
                if (/^ {0,3}$/.test(line.slice(0, open - at))) return kept + text.slice(from, at);
                break;
            }
            kept += `${text.slice(from, open)} `;
            from = close + 3;
            look = from;
        }
        at = Math.max(next, from);
    }
    return kept + text.slice(from);
}

function fenceOf(line: string): { mark: string; indent: number } | undefined {
    const [, lead, ticks, tildes] = FENCE.exec(line) ?? [];
    const mark = ticks ?? tildes;
    return mark ? { mark, indent: /\S/.test(lead!) ? lead!.length : 0 } : undefined;
}

/** The fence, as long as it goes on after this line of it. The code of a list item also ends with the item. */
function afterLine(fence: { mark: string; indent: number }, line: string) {
    const spaces = SPACES.exec(line)![0];
    const isOutside = fence.indent > 0 && line.trim() !== '' && widthOf(spaces) < fence.indent;
    if (isOutside) return fenceOf(line);
    const inside = fence.indent > 0 ? line.slice(spaces.length) : line;
    return closes(inside, fence.mark) ? undefined : fence;
}

/**
 * Follows the list items that lines are in, since how far in a line is code depends on them. Answers for each line that is not blank whether it begins an item and whether it is code.
 * `goesOn` says that it can belong to the words before it, and those cannot become code.
 */
function indentation() {
    /** Where the words of each open item begin, the outermost first. */
    const items: number[] = [];
    const open = (width: number) => {
        if (items.length < MAX_DEPTH) items.push(width);
    };
    return (line: string, goesOn: boolean, isRule: boolean): { isItem: boolean; isCode: boolean } => {
        let at = SPACES.exec(line)![0].length;
        let column = widthOf(line.slice(0, at));
        const isIn = (width: number) => width <= column;
        const base = items.findLast(isIn) ?? 0;
        MARKER.lastIndex = at;
        let marker = column - base < 4 && !isRule ? MARKER.exec(line) : null;
        // In the middle of words only a bullet or the number one begins a list.
        if (goesOn && items.length === 0 && marker?.[1] !== undefined && Number(marker[1]) !== 1) marker = null;
        if (goesOn && !marker) return { isItem: false, isCode: false };
        while (items.length > 0 && !isIn(items.at(-1)!)) items.pop();
        if (!marker) return { isItem: false, isCode: column - base >= 4 };
        for (; marker; marker = MARKER.exec(line)) {
            const end = column + marker[0].length;
            at += marker[0].length;
            const spaces = /[ \t]*/y;
            spaces.lastIndex = at;
            const gap = spaces.exec(line)![0];
            at += gap.length;
            column = widthOf(gap, end);
            const isEmpty = at === line.length;
            if (isEmpty || column - end > 4) {
                open(end + 1);
                return { isItem: true, isCode: !isEmpty };
            }
            open(column);
            MARKER.lastIndex = at;
        }
        return { isItem: true, isCode: false };
    };
}

/** The words of a comment that speak to somebody: without code, quotes and HTML comments. A space stands for what was taken out, so the words around it do not grow together. */
function spokenOf(text: string): string {
    let spoken = '';
    let prose = '';
    const end = () => {
        spoken += `${withoutSpans(prose)} `;
        prose = '';
    };
    const indentationOf = indentation();
    let fence: ReturnType<typeof fenceOf>;
    for (const whole of linesOf(withoutComments(text))) {
        const line = bare(whole);
        const before = fence;
        fence = fence ? afterLine(fence, line) : fenceOf(line);
        const isLeft = before && !fence && !closes(line.trimStart(), before.mark);
        if ((before && !isLeft) || line.trim() === '') {
            end();
            continue;
        }
        const isRule = RULE.test(line) || (prose !== '' && UNDERLINE.test(line));
        const isBreak = isRule || HEADING.test(line) || EMPTY_ITEM.test(line);
        const isSkipped = fence !== undefined || QUOTE.test(line);
        const { isItem, isCode } = indentationOf(line, prose !== '' && !isBreak && !isSkipped, isRule);
        if (isItem || isSkipped || isCode) end();
        if (!isSkipped && !isCode) prose += whole;
        if (isBreak) end();
    }
    end();
    return spoken;
}

/** Whether somebody tags `@name` in a comment, as a word of its own and not in code, a quote or an HTML comment. */
export function isTagged(text: string, name: string): boolean {
    return new RegExp(`(?<![\\p{L}\\p{N}_@/.-])@${name}(?![\\p{L}\\p{N}_/-])`, 'iu').test(spokenOf(text));
}

/** Invisible, and enough for GitHub and its bots to read no name and no command. */
const BREAK = '\u200B';
/** An `@` can also be written as the entity of it, and so can the letter that follows. */
const quietWords = (text: string) =>
    text.replace(/&(?:#0{0,5}64|#x0{0,4}40|commat);|@(?=[\p{L}\p{N}&])/giu, `@${BREAK}`);
/** In a line with one of these a backtick can belong to a link, a tag, a formula or a cell, or be a mere character. */
const UNSURE = /[\\<|\]$]|:\/\/|www\./i;

/**
 * The same words, which call nobody and command no bot. Code stays as it is when it is closed and nothing around it can turn it into words. Everything else, so also a quote and
 * an HTML comment, is taken for words: an invisible character too many does no harm there.
 */
export function quiet(text: string): string {
    const lines = linesOf(text);
    /** From a line on that could begin HTML or the code of a list item, where a fence ends is not certain any more. */
    const unsure = lines.findIndex(line => /^[ \t>]*</.test(line) || (fenceOf(bare(line)) && !/^[`~]/.test(line)));
    const end = unsure === -1 ? lines.length : unsure;
    let isSure = true;
    let result = '';
    for (let at = 0; at < lines.length; at++) {
        const line = lines[at]!;
        const fence = at < end ? fenceOf(bare(line)) : undefined;
        if (fence) {
            let close = at + 1;
            while (close < lines.length && !closes(bare(lines[close]!), fence.mark)) close++;
            if (close === lines.length) return result + lines.slice(at).map(quietLine).join('');
            result += lines.slice(at, close + 1).join('');
            at = close;
            isSure = true;
            continue;
        }
        if (line.trim() === '') isSure = true;
        const { spans, isOpen } = spansOf(line);
        if (UNSURE.test(line) || isOpen) isSure = false;
        if (at >= end || !isSure || spans.length === 0) {
            result += quietLine(line);
            continue;
        }
        let words = '';
        let from = 0;
        for (const span of spans) {
            words += quietWords(line.slice(from, span.from)) + line.slice(span.from, span.to);
            from = span.to;
        }
        result += quietCommand(words + quietWords(line.slice(from)));
    }
    return result;
}

const quietCommand = (line: string) => line.replace(/^([^\S\r\n]*)\/(?=\p{L})/u, `$1/${BREAK}`);
const quietLine = (line: string) => quietCommand(quietWords(line));
