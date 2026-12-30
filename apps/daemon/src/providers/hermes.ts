import { commitMessageSetting } from '../engine/acp/catalog';
import { runProgram } from '../process/run';
import { failedRead, failedReadMessage, modelsOf, openedOptions, openedSession, optionOf } from './acp-options';
import { RpcError, RpcTimeout } from './appserver';
import { hermesCommitRecipe, hermesTitleRecipe } from './hermes-text';
import { pullRequestFrom } from './pullRequestRecipe';

import type { AgentModels, AgentUsage, AgentUsageWindow, MessageDescriptor } from '@clowdy/protocol';
import type { ProbeContext, Provider, ProviderRead, UpdateCheck } from './types';

/** `hermes acp` starts in about two seconds; a read that took longer than this is a Hermes that is stuck. */
const OPEN_TIMEOUT_MS = 30_000;

const unavailable = (
    detail = 'Hermes reports no plan usage for this provider',
    _details?: unknown,
    detailMessage: MessageDescriptor = { key: 'daemon_hermes_no_usage' }
): AgentUsage => ({
    state: 'unavailable',
    windows: [],
    detail,
    detailMessage,
});

/**
 * What `hermes usage` printed with Anthropic chosen as the provider (0.23.6, 2026-12-02), the account limits of that provider, one line each:
 * `Current session: 38% remaining (62% used) • resets in 2h 20m (2026-12-03 00:30 -03)` and `Current week: 75% remaining (25% used) • resets in 5d 13h (2026-12-08 12:00 -03)`.
 * A line that does not read so (the title, `Provider: anthropic`) is skipped, and with another provider Hermes printed `No account usage available for provider 'auto'`
 * and no window. The session is `Session`, the week `Week`, any other `Current <name>` a window of that name.
 */
export function readHermesUsage(output: string): AgentUsageWindow[] {
    const windows: AgentUsageWindow[] = [];

    for (const line of output.split('\n')) {
        const row =
            /^\s*Current ([^:]+):\s*(\d+(?:\.\d+)?)% remaining(?:\s*\((\d+(?:\.\d+)?)% used\))?(?:.*?\((\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) ([+-]\d{2})(?::?(\d{2}))?\))?/.exec(
                line
            );

        if (!row) {
            continue;
        }

        const [, name, remaining, used, date, time, hours, minutes] = row;
        const resetsAt = date ? Date.parse(`${date}T${time}:00${hours}:${minutes ?? '00'}`) : Number.NaN;
        const key = name!.trim().toLowerCase();
        const known =
            key === 'session'
                ? {
                      id: 'session',
                      label: 'Session',
                      labelMessage: { key: 'daemon_6959b4159575' },
                  }
                : key === 'week'
                  ? {
                        id: 'weekly',
                        label: 'Week',
                        labelMessage: { key: 'daemon_e78041ab51a8' },
                    }
                  : undefined;

        windows.push({
            id: known?.id ?? key.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
            label: known?.label ?? name!.trim(),
            kind: known ? 'quota' : 'scoped',
            usedPercent: Math.min(
                100,
                Math.max(0, Math.round(used !== undefined ? Number(used) : 100 - Number(remaining)))
            ),
            ...(Number.isFinite(resetsAt) && { resetsAt }),
        });
    }

    // The nearest limit comes first, whatever order `hermes usage` printed them in: session, then week, then scoped windows.
    const rank = (window: AgentUsageWindow) => (window.id === 'session' ? 0 : window.id === 'weekly' ? 1 : 2);

    return windows.sort((a, b) => rank(a) - rank(b));
}

/**
 * What `hermes update --check` printed when the copy is the newest (`✓ Up to date with the latest release (stable v0.23.6 (a6d60eda2aa6)).`, 0.23.6). The sentence for
 * a copy that is behind was not seen, so anything else is "no answer" and the vendor's release list decides.
 */
export function readHermesUpdateCheck(output: string): UpdateCheck | undefined {
    const version = /Up to date with the latest release \([^)]*?\bv?(\d+\.\d+\.\d+)/i.exec(output)?.[1];

    return version ? { latestVersion: version, updateAvailable: false } : undefined;
}

/** The providers the models belong to, as `Anthropic` in `Anthropic · claude-opus-5-5` (the name before the dot; `Auto` is Hermes's own choice among them, not one). */
export const providersOf = (names: string[]): string[] =>
    [...new Set(names.flatMap(name => (name.includes(' · ') ? [name.split(' · ')[0]!.trim()] : [])))].filter(
        provider => provider !== 'Auto'
    );

