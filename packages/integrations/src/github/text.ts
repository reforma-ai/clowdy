/*
 * What GitHub reads in a comment. Strangers write these, so the time it takes grows with the length and no faster. Reading everything as GitHub does would take its whole
 * parser, so each of the two readers errs to its safe side: a tag is heard only in plain words, and a reply leaves only code alone that is code for certain.
 */

/** The code of a list item can begin on the line of its marker. */
const FENCE = /^( {0,3}(?:(?:[-+*]|\d{1,9}[.)]) {1,4})*)(?:(`{3,})[^`]*|(~{3,}).*)$/s;
const FENCE_END = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const QUOTE = /^ {0,3}>/;
const SPACES = /^[ \t]*/;

const linesOf = (text: string) => text.split(/(?<=\n|\r(?!\n))/);
const bare = (line: string) => line.replace(/[\r\n]+$/, '');
const widthOf = (spaces: string) => [...spaces].reduce((width, each) => width + (each === '\t' ? 4 : 1), 0);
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
            const open = text.indexOf('<!--', look);
            if (open === -1 || open >= next) break;
            while (span < spans.length && at + spans[span]!.to <= open) span++;
            if (span < spans.length && at + spans[span]!.from <= open) {
                look = at + spans[span]!.to;
                continue;
            }
            const close = text.indexOf('-->', open + 4);
            if (close === -1) {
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

/** The words of a comment that speak to somebody: without code, quotes and HTML comments. A space stands for what was taken out, so the words around it do not grow together. */
function spokenOf(text: string): string {
    let spoken = '';
    let prose = '';
    const end = () => {
        spoken += `${withoutSpans(prose)} `;
        prose = '';
    };
    let fence: ReturnType<typeof fenceOf>;
    for (const whole of linesOf(withoutComments(text))) {
        const line = bare(whole);
        const before = fence;
        fence = fence ? afterLine(fence, line) : fenceOf(line);
        const isLeft = before && !fence && !closes(line.trimStart(), before.mark);
        if ((before && !isLeft) || fence || QUOTE.test(line) || line.trim() === '') end();
        else prose += whole;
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
