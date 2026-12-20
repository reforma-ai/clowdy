import { extractShellCommand, parseShellCommand, type ShellCommandSpec } from './shellCommand';

export type GitIcon =
    | 'commit'
    | 'push'
    | 'pull'
    | 'fetch'
    | 'diff'
    | 'status'
    | 'log'
    | 'show'
    | 'branch'
    | 'branch-add'
    | 'branch-delete'
    | 'merge'
    | 'merge-cancel'
    | 'rebase'
    | 'cherry-pick'
    | 'stash'
    | 'reset'
    | 'revert'
    | 'restore'
    | 'add'
    | 'rm'
    | 'mv'
    | 'clean'
    | 'tag'
    | 'worktree'
    | 'clone'
    | 'remote'
    | 'search'
    | 'bisect'
    | 'submodule';

export interface GitCommand {
    subcommand: string;
    action?: string;
    args: string[];
    title: string;
    icon: GitIcon;
    target?: string;
}

const EXECUTABLE =
    /^(?:(?:rtk(?:\.exe)?|(?:\/|[A-Za-z]:[\\/])\S*[/\\]rtk(?:\.exe)?)[ \t]+(?:bypass[ \t]+)?)?(?:git(?:\.exe)?|(?:\/|[A-Za-z]:[\\/])\S*[/\\]git(?:\.exe)?)(?=[ \t]|$)/i;

function isGitToken(token: string): boolean {
    return /^git(?:\.exe)?$/i.test(token) || /^(?:\/|[A-Za-z]:[\\/]).*[/\\]git(?:\.exe)?$/i.test(token);
}

function isRtkToken(token: string): boolean {
    return /^rtk(?:\.exe)?$/i.test(token) || /^(?:\/|[A-Za-z]:[\\/]).*[/\\]rtk(?:\.exe)?$/i.test(token);
}

/**
 * Unwrap Claude-style `$(cat <<'EOF'\n...\nEOF\n)` inside double quotes when the heredoc tag
 * is single-quoted (no expansion) and ends cleanly at the matching `)"`.
 */
function unwrapQuotedCatHeredoc(command: string): string {
    const marker = /"\$\(\s*cat\s+<<\s*'([A-Za-z_][A-Za-z0-9_]*)'\r?\n/;
    let current = command;
    while (true) {
        const match = marker.exec(current);
        if (!match) return current;
        const tag = match[1];
        const bodyStart = match.index + match[0].length;
        const tail = current.slice(bodyStart);
        const lines = tail.split(/\r?\n/);
        const terminatorIndex = lines.indexOf(tag);
        if (terminatorIndex < 0) return current;
        let offset = 0;
        for (let i = 0; i <= terminatorIndex; i++) {
            offset += lines[i].length;
            const sep = tail.slice(offset, offset + 2);
            offset += sep.startsWith('\r\n') ? 2 : sep.startsWith('\n') ? 1 : 0;
        }
        const afterTag = tail.slice(offset);
        const closeMatch = /^\s*\)"/.exec(afterTag);
        if (!closeMatch) return current;
        const replaceEnd = bodyStart + offset + closeMatch[0].length;
        current = `${current.slice(0, match.index)}"__HEREDOC__"${current.slice(replaceEnd)}`;
    }
}

const GIT_SPEC: ShellCommandSpec = {
    name: 'git',
    prefix: EXECUTABLE,
    matchVector: command => {
        if (isGitToken(command[0] ?? '')) return ['git', ...command.slice(1)];
        const gitIndex = command[1] === 'bypass' ? 2 : 1;
        if (isRtkToken(command[0] ?? '') && isGitToken(command[gitIndex] ?? ''))
            return ['git', ...command.slice(gitIndex + 1)];
        return undefined;
    },
    allowsFileHeredoc: argv =>
        argv.some((arg, index) => (arg === '-F' || arg === '--file') && argv[index + 1] === '-') ||
        argv.some(arg => arg === '-F-' || arg === '--file=-'),
    allowQuotedNewlines: true,
    allowMidWordRefChars: true,
    preprocess: unwrapQuotedCatHeredoc,
};

const GLOBAL_VALUE_FLAGS = new Set([
    '-C',
    '-c',
    '--git-dir',
    '--work-tree',
    '--namespace',
    '--super-prefix',
    '--config-env',
]);

const GLOBAL_NO_VALUE_FLAGS = new Set([
    '-p',
    '--paginate',
    '-P',
    '--no-pager',
    '--bare',
    '--no-replace-objects',
    '--no-lazy-fetch',
    '--no-optional-locks',
    '--no-advice',
    '--literal-pathspecs',
    '--glob-pathspecs',
    '--noglob-pathspecs',
    '--icase-pathspecs',
]);