/**
 * `Anthropic · claude-opus-5-5` (the row Hermes names `<Provider> · <model>`) as `Anthropic: Claude Opus 5.5`, and a dated one such as `claude-sonnet-4-5-20250929` as
 * `Claude Sonnet 4.5 (2025-09-29)`: the date stays, so two rows of one model never read alike. The version is one or two digits, so a date is never taken for a minor version. Any other name
 * is left as Hermes spelled it, and the id of the row is never touched.
 */
function modelName(name: string): string {
    const match =
        /^(.*?) · claude-(opus|sonnet|haiku|fable)-(\d{1,2})(?:-(\d{1,2}))?(?:-(\d{4})(\d{2})(\d{2}))?$/i.exec(name);

    if (!match) return name;

    const [, provider, family, major, minor, year, month, day] = match;
    const version = `${major}${minor ? `.${minor}` : ''}`;

    return `${provider}: Claude ${family!.charAt(0).toUpperCase()}${family!.slice(1).toLowerCase()} ${version}${year ? ` (${year}-${month}-${day})` : ''}`;
}

/**
 * The models of a session `hermes acp` opens with no prompt. A Hermes that did not answer within `timeoutMs` says so,
 * and the catalog does not keep that answer: the next open of the picker, or its Retry, asks again.
 */
export async function hermesModels(context: ProbeContext, timeoutMs = OPEN_TIMEOUT_MS): Promise<AgentModels> {
    try {
        const session = await openedSession(context, ['acp'], timeoutMs);
        const models = modelsOf(session.options);

        return models
            ? {
                  state: 'ok',
                  models: models.map(model => ({ ...model, name: modelName(model.name) })),
                  ...(session.capabilities && { capabilities: session.capabilities }),
                  fetchedAt: context.now(),
              }
            : {
                  state: 'error',
                  models: [],
                  detail: 'Hermes has no provider yet: run hermes model in a terminal and pick one',
                  detailMessage: { key: 'daemon_fffaeec33445' },
              };
    } catch (error) {
        return {
            state: 'error',
            models: [],
            detail:
                error instanceof RpcError || error instanceof RpcTimeout
                    ? failedRead(error, 'Hermes')
                    : 'Hermes did not list its models',
            detailMessage:
                error instanceof RpcError || error instanceof RpcTimeout
                    ? failedReadMessage(error, 'Hermes')
                    : { key: 'daemon_hermes_no_models' },
        };
    }
}

/** The account limits of Hermes's provider, from `hermes usage`: no session and no model call, a request to the provider's own usage service. Never rejects. */
async function readUsage(context: ProbeContext): Promise<AgentUsage> {
    const run = await runProgram(context.program, ['usage'], {
        env: context.env,
        cwd: context.cwd,
        timeoutMs: 30_000,
        signal: context.signal,
    });

    if (run.error || run.timedOut) {
        return {
            state: 'error',
            windows: [],
            detail: run.timedOut ? 'Hermes did not answer in time' : 'Could not start Hermes',
            detailMessage: {
                key: run.timedOut ? 'daemon_provider_timeout' : 'daemon_provider_start',
                values: { name: 'Hermes' },
            },
        };
    }

    const windows = run.code === 0 ? readHermesUsage(run.stdout) : [];

    return windows.length > 0 ? { state: 'ok', windows, fetchedAt: context.now() } : unavailable();
}

/**
 * Hermes Agent over `hermes acp`, measured on 0.23.6 (macOS arm64, 2026-12-02; https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/provider-trial/hermes.md), first with no provider, then with the owner's
 * Anthropic account (`hermes model` chose Claude Sonnet 5.5) and real chats through a throwaway daemon.
 *
 * `session/new` reports a `model` option only for providers Hermes has credentials for (its own, or the ones it finds on the machine, such as a Claude Code login), so
 * that option is both the model list and the answer to "is it signed in": a Hermes with no provider reports the edit policy and the reasoning level and nothing else, and
 * a prompt then ends with `-32603 Internal error` after a message that says to run `hermes model`. With a provider the list is that provider's (17 Anthropic models, the
 * one `hermes model` chose first and its reasoning level `xhigh`), and `hermes usage` prints the provider's account limits.
 */
