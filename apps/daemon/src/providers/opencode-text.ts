import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { runProgram } from '../process/run';
import { CHAT_TITLE_INSTRUCTIONS } from './chatTitle';
import { GenerateFailure } from './recipe';

import type { PrepareContext, Prepared, Recipe } from './recipe';

const INSTRUCTIONS = 'You write git commit messages. Reply with the single line asked for, nothing else.';

/** What a person's own OpenCode setup says that a run for text needs: the model it names, and the definition of each provider their configuration has (a local model is one). */
export interface OwnSetup {
    model?: string;
    providers: Record<string, unknown>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** A JSON file with comments and trailing commas, which is what OpenCode's own configuration is; `undefined` for a file that is missing or does not parse. */
export async function readJsonc(path: string): Promise<Record<string, unknown> | undefined> {
    try {
        const parsed: unknown = Bun.JSONC.parse(await readFile(path, 'utf8'));

        return isObject(parsed) ? parsed : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Reads, and never writes, what the person has set up in OpenCode: the model their global configuration names (`small_model`, the one OpenCode itself uses for light work such as a title, when
 * they set one, else `model`) and every provider it defines, then what they saved for the agent in Advanced as `OPENCODE_CONFIG_CONTENT`, which wins. Their folders for instructions, agents,
 * plugins and MCP servers are not read at all. Not seen: a model chosen in OpenCode's own picker, which OpenCode keeps in its state.
 */
export async function ownOpenCodeSetup(env: Readonly<Record<string, string>>): Promise<OwnSetup> {
    const home = env.HOME ?? env.USERPROFILE ?? homedir();
    const folder = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'opencode');
    const layers = await Promise.all(
        ['opencode.jsonc', 'opencode.json', 'config.json'].map(name => readJsonc(join(folder, name)))
    );
    const saved = env.OPENCODE_CONFIG_CONTENT;
    const setup: OwnSetup = { providers: {} };

    if (saved) {
        try {
            const parsed: unknown = Bun.JSONC.parse(saved);

            layers.push(isObject(parsed) ? parsed : undefined);
        } catch {
            // A content that is not JSON is not read.
        }
    }

    for (const layer of layers) {
        const model = [layer?.small_model, layer?.model].find(
            (name): name is string => typeof name === 'string' && name.includes('/')
        );

        if (model) setup.model = model;
        if (isObject(layer?.provider)) Object.assign(setup.providers, layer.provider);
    }

    return setup;
}

/** The major version of the program (`opencode v2.4.4`), or `undefined` when it does not say. */
export async function openCodeMajor(
    program: string,
    env: Record<string, string>,
    cwd: string,
    signal?: AbortSignal
): Promise<number | undefined> {
    const run = await runProgram(program, ['--version'], { env, cwd, timeoutMs: 15_000, signal });
    const major = /(\d+)\.\d+/.exec(run.stdout)?.[1];

    return run.code === 0 && major ? Number(major) : undefined;
}

/**
 * What OpenCode needs made for a run (`Recipe.prepare`): the version check (the configuration it takes, `agents` and `permissions`, is the 2.x spelling, and 1.x refuses it), its model and the
 * definition of that model's provider from the person's own setup, and a folder of configuration, a database and a content of its own.
 */
async function prepare({ target, instructions, dir, signal }: PrepareContext): Promise<Prepared> {
    const major = await openCodeMajor(target.program, target.env, dir, signal);

    if (major === undefined) throw new GenerateFailure('failed');
    if (major < 2)
        throw new GenerateFailure(
            'failed',
            'This OpenCode is version 1, and only version 2 can write text. Update OpenCode, then try again'
        );

    const own = await ownOpenCodeSetup(target.env);
    const provider = own.model?.split('/')[0];
    const config = join(dir, 'config');

    await mkdir(config);

    return {
        args: own.model ? ['-m', own.model] : [],
        env: {
            XDG_CONFIG_HOME: config,
            OPENCODE_DB: join(dir, 'opencode.db'),
            OPENCODE_CONFIG_CONTENT: JSON.stringify({
                default_agent: 'text',
                agents: {
                    text: {
                        mode: 'primary',
                        description: 'text only',
                        system: instructions,
                        permissions: [{ action: '*', resource: '*', effect: 'deny' }],
                    },
                    title: { disabled: true },
                },
                instructions: [],
                snapshots: false,
                share: 'disabled',
                automations: false,
                websearch: false,
                warming: false,
                ...(own.model && { model: own.model }),
                ...(provider &&
                    own.providers[provider] !== undefined && { provider: { [provider]: own.providers[provider] } }),
            }),
        },
    };
}

/**
 * OpenCode's `opencode run`, as https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/provider-text/research/verification/opencode.md measured it on 2.4.4 against a stand-in model: one request with no `tools` key, the
 * instructions as the whole system prompt (OpenCode adds the model's name and an `<env>` block with the folder), no title call, a session in a database that is thrown away. A bare
 * `opencode run` sent 12 tools and its own prompt, and a second call for a title; the deny-all rule on an agent of its own is what removes the tools, and the title is off twice
 * (`agents.title.disabled` and `--title`). `--standalone` is required: `run` otherwise talks to the shared background service, which keeps the configuration it started with.
 *
 * The person's login is kept (the folder of data is theirs: `auth.json`); their configuration is not read by OpenCode (`XDG_CONFIG_HOME` is an empty folder, which also takes `~/.config/opencode/AGENTS.md`
 * out), nor a project's files or `~/.claude/CLAUDE.md` (the two switches). Their model and its provider come into the content from `ownOpenCodeSetup`. The answer is standard output (the
 * `> text · model` banner is standard error).
 */
export const openCodeCommitRecipe: Recipe = {
    instructions: INSTRUCTIONS,
    args: () => ['run', '--standalone', '--archived', '--title', 't', '--agent', 'text'],
    env: {
        OPENCODE_DISABLE_PROJECT_CONFIG: '1',
        OPENCODE_DISABLE_CLAUDE_CODE: '1',
        OPENCODE_DISABLE_AUTOUPDATE: 'true',
        OPENCODE_DISABLE_MODELS_FETCH: '1',
    },
    // A file or a directory of configuration, or a permission rule, that the person's environment names would change what a run with no configuration does.
    scrub: /^OPENCODE_(?:CONFIG|CONFIG_DIR|PERMISSION)$/,
    prepare,
    answer: run => (run.code === 0 ? run.stdout : undefined),
};

/** The same run with the instructions that write a chat's title. */
export const openCodeTitleRecipe: Recipe = { ...openCodeCommitRecipe, instructions: CHAT_TITLE_INSTRUCTIONS };