const MULTI_ACTION_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
    worktree: new Set(['add', 'list', 'lock', 'move', 'prune', 'remove', 'repair', 'unlock']),
    stash: new Set(['push', 'pop', 'apply', 'drop', 'list', 'show', 'branch', 'clear', 'create', 'store', 'save']),
    remote: new Set([
        'add',
        'rename',
        'remove',
        'rm',
        'set-head',
        'set-branches',
        'get-url',
        'set-url',
        'show',
        'prune',
        'update',
    ]),
    submodule: new Set([
        'add',
        'status',
        'init',
        'deinit',
        'update',
        'set-branch',
        'set-url',
        'summary',
        'foreach',
        'sync',
        'absorbgitdirs',
    ]),
    bisect: new Set([
        'start',
        'bad',
        'new',
        'good',
        'old',
        'terms',
        'skip',
        'reset',
        'visualize',
        'view',
        'replay',
        'log',
        'run',
    ]),
};

const STATIC_ICONS: Record<string, GitIcon> = {
    status: 'status',
    diff: 'diff',
    'range-diff': 'diff',
    apply: 'diff',
    commit: 'commit',
    push: 'push',
    pull: 'pull',
    fetch: 'fetch',
    log: 'log',
    shortlog: 'log',
    reflog: 'log',
    whatchanged: 'log',
    show: 'show',
    stash: 'stash',
    reset: 'reset',
    revert: 'revert',
    restore: 'restore',
    add: 'add',
    rm: 'rm',
    mv: 'mv',
    clean: 'clean',
    tag: 'tag',
    worktree: 'worktree',
    clone: 'clone',
    init: 'clone',
    remote: 'remote',
    blame: 'search',
    grep: 'search',
    bisect: 'bisect',
    submodule: 'submodule',
    'merge-base': 'rebase',
    am: 'cherry-pick',
};

const REF_TARGET_COMMANDS = new Set(['checkout', 'switch', 'merge', 'rebase', 'cherry-pick', 'show', 'tag', 'branch']);

const TARGET_BOOLEAN_FLAGS = new Set([
    '-a',
    '--all',
    '-d',
    '-D',
    '--delete',
    '-f',
    '--force',
    '-i',
    '--interactive',
    '-l',
    '--list',
    '-n',
    '--no-commit',
    '--no-edit',
    '--no-ff',
    '--ff',
    '--ff-only',
    '--squash',
    '--abort',
    '--continue',
    '--skip',
    '--quit',
    '--detach',
    '--autostash',
    '--no-autostash',
    '--rebase-merges',
    '--preserve-merges',
    '--stat',
    '--no-stat',
    '--name-only',
    '--name-status',
    '--oneline',
    '-p',
    '--patch',
    '-q',
    '--quiet',
    '-r',
    '--remotes',
    '--track',
    '--no-track',
    '-v',
    '-vv',
    '--verbose',
    '--signoff',
    '-s',
    '--annotated',
    '--merged',
    '--no-merged',
    '--show-current',
    '--set-upstream',
    '--unset-upstream',
    '-x',
    '--verify',
    '--no-verify',
    '--allow-empty',
]);

const TARGET_VALUE_FLAGS = new Set([
    '-b',
    '-B',
    '-c',
    '-C',
    '--create',
    '--force-create',
    '--message',
    '-F',
    '--file',
    '--strategy',
    '-X',
    '--strategy-option',
    '--onto',
    '--exec',
    '--format',
    '--pretty',
    '--sort',
    '--contains',
    '--no-contains',
    '--points-at',
    '--color',
    '--abbrev',
    '--max-count',
    '--author',
    '--grep',
    '--orphan',
    '--cleanup',
    '-u',
    '--local-user',
    '--mainline',
    '--conflict',
    '--set-upstream-to',
]);

function hasFlag(args: readonly string[], flags: readonly string[]): boolean {
    return args.some(arg => flags.some(flag => arg === flag || (flag.startsWith('--') && arg.startsWith(`${flag}=`))));
}

function resolveIcon(subcommand: string, args: readonly string[]): GitIcon {
    const sep = args.indexOf('--');
    const flags = sep < 0 ? args : args.slice(0, sep);
    if (subcommand === 'checkout') return hasFlag(flags, ['-b', '-B']) ? 'branch-add' : 'branch';
    if (subcommand === 'switch')
        return hasFlag(flags, ['-c', '-C', '--create', '--force-create']) ? 'branch-add' : 'branch';
    if (subcommand === 'branch') return hasFlag(flags, ['-d', '-D', '--delete']) ? 'branch-delete' : 'branch';
    if (subcommand === 'merge') return hasFlag(flags, ['--abort', '--quit']) ? 'merge-cancel' : 'merge';
    if (subcommand === 'rebase') return hasFlag(flags, ['--abort', '--quit']) ? 'merge-cancel' : 'rebase';
    if (subcommand === 'cherry-pick') return hasFlag(flags, ['--abort', '--quit']) ? 'merge-cancel' : 'cherry-pick';
    return STATIC_ICONS[subcommand] ?? 'status';
}

