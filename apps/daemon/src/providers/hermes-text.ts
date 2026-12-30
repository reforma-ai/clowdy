import { basename } from 'node:path';

import { runProgram } from '../process/run';
import { CHAT_TITLE_INSTRUCTIONS } from './chatTitle';
import { GenerateFailure } from './recipe';

import type { CleanupContext, PrepareContext, Prepared, Recipe } from './recipe';

const INSTRUCTIONS = 'You write git commit messages. Reply with the single line asked for, nothing else.';

/** Said when Hermes ended with no answer: it ran in the person's own Hermes, so the cause is theirs to see there. */
const NO_ANSWER =
    'Hermes ended without an answer: it writes with the model and sign-in of your own Hermes setup, reads your config.yaml, and may start its gateway, which stops by itself after ten idle minutes. Run hermes chat in a terminal to see why';

/**
 * Hermes adds our instruction to its own system prompt, which says it is an agent, so the text says what the run is first: with a firm line the real model titled the bare message, and the line
 * is the same for every kind of text.
 */
const ROLE = 'You are a plain text writer, not a coding agent. You have no tools, no files and no shell.';

/** What Hermes needs made for a run (`Recipe.prepare`): our instruction, in `HERMES_EPHEMERAL_SYSTEM_PROMPT`, which Hermes adds to its own system prompt and which wins over a `system_prompt` of the person's `config.yaml`. */
async function prepare({ instructions }: PrepareContext): Promise<Prepared> {
    return { env: { HERMES_EPHEMERAL_SYSTEM_PROMPT: `${ROLE} ${instructions}` } };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** The `result` events Hermes printed, one JSON object a line; a line that is not one is dropped. */
function resultsOf(stdout: string): Record<string, unknown>[] {
    return stdout.split('\n').flatMap(line => {
        try {
            const event: unknown = JSON.parse(line);

            return isObject(event) && event.type === 'result' ? [event] : [];
        } catch {
            return [];
        }
    });
}

/** A session id as Hermes prints it (`local-` and hexadecimal digits), checked before it is handed to a command: it does not start with a dash, so it cannot be read as an option. */
const SESSION = /^[A-Za-z0-9][\w.-]{7,}$/;

/** How many times the session of a run with no `result` is looked for, and how long between two looks. */
const LOOKUPS = 3;
const LOOKUP_WAIT_MS = 1500;

/**
 * What a run left (`Recipe.cleanup`): its session in the person's own database, which is the one thing Hermes can remove with a command of its own (`hermes sessions delete --yes <id>`). The id
 * is in the `result` event; a run that was stopped never printed it, and its session is found by the folder it ran in (`hermes sessions list --all --workspace`, whose needle is matched against the
 * path: the folder of a run has a name of its own). What stays, and no Hermes command removes: lines of its logs (`agent.log`, `errors.log`), the lease entries and `auth.json` timestamps it
 * writes for every client, and the client gateway it may have started, which stops by itself ten minutes after the last client (`gateway.unmanaged_idle_exit_seconds`).
 */
async function cleanup({ target, env, dir, cwd, run, signal }: CleanupContext): Promise<void> {
    if (!run) return;

    const ids = new Set(
        resultsOf(run.stdout).flatMap(result => (typeof result.session_id === 'string' ? [result.session_id] : []))
    );

    // A run that was stopped printed no id. Its client was killed while Hermes's own process may still have been writing the session (one real stopped run left a row that appeared after the
    // first look), so the list is read up to three times, 1.5 s apart, until the run's row is there: it costs time only for a run that already failed.
    for (let attempt = 0; attempt < LOOKUPS && ids.size === 0 && !signal.aborted; attempt++) {
        if (attempt > 0) await new Promise<void>(resolve => setTimeout(resolve, LOOKUP_WAIT_MS));

        const listed = await runProgram(target.program, ['sessions', 'list', '--all', '--workspace', basename(dir)], {
            env,
            cwd,
            timeoutMs: 10_000,
            signal,
        });

        // A row is the preview, the workspace, the last activity, the source and the id, apart by two spaces or more (a preview may have words of its own, so the columns are counted from the end).
        // The filter of the command is not trusted alone: a row is ours only when its workspace is the folder the run worked in and its source is `oneshot`, so a session of the person's own is never deleted.
        for (const row of listed.code === 0 ? listed.stdout.split('\n') : []) {
            const columns = row.trim().split(/\s{2,}/);

            if (columns.length >= 5 && columns.at(-2) === 'oneshot' && columns.at(-4) === basename(cwd))
                ids.add(columns.at(-1) ?? '');
        }
    }

    for (const id of [...ids].filter(id => SESSION.test(id)).slice(0, 5))
        await runProgram(target.program, ['sessions', 'delete', '--yes', id], { env, cwd, timeoutMs: 10_000, signal });
}

/**
 * Hermes's `hermes chat` as https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/provider-text/research/verification/hermes.md measured it on 0.23.6 with the person's own login: the toolset `bot_room` (a toolset of Hermes's own
 * with no tool in it), so the request has no `tools` key at all; `--ignore-rules`, which skips `SOUL.md`, memory, preloaded skills and an `AGENTS.md` of the working folder; our instruction as
 * `HERMES_EPHEMERAL_SYSTEM_PROMPT`; the prompt on standard input (`--query-file -`); JSON events out (`--format stream-json`). About 900 input tokens and 3 to 15 s.
 *
 * It runs in the person's own `HERMES_HOME`, because that is where their provider and login are: an isolated one built a 689 MB runtime from the network and had no login. So their
 * `config.yaml` is still read (the model, the provider, the platform toolsets, plugins), a session is written to their database (removed in `cleanup`) and Hermes may start its client gateway,
 * which stops by itself. `--safe-mode` and `--ignore-user-config` would drop the config but also drop our instruction, and need the provider and model by hand: they are not used.
 *
 * The answer is `text` of the last `result` event, and only when its `exit_code` is 0; a failure has `exit_code` 1 and an `error` that is not passed on.
 */
export const hermesCommitRecipe: Recipe = {
    instructions: INSTRUCTIONS,
    args: () => ['chat', '--query-file', '-', '--format', 'stream-json', '-t', 'bot_room', '--ignore-rules'],
    prepare,
    cleanup,
    answer: run => {
        const result = resultsOf(run.stdout).at(-1);

        if (run.code === 0 && result?.exit_code === 0 && typeof result.text === 'string') return result.text;

        throw new GenerateFailure('failed', NO_ANSWER);
    },
};

/** The same run with the instructions that write a chat's title. */
export const hermesTitleRecipe: Recipe = { ...hermesCommitRecipe, instructions: CHAT_TITLE_INSTRUCTIONS };
