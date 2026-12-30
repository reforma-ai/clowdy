import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { CHAT_TITLE_INSTRUCTIONS } from './chatTitle';
import { GenerateFailure } from './recipe';

import type { PrepareContext, Prepared, Recipe } from './recipe';

const INSTRUCTIONS = 'You write git commit messages. Reply with the single line asked for, nothing else.';

const NOT_SIGNED_IN =
    'GitHub Copilot found no sign-in: use copilot login or gh auth login. A token that Copilot keeps in a plain text file under ~/.copilot is not used for this';

const NO_ANSWER = 'GitHub Copilot ended without an answer: try again, or run copilot in a terminal to see why';

/**
 * The agent that the run is started as. Copilot appends the body of the file to its own system prompt (a 7.7 KB one that says it is the GitHub Copilot CLI, a terminal assistant that works a task
 * until it is done) and does not replace it, so the body states what the run is plainly: with a weaker line (`You write short titles. Reply with the title only, nothing else.`) the real model
 * answered the bare message like a coding agent. Even so, the task is in the message too (`Recipe.input`): the bare message was titled in 2 of 3 runs with the body alone, and every run with the
 * task in the message.
 */
const agentFile = (instructions: string): string =>
    [
        '---',
        'name: oneshot',
        'description: One shot text agent',
        'tools: []',
        '---',
        'You are a plain text writer, not a coding agent. You have no tools, no files and no shell, and you never plan, investigate or ask questions. Follow the instruction below and reply with only the text it asks for.',
        '',
        `Instruction: ${instructions}`,
        '',
    ].join('\n');

/**
 * What Copilot needs made for a run (`Recipe.prepare`): a `COPILOT_HOME` and a cache folder of its own, with the agent file in the first. The person's `~/.copilot` holds their MCP servers (which
 * Copilot starts even when it offers none of their tools), their instruction files, skills and sessions, and nothing of it is read or written; the sessions, logs and a database that a run
 * makes are in the run's folder and go with it, since Copilot has no command that deletes a session. The login is not in `COPILOT_HOME`: on a Mac it is in the keychain, and Copilot also takes
 * a token from the environment or from `gh`, so an empty `COPILOT_HOME` is signed in all the same (measured). Where Copilot keeps its token in a plain text file under `COPILOT_HOME` (it does when
 * there is no credential store), a run in an empty home has no login: it fails with the sentence in `NOT_SIGNED_IN`.
 */
async function prepare({ dir, instructions }: PrepareContext): Promise<Prepared> {
    const home = join(dir, 'copilot-home');
    const cache = join(dir, 'copilot-cache');

    await mkdir(join(home, 'agents'), { recursive: true, mode: 0o700 });
    await mkdir(cache, { mode: 0o700 });
    await writeFile(join(home, 'agents', 'oneshot.agent.md'), agentFile(instructions), { mode: 0o600 });

    return { env: { COPILOT_HOME: home, COPILOT_CACHE_HOME: cache, COPILOT_AUTO_UPDATE: 'false' } };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** The events Copilot printed, one JSON object a line; a line that is not one is dropped. */
function eventsOf(stdout: string): Record<string, unknown>[] {
    return stdout.split('\n').flatMap(line => {
        try {
            const event: unknown = JSON.parse(line);

            return isObject(event) ? [event] : [];
        } catch {
            return [];
        }
    });
}

/**
 * The answer is `content` of the last `assistant.message` whose `phase` is `final_answer` (a run that thinks aloud also has `commentary` messages with text), and the run counts only when its
 * last `result` event has `exitCode` 0, which is also the process's exit code. A run with no login exits 1 with `No authentication information found` on standard error and no model call.
 */
function answer(run: { code: number | null; stdout: string; stderr: string }): string | undefined {
    if (/no authentication information found/i.test(run.stderr)) throw new GenerateFailure('failed', NOT_SIGNED_IN);

    const events = eventsOf(run.stdout);
    const status = events.findLast(event => event.type === 'result')?.exitCode;

    if (run.code !== 0 || status !== 0) throw new GenerateFailure('failed', NO_ANSWER);

    const contents = events.flatMap(event => {
        const data = event.type === 'assistant.message' && isObject(event.data) ? event.data : undefined;

        return data && typeof data.content === 'string' ? [{ phase: data.phase, content: data.content }] : [];
    });

    return (
        contents.findLast(message => message.phase === 'final_answer') ??
        contents.findLast(message => message.phase === undefined)
    )?.content;
}

/**
 * GitHub Copilot's `copilot` in a one-shot mode, as https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/provider-text/research/verification/copilot.md measured it on 1.0.119 with the person's own login: no tool in the request
 * (`--available-tools ''` is the empty allow list; with the flag last, with nothing after it, Copilot ignores it and keeps all 21), none of the person's instruction files or MCP servers, our
 * instruction added to Copilot's own system prompt by an agent of its own, JSON lines out, 5 to 11 s. Each run is one premium request of the person's plan (`premiumRequests: 1` in its `result`).
 * The prompt is on standard input, since `-p` is not given and standard input is not a terminal. The model is Copilot's own choice (`auto`).
 *
 * The person's variables that would send the text elsewhere or change the model are not passed on: `COPILOT_PROVIDER_*` (a model of their own, which needs no GitHub sign-in) and its configuration file,
 * `COPILOT_MODEL` (a dearer model), `COPILOT_CUSTOM_INSTRUCTIONS_DIRS` and `COPILOT_SKILLS_DIRS`. A person who signs in only through such a provider gets the sign-in sentence.
 */
export const copilotCommitRecipe: Recipe = {
    instructions: INSTRUCTIONS,
    args: () => [
        '-s',
        '--no-auto-update',
        '--available-tools',
        '',
        '--no-custom-instructions',
        '--disable-builtin-mcps',
        '--agent',
        'oneshot',
        '--output-format',
        'json',
    ],
    scrub: /^COPILOT_(?:PROVIDER_|PROVIDERS_CONFIG$|MODEL$|CUSTOM_INSTRUCTIONS_DIRS$|SKILLS_DIRS$)/,
    prepare,
    input: (prompt, instructions) => `${instructions}\n\n${prompt}`,
    answer,
};

/** The same run with the instructions that write a chat's title. */
export const copilotTitleRecipe: Recipe = { ...copilotCommitRecipe, instructions: CHAT_TITLE_INSTRUCTIONS };
