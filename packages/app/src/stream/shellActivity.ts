import * as m from '@clowdy/i18n/messages';

import { type GitIcon, gitCommand } from './gitActivity';
import {
    extractShellCommand,
    parseShellCommand,
    type ShellOperator,
    shellScript,
    splitShellChain,
} from './shellCommand';
import { firstString } from './toolView';

type Kind =
    | 'git'
    | 'git-patch'
    | 'git-stat'
    | 'git-check'
    | 'search'
    | 'find'
    | 'read'
    | 'lines'
    | 'list'
    | 'editor'
    | 'count'
    | 'test'
    | 'lint'
    | 'typecheck'
    | 'build'
    | 'command';

export interface ShellAction {
    kind: Kind;
    title: string;
    target?: string;
    gitIcon?: GitIcon;
    after?: ShellOperator;
    /** This invocation asks rg for its ordinary path:line:content output. */
    numberedMatches?: boolean;
    /** Literal file operands, without options or line ranges. */
    paths?: readonly string[];
}

export interface ShellActivity {
    actions: readonly ShellAction[];
    /** Relative paths in output are only linkable if the command's directory is known. */
    cwd?: string;
}

const EXECUTABLE = /^(?:[A-Za-z]:)?[\w./\\+-]+(?=[ \t]|$)/;
const SHELL_KEYWORDS = new Set([
    'if',
    'then',
    'else',
    'elif',
    'fi',
    'case',
    'esac',
    'for',
    'select',
    'while',
    'until',
    'do',
    'done',
    'function',
    'coproc',
    'time',
]);
const basename = (path: string) =>
    path
        .split(/[/\\]/)
        .at(-1)
        ?.replace(/\.exe$/i, '');
const unwrapRtk = (argv: string[]) => (argv[0] === 'rtk' ? argv.slice(argv[1] === 'bypass' ? 2 : 1) : argv);

function commandWords(command: string | readonly string[]): string[] | undefined {
    const executable = typeof command === 'string' ? EXECUTABLE.exec(command.trimStart())?.[0] : command[0];
    const name = executable && basename(executable);
    if (!name || !executable || !/^[a-zA-Z0-9_][\w.+-]*$/.test(name)) return undefined;
    const argv = parseShellCommand(command, {
        name,
        prefix: EXECUTABLE,
        matchVector: vector => [name, ...vector.slice(1)],
        allowLiteralBackslashes: true,
    });
    if (!argv) return undefined;
    const [program, ...args] = unwrapRtk(argv);
    const tool = program && basename(program);
    return tool ? [tool, ...args] : undefined;
}

const RG_MATCH_FLAGS =
    /^(?:-[nSiFs]+|--(?:line-number|no-heading|with-filename|smart-case|ignore-case|case-sensitive|fixed-strings|hidden|no-ignore))$/;
const RG_FLAG_WITH_VALUE = /^(-[gtT]|--glob|--iglob|--type|--type-not|--max-count|--max-depth|--color|--sort)$/;

function rgSearch(args: readonly string[]): ShellAction {
    let pattern: string | undefined;
    const paths: string[] = [];
    let literal = false;
    let ordinary = true;
    let numbered = false;
    for (let index = 0; index < args.length; index++) {
        const word = args[index];
        if (!literal && word === '--') literal = true;
        else if (!literal && word === '--files') return { kind: 'find', title: m.desktop_tool_verb_find_files() };
        else if (!literal && (word === '-e' || word === '--regexp')) {
            if (pattern !== undefined || args[index + 1] === undefined) {
                ordinary = false;
                break;
            }
            pattern = args[++index];
        } else if (!literal && word.startsWith('-') && word !== '-') {
            if (RG_MATCH_FLAGS.test(word)) {
                if (word === '--line-number' || (!word.startsWith('--') && word.includes('n'))) numbered = true;
            } else if (RG_FLAG_WITH_VALUE.test(word) && args[index + 1] !== undefined) {
                index++;
            } else {
                ordinary = false;
                break;
            }
        } else if (pattern === undefined) pattern = word;
        else paths.push(word);
    }
    const scope = paths.length ? paths.join(' ') : undefined;
    return {
        kind: 'search',
        title: m.desktop_shell_search_code(),
        target: ordinary ? [pattern, scope].filter(Boolean).join(' — ') || undefined : undefined,
        numberedMatches: ordinary && numbered && pattern !== undefined && !paths.includes('-'),
    };
}

