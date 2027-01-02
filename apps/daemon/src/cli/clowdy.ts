/**
 * `clowdy`, the program an agent runs in its shell to use the runtime's commands (`clowdy thread spawn ...`). It reaches the daemon over the tool
 * bridge's loopback listener with the credential of the session it runs in (`CLOWDY_CLI_URL`, `CLOWDY_CLI_AUTH`, both set by the daemon for the agent
 * process), lists the commands the session may use (`GET /cli/tools`), and calls the one named (`POST /call`). It runs in the agent's process tree,
 * started by the shim the daemon writes (`shim.ts`), and imports nothing of the daemon's but the parser and the size format of files (`task-files.ts`).
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { constants } from 'node:os';
import { dirname } from 'node:path';
import { isatty } from 'node:tty';
import { SHARE_IMAGE_TOOL } from '@clowdy/protocol';

import { readImageFile } from '../imageFiles';
import {
    isRestrictedSudoEnvName,
    parseSudoInvocation,
    SUDO_CHANNEL_STDERR,
    SUDO_CHANNEL_STDIN,
    SUDO_CHANNEL_STDOUT,
    SUDO_ENV_NAME_RE,
    SUDO_FLOW_ACK_BATCH_BYTES,
    SUDO_FLOW_RESUME_BYTES,
    SUDO_FLOW_WINDOW_BYTES,
    type SudoInvocation,
    TRUSTED_SUDO_PATHS,
    verifyTrustedSudoBinary,
} from '../sudo/parse';
import { actionResultText } from './action-result';
import { commandOf, commandText, helpOf, parseCommand, STDIN, summaryOf, UsageError } from './args';
import { discardComputerCapture, pruneComputerCaptures, saveComputerCapture } from './computer-captures';
import { CARRY_NATIVE, parseGitInvocation } from './git-carry';
import { parseGitCommitInvocation } from './git-wrapper';
import { isLocalCliCommand, LOCAL_CLI_HELP, runLocalAutomationCli, runLocalCli } from './local';
import { resolveTaskFilePaths, taskFilesText } from './task-files';

import type { CarryResult } from '../git/agentGit';
import type { CliTool } from './args';

/** The exit codes, which the help names too. */
export const EXIT = {
    done: 0,
    /** The daemon refused the call; its message says why. */
    refused: 1,
    /** A command line that cannot be understood. */
    usage: 2,
    /** The daemon cannot be reached, or does not know this session any more. */
    unreachable: 4,
} as const;

type Failure = 'refused' | 'usage' | 'unreachable';

export interface CliIo {
    env: Record<string, string | undefined>;
    fetch: typeof fetch;
    /** A file's text, or stdin's for `-`; rejects with a `UsageError` when it cannot be read. */
    readText(source: string): string | Promise<string>;
    stdout(text: string): void | Promise<void>;
    stderr(text: string): void | Promise<void>;
    /** Writes raw command output bytes without UTF-8 decoding or newline changes. */
    stdoutBytes?(chunk: Uint8Array): void | Promise<void>;
    stderrBytes?(chunk: Uint8Array): void | Promise<void>;
    /** Raw stdin byte stream forwarded to `sudo` after daemon approval. */
    stdinStream?(): ReadableStream<Uint8Array>;
}

/**
 * Examples of the common flow, by the tool each one uses, in the order of the flow: the overview shows those of the tools the session has, and a
 * command's help its own. `test/cli.test.ts` checks them against the real tools.
 */