function extractRefTarget(subcommand: string, args: readonly string[]): string | undefined {
    if (!REF_TARGET_COMMANDS.has(subcommand) || args.includes('--')) return undefined;
    if (subcommand === 'tag' && hasFlag(args, ['-l', '--list'])) return undefined;
    // Branch creation flags take the new branch name directly.
    const createFlags =
        subcommand === 'checkout'
            ? ['-b', '-B']
            : subcommand === 'switch'
              ? ['-c', '-C', '--create', '--force-create']
              : [];
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        for (const flag of createFlags) {
            if (arg === flag) {
                const branch = args[index + 1];
                return branch && !branch.startsWith('-') && branch.length <= 48 && !/\s/.test(branch)
                    ? branch
                    : undefined;
            }
            if (flag.startsWith('--') && arg.startsWith(`${flag}=`)) {
                const branch = arg.slice(flag.length + 1);
                return branch && branch.length <= 48 && !/\s/.test(branch) ? branch : undefined;
            }
        }
    }

    const valueFlags = subcommand === 'branch' ? TARGET_VALUE_FLAGS : new Set([...TARGET_VALUE_FLAGS, '-m']);
    const booleanFlags =
        subcommand === 'branch' ? new Set([...TARGET_BOOLEAN_FLAGS, '-m', '-M']) : TARGET_BOOLEAN_FLAGS;

    const positional: string[] = [];
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (!arg.startsWith('-')) {
            positional.push(arg);
            continue;
        }
        if (booleanFlags.has(arg)) continue;
        if (arg.startsWith('--') && arg.includes('=')) {
            const flag = arg.slice(0, arg.indexOf('='));
            if (valueFlags.has(flag) || booleanFlags.has(flag)) continue;
            return undefined;
        }
        if (valueFlags.has(arg)) {
            if (index + 1 >= args.length) return undefined;
            index++;
            continue;
        }
        return undefined;
    }

    if (positional.length !== 1) return undefined;
    const target = positional[0];
    return target && target.length <= 48 && !/\s/.test(target) ? target : undefined;
}

/** Recognize a single git CLI invocation (including `rtk git`) independently of execution state. */
export function gitCommand(name: string, input: unknown): GitCommand | undefined {
    const command = extractShellCommand(name, input);
    const argv = command === undefined ? undefined : parseShellCommand(command, GIT_SPEC);
    if (!argv) return undefined;

    let index = 1;
    while (index < argv.length) {
        const arg = argv[index];
        if (arg === '--') return undefined;
        if (GLOBAL_VALUE_FLAGS.has(arg)) {
            index += 2;
            continue;
        }
        if (/^-[Cc].+/.test(arg)) {
            index++;
            continue;
        }
        if (GLOBAL_NO_VALUE_FLAGS.has(arg)) {
            index++;
            continue;
        }
        if (arg.startsWith('--') && arg.includes('=')) {
            const flag = arg.slice(0, arg.indexOf('='));
            if (GLOBAL_VALUE_FLAGS.has(flag) || flag === '--exec-path' || GLOBAL_NO_VALUE_FLAGS.has(flag)) {
                index++;
                continue;
            }
            return undefined;
        }
        if (arg.startsWith('-')) return undefined;
        break;
    }

    const rawSubcommand = argv[index];
    if (!rawSubcommand) return undefined;
    const subcommand = rawSubcommand.toLowerCase();
    if (!/^[a-z][a-z0-9-]*$/.test(subcommand)) return undefined;

    const rest = argv.slice(index + 1);
    const subActions = MULTI_ACTION_SUBCOMMANDS[subcommand];
    const candidateAction = rest[0] && !rest[0].startsWith('-') ? rest[0].toLowerCase() : undefined;
    const action = subActions && candidateAction && subActions.has(candidateAction) ? candidateAction : undefined;
    const args = action ? rest.slice(1) : rest;

    return {
        subcommand,
        ...(action && { action }),
        args,
        title: action ? `Git ${subcommand} ${action}` : `Git ${subcommand}`,
        icon: resolveIcon(subcommand, args),
        target: extractRefTarget(subcommand, args),
    };
}
