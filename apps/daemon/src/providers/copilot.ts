import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { commitMessageSetting } from '../engine/acp/catalog';
import { failedRead, failedReadMessage, openedSession } from './acp-options';
import { RpcError } from './appserver';
import { copilotModels } from './copilot-models';
import { copilotCommitRecipe, copilotTitleRecipe } from './copilot-text';
import { pullRequestFrom } from './pullRequestRecipe';

import type { AgentUsage } from '@clowdy/protocol';
import type { ProbeContext, Provider, ProviderRead } from './types';

/** What a run for text costs, as Copilot's own `result` event reports it (`premiumRequests: 1`). Said where the person chooses Copilot for text. */
const TEXT_COST = 'Each commit message, PR description and chat title counts as one premium request';

/** What the card says when Copilot asked for authentication: its chats may still work (see `copilotRead`). */
const NO_TEXT_LOGIN =
    'Copilot has no GitHub sign-in that Clowdy can use to write text: use copilot login or gh auth login';

/** JSON-RPC code of ACP's "authentication required", what `session/new` answers a Copilot that has no login. */
const AUTH_REQUIRED = -32000;

/**
 * Whether Copilot has a login to write with. Only `session/new` tells (it opens a session with no prompt, so no model call and no premium request), and it leaves a `session-state/<id>` folder in
 * the Copilot home each time: so the read runs in a `COPILOT_HOME` of its own, which goes at once, and the person's `~/.copilot` is not touched. The variables the text runs do not take
 * (a provider of their own needs no GitHub sign-in) are left out here too, so `signed-in` means that a run for text can use the login. Never throws.
 *
 * **Never `signed-out`**: that status makes the person's Copilot chats read only, and this read cannot tell a person with no login from one whose chats work and whose text runs cannot: a provider
 * of their own (`COPILOT_PROVIDER_*`), or a token that Copilot keeps in a plain text file under `~/.copilot`, which an empty home does not have. Such a person has no GitHub login for a text
 * run, so the answer is `unknown` with the reason, which holds back the commit message (it needs `signed-in`) and nothing else, as OpenCode and Pi do.
 */
async function copilotRead(context: ProbeContext): Promise<ProviderRead> {
    const usage: AgentUsage = { state: 'unavailable', windows: [] };
    const folder = await mkdtemp(join(tmpdir(), 'clowdy-copilot-read-'));
    const env = Object.fromEntries(
        Object.entries(context.env).filter(([name]) => !copilotCommitRecipe.scrub?.test(name))
    );

    try {
        await openedSession(
            {
                ...context,
                env: {
                    ...env,
                    COPILOT_HOME: join(folder, 'home'),
                    COPILOT_CACHE_HOME: join(folder, 'cache'),
                    COPILOT_AUTO_UPDATE: 'false',
                },
            },
            ['--acp', '--no-auto-update', '--no-custom-instructions', '--disable-builtin-mcps']
        );

        return { signIn: { status: 'signed-in' }, usage };
    } catch (error) {
        if (error instanceof RpcError && error.code === AUTH_REQUIRED)
            return {
                signIn: { status: 'unknown', detail: NO_TEXT_LOGIN, detailMessage: { key: 'daemon_copilot_no_login' } },
                usage,
            };

        return {
            signIn: {
                status: 'unknown',
                detail: failedRead(error, 'Copilot'),
                detailMessage: failedReadMessage(error, 'Copilot'),
            },
            usage,
        };
    } finally {
        await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    }
}

/**
 * GitHub Copilot CLI over `copilot --acp`, measured on 1.0.119 (macOS arm64, 2026-12-02; https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/provider-trial/copilot.md), signed in through the owner's `gh`. One real chat
 * (one request, "0.28 AI Credits" by its own `/usage`) was run through a throwaway daemon, as the owner asked for no more: `Bash` ran `wc -l notes.md fruit.txt` and answered, with no permission
 * request under Manual (`allow_all` off), so a request itself was not seen; the context reported was 20,406 of 272,000 tokens.
 *
 * Models (`copilot-models.ts`): a real-home `session/new` advertises a `model` option (on 1.0.120 with the one account tried, `auto` twice, as current), which is the list, because it is also what
 * a chat's model is applied with. An empty `COPILOT_HOME` and cache did not (no `model` option, and the SDK's `models.list` answered no models), so the read cannot be isolated as the sign-in
 * read is, and it leaves a session in the person's Copilot home each time it opens one. The list is the CLI's own, with no catalog of ours. A chat's model that the session no longer advertises is
 * rejected by the engine instead of silently using a different model (`strictModelSelection`). When a resumed session omits its model list, the engine attempts to set the model and proceeds only if the
 * returned option confirms it. An empty real session could not be loaded after closing, so this fallback has not been verified on a real resumed conversation.
 *
 * What the CLI does not allow, and why:
 * - A sign-in read. Nothing answers "who is signed in" except `session/new`, and every `session/new` leaves a `session-state/<id>` folder in the person's Copilot
 *   home, even with no prompt and after `session/close`: a read on every refresh of the card would litter it. A signed-out Copilot refuses `session/new` with
 *   `-32000 Authentication required`, which a run reports as "not signed in" with the command below.
 * - An accept-edits preset. Rules that allow writes (`--allow-tool=write`) are launch flags; the session offers only the policy `allow_all` (off, auto, on).
 */
