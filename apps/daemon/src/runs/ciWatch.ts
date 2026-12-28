/** A run an agent watches with `gh run watch`, or the pipeline of a branch with `glab ci status --wait`, as its command names it. */
export interface WatchedRun {
    /** Absent when the shell works it out (`gh run watch $(gh run list …)`) or the command names none. */
    id?: number;
    /** `[HOST/]OWNER/REPO`, on GitLab with all its groups and `HOST` in `host`; the repository of the chat when absent. */
    repo?: string;
    /** It is on GitLab, where a branch is watched and not a run. */
    gitlab?: true;
    host?: string;
    /** The branch on GitLab; the one the chat is on when absent. */
    branch?: string;
    /** For a run without an ID: how long before the command it can have started at most. The command starts it itself, or waits for one that something just before it started. */
    startedWithin?: number;
}

/** What stands for text the shell works out, and for text that is no word of a command. */
const UNKNOWN = '$';
/** What stands for the branch the shell is on. No branch can have this name. */
const HERE = '@';
const CURRENT_BRANCH = /"?\$\(\s*git\s+(?:branch\s+--show-current|rev-parse\s+--abbrev-ref\s+HEAD)\s*\)"?/g;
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
/** Where a command starts, with what may stand before its name. */
const START =
    /(?:^|[\n;&|({`!]|\b(?:if|elif|while|until|then|do|else|time|exec|nohup|command|sudo|env|rtk|xargs[^\n;&|]*?|timeout(?:\s+-\S+(?:\s+\d\S*(?=\s+\d))?)*\s+\d\S*)\s)[ \t]*(?:\w+=\S*[ \t]+)*(?:[\w./~-]*\/)?/
        .source;
/** The words up to the end of a command. */
const REST = /(?=$|[\s;&|)`])([^\n;&|)`]*)/.source;
const WATCH = new RegExp(
    `${START}${/gh(?:\.exe)?((?:[ \t]+(?:-R|--repo)[ \t=]\S+)?)[ \t]+run[ \t]+watch/.source}${REST}`,
    'g'
);
const GITLAB_WATCH = new RegExp(
    `${START}${/glab(?:\.exe)?((?:[ \t]+(?:-R|--repo)[ \t=]\S+)?)[ \t]+(?:ci|pipe|pipeline)[ \t]+status/.source}${REST}`,
    'g'
);
/** `glab ci status` without one of these prints where the pipeline stands and ends. */
const GOES_ON = /(?:^|\s)(?:--live|--wait|-[clw]*[lw][clw]*)(?=\s|$)/;
const BRANCH = /(?:^|\s)(?:-b|--branch)(?:=|\s+)?(\S+)/;
const MENTIONS = /\brun\s+watch\b|\b(?:ci|pipe|pipeline)\s+status\b/;
const REPO = /(?:^|\s)(?:-R|--repo)(?:=|\s+)?(\S+)/;
const REPO_NAME = /^(?:[\w.-]+\/)?[\w.-]+\/[\w.-]+$/;
const WITH_VALUE = new Set(['-i', '--interval', '-R', '--repo']);
/** Commands that start a run of their own. */
const STARTS =
    /\bgit\b[^\n;&|]*\bpush\b|\bgh\s+(?:pr\s+merge|workflow\s+run|release\s+create)\b|\bglab\s+(?:mr\s+merge|(?:ci|pipe|pipeline)\s+run|release\s+create)\b/;

/** The runs a shell command watches. Text that only mentions the command (a search, a commit message) watches none. */
export function watchedRuns(command: string): WatchedRun[] {
    if (command.length > MAX_COMMAND || !MENTIONS.test(command)) return [];

    let plain = command
        .replace(/\\\r?\n/g, ' ')
        .replace(HEREDOC, '')
        .replace(SHELL, (_, single?: string, double?: string) => `\n${single ?? double}\n`)
        .replace(BARE_SHELL, '')
        .replace(CURRENT_BRANCH, HERE)
        .replace(QUOTED, quoted => (/\s/.test(quoted) ? UNKNOWN : quoted.slice(1, -1)))
        .replace(COMMENT, '$1')
        .replace(REDIRECT, ' ');

    // From the inside out. One that holds the command itself stays (`log=$(gh run watch 1)`).
    for (let before = ''; before !== plain; ) {
        before = plain;
        plain = plain.replace(SUBSTITUTION, inner => (MENTIONS.test(inner) ? inner : UNKNOWN));
    }

    /** For what has no ID: how long before the command at `index` it can have started. */
    const recent = (index: number): Pick<WatchedRun, 'startedWithin'> => {
        const earlier = plain.slice(0, index);
        const startedWithin = STARTS.test(earlier) ? CLOCKS_MS : /\bsleep\s/.test(earlier) ? JUST_BEFORE_MS : undefined;

        return startedWithin === undefined ? {} : { startedWithin };
    };

    const gitlab = [...plain.matchAll(GITLAB_WATCH)].flatMap((match): WatchedRun[] => {
        const args = `${match[1]} ${match[2]}`;
        const named = REPO.exec(args)?.[1];
        const repo = named === undefined ? {} : gitLabRepo(named);
        const branch = BRANCH.exec(args)?.[1];

        if (!repo || !GOES_ON.test(args) || /(?:^|\s)(?:--help|-h)(?:\s|$)/.test(args)) return [];

        // Another branch than the one meant would show another pipeline.
        if (branch?.includes(UNKNOWN)) return [];

        return [{ gitlab: true, ...repo, ...(branch && branch !== HERE && { branch }), ...recent(match.index) }];
    });
    const github = [...plain.matchAll(WATCH)].flatMap((match): WatchedRun[] => {
        const args = `${match[1]} ${match[2]}`;
        const named = REPO.exec(args)?.[1];
        const repo = named && REPO_NAME.test(named) ? named : undefined;
        const id = idIn(args.trim().split(/\s+/));

        // An ID is of one repository only, so one that is not of the chat's is just not found. Without it a wrong repository would show another run.
        if (/(?:^|\s)--help(?:\s|$)/.test(args) || (id === undefined && named !== repo)) return [];
        if (id !== undefined) return [{ id, ...(repo && { repo }) }];

        return [{ ...(repo && { repo }), ...recent(match.index) }];
    });

    return [...github, ...gitlab];
}

/** A repository as `glab -R` takes it: `GROUP/REPO` with any number of groups, or an address. */
function gitLabRepo(named: string): Pick<WatchedRun, 'repo' | 'host'> | undefined {
    const [, host, path = named] = /^https:\/\/([\w.:-]+)\/(.+)$/.exec(named) ?? [];
    const repo = path.replace(/\/$/, '').replace(/\.git$/, '');

    return /^[\w.-]+(?:\/[\w.-]+)+$/.test(repo) ? { repo, ...(host && { host }) } : undefined;
}

function idIn(words: string[]): number | undefined {
    for (let i = 0; i < words.length; i++) {
        const word = words[i]!;

        if (WITH_VALUE.has(word)) i++;
        else if (/^\d+$/.test(word)) return Number(word);
    }

    return undefined;
}
