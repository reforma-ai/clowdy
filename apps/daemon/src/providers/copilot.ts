import { chatTitleSetting } from '../engine/acp/catalog';

import type { Provider } from './types';

/**
 * GitHub Copilot CLI over `copilot --acp`, measured on 1.0.119 (macOS arm64, 2026-12-02; `.briefback/provider-trial/copilot.md`), signed in through the owner's `gh`. One real chat
 * (one request, "0.28 AI Credits" by its own `/usage`) was run through a throwaway daemon, as the owner asked for no more: `Bash` ran `wc -l notes.md fruit.txt` and answered, with no permission
 * request under Manual (`allow_all` off), so a request itself was not seen; the context reported was 20,406 of 272,000 tokens.
 *
 * What the CLI does not allow, and why:
 * - A model list. `session/new` opened with no `model` option on an account whose plan has Auto only, and `/model` without an argument answers "only available in the
 *   interactive CLI"; the model is a launch flag (`--model`, `COPILOT_MODEL`), which the person can put in the agent's variables. No `models` is declared.
 * - A sign-in read. Nothing answers "who is signed in" except `session/new`, and every `session/new` leaves a `session-state/<id>` folder in the person's Copilot
 *   home, even with no prompt and after `session/close`: a read on every refresh of the card would litter it. A signed-out Copilot refuses `session/new` with
 *   `-32000 Authentication required`, which a run reports as "not signed in" with the command below.
 * - An accept-edits preset. Rules that allow writes (`--allow-tool=write`) are launch flags; the session offers only the policy `allow_all` (off, auto, on).
 */
export const copilot: Provider = {
    managedNpm: {
        package: '@github/copilot',
        binary: 'copilot',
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
    updateGuide: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli',
    // The device flow, which `copilot login` itself picks over SSH and on a Linux box with no display: it prints `To authenticate, visit https://github.com/login/device and
    // enter code XXXX-XXXX` (run to that line and stopped, nobody entered the code). The browser flow is its default on a desktop and was not run: it opens a browser.
    login: { args: ['login', '--device-code'] },
    spec: {
        id: 'copilot',
        name: 'GitHub Copilot CLI',
        programs: ['copilot'],
        launch: { kind: 'binary', args: ['--acp'] },
        login: 'copilot login',
        // Copilot treats every ACP client as automation unless it says otherwise (`copilot help acp`); Clowdy is driven by a person.
        clientMeta: { 'github.com/copilot': { interactive: true } },
        // `/compact` is an advertised command that the CLI runs itself, without a model call: on an empty session it answers "Nothing to compact". Compacting a real conversation needs a model call and was not seen.
        compact: '/compact',
        // `/rename` sends `session_info_update` with the title. Copilot also names a session by itself after the first message, from the start of it: with Clowdy's system prompt in front of the
        // first message (Copilot has no system prompt field) the chat was titled "Clowdy is a desktop app: the user chats with an orchestrato…". So the switch is there and off, and a chat keeps
        // the first words of the message.
        settings: [{ ...chatTitleSetting('GitHub Copilot'), default: false }],
    },
    // `allow_all` is Copilot's own policy, an option of category `permissions` (Manual `off`, Assisted `auto`, Allow All `on`; each seen to take and report back by `/permissions show`).
    // Its `mode` option is the working mode (Agent, Plan, Autopilot), not a policy.
    permissions: {
        presets: [
            {
                id: 'ask',
                description:
                    'Asks before editing files and running most commands; read-only ones such as wc run without asking',
            },
            {
                id: 'auto',
                description:
                    'Copilot reviews each request and approves the ones it judges safe, and asks about the rest',
            },
            { id: 'full', description: 'Clowdy allows everything the agent asks permission for' },
        ],
        default: 'full',
        apply: preset => ({
            mode: preset === 'ask' ? 'off' : preset === 'auto' ? 'auto' : 'on',
            ...(preset === 'auto' && { strictMode: true }),
            answer: preset === 'full' ? 'allow' : 'ask',
        }),
    },
};
