/** A part of a comment. `isProse`: GitHub reads names in it. Otherwise it is code, a quote or an HTML comment. */
interface Part {
    text: string;
    isProse: boolean;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** Every part of a comment in its order, so together they are the comment. Strangers write these, so the time it takes grows with the length and no faster. */
function partsOf(text: string): Part[] {
    const parts: Part[] = [];
    let prose = '';
    const other = (code: string) => {
        parts.push(...withoutSpans(prose), { text: code, isProse: false });
        prose = '';
    };
    let fence: string | undefined;
    for (const line of text.split(/(?<=\n)/)) {
        const mark = FENCE.exec(line)?.[1];
        if (fence !== undefined) {
            if (mark?.startsWith(fence) && line.trim() === mark) fence = undefined;
            other(line);
        } else if (mark && !(mark[0] === '`' && line.trim().slice(mark.length).includes('`'))) {
            fence = mark;
            other(line);
        } else if (/^ {0,3}>/.test(line)) other(line);
        else prose += line;
    }
    parts.push(...withoutSpans(prose));
    return parts;
}

/** Takes HTML comments and code between backticks out of prose. */
function withoutSpans(text: string): Part[] {
    const runs = [...text.matchAll(/`+|<!--/g)];
    /** For each run of backticks, the next one of the same length, which closes it. */
    const closing = new Map<number, number>();
    const later = new Map<number, number>();
    for (let at = runs.length - 1; at >= 0; at--) {
        const [mark] = runs[at]!;
        if (mark === '<!--') continue;
        const next = later.get(mark.length);
        if (next !== undefined) closing.set(at, next);
        later.set(mark.length, at);
    }
    const parts: Part[] = [];
    let from = 0;
    let isEndless = false;
    for (const [at, run] of runs.entries()) {
        if (run.index < from) continue;
        let end: number;
        if (run[0] === '<!--') {
            if (isEndless) continue;
            const close = text.indexOf('-->', run.index + 4);
            isEndless = close === -1;
            end = isEndless ? text.length : close + 3;
        } else {
            const close = closing.get(at);
            if (close === undefined) continue;
            end = runs[close]!.index + run[0].length;
        }
        parts.push(
            { text: text.slice(from, run.index), isProse: true },
            { text: text.slice(run.index, end), isProse: false }
        );
        from = end;
    }
    parts.push({ text: text.slice(from), isProse: true });
    return parts;
}

/** Whether somebody tags `@name` in a comment, as a word of its own and not in code, a quote or an HTML comment. */
export function isTagged(text: string, name: string): boolean {
    const tag = new RegExp(`(?<![\\p{L}\\p{N}_@/.-])@${name}(?![\\p{L}\\p{N}_/-])`, 'iu');
    // A space stands for what was taken out, so the words around it do not grow together.
    return tag.test(
        partsOf(text)
            .map(part => (part.isProse ? part.text : ' '))
            .join('')
    );
}

/** Invisible, and enough for GitHub and its bots to read no name and no command. */
const BREAK = '\u200B';

/** The same words, which call nobody and command no bot. Code stays as it is, since nothing is read there. */
export const quiet = (text: string): string =>
    partsOf(text)
        .map(part =>
            part.isProse
                ? part.text.replace(/@(?=[\p{L}\p{N}])/gu, `@${BREAK}`).replace(/^(\s*)\/(?=\p{L})/gmu, `$1/${BREAK}`)
                : part.text
        )
        .join('');
