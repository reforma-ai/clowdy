import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { runProgram } from '../../process/run';
import { CHAT_TITLE_INSTRUCTIONS } from '../chatTitle';
import { GenerateFailure } from '../recipe';
import { grokAuthPath } from './account';

import type { CleanupContext, PrepareContext, Prepared, Recipe } from '../recipe';

const INSTRUCTIONS = 'You write git commit messages. Reply with the single line asked for, nothing else.';

const SIGN_IN = 'grok login --device-auth';

const NOT_SIGNED_IN = `Grok is not signed in: sign in from Providers, or run ${SIGN_IN} in a terminal`;

/**
 * The built-in tools of Grok Build 2.0.31, which a run for text takes out one by one: an empty `--tools` list leaves them all on. The names are the ones its docs give
 * (`14-headless-mode.md`), and that build took each without the warning it prints on stderr for a name that removes nothing (`Glob` is one, so it stays).
 */
export const GROK_TOOLS: readonly string[] = [
    'Shell',
    'Await',
    'Execute',
    'StrReplace',
    'write',
    'Delete',
    'read_file',
    'grep',
    'list_dir',
    'ReadLints',
    'todo_write',
    'SwitchMode',
    'AskQuestion',
    'CreatePlan',
    'CallMcpTool',
    'GetMcpTools',
    'FetchMcpResource',
    'ListMcpResources',
    'GenerateImage',
    'GenerateVideo',
    'CreateGoal',
    'UpdateGoal',
    'XSearch',
    'SendFeedback',
    'Agent',
];

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** What Grok printed, as the one JSON object it is; `undefined` for anything else. */
function printedBy(stdout: string): Record<string, unknown> | undefined {
    try {
        const printed: unknown = JSON.parse(stdout);

        return isObject(printed) ? printed : undefined;
    } catch {
        return undefined;
    }
}

/**
 * What Grok needs made for a run (`Recipe.prepare`): two empty folders in place of `HOME` and `GROK_HOME`. Grok reads Claude's and Cursor's files (`~/.claude/CLAUDE.md`, their hooks,
 * MCP servers and skills) and starts the MCP servers, and keeps its sessions, memory and logs in `~/.grok`: with its home out of reach none of it is read or written. The person's login
 * is the one thing it needs from them, and it goes by its path (`GROK_AUTH_PATH`), never copied. Like any `grok` run, one that renews an expired token writes the new one to that file.
 */
async function prepare({ target, dir }: PrepareContext): Promise<Prepared> {
    const home = target.env.HOME ?? target.env.USERPROFILE ?? homedir();
    const folder = join(dir, 'grok-home');
    const empty = join(dir, 'home');

    await mkdir(folder, { mode: 0o700 });
    await mkdir(empty, { mode: 0o700 });

    return {
        env: {
            HOME: empty,
            USERPROFILE: empty,
            GROK_HOME: folder,
            GROK_AUTH_PATH: grokAuthPath({ env: target.env, home }),
            GROK_DISABLE_AUTOUPDATER: '1',
        },
    };
}

/** The session the run wrote, from what it printed. */
const sessionOf = (stdout: string): string | undefined => {
    const printed = printedBy(stdout);
    const id = printed?.session_id ?? printed?.sessionId;

    return typeof id === 'string' && /^[A-Za-z0-9][\w-]{7,}$/.test(id) ? id : undefined;
};

/**
 * What the run left (`Recipe.cleanup`): the session is deleted with Grok's own command, and the folder it was in goes with the run. Whatever else Grok wrote, its logs, its caches and a
 * search index, is in the run's `GROK_HOME`, which is removed with it, so nothing reaches the person's `~/.grok`. A run that was stopped printed no session id and has only its folder removed.
 */
async function cleanup({ target, env, cwd, run, signal }: CleanupContext): Promise<void> {
    if (!run) return;

    const id = sessionOf(run.stdout);

    if (id) await runProgram(target.program, ['sessions', 'delete', id], { env, cwd, timeoutMs: 10_000, signal });
}

/**
 * Grok Build's `grok -p`: its tools denied one by one, web search off, no memory, no sub-agent, our instruction as the whole system prompt, a low reasoning effort and one turn, in an
 * empty home and an empty working folder. The prompt is on standard input (`-p` with no words reads it).
 *
 * The answer is `result` of the JSON Grok prints, and only when `is_error` is `false` and `subtype` is `success`: the exit code alone does not decide, since a run that did not finish
 * can exit 0 with `is_error: true`. A missing login ends with exit 1 and `Not signed in` (2.0.31), which is said in the person's words.
 */
export const grokCommitRecipe: Recipe = {
    instructions: INSTRUCTIONS,
    args: instructions => [
        '-p',
        '--output-format',
        'json',
        '--system-prompt',
        instructions,
        '--no-memory',
        '--no-subagents',
        '--disable-web-search',
        '--disallowed-tools',
        GROK_TOOLS.join(','),
        '--reasoning-effort',
        'low',
        '--max-turns',
        '1',
    ],
    // A file of configuration of their own that the environment names would change what a run with no configuration does. A precaution: what these two variables do was not measured.
    scrub: /^GROK_CONFIG(?:_PATH)?$/,
    prepare,
    cleanup,
    answer: run => {
        const printed = printedBy(run.stdout);

        if (printed?.type === 'error' && /not signed in/i.test(String(printed.message)))
            throw new GenerateFailure('failed', NOT_SIGNED_IN);

        if (run.code === 0 && printed?.is_error === false && printed.subtype === 'success') {
            const result = printed.result;

            if (typeof result === 'string') return result;
        }

        throw new GenerateFailure(
            'failed',
            'Grok ended without an answer: try again, or run grok in a terminal to see why'
        );
    },
};

/** The same run with the instructions that write a chat's title. */
export const grokTitleRecipe: Recipe = { ...grokCommitRecipe, instructions: CHAT_TITLE_INSTRUCTIONS };
