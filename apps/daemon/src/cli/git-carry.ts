import { resolve } from 'node:path';

/**
 * What an agent asked of git over the network, judged for a repository that is reached through the Clowdy GitHub App. There the daemon runs the command, with
 * arguments of its own: nothing of what the agent typed reaches the git that holds the credential, so only what the daemon can do as well is taken.
 * The wrapper on the agent's `PATH` (`shim.ts`) hands over `git push`, `git pull` and `git fetch`, and this file is the whole reading of them.
 */
export type CarriedCommand = 'push' | 'pull' | 'fetch';

/** The exit code of `clowdy git-carry` that says the command is not the daemon's: the wrapper then runs the real git. Git itself does not use it. */
export const CARRY_NATIVE = 86;

/** Set for an agent whose git hands over every push, pull and fetch, whatever it goes to: its Organization may have an access of its own. */
export const CARRY_GITHUB_ENV = 'CLOWDY_GIT_CARRY';

export interface GitInvocation {
    command: CarriedCommand;
    /** Where git works, after `-C`. */
    cwd: string;
    /** The repository when it is named apart from the folder (`--git-dir`, `GIT_DIR`). */
    gitDir?: string;
    /** The branch the command names; `HEAD` when it says so. */
    branch?: string;
    /** The settings of git that the command overrules with an option of its own (`--no-rebase`, `--ff`). */
    overrules?: ('rebase' | 'ff')[];
    /** The first thing of it that the daemon does not do, as it was typed. */
    unsupported?: string;
}

const COMMANDS = new Set<string>(['push', 'pull', 'fetch'] satisfies CarriedCommand[]);

/** Options before the command that change nothing the daemon would have to know. */
const PLAIN_GLOBALS = new Set(['--no-pager', '-P', '-p', '--paginate', '--no-optional-locks', '--no-advice']);
/** Options before the command that take the next word. */
const VALUE_GLOBALS = new Set(['-c', '--namespace', '--super-prefix', '--config-env', '--exec-path', '--attr-source']);

const OUTPUT = ['-q', '--quiet', '-v', '--verbose', '--progress', '--no-progress'];
/** What each command may be asked with: how much it prints, and what the daemon does anyway. */
const OPTIONS: Record<CarriedCommand, ReadonlySet<string>> = {
    push: new Set([...OUTPUT, '-u', '--set-upstream']),
    pull: new Set([...OUTPUT, '--no-rebase', '--ff', '--no-edit']),
    fetch: new Set(OUTPUT),
};

const HEADS = 'refs/heads/';
const short = (ref: string) => (ref.startsWith(HEADS) ? ref.slice(HEADS.length) : ref);

/** The branch of a refspec that sends or takes a branch under its own name, or nothing for any other. */
function ownBranch(refspec: string, command: CarriedCommand): string | undefined {
    if (!/^[^\s:+^~?*[\\]+(?::[^\s:+^~?*[\\]+)?$/.test(refspec)) return undefined;
    const [source, destination] = refspec.split(':') as [string, string?];
    if (destination === undefined) return short(source);
    // `HEAD:feat` is a push of the current branch when that is `feat`, which whoever knows the branch judges.
    if (command === 'push' && (source === 'HEAD' || short(source) === short(destination))) return short(destination);
    return undefined;
}

/** Reads the arguments of `git`. Nothing when they are not a push, a pull or a fetch, or only ask for help. */
export function parseGitInvocation(
    args: readonly string[],
    from: string,
    env: { gitDir?: string; workTree?: string } = {}
): GitInvocation | undefined {
    let cwd = from;
    let gitDir = env.gitDir || undefined;
    let unsupported = env.workTree ? 'GIT_WORK_TREE' : undefined;
    let index = 0;
    const refuse = (what: string) => {
        unsupported ??= what;
    };

    for (; index < args.length; index++) {
        const word = args[index]!;

        if (!word.startsWith('-')) break;
        if (word === '-C') {
            cwd = resolve(cwd, args[++index] ?? '');
        } else if (word === '--git-dir') {
            gitDir = args[++index] ?? '';
        } else if (word.startsWith('--git-dir=')) {
            gitDir = word.slice('--git-dir='.length);
        } else if (word === '--work-tree') {
            refuse(word);
            index++;
        } else if (VALUE_GLOBALS.has(word)) {
            refuse(word);
            index++;
        } else if (!PLAIN_GLOBALS.has(word)) {
            refuse(word);
        }
    }

    const command = args[index];

    if (command === undefined || !COMMANDS.has(command)) return undefined;

    const carried = command as CarriedCommand;
    const words: string[] = [];
    const overrules: ('rebase' | 'ff')[] = [];
    let ended = false;

    for (const word of args.slice(index + 1)) {
        if (ended || !word.startsWith('-') || word === '-') words.push(word);
        else if (word === '--') ended = true;
        else if (word === '-h' || word === '--help') return undefined;
        else if (!OPTIONS[carried].has(word)) refuse(word);
        else if (word === '--no-rebase') overrules.push('rebase');
        else if (word === '--ff') overrules.push('ff');
    }

    const [remote, refspec, ...more] = words;
    let branch: string | undefined;

    if (remote !== undefined && remote !== 'origin') refuse(remote);
    if (more.length > 0) refuse(more[0]!);
    if (refspec !== undefined) {
        branch = carried === 'fetch' ? undefined : ownBranch(refspec, carried);
        if (!branch) refuse(refspec);
    }

    return {
        command: carried,
        cwd,
        ...(gitDir !== undefined && { gitDir: resolve(cwd, gitDir) }),
        ...(branch && { branch }),
        ...(overrules.length > 0 && { overrules }),
        ...(unsupported !== undefined && { unsupported }),
    };
}

/** What each command can be, for the one line of a refusal. */
const FORMS: Record<CarriedCommand, string> = {
    push: '"git push [-u] [origin [<current branch>]]", to the branch of the same name',
    pull: '"git pull [origin [<current branch>]]", which merges. For a rebase run git fetch, then git rebase @{upstream}',
    fetch: '"git fetch [origin]", which brings every branch',
};

/** The one line that refuses what the daemon does not do. */
export function carryRefusal(command: CarriedCommand, reason: string): string {
    // The words are the agent's own: a line break in them would make it more than one line.
    const said = reason.replace(/\s+/g, ' ').slice(0, 200);

    return `${said}. This repository uses the Clowdy GitHub App, which supports ${FORMS[command]}`;
}