export const EXAMPLES: Readonly<Record<string, readonly string[]>> = {
    task_list: [
        'clowdy task list                                    # the work in flight; the counts of backlog and closed work come with it',
        'clowdy task list --ready                            # open tasks whose dependencies are done or canceled',
        'clowdy task list --parent CLW-3                     # the open tasks inside CLW-3; --under lists every task below it, --roots the top level',
        'clowdy task list --status backlog                   # deferred and future tasks parked in Backlog',
        'clowdy task list --status done --updated-since 7d   # closed work, when you need it',
        'clowdy task list --query "csv export"               # a text query searches closed tasks too: check before you create a duplicate',
        'clowdy task list --label blocked                    # the tasks that carry the label, here the ones that wait for the user (a label is a name, in any case)',
        'clowdy task list --archived                         # the archive: closed work that was put away, whatever its status (--query searches it)',
        'clowdy task list --cursor <nextCursor>              # the next page of a long answer',
    ],
    task_get: [
        'clowdy task get CLW-3                                   # also names its parent, the tasks inside it, the files it points at, its checklist count and its latest comments',
    ],
    task_link: ['clowdy task link CLW-3   # show an existing task in this chat without changing its status'],
    task_create: [
        'clowdy task create "CSV export endpoint" --depends-on CLW-1,CLW-2 --description-file - <<\'EOF\'',
        '<Outcome, Owns, Needs, Check, Out of scope>',
        'EOF',
        'clowdy task create "Audit dark mode contrast" --status backlog      # park a future idea in Backlog without triggering Autopilot',
        'clowdy task create "Wire the button" --parent CLW-3                 # a task inside CLW-3, such as a stage of an epic',
        'clowdy task create "Sync the cache" --references .clowdy/work/cache/plan.md,.clowdy/work/cache/research/   # the files and folders it works from, listed on the task',
        'clowdy task create "Pick a payment vendor" --labels Blocked,design   # a name no label has yet makes one; Blocked marks a task that waits for the user',
        'clowdy task create "Fix the crash" --attach ./shot.png               # files uploaded to the task once it exists',
    ],
    task_update: [
        'clowdy task update CLW-3 --status review',
        'clowdy task update CLW-3 --add-depends-on CLW-5 --remove-depends-on CLW-2',
        'clowdy task update CLW-7 --parent CLW-3     # moves CLW-7, with the tasks inside it, under CLW-3',
        'clowdy task update CLW-7 --clear-parent     # makes it a top-level task again',
        'clowdy task update CLW-3 --add-references .clowdy/work/cache/plan.md   # a file or folder the task points at; the user opens it from the task',
        'clowdy task update CLW-3 --add-references "[Fix the cache](https://github.com/acme/app/pull/12)"   # a pull request or any URL, bare or with a title; in a bare URL write a comma as %2C',
        'clowdy task update CLW-3 --remove-references .clowdy/work/cache/plan.md,https://github.com/acme/app/pull/12',
        'clowdy task update CLW-3 --attach ./shot.png,./log.txt   # uploads more files to the task',
        'clowdy task update CLW-3 --add-labels Blocked --remove-labels design   # Blocked: not finished, and it waits for a decision or input only the user can give',
    ],
    task_attach: [
        'clowdy task attach CLW-3 ./shot.png /tmp/spec.pdf   # uploads the files to the task; a file the user sent in this chat is linked, not copied',
    ],
    task_detach: ['clowdy task detach CLW-3 shot.png        # by its id or its exact name, as task get lists them'],
    task_comment: [
        'clowdy task comment CLW-3 "The cache key ignores the locale: fixed in the next commit"   # a note on the task, in Markdown',
        "clowdy task comment CLW-3 --body-file - <<'EOF'",
        '<a longer note: what you did, how it was checked, what is left>',
        'EOF',
    ],
    task_comments: [
        'clowdy task comments CLW-3                          # oldest first; task get shows only the last three, cut short',
        'clowdy task comments CLW-3 --cursor <nextCursor>    # the next page of a long thread',
    ],
    task_archive: [
        'clowdy task archive CLW-3 CLW-4          # closed tasks, each with the tasks inside it: they leave the board and every listing',
        'clowdy task archive CLW-3 --cancel       # an open task is refused without --cancel, which cancels the open ones in it first',
    ],
    task_unarchive: [
        'clowdy task unarchive CLW-3                          # brings it back with the tasks that were archived with it; task get still reads an archived task',
    ],
    thread_spawn: [
        'clowdy thread spawn --title "Fix the login bug" --prompt-file - <<\'EOF\'',
        '<the whole brief: goal, what it owns, decisions made, how to check, how to report>',
        'EOF',
        '# --worktree gives the thread a git worktree of its own, on a branch started from the configured worktree start branch (--base picks another), named after --title (--branch picks the name): merging it back is yours, with git',
        "# then end your turn: the daemon sends you each thread's report when it stops",
    ],
    thread_tell: [
        'clowdy thread tell <thread> "Use the v2 endpoint instead"         # into its running turn when its agent can take it',
        'clowdy thread tell <thread> --mode queue "Then update the docs"  # its next turn',
    ],
    image_generate: [
        'clowdy image generate "A flat green leaf on white" --aspect square   # the user sees it in the chat; the answer has a path where you can look at it',
        'clowdy image generate "Make the sky darker" --reference ./hero.png --save assets/hero-dark.png   # changes an image, and saves the file the task needs',
        "clowdy image generate --count 3 <<'EOF'                              # three variants, a long prompt from stdin",
        '<the prompt>',
        'EOF',
    ],
    thread_wait: ['clowdy thread wait <thread> --timeout-seconds 60  # a short wait only'],
    thread_output: ['clowdy thread output <thread>'],
    thread_stop: ['clowdy thread stop <thread>'],
    thread_archive: ['clowdy thread archive <thread>'],
    workflow_validate: [
        "clowdy workflow validate --script-file - <<'EOF'      # checks a script without running it; errors come with their line",
        '<the script: export const meta = { name, description }; then the body>',
        'EOF',
        'clowdy workflow validate --name review-change        # the file .clowdy/workflows/review-change.js of your folder; --script-path takes any file inside it',
    ],
    workflow_run: [
        'clowdy workflow run --script-file - --args \'{"areas":["api","ui"]}\' <<\'EOF\'',
        '<the script>',
        'EOF',
        'clowdy workflow run --name review-change             # a script kept in the project; --resume <run> replays what a finished run did',
        '# then end your turn: the daemon sends you one message when the run ends, with its result; do not poll workflow status',
    ],
    workflow_status: [
        'clowdy workflow status <run>          # state, calls by state, the result cut at 4,000 characters; it does not wait',
    ],
    workflow_history: [
        'clowdy workflow history <run>                     # the calls, 20 at a time; --cursor <nextCursor> for the next page, --limit up to 100',
        'clowdy workflow history <run> --call 3            # one call in full: its prompt and its result',
    ],
    workflow_list: [
        'clowdy workflow list                              # the runs this chat started, newest first',
        'clowdy workflow list --all                        # the runs of the whole project',
    ],
    workflow_stop: [
        'clowdy workflow stop <run>            # cancels a run that is not over: its workers stop, nothing is undone',
    ],
    automation_check: [
        'clowdy automation check --file flow.yaml   # validates the document and lists every error with path and line',
        "clowdy automation check --file - <<'EOF'",
        '<automation YAML>',
        'EOF',
    ],
    automation_list: ['clowdy automation list                     # the automations saved for this Space'],
    automation_get: [
        'clowdy automation get "Nightly check"      # the YAML with its version, and what waits for an admin',
        'clowdy automation get "Nightly check" --version 3   # an earlier version',
    ],
    automation_new: ['clowdy automation new --file flow.yaml     # saves it, and an admin confirms it in the app'],
    automation_save: [
        'clowdy automation save "Nightly check" --base 4 --file flow.yaml   # a new version over the one you read',
        'clowdy automation save "Nightly check" --base 4 --from 2           # puts an earlier version back',
    ],
    automation_history: [
        'clowdy automation history "Nightly check"  # who saved and confirmed each version',
        'clowdy automation history "Nightly check" --from 2 --to 4   # what changed between two versions',
    ],
    automation_on: ['clowdy automation on "Nightly check"       # starts its schedule, once it is verified'],
    automation_off: ['clowdy automation off "Nightly check"      # stops its schedule, and runs that work go on'],
    automation_delete: ['clowdy automation delete "Nightly check"   # only one that no admin has confirmed'],
    automation_again: ['clowdy automation again <run>              # a new run of the same automation'],
    automation_run: [
        'clowdy automation run "Nightly check"      # starts a saved automation on its device',
        'clowdy automation run --file flow.yaml     # validates and starts a local run on this device',
    ],
    automation_runs: [
        'clowdy automation runs                     # lists recent automation runs in this Space',
        'clowdy automation runs --state running     # filter by run state',
        'clowdy automation runs --local             # those started from a file on this device',
    ],
    automation_run_get: [
        'clowdy automation run-get <run>            # full state of one automation run and all of its steps',
    ],
    automation_log: [
        'clowdy automation log <run> <step>         # script output log or agent transcript summary for one step',
    ],
    automation_cancel: ['clowdy automation cancel <run>             # cancels an active automation run'],
    automation_retry: [
        'clowdy automation retry <run>              # retries a failed automation run from its failed step',
    ],
    automation_reply: [
        'clowdy automation reply "Fixed, see the last commit"   # posts where the run came from: the pull request, the thread or the task',
    ],
    automation_done: [
        'clowdy automation done "Fixed the bug and verified tests"   # closes the open step of this automation chat',
    ],
    automation_stop: [
        'clowdy automation stop "Not a bug; already handled"         # ends the whole automation run as succeeded',
        'clowdy automation stop "Cannot reproduce" --failed          # ends the whole automation run as failed',
    ],
    chat_read: [
        'clowdy chat read <chat>                   # read a mentioned chat in your space',
        'clowdy chat read <chat> --before <nextBefore>   # read the preceding page',
    ],
    board_post: [
        'clowdy board post "I own the workspace schema until integration"   # silent note for other agents in the space (30 min)',
        'clowdy board post --broadcast "Regenerated protocol types; rebuild before testing"   # also steers currently running chats in this worktree',
    ],
    memory_list: [
        'clowdy memory list                        # the notes of both scopes: name, type, description',
        'clowdy memory list --scope space          # one scope, all of it, when the index in the prompt was cut',
    ],
    memory_read: [
        'clowdy memory read prefers-focused-tests   # the whole note; --scope personal|space when both have the name',
    ],
    memory_write: [
        'clowdy memory write payments-freeze --scope space --type project --description "No deploys under services/payments until the audit ends" --body-file - <<\'EOF\'',
        '<the note in Markdown: the fact first, then Why: and How to apply:>',
        'EOF',
        'clowdy memory write payments-freeze --description "The freeze ends 2027-02-01"   # updates the note of that name; fields left out stay',
    ],
    automation_devices: [
        'clowdy automation devices                          # the devices of the Organization: ready, or what is missing and who can put it right',
        'clowdy automation devices --agents claude,codex    # ready for work that needs these agents',
    ],
    memory_delete: ['clowdy memory delete payments-freeze   # a note that is wrong or no longer useful'],
    git_pr_create: [
        'clowdy git pr-create --title "Fix the login redirect" --body-file - <<\'EOF\'',
        '<what changed, how it was checked>',
        'EOF',
        'clowdy git pr-create --title "Try the new cache" --body-file pr.md --base next --draft',
    ],
    git_pr_list: ['clowdy git pr-list --head next --base main   # open PRs with URL, branches and head SHA'],
    git_pr_comment: ["clowdy git pr-comment 12 --body-file - <<'EOF'", '<the comment>', 'EOF'],
    git_pr_merge: [
        'clowdy git pr-merge https://github.com/acme/app/pull/12 --sha <full sha> --method merge   # merge, squash or rebase',
        'clowdy git pr-merge 12 --method squash',
    ],
    git_workflow_run: [
        'clowdy git workflow-run prepare-stable-release.yml --ref main',
        'clowdy git workflow-run release.yml --ref main --input revision=<full sha>',
    ],
    worktree_name: [
        'clowdy worktree name fix-login-redirect   # once, before your first commit: the branch of your worktree is renamed where it stands',
    ],
    worktree_move: [
        'clowdy worktree move fix-login-redirect   # creates and prepares a new worktree and moves this chat there; the UI switches right away and your next turn starts in it',
        'clowdy worktree move --path /abs/path/to/worktree   # moves this chat to an existing worktree of this repository',
    ],
    plan_update: [
        'clowdy plan update --steps \'[{"title":"Read auth flow","status":"completed"},{"title":"Add validation","status":"in_progress"}]\'',
        'clowdy plan update --explanation "Fixing login" --steps-file - <<\'EOF\'',
        '- [x] Read auth flow',
        '- [~] Add validation',
        '- [ ] Run tests',
        'EOF',
    ],
};

