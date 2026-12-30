import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { runProgram } from '../process/run';
import { CHAT_TITLE_INSTRUCTIONS } from './chatTitle';
import { readJsonc } from './opencode-text';
import { piModels } from './pi-models';
import { GenerateFailure } from './recipe';

import type { PrepareContext, Prepared, Recipe } from './recipe';

const INSTRUCTIONS = 'You write git commit messages. Reply with the single line asked for, nothing else.';

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** Where Pi keeps its settings, its models and its login: `PI_CODING_AGENT_DIR`, else `~/.pi/agent`. Read, never written. */
const agentDirOf = (env: Readonly<Record<string, string>>): string =>
    env.PI_CODING_AGENT_DIR || join(env.HOME ?? env.USERPROFILE ?? homedir(), '.pi', 'agent');

/**
 * The provider and the model of the run: what the person's Pi starts on (`defaultProvider` and `defaultModel` of its `settings.json`), else the first model Pi lists as ready (it lists
 * a model only when a credential for it is found). `undefined` when Pi has no model.
 */
async function modelOf({
    target,
    dir,
    signal,
}: PrepareContext): Promise<{ provider: string; model: string } | undefined> {
    const settings = await readJsonc(join(agentDirOf(target.env), 'settings.json'));

    if (typeof settings?.defaultProvider === 'string' && typeof settings.defaultModel === 'string')
        return { provider: settings.defaultProvider, model: settings.defaultModel };

    const listed = await piModels({
        program: target.program,
        env: target.env,
        cwd: dir,
        fetch,
        now: Date.now,
        platform: process.platform,
        home: homedir(),
        signal,
    });
    const first = listed.models[0]?.id;
    const slash = first?.indexOf('/') ?? -1;

    return first && slash > 0 ? { provider: first.slice(0, slash), model: first.slice(slash + 1) } : undefined;
}

/**
 * What Pi needs made for a run (`Recipe.prepare`): the model, the key and a folder of its own. Pi's settings, its `APPEND_SYSTEM.md` (which `--no-context-files` does not stop), its sessions and its login
 * are in the agent folder, so a run gets an empty one: the person's login is not in it, so the key is asked of Pi (`pi auth print-api-key`, which resolves it from `auth.json`, a provider
 * of `models.json` or the environment) and handed over with `--api-key`, which is the one place it goes (a file of the person's is not copied, `auth.json` least). A provider the
 * person defined themselves (a local model through Ollama or LM Studio, a gateway) is in their `models.json`: that provider alone is written to the run's folder, and the folder goes with the run.
 */
async function prepare(context: PrepareContext): Promise<Prepared> {
    const { target, dir, signal, timeoutMs } = context;
    const chosen = await modelOf(context);

    if (!chosen)
        throw new GenerateFailure('failed', 'Pi has no model to write with: connect a provider in Pi with /login');

    const { provider, model } = chosen;
    const key = await runProgram(target.program, ['auth', 'print-api-key', '--provider', provider, '--model', model], {
        env: target.env,
        cwd: dir,
        timeoutMs: Math.min(15_000, timeoutMs),
        signal,
    });
    const apiKey = key.code === 0 ? key.stdout.trim() : '';

    // Nothing of what Pi printed goes into the hint: it is the key, or an error that may quote it.
    if (!apiKey)
        throw new GenerateFailure(
            'failed',
            `Pi has no API key for ${provider}: sign in with /login in Pi, or set the key in the environment`
        );

    const agent = join(dir, 'agent');
    const own = await readJsonc(join(agentDirOf(target.env), 'models.json'));
    const defined = isObject(own?.providers) ? own.providers[provider] : undefined;

    await mkdir(agent, { mode: 0o700 });
    if (defined !== undefined)
        await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: { [provider]: defined } }), {
            mode: 0o600,
        });

    return { args: ['--agent-dir', agent, '--provider', provider, '--model', model, '--api-key', apiKey] };
}

/**
 * Pi's `pi --print` as https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/provider-text/research/verification/pi.md measured it on 1.7.0 against a stand-in model: one request with no `tools` key, the instructions as the whole
 * system prompt (Pi adds the working folder), no session, none of the person's instruction files (`--no-context-files`), no extension, skill, template or MCP server, no network call of its
 * own at start (`--offline`), no thinking. The answer is standard output, and a failure prints nothing there and exits 1. A model id Pi does not know exits 0 and is sent as it is.
 */
export const piCommitRecipe: Recipe = {
    instructions: INSTRUCTIONS,
    args: instructions => [
        '--print',
        '--no-session',
        '--no-tools',
        '--no-extensions',
        '--no-skills',
        '--no-prompt-templates',
        '--no-context-files',
        '--no-mcp',
        '--no-approve',
        '--offline',
        '--thinking',
        'off',
        '--system-prompt',
        instructions,
    ],
    prepare,
    answer: run => (run.code === 0 ? run.stdout : undefined),
};

/** The same run with the instructions that write a chat's title. */
export const piTitleRecipe: Recipe = { ...piCommitRecipe, instructions: CHAT_TITLE_INSTRUCTIONS };