export const hermes: Provider = {
    // The installer of the installation page (`curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash`; read and run on 2026-12-02 through the install button). `--non-interactive` skips
    // the two stages that need a terminal (`setup`, `gateway`). It clones the release into `~/.hermes/hermes-agent`, puts its own uv, Python, Node, pnpm, ripgrep, ffmpeg, Chromium
    // and the computer-use driver in `~/.hermes/tools` (3.4 GB in all), publishes `hermes`, `hermes-acp` and `hermes-agent` in `~/.local/bin`, and adds `~/.local/bin` to the
    // PATH of the login shell's rc files only where they have no such line already.
    installer: {
        url: 'https://hermes-agent.nousresearch.com/install.sh',
        shell: 'bash',
        args: ['--non-interactive'],
        // On a bare Ubuntu 24.04 host the script stops at its Node.js step (`Node needs libatomic.so.1; trying non-interactive sudo -n apt-get install -y libatomic1`, then `sudo: a password is
        // required` and `pm install failed`, run in a container on 2026-12-03): the library is the one thing the person has to add as an administrator.
        explainFailure: output =>
            /libatomic/i.test(output)
                ? 'Hermes needs the libatomic1 package on this server: install it as an administrator (Debian and Ubuntu: `sudo apt install libatomic1`), then try again'
                : undefined,
    },
    // `hermes update --yes`: no prompt on a standard input that is closed (config migration, stash restore). `--check` prints one line and changes nothing.
    updater: { args: ['update', '--yes'], check: { args: ['update', '--check'], read: readHermesUpdateCheck } },
    async latestRelease(fetcher, signal) {
        const response = await fetcher('https://api.github.com/repos/NousResearch/hermes-agent/releases/latest', {
            signal,
            headers: { Accept: 'application/vnd.github+json' },
        });
        if (!response.ok) throw new Error('Cannot read the Hermes release');
        const data: unknown = await response.json();
        const tag = data && typeof data === 'object' && 'tag_name' in data ? data.tag_name : undefined;
        const version = typeof tag === 'string' ? /^v?(\d+\.\d+\.\d+)$/.exec(tag)?.[1] : undefined;
        if (!version) throw new Error('Invalid Hermes release');
        return version;
    },
    installGuide: 'https://hermes-agent.nousresearch.com/docs/getting-started/installation',
    windowsInstaller: {
        url: 'https://hermesagent.com/install.ps1',
        switches: ['-NonInteractive', '-NoGatewayService', '-SkipBrowser', '-SkipComputerUse'],
        reportsExitCode: true,
    },
    updateGuide: 'https://hermes-agent.nousresearch.com/docs/getting-started/installation',
    // Nous Portal's own device sign-in, the one Hermes login with a link and a code to show (`Open: https://portal.nousresearch.com/manage-subscription?user_code=XXXX-XXXX`, run to that line
    // and stopped; nobody entered the code). Hermes takes other providers too, by key or by their own login: `hermes model` picks one in a terminal.
    login: { args: ['auth', 'add', 'nous', '--type', 'oauth', '--no-browser'] },
    // Each read starts `hermes acp`, which starts Hermes's gateway for ten idle minutes (`gateway.unmanaged_idle_exit_seconds`): a long pause keeps a card from holding one.
    freshMs: 30 * 60_000,
    async read(context: ProbeContext): Promise<ProviderRead> {
        try {
            const [options, usage] = await Promise.all([
                openedOptions(context, ['acp'], OPEN_TIMEOUT_MS),
                readUsage(context),
            ]);
            const model = optionOf(options, 'model');
            const providers = providersOf(model?.choices.map(choice => choice.name) ?? []);

            return {
                signIn: model
                    ? {
                          status: 'signed-in',
                          ...(providers.length > 0 && {
                              detail: `Provider: ${providers.join(', ')}`,
                              detailMessage: { key: 'daemon_4736cae0473a', values: { value0: providers.join(', ') } },
                          }),
                      }
                    : { status: 'signed-out' },
                usage: model
                    ? usage
                    : unavailable('Sign in to see the limits', undefined, { key: 'daemon_ec09d0236b67' }),
            };
        } catch (error) {
            return {
                signIn: {
                    status: 'unknown',
                    detail: failedRead(error, 'Hermes'),
                    detailMessage: failedReadMessage(error, 'Hermes'),
                },
                usage: {
                    state: 'error',
                    windows: [],
                    detail: failedRead(error, 'Hermes'),
                    detailMessage: failedReadMessage(error, 'Hermes'),
                },
            };
        }
    },
    models: context => hermesModels(context),
    // Writes commit messages, pull request descriptions and chat titles with the model and the login of the person's own Hermes, with no tool (`hermes-text.ts`): their `config.yaml` is still read, and a
    // session is written to their database and removed with `hermes sessions delete`. A gateway of Hermes's own may be started and stops by itself.
    gitTextPriority: 7,
    ownModel: true,
    commitMessage: { kind: 'process', recipe: hermesCommitRecipe },
    chatTitle: { kind: 'process', recipe: hermesTitleRecipe },
    pullRequest: pullRequestFrom(hermesCommitRecipe),
    spec: {
        id: 'hermes',
        name: 'Hermes Agent',
        programs: ['hermes'],
        launch: { kind: 'binary', args: ['acp'] },
        settings: [commitMessageSetting('Hermes Agent', true)],
        // `hermes login` still exists but says it is deprecated; `hermes model` is what the ACP page and Hermes's own "not connected" message name.
        login: 'hermes model',
        // Its own `clarify` tool can be switched off only in the person's config. The question comes as a permission request with an answer in each option, so allowing it
        // would answer for the person: it is dismissed (read in `acp_adapter/gateway_server.py` of 1.0.6).
        cancelPermissionRequest: ({ toolCall }) => toolCall.toolCallId?.startsWith('clarify-') === true,
        // `/compress` is an advertised command that Hermes runs itself, without a model call: on an empty session it answers `No changes from compression: 0 messages`.
        // Compressing a real conversation needs a model call and was not seen.
        compact: '/compress',
        // Hermes titles a session by itself: `session_info_update` at once with the first 48 characters of the first message ("Using your file edit tool (patch or write_file…"), then a
        // second one a second later from a small model call ("Append plum to fruit.txt"). Hermes has no system prompt field, so Clowdy's goes in front of the first message and both titles
        // read it: "Clowdy is a desktop app: the user chats with an…", then "Orchestrate engineering tasks in trial-agy". The first is the start of the message, which the chat refuses (`echoesPrompt`
        // and `namesClowdy`), and the second is a model-written title it takes, unless it names Clowdy. Hermes makes the second call whatever Clowdy does (only the person's own `title_generation.enabled`
        // in its config stops it), so using its result costs nothing extra. `/title X` also sends the update.
    },
    // `edit_approval_policy` is an option of category `mode`: `ask` (Default), `workspace_session` (Accept Edits), `session` (Don't Ask), each seen to be taken by a real chat. It governs
    // Hermes's file edit tools only (`write_file`, `patch`): `ask` sent a permission request with the diff (two options, `allow_once` and `deny`, so "always" is Clowdy's own), `workspace_session`
    // and `session` edited a workspace file with none, and `session` still asked for `.env` (it also treats `.git` and `.ssh` as sensitive). A shell command is not under it: a harmless one ran with no
    // request under `ask`, and `rm -rf ./nothing-here` ran under `session` with the note "flagged (recursive delete) and auto-approved by smart approval", Hermes's own `approvals` setting (smart on the
    // owner's machine; `manual` and `off` were not tried: they are the person's config). Its session modes (`default`, `accept_edits`, `dont_ask`) are the same policy under other ids; Clowdy writes the option.
    permissions: {
        presets: [
            {
                id: 'ask',
                description: 'Asks before the agent edits a file; commands follow the approval setting of Hermes',
                descriptionMessage: { key: 'daemon_94aa6e4132c9' },
            },
            {
                id: 'accept-edits',
                description:
                    'Edits files in the workspace on its own and asks about sensitive paths such as .env and .git',
                descriptionMessage: { key: 'daemon_0c44e6cb28c3' },
            },
            {
                id: 'full',
                description: 'Clowdy allows everything the agent asks permission for',
                descriptionMessage: { key: 'daemon_abef6f6de195' },
            },
        ],
        apply: preset => ({
            ...(preset === 'ask' ? { mode: 'ask' } : preset === 'accept-edits' ? { mode: 'workspace_session' } : {}),
            ...(preset !== 'full' && { strictMode: true }),
            answer: preset === 'full' ? 'allow' : 'ask',
        }),
    },
};