/** The options that list task references, where a comma parts the items. */
const REFERENCE_FLAG = /^--(?:add-|remove-)?references(?==|$)/;

/** Stands for a comma inside a Markdown link while the options are parsed; no shell word can hold it. */
const LINK_COMMA = '\0';

/** The words with the commas of each `[Title](https://...)` given as a reference hidden, so the list is not parted inside a link. The brackets of a URL may nest two deep. */
const hideLinkCommas = (words: readonly string[]): string[] =>
    words.map((word, index) =>
        REFERENCE_FLAG.test(word) || REFERENCE_FLAG.test(words[index - 1] ?? '')
            ? word.replace(
                  /\[(?:[^[\]]|\[[^[\]]*\])*\]\([a-z][a-z0-9+.-]+:\/\/(?:[^\s()]|\((?:[^\s()]|\([^\s()]*\))*\))*\)/gi,
                  link => link.replaceAll(',', LINK_COMMA)
              )
            : word
    );

/** Puts the commas back that `hideLinkCommas` hid. */
function restoreLinkCommas(input: Record<string, unknown>): void {
    for (const name of ['references', 'addReferences', 'removeReferences']) {
        const items = input[name];

        if (Array.isArray(items)) {
            input[name] = items.map(item => String(item).replaceAll(LINK_COMMA, ','));
        }
    }
}

function parseStepsFile(toolName: string, text: string): { steps: unknown[]; explanation?: string } {
    const trimmed = text.trim();
    const startsWithCheckbox = /^\[(?: |x|~|\/|>|-|!|in_progress|cancelled)?\]\s+/i.test(trimmed);
    if (trimmed.startsWith('{') || (trimmed.startsWith('[') && !startsWithCheckbox)) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(trimmed);
        } catch {
            throw new UsageError(`${toolName} file is not valid JSON`);
        }
        if (Array.isArray(parsed)) return { steps: parsed };
        if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { steps?: unknown }).steps)) {
            const record = parsed as { steps: unknown[]; explanation?: unknown };
            return {
                steps: record.steps,
                ...(typeof record.explanation === 'string' && { explanation: record.explanation }),
            };
        }
        throw new UsageError(`${toolName} JSON must be an array of steps or {"steps": [...]}`);
    }

    const steps = trimmed
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => {
            const box = /^(?:[-*+]|\d+\.)\s*\[([^\]]*)\]\s*(.+)$/.exec(line) ?? /^\[([^\]]*)\]\s*(.+)$/.exec(line);
            if (!box) return { title: line, status: 'pending' };
            const marker = box[1]!.trim().toLowerCase();
            const title = box[2]!.trim();
            const status =
                marker === 'x'
                    ? 'completed'
                    : marker === '~' || marker === '/' || marker === '>' || marker === 'in_progress'
                      ? 'in_progress'
                      : marker === '-' || marker === '!' || marker === 'cancelled'
                        ? 'cancelled'
                        : 'pending';
            return { title, status };
        })
        .filter(step => step.title.length > 0);
    return { steps };
}

/** The commands, grouped, one line each, with the common flow, for `clowdy` and `clowdy <group>`. */
function overview(tools: readonly CliTool[], group?: string): string {
    const shown = tools.filter(tool => group === undefined || commandOf(tool).group === group);
    const names = shown.map(tool => `${commandOf(tool).group} ${commandOf(tool).command}`);
    const width = Math.max(...names.map(name => name.length)) + 2;
    const examples = Object.entries(EXAMPLES).flatMap(([name, lines]) =>
        shown.some(tool => tool.name === name) ? lines : []
    );

    return [
        `Usage: clowdy ${group ?? '<group>'} <command> [arguments] [options]`,
        '',
        'The commands of this Clowdy session, run from your shell. Each one reaches the Clowdy daemon with the credential of your session.',
        '',
        ...(group === undefined
            ? ['  with-lock <name> -- <command>  Run a local command under a worktree lock', '']
            : []),
        'Commands:',
        ...shown.map(
            (tool, index) => `  ${names[index].padEnd(width)}${commandText(summaryOf(tool.description), tools)}`
        ),
        ...(examples.length > 0 ? ['', 'The common flow:', ...examples.map(example => `  ${example}`)] : []),
        '',
        'Run clowdy <group> <command> --help for its arguments and options. A text option also takes --<name>-file <path>; a path of - reads stdin.',
        'Writes are silent or return a short receipt. Use --json for the full result.',
        '--json prints one JSON object: {"ok":true,"result":...}, or {"ok":false,"error":{"code":"...","message":"..."}} when it fails.',
        'Exit codes: 0 done; 1 the daemon refused (its message says why); 2 a command line it cannot understand; 4 the daemon cannot be reached, or your session has ended.',
    ].join('\n');
}

