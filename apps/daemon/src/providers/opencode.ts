import { commitMessageSetting } from '../engine/acp/catalog';
import { runProgram } from '../process/run';
import { jsonObject } from './jsonObject';
import { openCodeCommitRecipe, openCodeMajor, openCodeTitleRecipe, ownOpenCodeSetup } from './opencode-text';
import { pullRequestFrom } from './pullRequestRecipe';

import type { AgentModels, AgentUsage } from '@clowdy/protocol';
import type { ProbeContext, Provider, ProviderRead } from './types';

/**
 * What `ask` starts OpenCode with, as the content of `OPENCODE_CONFIG_CONTENT` (the person's own `opencode.json` is never written). Measured on 2.4.3 against
 * a fake HOME with an `opencode.json` of the person's: the content layers over their global permission rules, in either spelling, a rule for one command
 * included (`shell: allow`, `bash: allow`, `permission: allow` and `shell "echo *"` all gave way), and over `build` rules of their own. It does not reach
 * another agent the person gave rules of its own: those win, for that agent only.
 *
 * Shell and web fetches are asked of every agent. A file edit is asked only of `build`: `plan` denies edits as it comes, and a global `edit: ask` would turn
 * that into a request, which the person could allow, so the `plan` agent would stop being read only.
 *
 * The old `permission` object is the one spelling both lines read: 2.x names the shell action `shell` and 1.x names it `bash` (2.x ignores `bash` as a rule and
 * 1.x does not mind `shell`), and the v2 `permissions` list is refused by 1.x outright ("V2 permissions are not supported by OpenCode V1": it does not
 * start), which would break a 1.x program on the person's PATH. 2.x marks the object deprecated: measure again on a new minor release that `ask` still
 * raises a card.
 */
export const OPENCODE_ASK_CONFIG = JSON.stringify({
    permission: { bash: 'ask', shell: 'ask', webfetch: 'ask' },
    agent: { build: { permission: { bash: 'ask', shell: 'ask', edit: 'ask', webfetch: 'ask' } } },
});

/**
 * Names the file that holds Clowdy's system prompt in `instructions` of `OPENCODE_CONFIG_CONTENT` (`AgentSpec.systemPromptEnv`), after what the content already has: the `ask`
 * preset's, or the person's own that they saved for the agent in Advanced or have in their shell. `instructions` is a list of files or addresses OpenCode adds to the
 * agent's own prompt as "Instructions from: <path>" (measured on 2.4.4 against a stand-in server: in the system message of every request, the person's first message untouched, and
 * again after `session/resume` in a new process); the person's own `opencode.json` and `AGENTS.md` are not touched. A content that is not an object of JSON, or an `instructions`
 * that is not a list, is not ours to rewrite: `undefined`, and the prompt goes in front of the first message.
 */
export function openCodeInstructionsEnv(
    file: string,
    env: Readonly<Record<string, string>>
): Record<string, string> | undefined {
    const config = jsonObject(env.OPENCODE_CONFIG_CONTENT);

    if (!config) return undefined;
    if (config.instructions !== undefined && !Array.isArray(config.instructions)) return undefined;

    return {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
            ...config,
            instructions: [...((config.instructions as unknown[] | undefined) ?? []), file],
        }),
    };
}

/**
 * Denies OpenCode's own `question` tool, which takes it out of what the model is sent (read in `core/src/tool.ts` of 2.x; 1.x does not offer it over ACP). The rule is
 * the last one, since the last that matches wins, and joins the rules the content already has: the `ask` preset's or the person's own.
 */
export function openCodeWithoutQuestions(env: Readonly<Record<string, string>>): Record<string, string> | undefined {
    const config = jsonObject(env.OPENCODE_CONFIG_CONTENT);

    if (!config) return undefined;

    // One word stands for every tool.
    const rules = typeof config.permission === 'string' ? { '*': config.permission } : (config.permission ?? {});

    if (typeof rules !== 'object' || Array.isArray(rules)) return undefined;

    const { question: _question, ...others } = rules as Record<string, unknown>;

    return {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
            ...config,
            permission: { ...others, question: 'deny' },
            // 2.x reads its own list after the object, so a rule for every tool in it would bring the question back.
            ...(Array.isArray(config.permissions) && {
                permissions: [...config.permissions, { action: 'question', resource: '*', effect: 'deny' }],
            }),
        }),
    };
}