const CHECKS = {
    test: () => m.desktop_shell_test(),
    lint: () => m.desktop_shell_lint(),
    typecheck: () => m.desktop_shell_typecheck(),
    build: () => m.desktop_shell_build(),
    bundle: () => m.desktop_shell_build(),
} as const;

function projectCommand(program: string, args: string[]): ShellAction | undefined {
    const [subcommand, ...rest] = args;
    if (program === 'bun' && subcommand === 'test') {
        return { kind: 'test', title: m.desktop_shell_test(), target: rest.join(' ') || undefined };
    }
    if (
        ['bun', 'npm', 'pnpm', 'yarn'].includes(program) &&
        subcommand === 'run' &&
        rest[0] &&
        !rest[0].startsWith('-')
    ) {
        const [script, ...scriptArgs] = rest;
        if (Object.hasOwn(CHECKS, script)) {
            const name = script as keyof typeof CHECKS;
            return {
                kind: name === 'bundle' ? 'build' : name,
                title: CHECKS[name](),
                target: scriptArgs.join(' ') || undefined,
            };
        }
        return { kind: 'command', title: m.desktop_shell_run_script(), target: rest.join(' ') };
    }
    if (['bun', 'npm', 'pnpm', 'yarn'].includes(program) && subcommand === 'test')
        return { kind: 'test', title: m.desktop_shell_test(), target: rest.join(' ') || undefined };
    if (program === 'bunx' || (program === 'bun' && subcommand === 'x'))
        return directCheck(subcommand === 'x' && program === 'bun' ? rest : args);
    return directCheck([program, ...args]);
}

function directCheck([program, operation, ...args]: string[]): ShellAction | undefined {
    const target = (operation ? [operation, ...args] : []).join(' ') || undefined;
    if (
        (program === 'vitest' && operation === 'run') ||
        program === 'jest' ||
        (program === 'playwright' && operation === 'test')
    )
        return { kind: 'test', title: m.desktop_shell_test(), target };
    if (
        (program === 'biome' && ['check', 'lint', 'format', 'ci'].includes(operation)) ||
        ['eslint', 'oxlint'].includes(program)
    )
        return {
            kind: 'lint',
            title: m.desktop_shell_lint(),
            target: program === 'biome' ? args.join(' ') || undefined : target,
        };
    if (program === 'tsc' && [operation, ...args].includes('--noEmit'))
        return { kind: 'typecheck', title: m.desktop_shell_typecheck(), target };
    if ((program === 'vite' && operation === 'build') || (program === 'tsc' && operation === '--build'))
        return { kind: 'build', title: m.desktop_shell_build(), target };
    return undefined;
}

function fileReadTitle(count: number): string {
    return count === 1 ? m.desktop_tool_verb_read_file() : m.desktop_tool_verb_read_files({ count });
}

function fileCommand(program: string, args: readonly string[]): ShellAction | undefined {
    const [first, expression, file] = args;
    if (
        program === 'sed' &&
        args.length === 3 &&
        first === '-n' &&
        file &&
        !file.startsWith('-') &&
        /^\d+(?:,\d+)?p$/.test(expression)
    ) {
        return {
            kind: 'read',
            title: m.desktop_tool_verb_read_file(),
            target: `${file}:${expression.slice(0, -1).replace(',', '-')}`,
            paths: [file],
        };
    }
    if (program === 'sed') return undefined;
    const isExcerpt = program === 'head' || program === 'tail';
    const excerptOptions =
        isExcerpt && /^-\d+$/.test(first ?? '')
            ? 1
            : isExcerpt && first === '-n' && /^\d+$/.test(expression ?? '')
              ? 2
              : 0;
    const relevant = args.slice(excerptOptions);
    if (isExcerpt && !relevant.length) {
        const count = excerptOptions === 1 ? first.slice(1) : excerptOptions === 2 ? expression : '10';
        return {
            kind: 'lines',
            title: program === 'head' ? m.desktop_shell_first_lines({ count }) : m.desktop_shell_last_lines({ count }),
        };
    }
    const operands = relevant[0] === '--' ? relevant.slice(1) : relevant;
    if (!operands.length || operands.some(arg => arg === '-' || (relevant[0] !== '--' && arg.startsWith('-'))))
        return undefined;
    return {
        kind: 'read',
        title: fileReadTitle(new Set(operands).size),
        target: operands.join(' '),
        paths: operands,
    };
}