/** Whether the command line asks for JSON, before the `--` that ends the options. */
function wantsJson(argv: readonly string[]): boolean {
    const end = argv.indexOf('--');

    return (end < 0 ? argv : argv.slice(0, end)).includes('--json');
}

const isHelp = (word: string | undefined) => word === 'help' || word === '--help' || word === '-h';

/** What a tool returned, as a value when it is JSON text and as the text when it is not. */
function parseResult(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

/**
 * Why the daemon could not be reached. A shell in a sandbox (Codex's) forbids every connection, loopback included, and says `EPERM`: the agent must run the
 * command again outside the sandbox, which it asks for with escalated permissions, so the message says so.
 */
function unreachable(error: unknown): string {
    const message = (error as Error).message;

    return `The Clowdy daemon could not be reached: ${message}${/EPERM|not permitted|sandbox/i.test(message) ? '. Your shell looks sandboxed, which forbids this connection: run the same command again with escalated permissions, outside the sandbox' : ''}`;
}

function spawnRealSudo(args: readonly string[], io: CliIo): Promise<number> {
    const realSudo = io.env.CLOWDY_REAL_SUDO || '/usr/bin/sudo';
    const childEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(io.env)) {
        if (value !== undefined && key !== 'CLOWDY_REAL_SUDO') {
            childEnv[key] = value;
        }
    }
    return new Promise<number>(resolve => {
        const child = spawn(realSudo, [...args], { stdio: 'inherit', env: childEnv });
        const onInt = () => child.kill('SIGINT');
        const onTerm = () => child.kill('SIGTERM');
        process.on('SIGINT', onInt);
        process.on('SIGTERM', onTerm);
        let failedToStart = false;
        child.on('error', error => {
            failedToStart = true;
            void io.stderr(`sudo: cannot start ${realSudo}: ${error.message}`);
        });
        child.on('close', (status, signal) => {
            (process as EventEmitter).removeListener('SIGINT', onInt);
            (process as EventEmitter).removeListener('SIGTERM', onTerm);
            resolve(failedToStart ? 127 : (status ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1)));
        });
    });
}

function collectPreservedEnv(
    preserveEnv: 'none' | 'all' | string[],
    env: Record<string, string | undefined>
): Record<string, string> | undefined {
    if (preserveEnv === 'none') return undefined;
    const result: Record<string, string> = {};
    let count = 0;
    let totalBytes = 0;
    const MAX_ENTRIES = 256;
    const MAX_VALUE_LEN = 16_384;
    const MAX_TOTAL_BYTES = 64 * 1024;
    const add = (key: string, value: string | undefined) => {
        if (value === undefined || count >= MAX_ENTRIES) return;
        if (!SUDO_ENV_NAME_RE.test(key) || isRestrictedSudoEnvName(key)) return;
        if (value.length > MAX_VALUE_LEN) return;
        const size = Buffer.byteLength(key) + Buffer.byteLength(value);
        if (totalBytes + size > MAX_TOTAL_BYTES) return;
        result[key] = value;
        count++;
        totalBytes += size;
    };
    if (preserveEnv === 'all') {
        for (const [key, value] of Object.entries(env)) add(key, value);
    } else {
        for (const name of preserveEnv) add(name, env[name]);
    }
    return count > 0 ? result : undefined;
}

const NONINTERACTIVE_NEEDS_PASSWORD_RE = /a password is required|interactive authentication is required/i;
const NONINTERACTIVE_STDERR_BUFFER_BYTES = 4096;

function resolveTrustedSudoForPreprobe(env: Record<string, string | undefined>): string | undefined {
    if (env.CLOWDY_SUDO_TEST_SKIP_NONINTERACTIVE === '1') return undefined;
    if (env.CLOWDY_REAL_SUDO) {
        return verifyTrustedSudoBinary(env.CLOWDY_REAL_SUDO);
    }
    for (const candidate of TRUSTED_SUDO_PATHS) {
        const verified = verifyTrustedSudoBinary(candidate);
        if (verified) return verified;
    }
    return undefined;
}

/**
 * Attempts `LC_ALL=C <realSudo> -k -n <sudoFlags> <envAssignments> -- <commandArgs>` inheriting stdin and stdout
 * while buffering up to 4 KiB of stderr.
 * - When a password is required, `sudo -k -n` fails before exec'ing the command and never reads stdin; we discard
 *   its refusal line and return `{ ran: false }` so `runSudoCarry` opens the WebSocket approval flow.
 * - When no password is required (partial `NOPASSWD`, `sudo -u <self>`), the command runs natively to completion
 *   with full stdin/stdout/stderr and returns `{ ran: true, exitCode }`.
 */
export async function tryNonInteractiveSudo(
    binary: string,
    parsed: SudoInvocation,
    io: CliIo
): Promise<{ ran: false } | { ran: true; exitCode: number }> {
    const childEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(io.env)) {
        if (
            value !== undefined &&
            key !== 'CLOWDY_REAL_SUDO' &&
            key !== 'CLOWDY_SUDO_URL' &&
            key !== 'CLOWDY_SUDO_AUTH' &&
            key !== 'CLOWDY_CLI_URL' &&
            key !== 'CLOWDY_CLI_AUTH' &&
            key !== 'SUDO_ASKPASS'
        ) {
            childEnv[key] = value;
        }
    }
    childEnv.LC_ALL = 'C';

    const writeStderr = async (chunk: Uint8Array): Promise<void> => {
        if (chunk.byteLength === 0) return;
        if (io.stderrBytes) {
            try {
                await io.stderrBytes(chunk);
            } catch {
                // Ignore broken stderr pipe.
            }
            return;
        }
        const text = new TextDecoder().decode(chunk);
        const line = text.endsWith('\n') ? text.slice(0, -1) : text;
        await io.stderr(line);
    };

    const args = ['-k', '-n', ...parsed.sudoFlags, ...parsed.envAssignments, '--', ...parsed.commandArgs];

    return new Promise(resolve => {
        const child = spawn(binary, args, {
            cwd: parsed.cwd,
            env: childEnv,
            stdio: ['inherit', 'inherit', 'pipe'],
        });
        const onInt = () => child.kill('SIGINT');
        const onTerm = () => child.kill('SIGTERM');
        process.on('SIGINT', onInt);
        process.on('SIGTERM', onTerm);

        let flushed = false;
        const buffered: Buffer[] = [];
        let bufferedBytes = 0;
        let stderrChain = Promise.resolve();
        let failedToStart = false;

        const flushBuffered = () => {
            if (flushed) return;
            flushed = true;
            if (buffered.length > 0) {
                const combined = Buffer.concat(buffered.splice(0));
                stderrChain = stderrChain.then(() => writeStderr(combined));
            }
        };

        child.stderr?.on('data', (chunk: Buffer) => {
            if (flushed) {
                stderrChain = stderrChain.then(() => writeStderr(chunk));
                return;
            }
            if (bufferedBytes + chunk.byteLength <= NONINTERACTIVE_STDERR_BUFFER_BYTES) {
                buffered.push(Buffer.from(chunk));
                bufferedBytes += chunk.byteLength;
                return;
            }
            flushBuffered();
            stderrChain = stderrChain.then(() => writeStderr(chunk));
        });

        child.on('error', () => {
            failedToStart = true;
        });

        child.on('close', (status, signal) => {
            (process as EventEmitter).removeListener('SIGINT', onInt);
            (process as EventEmitter).removeListener('SIGTERM', onTerm);

            if (failedToStart) {
                resolve({ ran: false });
                return;
            }

            const exitCode = status ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1);
            if (!flushed && exitCode === 1) {
                const stderrText = Buffer.concat(buffered).toString('utf8');
                if (NONINTERACTIVE_NEEDS_PASSWORD_RE.test(stderrText)) {
                    resolve({ ran: false });
                    return;
                }
            }

            flushBuffered();
            void stderrChain.finally(() => resolve({ ran: true, exitCode }));
        });
    });
}