/** List the installed account's model IDs without creating a session or making a model call. */
export async function openCodeModels(context: ProbeContext): Promise<AgentModels> {
    const run = await runProgram(context.program, ['models'], {
        env: context.env,
        cwd: context.cwd,
        timeoutMs: 30_000,
        signal: context.signal,
    });

    if (run.error || run.timedOut || run.code !== 0) {
        return {
            state: 'error',
            models: [],
            detail: 'OpenCode could not list its models',
            detailMessage: { key: 'daemon_038afcd66d08' },
        };
    }

    const ids = [
        ...new Set(
            run.stdout
                .split('\n')
                .map(line => line.trim())
                .filter(line => /^[^\s/]+\/\S+$/.test(line))
        ),
    ];
    return ids.length
        ? { state: 'ok', models: ids.map(id => ({ id, name: id })), fetchedAt: context.now() }
        : {
              state: 'error',
              models: [],
              detail: 'OpenCode listed no models',
              detailMessage: { key: 'daemon_36d09c2d92e8' },
          };
}

const NOT_CONNECTED = 'Connect a provider with opencode auth login, or add a local model to the OpenCode configuration';

/**
 * Whether OpenCode has something to answer with: a provider connected (`opencode auth list`, which says `No authenticated integrations` when there is none) or a model or provider the
 * person's own configuration names (a local model). That is all `signed-in` means here, and what `Commit messages` and the pull request and chat title writers need; anything else is `unknown`
 * and never `signed-out`, because OpenCode's own free models work with no login and a chat of it must not be held back for one.
 */
async function openCodeRead(context: ProbeContext): Promise<ProviderRead> {
    const usage: AgentUsage = { state: 'unavailable', windows: [] };
    const own = await ownOpenCodeSetup(context.env);

    if (own.model || Object.keys(own.providers).length > 0)
        return {
            signIn: {
                status: 'signed-in',
                detail: 'Uses the model set in the OpenCode configuration',
                detailMessage: { key: 'daemon_76324860ddea' },
            },
            usage,
        };

    // `--standalone` is the 2.x flag that runs the command against a private server, not the background service every command would otherwise start and leave running.
    const major = await openCodeMajor(context.program, context.env, context.cwd, context.signal);
    const listed = await runProgram(context.program, ['auth', 'list', ...(major === 2 ? ['--standalone'] : [])], {
        env: context.env,
        cwd: context.cwd,
        timeoutMs: 30_000,
        signal: context.signal,
    });
    const said = listed.stdout.trim();

    return listed.code === 0 && said !== '' && !/no authenticated|\b0 credentials/i.test(said)
        ? {
              signIn: {
                  status: 'signed-in',
                  detail: 'A provider is connected in OpenCode',
                  detailMessage: { key: 'daemon_a95dbfff4a78' },
              },
              usage,
          }
        : {
              signIn: { status: 'unknown', detail: NOT_CONNECTED, detailMessage: { key: 'daemon_opencode_connect' } },
              usage,
          };
}

