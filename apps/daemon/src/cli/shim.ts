/**
 * The `clowdy` command an agent finds on its `PATH`: a small script in the daemon's data folder that runs the CLI (`clowdy.ts`) with the daemon's own
 * Bun. It cannot live in `clowdy.ts`: that file runs in the agent's shell, this one in the daemon, which writes the script at every start, so a moved
 * app or a new Bun is picked up by the next start.
 */
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { errorMessage } from '../errors';
import { SUDO_SHIM_HEADER } from '../sudo/service';
import { CARRY_GITHUB_ENV, CARRY_NATIVE } from './git-carry';

/**
 * The program the command runs. It sits beside the module that runs this line: `clowdy.ts` next to this file in the sources, `clowdy.js` next to
 * `main.js` in a bundle (`scripts/bundle.ts`), so its extension is this module's, as `bridge.ts` finds `mcp-stdio`.
 */
export const CLI_ENTRY = fileURLToPath(new URL(`./clowdy${extname(fileURLToPath(import.meta.url))}`, import.meta.url));

/** Where the command is: what the daemon gives each agent process that may use it. */
export interface Shim {
    /** The folder that holds the command, put first on the agent's `PATH`. */
    dir: string;
    /** The command's absolute path, given to the agent as `CLOWDY_CLI` for a shell whose `PATH` was rewritten. */
    command: string;
}

export interface ShimOptions {
    /** The Bun that runs the CLI; the daemon's own. */
    runtime?: string;
    /** The CLI's entry; `CLI_ENTRY`. */
    entry?: string;
    platform?: NodeJS.Platform;
}

/** A word for `sh`: single quotes keep spaces, `$` and double quotes as they are; a single quote is closed, escaped and opened again. */
const shQuote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** A word for `cmd.exe`: Windows paths have no double quotes, and a `%` in a batch file is written twice. */
const cmdQuote = (text: string) => `"${text.replaceAll('%', '%%')}"`;

/**
 * The arguments Bun gets before the entry. The command runs in the agent's working folder, a project's, so Bun would read that project's `bunfig.toml`
 * (a `preload` would run the project's code inside the CLI) and its `.env` files; an empty config of the daemon's own and `--no-env-file` keep both out.
 */
const runtimeFlags = (config: string, quote: (text: string) => string) => [
    '--no-env-file',
    quote(`--config=${config}`),
];

/** Writes `file` with `content` when it differs, by a rename so that a shell that runs the old one meanwhile never reads half a file, and sets its mode. */
function writeIfChanged(file: string, content: string, mode?: number): void {
    const same = existsSync(file) && readFileSync(file, 'utf8') === content;

    if (!same) {
        const temp = `${file}.${process.pid}.tmp`;

        writeFileSync(temp, content, mode === undefined ? undefined : { mode });
        renameSync(temp, file);
    }

    if (mode !== undefined && (statSync(file).mode & 0o777) !== mode) {
        chmodSync(file, mode);
    }
}

/** Beside the wrapper: the GitHub repositories the App is used for, `owner/name` a line. Not there when there are none, so a device without one pays nothing. */
const APP_REPOSITORIES = 'github-app-repositories';

/**
 * Tells the wrapper which repositories its git cannot reach by itself. It only decides whom the wrapper asks: which way a repository goes, and what of a command is done, is
 * judged by the daemon (`AgentGit`), whatever the file says.
 */
export function writeAppRepositories({ dir, command }: Shim, repositories: readonly string[]): void {
    const file = join(dir, APP_REPOSITORIES);
    // What `findstr` looks for at the end of an address, with the sign before the owner, so `acme/app` is not found in `xacme/app`.
    const windows = command.endsWith('.cmd') ? `${file}.txt` : undefined;

    try {
        if (repositories.length === 0) {
            for (const path of [file, windows]) if (path) rmSync(path, { force: true });
            return;
        }
        writeIfChanged(file, `${repositories.join('\n')}\n`);
        if (windows) writeIfChanged(windows, repositories.map(name => `/${name}\r\n`).join(''));
    } catch (error) {
        console.warn(
            `[clowdy] the git wrapper could not be told of the GitHub App's repositories: ${errorMessage(error)}`
        );
    }
}

/**
 * Writes `<dataDir>/bin/clowdy` (a POSIX `sh` script, mode 0755) and, on Windows, `clowdy.cmd` beside it, each only when its content changed, and
 * answers where the command is. Paths with spaces and quotes work (the macOS data folder is under `Application Support`).
 */