async function runSudoCarry(args: readonly string[], io: CliIo): Promise<number> {
    const sudoUrl = io.env.CLOWDY_SUDO_URL;
    const sudoAuth = io.env.CLOWDY_SUDO_AUTH;
    if (!sudoUrl || !sudoAuth) {
        return spawnRealSudo(args, io);
    }

    let cwd: string;
    try {
        cwd = process.cwd();
    } catch {
        await io.stderr('sudo: current working directory does not exist');
        return EXIT.refused;
    }

    let parsed: SudoInvocation;
    let preservedEnv: Record<string, string> | undefined;
    try {
        const result = parseSudoInvocation(args, cwd);
        if (!result) {
            return spawnRealSudo(args, io);
        }
        parsed = result;
        preservedEnv = collectPreservedEnv(parsed.preserveEnv, io.env);
    } catch (error) {
        await io.stderr(`sudo: ${error instanceof Error ? error.message : String(error)}`);
        return EXIT.refused;
    }

    // Try non-interactive `sudo -k -n` first (zero timer, full inherited stdin/stdout for partial NOPASSWD rules).
    const trustedSudo = resolveTrustedSudoForPreprobe(io.env);
    if (trustedSudo) {
        const preprobe = await tryNonInteractiveSudo(trustedSudo, parsed, io);
        if (preprobe.ran) {
            return preprobe.exitCode;
        }
    }

    const writeBytes = async (channel: 'stdout' | 'stderr', chunk: Uint8Array): Promise<void> => {
        if (chunk.byteLength === 0) return;
        const writer = channel === 'stdout' ? io.stdoutBytes : io.stderrBytes;
        if (writer) {
            await writer(chunk);
            return;
        }
        const text = new TextDecoder().decode(chunk);
        const line = text.endsWith('\n') ? text.slice(0, -1) : text;
        await (channel === 'stdout' ? io.stdout(line) : io.stderr(line));
    };

    const wsUrl = sudoUrl.startsWith('http://')
        ? `ws://${sudoUrl.slice('http://'.length)}`
        : sudoUrl.startsWith('https://')
          ? `wss://${sudoUrl.slice('https://'.length)}`
          : sudoUrl;

    const outcome = await new Promise<
        { kind: 'exit'; code: number } | { kind: 'native' } | { kind: 'error'; message: string; exitCode: number }
    >(resolve => {
        let settled = false;
        let aborted = false;
        let writeChain = Promise.resolve();
        let queuedOutChunks = 0;
        let pendingOutAckBytes = 0;
        let inFlightInBytes = 0;
        const inCreditWaiters = new Set<() => void>();
        let stdinReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        let stdinStarted = false;
        let ws: WebSocket;

        const wakeInCredit = () => {
            for (const wake of [...inCreditWaiters]) {
                inCreditWaiters.delete(wake);
                wake();
            }
        };

        const cleanupListeners = () => {
            (process as EventEmitter).removeListener('SIGINT', onInt);
            (process as EventEmitter).removeListener('SIGTERM', onTerm);
            (process as EventEmitter).removeListener('SIGPIPE', onBrokenPipe);
            process.stdout.removeListener('error', onPipeError);
            process.stderr.removeListener('error', onPipeError);
        };

        const finish = (
            result:
                | { kind: 'exit'; code: number }
                | { kind: 'native' }
                | { kind: 'error'; message: string; exitCode: number },
            immediate = false
        ) => {
            if (settled) return;
            settled = true;
            if (immediate) aborted = true;
            cleanupListeners();
            wakeInCredit();
            void stdinReader?.cancel().catch(() => undefined);
            if (immediate) {
                resolve(result);
            } else {
                void writeChain.finally(() => resolve(result));
            }
        };

        const onBrokenPipe = () => {
            try {
                ws?.close(1000, 'EPIPE');
            } catch {
                // Ignore.
            }
            finish({ kind: 'exit', code: 141 }, true);
        };
        const onPipeError = (error: NodeJS.ErrnoException) => {
            if (error?.code === 'EPIPE' || error?.code === 'ERR_STREAM_DESTROYED') {
                onBrokenPipe();
            }
        };
        const onInt = () => {
            try {
                ws?.close(1000, 'SIGINT');
            } catch {
                // Ignore.
            }
            finish({ kind: 'exit', code: 130 }, true);
        };
        const onTerm = () => {
            try {
                ws?.close(1000, 'SIGTERM');
            } catch {
                // Ignore.
            }
            finish({ kind: 'exit', code: 143 }, true);
        };
        process.on('SIGINT', onInt);
        process.on('SIGTERM', onTerm);
        process.on('SIGPIPE', onBrokenPipe);
        process.stdout.on('error', onPipeError);
        process.stderr.on('error', onPipeError);

        const waitForInCredit = async (): Promise<boolean> => {
            if (inFlightInBytes >= SUDO_FLOW_WINDOW_BYTES) {
                while (!settled && !aborted && inFlightInBytes >= SUDO_FLOW_RESUME_BYTES) {
                    await new Promise<void>(wake => inCreditWaiters.add(wake));
                }
            }
            return !settled && !aborted;
        };

        const startStdinPump = () => {
            if (stdinStarted) return;
            stdinStarted = true;
            const stream = io.stdinStream?.();
            if (!stream) {
                try {
                    ws.send(JSON.stringify({ type: 'stdin-end' }));
                } catch {
                    // Ignore.
                }
                return;
            }
            const reader = stream.getReader();
            stdinReader = reader;
            void (async () => {
                try {
                    for (;;) {
                        if (!(await waitForInCredit())) break;
                        const { done, value } = await reader.read();
                        if (done || settled || aborted) break;
                        if (value && value.byteLength > 0) {
                            for (let offset = 0; offset < value.byteLength; offset += 64 * 1024) {
                                if (!(await waitForInCredit())) break;
                                const slice = value.subarray(offset, Math.min(offset + 64 * 1024, value.byteLength));
                                const frame = new Uint8Array(1 + slice.byteLength);
                                frame[0] = SUDO_CHANNEL_STDIN;
                                frame.set(slice, 1);
                                ws.send(frame);
                                inFlightInBytes += slice.byteLength;
                            }
                        }
                    }
                    if (!settled && !aborted) {
                        ws.send(JSON.stringify({ type: 'stdin-end' }));
                    }
                } catch {
                    // Socket closed or stdin ended.
                } finally {
                    reader.releaseLock();
                }
            })();
        };

        const enqueueOutputWrite = (channel: 'stdout' | 'stderr', payload: Uint8Array) => {
            const bytes = payload.byteLength;
            queuedOutChunks++;
            writeChain = writeChain.then(() => {
                if (aborted) return;
                return writeBytes(channel, payload)
                    .then(() => {
                        queuedOutChunks--;
                        pendingOutAckBytes += bytes;
                        if (
                            !settled &&
                            !aborted &&
                            (pendingOutAckBytes >= SUDO_FLOW_ACK_BATCH_BYTES || queuedOutChunks === 0)
                        ) {
                            const ack = pendingOutAckBytes;
                            pendingOutAckBytes = 0;
                            try {
                                ws.send(JSON.stringify({ type: 'out-ack', bytes: ack }));
                            } catch {
                                // Socket already closing.
                            }
                        }
                    })
                    .catch(() => {
                        queuedOutChunks = Math.max(0, queuedOutChunks - 1);
                        onBrokenPipe();
                    });
            });
        };

        try {
            ws = new WebSocket(wsUrl, {
                headers: { authorization: `Bearer ${sudoAuth}` },
            } as unknown as string[]);
            ws.binaryType = 'arraybuffer';
        } catch (error) {
            finish({ kind: 'error', message: unreachable(error), exitCode: EXIT.unreachable });
            return;
        }

        ws.addEventListener('open', () => {
            if (settled) return;
            ws.send(JSON.stringify({ type: 'start', args, cwd, ...(preservedEnv && { preservedEnv }) }));
        });

        ws.addEventListener('message', event => {
            if (settled) return;
            const data = event.data;
            if (typeof data === 'string') {
                let msg: { type?: string; code?: number; message?: string; bytes?: number };
                try {
                    msg = JSON.parse(data) as typeof msg;
                } catch {
                    return;
                }
                if (msg.type === 'in-ack' && typeof msg.bytes === 'number' && msg.bytes > 0) {
                    inFlightInBytes = Math.max(0, inFlightInBytes - msg.bytes);
                    if (inFlightInBytes < SUDO_FLOW_RESUME_BYTES) {
                        wakeInCredit();
                    }
                } else if (msg.type === 'ready') {
                    startStdinPump();
                } else if (msg.type === 'native') {
                    try {
                        ws.close(1000, 'native');
                    } catch {
                        // Ignore.
                    }
                    finish({ kind: 'native' });
                } else if (msg.type === 'exit') {
                    try {
                        ws.close(1000, 'done');
                    } catch {
                        // Ignore.
                    }
                    finish({ kind: 'exit', code: typeof msg.code === 'number' ? msg.code : 1 });
                } else if (msg.type === 'error') {
                    try {
                        ws.close(1000, 'error');
                    } catch {
                        // Ignore.
                    }
                    finish({
                        kind: 'error',
                        message: msg.message ?? 'sudo request refused',
                        exitCode: EXIT.refused,
                    });
                }
                return;
            }

            const bytes =
                data instanceof ArrayBuffer ? new Uint8Array(data) : data instanceof Uint8Array ? data : undefined;
            if (!bytes || bytes.byteLength <= 1) return;
            const channel = bytes[0];
            const payload = bytes.subarray(1);
            if (channel === SUDO_CHANNEL_STDOUT) {
                enqueueOutputWrite('stdout', payload);
            } else if (channel === SUDO_CHANNEL_STDERR) {
                enqueueOutputWrite('stderr', payload);
            }
        });

        ws.addEventListener('error', () => {
            finish({
                kind: 'error',
                message: 'The Clowdy daemon could not be reached for sudo approval',
                exitCode: EXIT.unreachable,
            });
        });

        ws.addEventListener('close', () => {
            finish({
                kind: 'error',
                message: 'The Clowdy sudo session ended before the command completed',
                exitCode: EXIT.unreachable,
            });
        });
    });

    if (outcome.kind === 'native') {
        return spawnRealSudo(args, io);
    }
    if (outcome.kind === 'error') {
        await io.stderr(`sudo: ${outcome.message}`);
        return outcome.exitCode;
    }
    return outcome.code;
}