export const opencode: Provider = {
    installGuide: 'https://opencode.ai/docs/',
    wingetPackage: 'Anomaly.OpenCode',
    managedNpm: {
        // The 2.x line. `opencode-ai` is the 1.x line: a copy of it on the person's PATH still runs as it is, but Clowdy installs 2.x.
        package: '@opencode/cli',
        binary: 'opencode',
        postinstall: 'postinstall.mjs',
        initialVersion: '2.0.0',
        managedEnv: { OPENCODE_DISABLE_AUTOUPDATE: 'true' },
        installLabel: 'Install OpenCode',
    },
    updateGuide: 'https://opencode.ai/docs/',
    async latestRelease(fetcher, signal, installedVersion) {
        // The line of the installed copy: a managed copy and a fresh install (`initialVersion`) are 2.x, a 1.x on the person's PATH is asked about 1.x.
        const major = installedVersion?.split('.')[0];
        if (major !== '1' && major !== '2') throw new Error('Unknown OpenCode release channel');
        const name = major === '1' ? 'opencode-ai' : '@opencode%2fcli';
        const response = await fetcher(`https://registry.npmjs.org/${name}/latest`, { signal });
        if (!response.ok) throw new Error('Cannot read the OpenCode release');
        const data: unknown = await response.json();
        if (
            !data ||
            typeof data !== 'object' ||
            !('version' in data) ||
            typeof data.version !== 'string' ||
            !data.version.startsWith(`${major}.`)
        )
            throw new Error('Invalid OpenCode release');
        return data.version;
    },
    // OpenCode names a chat by itself: the `session_info_update.title` it sends while it answers the first message. It does not say in `initialize` that it takes a title from the client
    // (`sessionCapabilities.title`), so it is never told one.
    spec: {
        id: 'opencode',
        name: 'OpenCode',
        programs: ['opencode'],
        launch: { kind: 'binary', args: ['acp'] },
        login: 'opencode auth login',
        // `/compact` is an OpenCode command. Seen working on 2026-12-02 on the free hosted `opencode/big-pickle` through a throwaway daemon: the `compact` call ended
        // done and the next turn's context fell from 10941 to 6026 tokens with the earlier answer still known. A model that cannot write the summary template fails
        // it in the open (`opencode-compaction.ts`). OpenCode sends no `usage_update` when it ends, so the ring keeps the old reading until the next message.
        compact: '/compact',
        // OpenCode has no system prompt field in ACP; its `instructions` take the prompt from a file, in the content of the same variable (above).
        systemPromptEnv: openCodeInstructionsEnv,
        withoutQuestionTool: openCodeWithoutQuestions,
        settings: [commitMessageSetting('OpenCode', true)],
    },
    // `opencode auth login` asks which integration and method in a menu (`opencode auth login <integration> --method <id>` skips the menu; the wizard needs a terminal), so the
    // card opens a terminal on the host with it typed.
    terminalLogin: { args: ['auth', 'login'] },
    read: openCodeRead,
    models: openCodeModels,
    // Writes commit messages, pull request descriptions and chat titles with the model the person has in OpenCode (`opencode-text.ts`): 2.x only, since the agent it runs for text is the 2.x configuration.
    gitTextPriority: 3,
    ownModel: true,
    commitMessage: { kind: 'process', recipe: openCodeCommitRecipe },
    chatTitle: { kind: 'process', recipe: openCodeTitleRecipe },
    pullRequest: pullRequestFrom(openCodeCommitRecipe),
    // OpenCode runs a shell command, an edit or a fetch without asking unless something tells it to ask: its own default (no rules) raised no request. `ask` tells it
    // (`OPENCODE_ASK_CONFIG`) and Clowdy puts what it asks to the person. `full` starts it as the person set it up and answers what it still asks with allow, so a rule
    // of theirs that asks is not a card either. No mode preset: OpenCode's `build` and `plan` are ways of working, not approvals.
    permissions: {
        presets: [
            {
                id: 'ask',
                description: 'OpenCode asks you before it runs a shell command, changes a file or fetches a web page',
                descriptionMessage: { key: 'daemon_71376b1e565a' },
            },
            {
                id: 'full',
                description: 'OpenCode runs commands and changes files without asking you',
                descriptionMessage: { key: 'daemon_32d266f14a26' },
            },
        ],
        apply: preset =>
            preset === 'full'
                ? { answer: 'allow' }
                : { answer: 'ask', effect: { env: { OPENCODE_CONFIG_CONTENT: OPENCODE_ASK_CONFIG } } },
    },
};