function describeAction(name: string, command: string | readonly string[], words?: string[]): ShellAction | undefined {
    const git = gitCommand(name, { command });
    if (git) {
        if (git.subcommand === 'diff') {
            const end = git.args.indexOf('--');
            const flags = end === -1 ? git.args : git.args.slice(0, end);
            if (flags.includes('--check'))
                return { kind: 'git-check', title: m.desktop_shell_git_check(), gitIcon: git.icon };
            if (flags.some(flag => /^--(?:stat(?:=|$)|shortstat$|numstat$|compact-summary$)/.test(flag)))
                return { kind: 'git-stat', title: m.desktop_shell_git_stat(), gitIcon: git.icon };
            return { kind: 'git-patch', title: git.title, gitIcon: git.icon };
        }
        return { kind: 'git', title: git.title, target: git.target, gitIcon: git.icon };
    }
    if (!words) return undefined;
    const [program, ...args] = words;
    if (args[0] === '--help' || args[0] === '--version') return undefined;
    if (program === 'rg') return rgSearch(args);
    if (program === 'grep')
        return { kind: 'search', title: m.desktop_shell_search_code(), target: args.join(' ') || undefined };
    if (['find', 'fd', 'fdfind'].includes(program))
        return { kind: 'find', title: m.desktop_tool_verb_find_files(), target: args.join(' ') || undefined };
    if (['cat', 'bat', 'sed', 'head', 'tail'].includes(program)) return fileCommand(program, args);
    if (['ls', 'eza', 'tree'].includes(program))
        return { kind: 'list', title: m.desktop_shell_list_files(), target: args.join(' ') || undefined };
    if (['zed', 'code', 'cursor'].includes(program))
        return { kind: 'editor', title: m.desktop_shell_editor(), target: args.join(' ') || undefined };
    if (program === 'wc') return { kind: 'count', title: m.desktop_shell_count(), target: args.join(' ') || undefined };
    if (program === 'codegraph' && args[0] === 'explore')
        return { kind: 'search', title: m.desktop_shell_explore_code(), target: args.slice(1).join(' ') || undefined };
    return projectCommand(program, args);
}

/** Presentation for known shell commands, derived from the same input for live and saved calls. */
export function shellActivity(name: string, input: unknown): ShellActivity | undefined {
    const raw = extractShellCommand(name, input);
    if (raw === undefined) return undefined;
    const script = shellScript(typeof raw === 'string' ? raw.trim() : raw);
    const words = commandWords(script);
    const single = describeAction(name, script, words);
    if (single) return { actions: [single], cwd: firstString(input, ['workdir', 'cwd']) };
    if (typeof script !== 'string') return undefined;
    const chain = splitShellChain(script.trim());
    if (!chain) return undefined;
    let recognized = false;
    const actions: ShellAction[] = [];
    for (const { command, after } of chain) {
        const parts = commandWords(command);
        if (!parts || SHELL_KEYWORDS.has(parts[0])) return undefined;
        const action = describeAction(name, command, parts);
        if (action) recognized = true;
        actions.push({ ...(action ?? { kind: 'command', title: parts[0] }), after });
    }
    return recognized ? { actions } : undefined;
}

const joinsPipeOrFallback = (operator?: ShellOperator) => operator === '|' || operator === '||';

export function shellActivityLabel(activity: ShellActivity, providerTitle?: string): string {
    const { actions } = activity;
    if (actions.length === 1) {
        const { title, gitIcon } = actions[0];
        return (!gitIcon && providerTitle) || title;
    }
    const labels: string[] = [];
    for (let start = 0; start < actions.length; ) {
        const first = actions[start];
        let end = start;
        // Keep each operand of a pipe or fallback separate from neighboring steps.
        const followsPipeOrFallback = joinsPipeOrFallback(actions[start - 1]?.after);
        while (!followsPipeOrFallback && (actions[end].after === ';' || actions[end].after === '&&')) {
            const next = actions[end + 1];
            if (
                !next ||
                joinsPipeOrFallback(next.after) ||
                next.kind !== first.kind ||
                (next.title !== first.title && !(first.paths && next.paths))
            )
                break;
            end++;
        }
        const count = end - start + 1;
        let title = first.title;
        if (count > 1) {
            title = first.paths
                ? fileReadTitle(new Set(actions.slice(start, end + 1).flatMap(action => action.paths ?? [])).size)
                : m.desktop_shell_repeated({ action: title, count });
        }
        const { after } = actions[end];
        labels.push(title + (after === ';' ? after : after ? ` ${after}` : ''));
        start = end + 1;
    }
    return labels.join(' ');
}