/** Runs one command line (`argv` without the program's name) and returns the exit code. */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
    const json = wantsJson(argv);
    const fail = async (failure: Failure, message: string): Promise<number> => {
        if (json) {
            await io.stdout(JSON.stringify({ ok: false, error: { code: failure, message } }));
        }

        await io.stderr(message);

        return EXIT[failure];
    };
    const base = io.env.CLOWDY_CLI_URL;
    const auth = io.env.CLOWDY_CLI_AUTH;

    if (argv[0] === 'sudo-carry') {
        return runSudoCarry(argv.slice(1), io);
    }

    if (isLocalCliCommand(argv[0])) {
        if (base || auth) return fail('refused', 'This command is for a local terminal outside an agent session');
        return runLocalCli(argv, io);
    }
    if (!base && !auth && argv[0] === 'automation') {
        return runLocalAutomationCli(argv.slice(1), io);
    }
    if (!base && !auth && (argv.length === 0 || (argv.length === 1 && isHelp(argv[0])))) {
        await io.stdout(LOCAL_CLI_HELP);
        return EXIT.done;
    }

    if (!base || !auth) {
        return fail(
            'unreachable',
            'clowdy works only inside an agent session that Clowdy started: CLOWDY_CLI_URL and CLOWDY_CLI_AUTH are not set'
        );
    }

    const headers = { authorization: `Bearer ${auth}`, 'content-type': 'application/json' };
    const ended = 'The credential of this session is no longer valid: the agent session it belongs to has ended';
    // Before the commands are listed: it is a git command the agent typed, and says on one line why it did not run.
    if (argv[0] === 'git-carry') {
        const args = argv.slice(1);
        const { GIT_DIR: gitDir, GIT_WORK_TREE: workTree } = io.env;
        const cwd = process.cwd();
        const asked = parseGitInvocation(args, cwd, { gitDir, workTree });
        if (!asked) return CARRY_NATIVE;
        // The wrapper hands over only a repository of the App's, where git has no sign-in of its own: a daemon that does not answer is the end of it.
        const stopped = async (reason: string) => {
            const line = reason.replace(/\s+/g, ' ');
            await io.stderr(
                `fatal: git ${asked.command} did not run. This repository uses the Clowdy GitHub App, which only Clowdy can reach. ${line}`
            );
            return EXIT.unreachable;
        };
        let answer: { isError: boolean; text: string };
        try {
            const response = await io.fetch(`${base}/call`, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    name: 'git_carry',
                    arguments: { args, cwd, ...(gitDir && { gitDir }), ...(workTree && { workTree }) },
                }),
                timeout: false,
            });
            if (response.status === 401) return await stopped(ended);
            if (!response.ok) return await stopped(`The Clowdy daemon answered HTTP ${response.status}`);
            answer = (await response.json()) as typeof answer;
        } catch (error) {
            return await stopped(unreachable(error));
        }
        // Said on one stream, as git says it.
        if (answer.isError) {
            await io.stderr(`fatal: ${answer.text}`);
            return EXIT.refused;
        }
        const result = JSON.parse(answer.text) as CarryResult;
        if (!result.carried) {
            if (result.note) await io.stderr(result.note);
            return CARRY_NATIVE;
        }
        await io.stderr(result.message);
        return result.conflicts ? EXIT.refused : EXIT.done;
    }

    let tools: CliTool[];

    try {
        const response = await io.fetch(`${base}/cli/tools`, { headers });

        if (response.status === 401) {
            return await fail('unreachable', ended);
        }

        if (!response.ok) {
            return await fail('unreachable', `The Clowdy daemon did not list the commands (HTTP ${response.status})`);
        }

        tools = ((await response.json()) as { tools: CliTool[] }).tools;
    } catch (error) {
        return fail('unreachable', unreachable(error));
    }

    // `clowdy`, `clowdy help` and `clowdy --help` list everything; `clowdy help <group> [<command>]` is `clowdy <group> [<command>] --help`.
    const words = isHelp(argv[0]) ? [...argv.slice(1), ...(argv.length > 1 ? ['--help'] : [])] : argv;
    const [group, command, ...rest] = words;

    if (group === undefined || isHelp(group) || (group === '--json' && command === undefined)) {
        await io.stdout(overview(tools));

        return EXIT.done;
    }

    if (argv[0] === 'git-post-commit') {
        const parsed = parseGitCommitInvocation(argv.slice(1), process.cwd(), io.env);
        if (!parsed.isCommit || parsed.skip) {
            return EXIT.done;
        }
        try {
            const response = await io.fetch(`${base}/call`, {
                method: 'POST',
                headers,
                body: JSON.stringify({ name: 'git_post_commit', arguments: { cwd: parsed.cwd } }),
                timeout: false,
            });
            if (!response.ok) return EXIT.done;
            const answer = (await response.json()) as { isError: boolean; text: string };
            if (answer.isError) return EXIT.done;
            const receipt = actionResultText('git_post_commit', JSON.parse(answer.text));
            if (receipt) await io.stdout(receipt);
        } catch {
            // Post-commit sync never turns a succeeded local commit into a failure.
        }
        return EXIT.done;
    }

    if (group === 'with-lock') {
        if (isHelp(command)) {
            await io.stdout(
                'Usage: clowdy with-lock <name> -- <command> [arguments]\nRun a local command while holding a worktree lock'
            );
            return EXIT.done;
        }
        if (!command || rest[0] !== '--' || !rest[1]) {
            return fail('usage', 'Usage: clowdy with-lock <name> -- <command> [arguments]');
        }
        const call = async (name: string, args: Record<string, unknown>) => {
            const response = await io.fetch(`${base}/call`, {
                method: 'POST',
                headers,
                body: JSON.stringify({ name, arguments: args }),
                timeout: false,
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return (await response.json()) as { isError: boolean; text: string };
        };
        let token: string;
        try {
            const acquired = await call('lock_acquire', { name: command, cwd: process.cwd() });
            if (acquired.isError) return fail('refused', acquired.text);
            token = (JSON.parse(acquired.text) as { token: string }).token;
        } catch (error) {
            return fail('unreachable', unreachable(error));
        }
        let code = 1;
        try {
            code = await new Promise<number>(resolve => {
                const child = spawn(rest[1]!, rest.slice(2), { stdio: 'inherit', env: process.env });
                const signals = ['SIGINT', 'SIGTERM'] as const;
                const forward = (signal: (typeof signals)[number]) => child.kill(signal);
                const onInt = () => forward('SIGINT');
                const onTerm = () => forward('SIGTERM');
                process.on('SIGINT', onInt);
                process.on('SIGTERM', onTerm);
                let failedToStart = false;
                child.on('error', error => {
                    failedToStart = true;
                    void io.stderr(`Cannot start command: ${error.message}`);
                });
                child.on('close', (status, signal) => {
                    (process as EventEmitter).removeListener('SIGINT', onInt);
                    (process as EventEmitter).removeListener('SIGTERM', onTerm);
                    resolve(failedToStart ? 1 : (status ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1)));
                });
            });
        } finally {
            try {
                const released = await call('lock_release', { token });
                if (released.isError) await io.stderr(`Could not release lock: ${released.text}`);
            } catch (error) {
                await io.stderr(`Could not release lock: ${(error as Error).message}`);
            }
        }
        return code;
    }

    if (!tools.some(tool => commandOf(tool).group === group)) {
        return fail('usage', `Unknown command "${group}"\n\n${overview(tools)}`);
    }

    if (command === undefined || isHelp(command)) {
        await io.stdout(overview(tools, group));

        return EXIT.done;
    }

    const tool = tools.find(
        candidate => commandOf(candidate).group === group && commandOf(candidate).command === command
    );

    if (!tool) {
        return fail('usage', `Unknown command "${group} ${command}"\n\n${overview(tools, group)}`);
    }

    let input: Record<string, unknown>;

    try {
        const parsed = parseCommand(tool, hideLinkCommas(rest));

        if (parsed.help) {
            await io.stdout(helpOf(tool, tools, EXAMPLES[tool.name]));

            return EXIT.done;
        }

        input = parsed.arguments;
        restoreLinkCommas(input);
        if (tool.name === 'board_post') input.cwd = process.cwd();
        if (
            tool.name === 'git_pr_create' ||
            tool.name === 'git_pr_list' ||
            tool.name === 'git_pr_comment' ||
            tool.name === 'git_pr_merge' ||
            tool.name === 'git_workflow_run'
        ) {
            input.cwd ??= process.cwd();
        }
        resolveTaskFilePaths(tool.name, input, process.cwd());

        for (const [name, source] of Object.entries(parsed.files)) {
            const text = await io.readText(source);
            const property = tool.inputSchema.properties?.[name];
            if (property?.type === 'array' && property.items?.type === 'object') {
                const parsedValue = parseStepsFile(tool.name, text);
                input[name] = parsedValue.steps;
                if (parsedValue.explanation !== undefined && input.explanation === undefined) {
                    input.explanation = parsedValue.explanation;
                }
            } else {
                input[name] = text;
            }
        }
    } catch (error) {
        if (error instanceof UsageError) {
            return fail('usage', `${error.message}\nRun clowdy ${group} ${command} --help for the usage`);
        }

        throw error;
    }

    if (tool.name === 'computer_cleanup') {
        try {
            await discardComputerCapture(String(input.path));
            await io.stdout(json ? JSON.stringify({ ok: true, result: 'Capture removed' }) : 'Capture removed');
            return EXIT.done;
        } catch (error) {
            return fail('refused', error instanceof Error ? error.message : 'Cannot remove capture');
        }
    }
    if (tool.name === 'computer_js') await pruneComputerCaptures().catch(() => {});
    if (tool.name === SHARE_IMAGE_TOOL && typeof input.path === 'string') {
        const path = await realpath(input.path).catch(() => undefined);
        const image = path && (await readImageFile(path, dirname(path)));
        if (!path || !image) return fail('refused', 'Share a readable PNG, JPEG, GIF or WebP of at most 4 MB');
        input.path = path;
        input.digest = createHash('sha256').update(Buffer.from(image.data, 'base64')).digest('hex');
    }

    let answer: { isError: boolean; text: string; content?: { type: string; mimeType?: string; data?: string }[] };

    try {
        // A call may be silent for as long as the tool takes (`thread wait`, up to 10 minutes), longer than Bun's idle limit of a request (5 minutes). The
        // daemon bounds every call, and ends the ones of a session that is over.
        const response = await io.fetch(`${base}/call`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ name: tool.name, arguments: input }),
            timeout: false,
        });

        if (response.status === 401) {
            return await fail('unreachable', ended);
        }

        if (!response.ok) {
            return await fail(
                'unreachable',
                `The Clowdy daemon did not take the call (HTTP ${response.status}): ${(await response.text()).slice(0, 500)}`
            );
        }

        answer = (await response.json()) as typeof answer;
    } catch (error) {
        return fail('unreachable', unreachable(error));
    }

    if (answer.isError) {
        return fail('refused', answer.text);
    }

    const result = parseResult(answer.text);
    const receipt = json ? undefined : actionResultText(tool.name, result);
    if (receipt === '') return EXIT.done;

    const imagePaths: string[] = [];
    if (tool.name === 'computer_js') {
        for (const item of answer.content ?? []) {
            if (
                item.type === 'image' &&
                (item.mimeType === 'image/png' || item.mimeType === 'image/jpeg') &&
                typeof item.data === 'string'
            ) {
                imagePaths.push(await saveComputerCapture({ mimeType: item.mimeType, data: item.data }));
            }
        }
    }
    const imageNotes = imagePaths.map(
        path =>
            `\nScreenshot saved to ${path}; read it with an image tool and run clowdy computer cleanup --path <path> when finished`
    );
    const formatted = json
        ? JSON.stringify({
              ok: true,
              result,
              ...(imagePaths.length > 0 && { imagePath: imagePaths[0] }),
              ...(imagePaths.length > 1 && { imagePaths }),
          })
        : `${receipt ?? taskFilesText(tool.name, result) ?? answer.text}${imageNotes.join('')}`;
    if (formatted !== '') {
        await io.stdout(formatted);
    }

    return EXIT.done;
}

