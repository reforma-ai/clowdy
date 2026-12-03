import { modePermissions } from './permissions';

import type { Provider } from './types';

/**
 * Qwen Code (Alibaba, `@qwen-code/qwen-code`, the program `qwen`). Probed unsigned on 0.29.2 on 2026-12-02 (`.briefback/chinese-agents/research/qwen-code.md`, and what this
 * file's author added to it): `qwen --acp` speaks ACP 1, `initialize` offers one sign-in, an OpenAI API key (still the only one with `--auth-type=qwen-subscription` or
 * `qwen-oauth`), and `session/new` ends with `-32000` "Use /auth to sign in or configure a model first" until the person has set up auth in the TUI's `/auth` menu or `settings.json`.
 * Nothing here was run signed in: no account existed.
 */
export const qwen: Provider = {
    installGuide: 'https://qwenlm.github.io/qwen-code-docs/en/users/quickstart/',
    updateGuide: 'https://qwenlm.github.io/qwen-code-docs/en/users/quickstart/',
    // Clowdy's own copy comes from npm, installed with `--ignore-scripts`. The package has no script of its own; one optional dependency, `@qwen-code/audio-capture` (voice input in the
    // TUI), has an `install` script that the install skips (the package ships its prebuilds; whether voice input works without the script was not checked, and `qwen --acp` has no use for it).
    // `package.json` says `node >=22.0.0`.
    managedNpm: { package: '@qwen-code/qwen-code', binary: 'qwen', minNode: '22.0.0' },
    async latestRelease(fetcher, signal) {
        const response = await fetcher('https://registry.npmjs.org/@qwen-code%2fqwen-code/latest', { signal });
        if (!response.ok) throw new Error('Cannot read the Qwen Code release');
        const data: unknown = await response.json();
        if (!data || typeof data !== 'object' || !('version' in data) || typeof data.version !== 'string')
            throw new Error('Invalid Qwen Code release');
        return data.version;
    },
    // `qwen update` (its `--help`: "Check for Qwen Code updates and install if available"). It never asks: on a standalone install it downloads the release, on any other it prints the
    // package manager's command and exits 0 (`update-*.js` of 0.29.2), which the card then shows as the CLI's own last lines. Run on 0.29.2 with nothing newer: "Qwen Code 0.29.2 is up to date!".
    updater: { args: ['update'] },
    // No sign-in the daemon can run and no reading of who is signed in. `qwen auth` is removed ("Configure authentication (removed)"), the ACP handshake offers only the OpenAI key,
    // and the account of a subscription or a coding plan is set in the TUI's `/auth` menu (the first run opens it) or in `~/.qwen/settings.json` and the environment (the docs'
    // "headless" setup: `OPENAI_BASE_URL`, `OPENAI_MODEL` and a key such as `BAILIAN_CODING_PLAN_API_KEY`, which the Advanced box of the card can hold). Nothing is scrubbed from the
    // environment for that reason. Whether a `/auth` login lets a later `qwen --acp` open a session was not checked.
    spec: {
        id: 'qwen',
        name: 'Qwen Code',
        programs: ['qwen'],
        launch: { kind: 'binary', args: ['--acp'] },
        login: 'qwen',
    },
    // The approval modes of `qwen --acp` 0.29.2 as `session/new` lists them and `--approval-mode` names them: `plan` (left out), `default`, `auto-edit`, `auto` and `yolo`, each with
    // the same words in both places. A session opened on `auto` in the probe, with no settings file, so that is the default preset.
    permissions: modePermissions(
        [
            { id: 'ask', mode: 'default', description: 'Asks before editing files or running shell commands' },
            {
                id: 'accept-edits',
                mode: 'auto-edit',
                description: 'Approves file edits itself, asks before shell commands',
            },
            { id: 'auto', mode: 'auto', description: 'A classifier approves safe actions and blocks risky ones' },
            { id: 'full', mode: 'yolo', description: 'Approves every tool and never asks' },
        ],
        'auto'
    ),
};
