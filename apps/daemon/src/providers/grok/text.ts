import { mkdir, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { runProgram } from '../../process/run';
import { CHAT_TITLE_INSTRUCTIONS } from '../chatTitle';
import { GenerateFailure } from '../recipe';
import { grokAuthPath, readGrokLogin } from './account';

import type { CleanupContext, PrepareContext, Prepared, Recipe } from '../recipe';

const INSTRUCTIONS = 'You write git commit messages. Reply with the single line asked for, nothing else.';

const SIGN_IN = 'grok login --device-auth';

const NOT_SIGNED_IN = `Grok is not signed in: sign in from Providers, or run ${SIGN_IN} in a terminal`;

/**
 * The built-in tools of Grok Build 1.0.98, which a run for text takes out one by one. Grok has no way to take them all out: its headless docs say a `--tools` entry that names no tool leaves
 * the others on, and `--tools ''` left all 24 on and ran `date` (https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/provider-text/research/verification/grok.md, run 1). There is no command that lists them (`grok help`, `grok inspect
 * --json` and `grok models` do not), so the list is copied from the `tool_definitions.json` that a plain `grok -p` run writes into its session, which was read again on 2026-12-03 for 1.0.98: 25
 * names, these 24 and `web_fetch`, which `--disable-web-search` removes. A Grok that adds a tool is not covered by it: `cleanup` reads the same file after every run and says so in the log.
 */
export const GROK_TOOLS: readonly string[] = [
    'run_terminal_command',
    'read_file',
    'search_replace',
    'list_dir',
    'grep',
    'kill_command_or_subagent',
    'todo_write',
    'get_command_or_subagent_output',
    'scheduler_create',
    'scheduler_delete',
    'scheduler_list',
    'monitor',
    'search_tool',
    'use_tool',
    'workflow',
    'enter_plan_mode',
    'exit_plan_mode',
    'ask_user_question',
    'send_feedback',
    'image_gen',
    'image_edit',
    'image_to_video',
    'reference_to_video',
    'write',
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
 * What Grok needs made for a run (`Recipe.prepare`): a refusal when there is no sign-in to use, and two empty folders in place of `HOME` and `GROK_HOME`. Grok reads Claude's and Cursor's
 * files (`~/.claude/CLAUDE.md`, their hooks, MCP servers and skills) and starts the MCP servers, and keeps its sessions, memory and logs in `~/.grok`: with its home out of reach none of
 * it is read or written. The person's login is the one thing it needs from them, and it goes by its path (`GROK_AUTH_PATH`), never copied. Like any `grok` run, one that renews an expired
 * token writes the new one to that file.
 */
async function prepare({ target, dir }: PrepareContext): Promise<Prepared> {
    const home = target.env.HOME ?? target.env.USERPROFILE ?? homedir();
    const login = readGrokLogin({ env: target.env, home, now: Date.now });
    // A key or a command of their own in the environment is a login too, and one `auth.json` does not hold.
    const own = target.env.XAI_API_KEY || target.env.GROK_CODE_XAI_API_KEY || target.env.GROK_AUTH_PROVIDER_COMMAND;

    if (!own && login.kind === 'none') throw new GenerateFailure('failed', NOT_SIGNED_IN);
    if (!own && login.kind === 'expired')
        throw new GenerateFailure(
            'failed',
            `Grok's sign-in has run out: sign in again from Providers, or run ${SIGN_IN}`
        );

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

/** The tools the run's session says it sent, when it sent any: the names of a Grok that added tools the recipe does not deny. */
async function toolsSent(grokHome: string): Promise<string[]> {
    const names = new Set<string>();
    const sessions = join(grokHome, 'sessions');

    for (const folder of await readdir(sessions).catch(() => [])) {
        for (const session of await readdir(join(sessions, folder)).catch(() => [])) {
            try {
                const tools: unknown = JSON.parse(
                    await readFile(join(sessions, folder, session, 'tool_definitions.json'), 'utf8')
                );

                for (const tool of Array.isArray(tools) ? tools : []) {
                    const name = isObject(tool) && isObject(tool.function) ? tool.function.name : undefined;

                    if (typeof name === 'string') names.add(name);
                }
            } catch {
                // A folder that is not a session, or a file that is not there.
            }
        }
    }

    return [...names];
}

/**
 * What the run left (`Recipe.cleanup`): the session is deleted with Grok's own command, and the folder it was in goes with the run. Whatever else Grok wrote, its logs, its caches and a
 * search index, is in the run's `GROK_HOME`, which is removed with it, so nothing reaches the person's `~/.grok`. A run that was stopped printed no session id and has only its folder removed.
 */
async function cleanup({ target, env, cwd, run, signal }: CleanupContext): Promise<void> {
    if (!run) return;

    const sent = env.GROK_HOME ? await toolsSent(env.GROK_HOME) : [];

    // The names only: nothing of what was asked or answered.
    if (sent.length > 0)
        console.warn(
            `[clowdy] grok sent tools in a text run, so its list of tools to deny is out of date: ${sent.join(', ')}`
        );

    const id = sessionOf(run.stdout);

    if (id) await runProgram(target.program, ['sessions', 'delete', id], { env, cwd, timeoutMs: 10_000, signal });
}

/**
 * Grok Build's `grok -p`, as https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/provider-text/research/verification/grok.md measured it on 1.0.98 with the person's own login: no tool in the request (the 24 above denied one
 * by one, web search off), no memory, no sub-agent, our instruction as the whole system prompt, a low reasoning effort and one turn, in an empty home and an empty working folder, a
 * request of about 700 tokens and 1 to 3 s of model time. The prompt is on standard input (`-p` with no words reads it).
 *
 * The answer is `result` of the JSON Grok prints, and only when `is_error` is `false` and `subtype` is `success`: the exit code alone does not decide, since a run that did not finish
 * (`stopReason` `cancelled`) exits 0 with `is_error: true`. A missing login ends with exit 1 and `Not signed in`, which is said in the person's words.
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