/** How long stdin may stay silent without ending before a read of `-` gives up: an agent's shell may leave stdin open with nobody writing to it. */
const STDIN_IDLE_MS = 10_000;

/** What `readSource` reads stdin through; the process's own by default. */
export interface StdinSource {
    isTTY: boolean;
    stream(): ReadableStream<Uint8Array>;
}

const processStdin = (): StdinSource => ({ isTTY: isatty(0), stream: () => Bun.stdin.stream() });

/** Reads `reader` to its end, giving up when it stays silent for `idleMs`. */
async function readAll(
    reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> },
    idleMs: number
): Promise<string> {
    const decoder = new TextDecoder();
    let text = '';

    for (;;) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const idle = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
                () =>
                    reject(
                        new UsageError(
                            `Nothing came on stdin for ${idleMs / 1000} s and it did not end. Give the text with a heredoc (<<'EOF' ... EOF), a pipe that ends, or a file`
                        )
                    ),
                idleMs
            );
        });
        const next = await Promise.race([reader.read(), idle]).finally(() => clearTimeout(timer));

        if (next.done) {
            return text + decoder.decode();
        }

        text += decoder.decode(next.value, { stream: true });
    }
}

/**
 * The text a `--<name>-file` option (or a bare `-`) names, without its trailing line breaks (a heredoc ends with one): a file's, or stdin's for `-`.
 * Stdin that is a terminal, that is empty, or that stays silent without ending is refused with a `UsageError`, so an agent never hangs on it.
 */
