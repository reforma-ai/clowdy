import { chatTitleSetting } from '../engine/acp/catalog';
import { failedRead, modelsOf, openedOptions, optionOf } from './acp-options';
import { RpcError } from './appserver';

import type { AgentModels, AgentUsage } from '@clowdy/protocol';
import type { ProbeContext, Provider, ProviderRead, UpdateCheck } from './types';

/** `hermes acp` starts in about two seconds; a read that took longer than this is a Hermes that is stuck. */
const OPEN_TIMEOUT_MS = 30_000;

const unavailable = (): AgentUsage => ({
    state: 'unavailable',
    windows: [],
    detail: 'Hermes reports no plan usage outside a chat',
});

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
 * Hermes Agent over `hermes acp`, measured on 0.23.6 (macOS arm64, 2026-12-02; `.briefback/provider-trial/hermes.md`).
 *
 * `session/new` reports a `model` option only for providers Hermes has credentials for (its own, or the ones it finds on the machine, such as a Claude Code login), so
 * that option is both the model list and the answer to "is it signed in": a Hermes with no provider reports the edit policy and the reasoning level and nothing else, and
 * a prompt then ends with `-32603 Internal error` after a message that says to run `hermes model`.
 */
export const hermes: Provider = {
    // The installer of the installation page (`curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash`; read and run on 2026-12-02 through the install button). `--non-interactive` skips
    // the two stages that need a terminal (`setup`, `gateway`). It clones the release into `~/.hermes/hermes-agent`, puts its own uv, Python, Node, pnpm, ripgrep, ffmpeg, Chromium
    // and the computer-use driver in `~/.hermes/tools` (3.4 GB in all), publishes `hermes`, `hermes-acp` and `hermes-agent` in `~/.local/bin`, and adds `~/.local/bin` to the
    // PATH of the login shell's rc files only where they have no such line already.
    installer: { url: 'https://hermes-agent.nousresearch.com/install.sh', shell: 'bash', args: ['--non-interactive'] },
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
    updateGuide: 'https://hermes-agent.nousresearch.com/docs/getting-started/installation',
    // Nous Portal's own device sign-in, the one Hermes login with a link and a code to show (`Open: https://portal.nousresearch.com/manage-subscription?user_code=XXXX-XXXX`, run to that line
    // and stopped; nobody entered the code). Hermes takes other providers too, by key or by their own login: `hermes model` picks one in a terminal.
    login: { args: ['auth', 'add', 'nous', '--type', 'oauth', '--no-browser'] },
    // Each read starts `hermes acp`, which starts Hermes's gateway for ten idle minutes (`gateway.unmanaged_idle_exit_seconds`): a long pause keeps a card from holding one.
    freshMs: 30 * 60_000,
    async read(context: ProbeContext): Promise<ProviderRead> {
        try {
            const options = await openedOptions(context, ['acp'], OPEN_TIMEOUT_MS);
            const model = optionOf(options, 'model');
            const providers = providersOf(model?.choices.map(choice => choice.name) ?? []);

            return {
                signIn: model
                    ? {
                          status: 'signed-in',
                          ...(providers.length > 0 && { detail: `Provider: ${providers.join(', ')}` }),
                      }
                    : { status: 'signed-out' },
                usage: unavailable(),
            };
        } catch (error) {
            return {
                signIn: { status: 'unknown', detail: failedRead(error, 'Hermes') },
                usage: { state: 'error', windows: [], detail: failedRead(error, 'Hermes') },
            };
        }
    },
    async models(context: ProbeContext): Promise<AgentModels> {
        try {
            const models = modelsOf(await openedOptions(context, ['acp'], OPEN_TIMEOUT_MS));

            return models
                ? { state: 'ok', models, fetchedAt: context.now() }
                : {
                      state: 'error',
                      models: [],
                      detail: 'Hermes has no provider yet: run hermes model in a terminal and pick one',
                  };
        } catch (error) {
            return {
                state: 'error',
                models: [],
                detail: error instanceof RpcError ? failedRead(error, 'Hermes') : 'Hermes did not list its models',
            };
        }
    },
    spec: {
        id: 'hermes',
        name: 'Hermes Agent',
        programs: ['hermes'],
        launch: { kind: 'binary', args: ['acp'] },
        // `hermes login` still exists but says it is deprecated; `hermes model` is what the ACP page and Hermes's own "not connected" message name.
        login: 'hermes model',
        // `/compress` is an advertised command that Hermes runs itself, without a model call: on an empty session it answers `No changes from compression: 0 messages`.
        // Compressing a real conversation needs a model call and was not seen.
        compact: '/compress',
        // `/title X` sends `session_info_update` with the title (seen). Whether Hermes names a session by itself after the first message was not seen.
        settings: [chatTitleSetting('Hermes')],
    },
    // `edit_approval_policy` is an option of category `mode`: `ask` (Default), `workspace_session` (Accept Edits), `session` (Don't Ask), each seen to be taken. Its session modes
    // (`default`, `accept_edits`, `dont_ask`) are the same policy under other ids; Clowdy writes the option. `session` still asks about sensitive paths, so it is not a full preset.
    permissions: {
        presets: [
            { id: 'ask', description: 'Asks before supported file edits and other actions that need approval' },
            {
                id: 'accept-edits',
                description: 'Accepts supported workspace and temporary file edits, asks about sensitive paths',
            },
            { id: 'full', description: 'Clowdy allows everything the agent asks permission for' },
        ],
        default: 'full',
        apply: preset => ({
            ...(preset === 'ask' ? { mode: 'ask' } : preset === 'accept-edits' ? { mode: 'workspace_session' } : {}),
            ...(preset !== 'full' && { strictMode: true }),
            answer: preset === 'full' ? 'allow' : 'ask',
        }),
    },
};