export const copilot: Provider = {
    managedNpm: {
        package: '@github/copilot',
        binary: 'copilot',
        // "Prerequisite: Node.js 22 or later" of its installation page, for npm.
        minNode: '22.0.0',
        requireNoInstallScripts: true,
        managedEnv: { COPILOT_AUTO_UPDATE: 'false' },
        note: 'Managed Copilot disables automatic CLI and first-party plugin updates',
    },
    async latestRelease(fetcher, signal) {
        const response = await fetcher('https://registry.npmjs.org/@github%2fcopilot/latest', { signal });
        if (!response.ok) throw new Error('Cannot read the Copilot release');
        const data: unknown = await response.json();
        if (!data || typeof data !== 'object' || !('version' in data) || typeof data.version !== 'string')
            throw new Error('Invalid Copilot release');
        return data.version;
    },
    // `copilot update` ("Download the latest version", read in `copilot update --help` of 1.0.119; it does not touch a managed copy).
    updater: { args: ['update'] },
    installGuide: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli',
    wingetPackage: 'GitHub.Copilot',
    updateGuide: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli',
    // The device flow, which `copilot login` itself picks over SSH and on a Linux box with no display: it prints `To authenticate, visit https://github.com/login/device and
    // enter code XXXX-XXXX` (run to that line and stopped, nobody entered the code). The browser flow is its default on a desktop and was not run: it opens a browser.
    login: { args: ['login', '--device-code'] },
    read: copilotRead,
    models: copilotModels,
    freshMs: 10 * 60_000,
    // Writes commit messages, pull request descriptions and chat titles with Copilot's own choice of model, in a home of its own, with no tool (`copilot-text.ts`).
    gitTextPriority: 6,
    textNote: TEXT_COST,
    textNoteMessage: { key: 'daemon_copilot_text_cost' },
    commitMessage: { kind: 'process', recipe: copilotCommitRecipe },
    chatTitle: { kind: 'process', recipe: copilotTitleRecipe },
    pullRequest: pullRequestFrom(copilotCommitRecipe),
    spec: {
        id: 'copilot',
        name: 'GitHub Copilot CLI',
        programs: ['copilot'],
        launch: { kind: 'binary', args: ['--acp'] },
        login: 'copilot login',
        settings: [
            {
                ...commitMessageSetting('GitHub Copilot CLI', false, TEXT_COST),
                descriptionMessage: { key: 'daemon_copilot_commit_message_desc' },
            },
        ],
        // Copilot treats every ACP client as automation unless it says otherwise (`copilot help acp`); Clowdy is driven by a person.
        clientMeta: { 'github.com/copilot': { interactive: true } },
        strictModelSelection: true,
        // On a resumed session that lists no models, a change of this option is tried and believed only when its answer shows the model (`AgentSpec.resumeModelConfigId`). The id is the one the 1.0.119 probe set; the advertised option's own id
        // was not recorded from the real 1.0.120 session, and an option with another id is never confirmed, so the chat is refused rather than put on the wrong model.
        resumeModelConfigId: 'model',
        // `/compact` is an advertised command that the CLI runs itself, without a model call: on an empty session it answers "Nothing to compact". Compacting a real conversation needs a model call and was not seen.
        compact: '/compact',
        // `/rename` sends `session_info_update` with the title. Copilot also names a session by itself after the first message, from the start of it: with Clowdy's system prompt in front of the
        // first message (Copilot has no system prompt field) the chat was titled "Clowdy is a desktop app: the user chats with an orchestrato…". That one event is the start of the message, which the chat
        // refuses (`echoesPrompt`, `namesClowdy`): the generator the person chose titles the chat when its first turn ends, or the first words stay.
    },
    // `allow_all` is Copilot's own policy, an option of category `permissions` (Manual `off`, Assisted `auto`, Allow All `on`; each seen to take and report back by `/permissions show`).
    // Its `mode` option is the working mode (Agent, Plan, Autopilot), not a policy.
    permissions: {
        presets: [
            {
                id: 'ask',
                description:
                    'Asks before editing files and running most commands; read-only ones such as wc run without asking',
                descriptionMessage: { key: 'daemon_74abbed5480c' },
            },
            {
                id: 'auto',
                description:
                    'Copilot reviews each request and approves the ones it judges safe, and asks about the rest',
                descriptionMessage: { key: 'daemon_e8fb70e95d16' },
            },
            {
                id: 'full',
                description: 'Clowdy allows everything the agent asks permission for',
                descriptionMessage: { key: 'daemon_abef6f6de195' },
            },
        ],
        apply: preset => ({
            mode: preset === 'ask' ? 'off' : preset === 'auto' ? 'auto' : 'on',
            ...(preset === 'auto' && { strictMode: true }),
            answer: preset === 'full' ? 'allow' : 'ask',
        }),
    },
};