export async function readSource(
    source: string,
    stdin: StdinSource = processStdin(),
    idleMs = STDIN_IDLE_MS
): Promise<string> {
    const trim = (text: string) => text.replace(/[\r\n]+$/, '');

    if (source !== STDIN) {
        try {
            return trim(readFileSync(source, 'utf8'));
        } catch (error) {
            throw new UsageError(`Cannot read ${source}: ${(error as Error).message}`);
        }
    }

    if (stdin.isTTY) {
        throw new UsageError(
            "- reads the text from stdin, but stdin is a terminal and nothing is piped in. Give the text with a heredoc (<<'EOF' ... EOF), a pipe, or a file"
        );
    }

    const reader = stdin.stream().getReader();
    let text: string;

    try {
        text = await readAll(reader, idleMs);
    } catch (error) {
        throw error instanceof UsageError ? error : new UsageError(`Cannot read stdin: ${(error as Error).message}`);
    } finally {
        void reader.cancel().catch(() => undefined);
    }

    if (text.trim() === '') {
        throw new UsageError(
            "- reads the text from stdin, but stdin was empty. Give the text with a heredoc (<<'EOF' ... EOF), a pipe, or a file"
        );
    }

    return trim(text);
}

/** Writes all of `text` and a line break before the process exits, which a pipe of a large output needs; a reader that went away is no failure. */
async function write(target: typeof Bun.stdout, text: string): Promise<void> {
    try {
        await Bun.write(target, `${text}\n`);
    } catch {
        // The reader closed the pipe (`clowdy thread log x | head -1`): nobody reads the rest.
    }
}

/** Writes raw bytes through Node's WriteStream so backpressure and EPIPE work reliably without Bun.write FD conflicts. */
function writeBytes(stream: NodeJS.WriteStream, chunk: Uint8Array): Promise<void> {
    if (chunk.byteLength === 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
        stream.write(chunk, error => {
            if (error) reject(error);
            else resolve();
        });
    });
}

if (import.meta.main) {
    const idle = Number(process.env.CLOWDY_CLI_STDIN_IDLE_MS);
    const code = await runCli(process.argv.slice(2), {
        env: process.env,
        fetch,
        readText: source => readSource(source, processStdin(), idle > 0 ? idle : STDIN_IDLE_MS),
        stdout: text => write(Bun.stdout, text),
        stderr: text => write(Bun.stderr, text),
        stdoutBytes: chunk => writeBytes(process.stdout, chunk),
        stderrBytes: chunk => writeBytes(process.stderr, chunk),
        stdinStream: () => Bun.stdin.stream(),
    });

    process.exit(code);
}
