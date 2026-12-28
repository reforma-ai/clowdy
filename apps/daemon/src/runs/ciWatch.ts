/** A run an agent watches with `gh run watch`, as its command names it. */
export interface WatchedRun {
    /** Absent when the shell works it out (`gh run watch $(gh run list …)`) or the command names none. */
    id?: number;
    /** `[HOST/]OWNER/REPO`; the repository of the chat when absent. */
    repo?: string;
    /** For a run without an ID: how long before the command it can have started at most. The command starts it itself, or waits for one that something just before it started. */
    startedWithin?: number;
}

/** What stands for text the shell works out, and for text that is no word of a command. */
const UNKNOWN = '$';
/** Longer ones are files written from the shell. */
const MAX_COMMAND = 20_000;
/** What GitHub's clock and this one may differ by. */
const CLOCKS_MS = 30_000;
const JUST_BEFORE_MS = 120_000;

const SHELL = /(?:[\w./~-]*\/)?\b(?:ba|z|da)?sh\s+(?:-\w+\s+)+(?:'([^']*)'|"((?:\\.|[^"\\])*)")/g;
const BARE_SHELL = /^\s*(?:\S*\/)?(?:ba|z|da)?sh\s+(?:-\w+\s+)+(?=[^\s'"])/;
const HEREDOC = /<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n[ \t]*\2(?=\n|$)/g;
const QUOTED = /'[^']*'|"(?:\\.|[^"\\])*"/g;
const COMMENT = /(^|\s)#[^\n]*/g;
const REDIRECT = /\d*>{1,2}\s*&?\s*[^\s;&|()]+/g;
const SUBSTITUTION = /\$\([^()]*\)|`[^`\n]*`/g;
/** `gh run watch` where a command starts, and its words up to the end of the command. */
const WATCH =
    /(?:^|[\n;&|({`!]|\b(?:if|elif|while|until|then|do|else|time|exec|nohup|command|sudo|env|rtk|xargs[^\n;&|]*?|timeout(?:\s+-\S+(?:\s+\d\S*(?=\s+\d))?)*\s+\d\S*)\s)[ \t]*(?:\w+=\S*[ \t]+)*(?:[\w./~-]*\/)?gh(?:\.exe)?((?:[ \t]+(?:-R|--repo)[ \t=]\S+)?)[ \t]+run[ \t]+watch(?=$|[\s;&|)`])([^\n;&|)`]*)/g;
const REPO = /(?:^|\s)(?:-R|--repo)(?:=|\s+)?(\S+)/;
const REPO_NAME = /^(?:[\w.-]+\/)?[\w.-]+\/[\w.-]+$/;
const WITH_VALUE = new Set(['-i', '--interval', '-R', '--repo']);
/** Commands that start a run of their own. */
const STARTS = /\bgit\b[^\n;&|]*\bpush\b|\bgh\s+(?:pr\s+merge|workflow\s+run|release\s+create)\b/;

/** The runs a shell command watches. Text that only mentions the command (a search, a commit message) watches none. */
export function watchedRuns(command: string): WatchedRun[] {
    if (command.length > MAX_COMMAND || !/\brun\s+watch\b/.test(command)) return [];

    let plain = command
        .replace(/\\\r?\n/g, ' ')
        .replace(HEREDOC, '')
        .replace(SHELL, (_, single?: string, double?: string) => `\n${single ?? double}\n`)
        .replace(BARE_SHELL, '')
        .replace(QUOTED, quoted => (/\s/.test(quoted) ? UNKNOWN : quoted.slice(1, -1)))
        .replace(COMMENT, '$1')
        .replace(REDIRECT, ' ');

    // From the inside out. One that holds the command itself stays (`log=$(gh run watch 1)`).
    for (let before = ''; before !== plain; ) {
        before = plain;
        plain = plain.replace(SUBSTITUTION, inner => (/\brun\s+watch\b/.test(inner) ? inner : UNKNOWN));
    }

    return [...plain.matchAll(WATCH)].flatMap((match): WatchedRun[] => {
        const args = `${match[1]} ${match[2]}`;
        const named = REPO.exec(args)?.[1];
        const repo = named && REPO_NAME.test(named) ? named : undefined;
        const id = idIn(args.trim().split(/\s+/));

        // An ID is of one repository only, so one that is not of the chat's is just not found. Without it a wrong repository would show another run.
        if (/(?:^|\s)--help(?:\s|$)/.test(args) || (id === undefined && named !== repo)) return [];
        if (id !== undefined) return [{ id, ...(repo && { repo }) }];

        const earlier = plain.slice(0, match.index);
        const startedWithin = STARTS.test(earlier) ? CLOCKS_MS : /\bsleep\s/.test(earlier) ? JUST_BEFORE_MS : undefined;

        return [{ ...(repo && { repo }), ...(startedWithin !== undefined && { startedWithin }) }];
    });
}

function idIn(words: string[]): number | undefined {
    for (let i = 0; i < words.length; i++) {
        const word = words[i]!;

        if (WITH_VALUE.has(word)) i++;
        else if (/^\d+$/.test(word)) return Number(word);
    }

    return undefined;
}
