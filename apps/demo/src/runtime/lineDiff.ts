/** How many lines a change adds and removes, as `git diff --numstat` counts them. Files of the demo are short, so the plain table is enough. */
export function lineDiff(before: string | null, after: string | null): { additions: number; deletions: number } {
    const lines = (text: string | null) => (text ? text.replace(/\n$/, '').split('\n') : []);
    const [a, b] = [lines(before), lines(after)];
    let row = new Array<number>(b.length + 1).fill(0);

    for (const line of a) {
        const next = [0];

        for (let index = 0; index < b.length; index++)
            next.push(line === b[index] ? row[index]! + 1 : Math.max(row[index + 1]!, next[index]!));

        row = next;
    }

    const kept = row[b.length]!;

    return { additions: b.length - kept, deletions: a.length - kept };
}