export function installShim(
    dataDir: string,
    { runtime = process.execPath, entry = CLI_ENTRY, platform = process.platform }: ShimOptions = {}
): Shim {
    const dir = join(dataDir, 'bin');
    const config = join(dir, 'bunfig.toml');
    const header = 'The clowdy command of the Clowdy daemon, written again at every start: do not edit';

    mkdirSync(dir, { recursive: true });
    writeIfChanged(config, '');
    writeIfChanged(
        join(dir, 'clowdy'),
        [
            '#!/bin/sh',
            `# ${header}`,
            `exec ${[shQuote(runtime), ...runtimeFlags(config, shQuote), shQuote(entry)].join(' ')} "$@"`,
            '',
        ].join('\n'),
        0o755
    );

    const gitHeader = 'The git hook wrapper of the Clowdy daemon, written again at every start: do not edit';
    let physicalDir = dir;
    try {
        physicalDir = realpathSync(dir);
    } catch {
        // Fall back to the configured path if realpath fails.
    }

    writeIfChanged(
        join(dir, 'git'),
        [
            '#!/bin/sh',
            `# ${gitHeader}`,
            // Physical and raw paths baked in at install time so normal calls avoid spawning dirname/cd/pwd/sed/grep.
            `self_dir=${shQuote(physicalDir)}`,
            `self_raw=${shQuote(dir)}`,
            'real_git=""',
            'first_git=""',
            'past_self=0',
            'old_ifs=$IFS',
            'IFS=:',
            'set -f',
            // The git is the first one after this folder on the PATH, as a shim's: one before it (a script that records git and calls this wrapper by
            // its path) would run this wrapper again without end. Only when nothing comes after, or this folder is not on the PATH, the first one before it.
            'for entry in $PATH; do',
            '    [ -z "$entry" ] && entry=.',
            '    if [ "$entry" = "$self_raw" ] || [ "$entry" = "$self_dir" ]; then',
            '        past_self=1',
            '        continue',
            '    fi',
            '    cand="$entry/git"',
            '    [ -x "$cand" ] && [ ! -d "$cand" ] || continue',
            '    if [ "$entry" -ef "$self_dir" ] 2>/dev/null; then',
            '        past_self=1',
            '        continue',
            '    fi',
            // Another daemon's wrapper (a dev build's beside the app's) would call this one back without end: check with shell `read` (no sed/grep forks).
            '    _l1=""',
            '    _l2=""',
            `    if { IFS= read -r _l1 && [ "$_l1" = "#!/bin/sh" ] && IFS= read -r _l2 && [ "$_l2" = ${shQuote(`# ${gitHeader}`)} ]; } < "$cand" 2>/dev/null; then`,
            '        continue',
            '    fi',
            '    if [ "$past_self" -eq 1 ]; then',
            '        real_git="$cand"',
            '        break',
            '    fi',
            '    [ -z "$first_git" ] && first_git="$cand"',
            'done',
            'set +f',
            'IFS=$old_ifs',
            '[ -z "$real_git" ] && real_git=$first_git',
            'if [ -z "$real_git" ]; then',
            '    echo "git: command not found" >&2',
            '    exit 127',
            'fi',
            'if [ -z "${CLOWDY_CLI_URL:-}" ] || [ -z "${CLOWDY_CLI_AUTH:-}" ]; then',
            '    exec "$real_git" "$@"',
            'fi',
            `app_repos="$self_dir/${APP_REPOSITORIES}"`,
            // The daemon runs it, or says that the real git should.
            'carry() {',
            '    cli=${CLOWDY_CLI:-}',
            '    [ -n "$cli" ] && [ -x "$cli" ] || cli="$self_dir/clowdy"',
            '    "$cli" git-carry "$@"',
            '    carried=$?',
            `    [ "$carried" -eq ${CARRY_NATIVE} ] || exit "$carried"`,
            '}',
            // Whether the command is about a repository in the list: the first word is how many of the others come before the command. The address is the one git would use, so
            // it is asked with the same options. Everything else is the real git's, and no daemon is started or asked for it.
            'is_listed() {',
            // In a chat of automations the daemon looks at every one: a remote that is not `origin` or an address in the command may be the Organization's.
            `    [ -z "\${${CARRY_GITHUB_ENV}:-}" ] || return 0`,
            '    [ -s "$app_repos" ] || return 1',
            '    before=$1',
            '    shift',
            '    left=$#',
            '    while [ "$left" -gt 0 ]; do',
            '        word=$1',
            '        shift',
            '        left=$((left - 1))',
            '        if [ "$before" -gt 0 ]; then',
            '            set -- "$@" "$word"',
            '            before=$((before - 1))',
            '        fi',
            '    done',
            '    url=$("$real_git" "$@" ls-remote --get-url origin 2>/dev/null | tr "[:upper:]" "[:lower:]")',
            '    url=${url%/}',
            '    url=${url%.git}',
            '    case "$url" in *github.com*) ;; *) return 1 ;; esac',
            '    while IFS= read -r repo; do',
            '        case "$url" in *[:/]"$repo") return 0 ;; esac',
            '    done < "$app_repos"',
            '    return 1',
            '}',
            'case "${1:-}" in',
            '    push|pull|fetch)',
            '        if is_listed 0 "$@"; then carry "$@"; fi',
            '        exec "$real_git" "$@"',
            '        ;;',
            '    status|diff|log|show|rev-parse|branch|symbolic-ref|ls-files|add|checkout|switch|config|remote|merge-base|rev-list|for-each-ref|worktree|cat-file|stash|tag|describe|blame|grep|shortlog|ls-tree|ls-remote|check-ref-format|check-ignore|--version|--help|-v|-h)',
            '        exec "$real_git" "$@"',
            '        ;;',
            'esac',
            'cwd=${PWD:-.}',
            'subcmd=""',
            'skip_hook=0',
            'expect_arg=0',
            'globals=0',
            'custom_git_dir=0',
            'has_work_tree=0',
            '[ -n "${GIT_DIR:-}" ] && custom_git_dir=1',
            '[ -n "${GIT_WORK_TREE:-}" ] && has_work_tree=1',
            'for arg in "$@"; do',
            '    [ -n "$subcmd" ] || globals=$((globals + 1))',
            '    if [ "$expect_arg" -eq 1 ]; then',
            '        case "$arg" in',
            '            /*) cwd="$arg" ;;',
            '            *) cwd="$cwd/$arg" ;;',
            '        esac',
            '        expect_arg=0',
            '        continue',
            '    fi',
            '    if [ "$expect_arg" -eq 2 ]; then',
            '        expect_arg=0',
            '        continue',
            '    fi',
            '    if [ "$expect_arg" -eq 3 ]; then',
            '        case "$arg" in',
            '            /*) cwd="$arg" ;;',
            '            *) cwd="$cwd/$arg" ;;',
            '        esac',
            '        has_work_tree=1',
            '        expect_arg=0',
            '        continue',
            '    fi',
            '    if [ "$expect_arg" -eq 4 ]; then',
            '        custom_git_dir=1',
            '        expect_arg=0',
            '        continue',
            '    fi',
            '    if [ -z "$subcmd" ]; then',
            '        case "$arg" in',
            '            -C) expect_arg=1 ;;',
            '            -C*)',
            '                val=${arg#-C}',
            '                case "$val" in',
            '                    /*) cwd="$val" ;;',
            '                    *) cwd="$cwd/$val" ;;',
            '                esac',
            '                ;;',
            '            --work-tree) expect_arg=3 ;;',
            '            --work-tree=*)',
            '                val=${arg#--work-tree=}',
            '                case "$val" in',
            '                    /*) cwd="$val" ;;',
            '                    *) cwd="$cwd/$val" ;;',
            '                esac',
            '                has_work_tree=1',
            '                ;;',
            '            --git-dir) expect_arg=4 ;;',
            '            --git-dir=*) custom_git_dir=1 ;;',
            '            -c|--namespace|--super-prefix|--config-env|--exec-path) expect_arg=2 ;;',
            '            -c*|--namespace=*|--super-prefix=*|--config-env=*|--exec-path=*|-*) ;;',
            '            --) break ;;',
            '            *) subcmd="$arg" ;;',
            '        esac',
            '    else',
            '        case "$arg" in',
            '            --dry-run|--short|--porcelain|--long|--branch|-h|--help) skip_hook=1 ;;',
            '        esac',
            '    fi',
            'done',
            'case "$subcmd" in',
            '    push|pull|fetch) if is_listed $((globals - 1)) "$@"; then carry "$@"; fi ;;',
            'esac',
            '[ "$custom_git_dir" -eq 1 ] && [ "$has_work_tree" -eq 0 ] && skip_hook=1',
            'if [ "$subcmd" != "commit" ] || [ "$skip_hook" -eq 1 ]; then',
            '    exec "$real_git" "$@"',
            'fi',
            '"$real_git" "$@"',
            'status=$?',
            'if [ "$status" -eq 0 ] && [ -n "${CLOWDY_CLI:-}" ] && [ -x "${CLOWDY_CLI}" ]; then',
            '    "${CLOWDY_CLI}" git post-commit --cwd "$cwd"',
            'fi',
            'exit "$status"',
            '',
        ].join('\n'),
        0o755
    );

    if (platform !== 'win32') {
        writeIfChanged(
            join(dir, 'sudo'),
            [
                '#!/bin/sh',
                `# ${SUDO_SHIM_HEADER}`,
                `self_dir=${shQuote(physicalDir)}`,
                `self_raw=${shQuote(dir)}`,
                'real_sudo=""',
                'first_sudo=""',
                'past_self=0',
                'old_ifs=$IFS',
                'IFS=:',
                'set -f',
                'for entry in $PATH; do',
                '    [ -z "$entry" ] && entry=.',
                '    if [ "$entry" = "$self_raw" ] || [ "$entry" = "$self_dir" ]; then',
                '        past_self=1',
                '        continue',
                '    fi',
                '    cand="$entry/sudo"',
                '    [ -x "$cand" ] && [ ! -d "$cand" ] || continue',
                '    if [ "$entry" -ef "$self_dir" ] 2>/dev/null; then',
                '        past_self=1',
                '        continue',
                '    fi',
                '    _l1=""',
                '    _l2=""',
                `    if { IFS= read -r _l1 && [ "$_l1" = "#!/bin/sh" ] && IFS= read -r _l2 && [ "$_l2" = ${shQuote(`# ${SUDO_SHIM_HEADER}`)} ]; } < "$cand" 2>/dev/null; then`,
                '        continue',
                '    fi',
                '    if [ "$past_self" -eq 1 ]; then',
                '        real_sudo="$cand"',
                '        break',
                '    fi',
                '    [ -z "$first_sudo" ] && first_sudo="$cand"',
                'done',
                'set +f',
                'IFS=$old_ifs',
                '[ -z "$real_sudo" ] && real_sudo=$first_sudo',
                'if [ -z "$real_sudo" ]; then',
                '    echo "sudo: command not found" >&2',
                '    exit 127',
                'fi',
                'if [ -z "${CLOWDY_SUDO_URL:-}" ] || [ -z "${CLOWDY_SUDO_AUTH:-}" ]; then',
                '    exec "$real_sudo" "$@"',
                'fi',
                'if [ "$(id -u)" -eq 0 ]; then',
                '    exec "$real_sudo" "$@"',
                'fi',
                'case "${1:-}" in',
                '    -n|--non-interactive|-h|--help|-V|--version|-k|-K|-v|--validate|-l|--list)',
                '        exec "$real_sudo" "$@"',
                '        ;;',
                'esac',
                'if "$real_sudo" -n -v >/dev/null 2>&1; then',
                '    exec "$real_sudo" "$@"',
                'fi',
                'cli=${CLOWDY_CLI:-}',
                '[ -n "$cli" ] && [ -x "$cli" ] || cli="$self_dir/clowdy"',
                'CLOWDY_REAL_SUDO="$real_sudo" exec "$cli" sudo-carry "$@"',
                '',
            ].join('\n'),
            0o755
        );
        return { dir, command: join(dir, 'clowdy') };
    }

    writeIfChanged(
        join(dir, 'git.cmd'),
        [
            '@echo off',
            `rem ${gitHeader}`,
            'setlocal',
            'set "REAL_GIT="',
            'for /f "delims=" %%G in (\'where.exe git.exe 2^>nul\') do if not defined REAL_GIT set "REAL_GIT=%%G"',
            'if not defined REAL_GIT (',
            '    echo git: command not found 1>&2',
            '    exit /b 127',
            ')',
            'if not defined CLOWDY_CLI_URL goto run',
            'if not defined CLOWDY_CLI_AUTH goto run',
            'if not defined CLOWDY_CLI goto run',
            `set "CLOWDY_GIT_LIST=%~dp0${APP_REPOSITORIES}.txt"`,
            `if not defined ${CARRY_GITHUB_ENV} if not exist "%CLOWDY_GIT_LIST%" goto run`,
            'set "CLOWDY_GIT_GLOBALS="',
            'set "CLOWDY_GIT_URL="',
            // The options before the command go to the git that is asked for the address too. `shift` leaves `%*` whole.
            ':scan',
            'if "%~1"=="" goto run',
            'for %%C in (push pull fetch) do if "%~1"=="%%C" goto listed',
            'set "CLOWDY_GIT_WORD=%~1"',
            'if not "%CLOWDY_GIT_WORD:~0,1%"=="-" goto run',
            'for %%C in (-C --git-dir --work-tree --namespace --super-prefix --exec-path --attr-source) do if "%~1"=="%%C" goto value',
            'for %%C in (-c --config-env) do if "%~1"=="%%C" goto setting',
            'set CLOWDY_GIT_GLOBALS=%CLOWDY_GIT_GLOBALS% %1',
            'shift /1',
            'goto scan',
            ':value',
            'set CLOWDY_GIT_GLOBALS=%CLOWDY_GIT_GLOBALS% %1 "%~2"',
            'shift /1',
            'shift /1',
            'goto scan',
            // cmd.exe parts `name=value` at the sign unless it is in quotes, so the value may be the next word.
            ':setting',
            'set "CLOWDY_GIT_VALUE="',
            'for /f "tokens=1* delims==" %%A in ("%~2") do set "CLOWDY_GIT_VALUE=%%B"',
            'if defined CLOWDY_GIT_VALUE goto value',
            'for %%C in (push pull fetch) do if "%~3"=="%%C" goto value',
            'set "CLOWDY_GIT_WORD=%~3"',
            'if "%CLOWDY_GIT_WORD:~0,1%"=="-" goto value',
            'set CLOWDY_GIT_GLOBALS=%CLOWDY_GIT_GLOBALS% %1 "%~2=%~3"',
            'shift /1',
            'shift /1',
            'shift /1',
            'goto scan',
            ':listed',
            `if defined ${CARRY_GITHUB_ENV} goto carry`,
            // Through a file: inside `for /f (...)` a bracket or `&` in a path (`C:\Program Files (x86)`) would end the command early.
            'set "CLOWDY_GIT_ANSWER=%TEMP%\\clowdy-git-%RANDOM%%RANDOM%%RANDOM%.txt"',
            '"%REAL_GIT%"%CLOWDY_GIT_GLOBALS% ls-remote --get-url origin >"%CLOWDY_GIT_ANSWER%" 2>nul',
            'if not exist "%CLOWDY_GIT_ANSWER%" goto run',
            'for /f "usebackq delims=" %%U in ("%CLOWDY_GIT_ANSWER%") do set "CLOWDY_GIT_URL=%%U"',
            'del /q "%CLOWDY_GIT_ANSWER%" >nul 2>nul',
            'if not defined CLOWDY_GIT_URL goto run',
            'set "CLOWDY_GIT_URL=%CLOWDY_GIT_URL::=/%"',
            'if "%CLOWDY_GIT_URL:~-1%"=="/" set "CLOWDY_GIT_URL=%CLOWDY_GIT_URL:~0,-1%"',
            'if /i "%CLOWDY_GIT_URL:~-4%"==".git" set "CLOWDY_GIT_URL=%CLOWDY_GIT_URL:~0,-4%"',
            // The address is printed by `set`, never put on a command line, where a sign in it could mean something. No space before the pipe: `set` could take it for a part of the name.
            'set CLOWDY_GIT_URL|findstr /i /l "github.com" >nul || goto run',
            'set CLOWDY_GIT_URL|findstr /i /l /e /g:"%CLOWDY_GIT_LIST%" >nul || goto run',
            ':carry',
            'call "%CLOWDY_CLI%" git-carry %*',
            'set "CARRY_EXIT=%ERRORLEVEL%"',
            `if not "%CARRY_EXIT%"=="${CARRY_NATIVE}" exit /b %CARRY_EXIT%`,
            ':run',
            '"%REAL_GIT%" %*',
            'set "GIT_EXIT=%ERRORLEVEL%"',
            'if not "%GIT_EXIT%"=="0" exit /b %GIT_EXIT%',
            'if not defined CLOWDY_CLI_URL exit /b 0',
            'if not defined CLOWDY_CLI_AUTH exit /b 0',
            'if not defined CLOWDY_CLI exit /b 0',
            'for %%C in (status diff log show rev-parse branch symbolic-ref ls-files add fetch push pull checkout switch config remote) do (',
            '    if "%~1"=="%%C" exit /b 0',
            ')',
            'call "%CLOWDY_CLI%" git-post-commit %*',
            'exit /b 0',
            '',
        ].join('\r\n')
    );

    writeIfChanged(
        join(dir, 'clowdy.cmd'),
        [
            '@echo off',
            `rem ${header}`,
            `${[cmdQuote(runtime), ...runtimeFlags(config, cmdQuote), cmdQuote(entry)].join(' ')} %*`,
            '',
        ].join('\r\n')
    );

    return { dir, command: join(dir, 'clowdy.cmd') };
}

/** `installShim` at the daemon's start: a folder it cannot write is no reason to refuse to start, so its agents then go without the command. */
export function installShimOrWarn(dataDir: string): Shim | undefined {
    try {
        return installShim(dataDir);
    } catch (error) {
        console.warn(
            `[clowdy] the clowdy command could not be written, so agents cannot use tasks or threads:${errorMessage(error)}`
        );

        return undefined;
    }
}
