import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Provider } from './types';

const QUESTION_TOOL = 'AskUserQuestion';

/**
 * Adds Kimi's own question tool to the tools that are off. `KIMI_CODE_TOOLS_DISABLED` (2.11.0 and newer, ignored before) replaces `[tools] disabled` of the person's
 * `config.toml`, so their list is carried over. A file that cannot be read leaves everything as it is: the question is then dismissed when it comes (`cancelPermissionRequest`).
 */
export function kimiWithoutQuestions(
    env: Readonly<Record<string, string>>,
    platform: NodeJS.Platform = process.platform
): Record<string, string> | undefined {
    let disabled = env.KIMI_CODE_TOOLS_DISABLED?.split(',')
        .map(name => name.trim())
        .filter(Boolean);

    if (!disabled?.length) {
        try {
            disabled = configuredDisabled(env, platform);
        } catch {
            return undefined;
        }
    }

    return { KIMI_CODE_TOOLS_DISABLED: [...new Set([...disabled, QUESTION_TOOL])].join(',') };
}

function configuredDisabled(env: Readonly<Record<string, string>>, platform: NodeJS.Platform): string[] {
    // As Node's `homedir()`, which Kimi asks: a `HOME` that Git Bash sets on Windows is not where its files are.
    const user = platform === 'win32' ? env.USERPROFILE : env.HOME;
    const home = env.KIMI_CODE_HOME || join(user || homedir(), '.kimi-code');
    let text: string;

    try {
        text = readFileSync(join(home, 'config.toml'), 'utf8');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
    }

    const { tools } = Bun.TOML.parse(text) as { tools?: { disabled?: unknown } };

    return Array.isArray(tools?.disabled) ? tools.disabled.filter(name => typeof name === 'string') : [];
}

/**
 * Kimi Code (Moonshot, `@moonshot-ai/kimi-code` 2.x, the program `kimi`). Not the archived Python Kimi CLI 1.x, which is also called `kimi`. Probed unsigned on 2.8.1
 * on 2026-12-02 (https://github.com/reforma-ai/clowdy/blob/0e8f73f3e3e83fa2350877ed2c6befd8bdc07722/.briefback/chinese-agents/research/kimi-code.md, and what this file's author added to it): `kimi acp` speaks ACP 1, `initialize` offers one sign-in
 * (`login`, a terminal one), and `session/new` ends with `-32000` "Authentication required" until `kimi login` has run, which the engine reports as "Kimi Code is not
 * signed in. Run `kimi login`". Nothing here was run signed in: no account existed.
 */
export const kimi: Provider = {
    installGuide: 'https://moonshotai.github.io/kimi-code/en/guides/getting-started.html',
    wingetPackage: 'MoonshotAI.KimiCodeCLI',
    windowsPrograms: ['kimi', 'kimi-code-win32-x64.exe', 'kimi-code-win32-arm64.exe'],
    updateGuide: 'https://moonshotai.github.io/kimi-code/en/guides/getting-started.html',
    // Clowdy's own copy comes from npm, installed with `--ignore-scripts`. The package's one script, `postinstall`, only takes a legacy `kimi` shim out of the way of a
    // global install (`isGlobalInstall()` ends it for a copy in a folder of its own: read in `scripts/postinstall.mjs` of 2.8.1), so the copy needs nothing from it. The vendor's
    // own installer (`curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash`) is not used: besides the program it edits the shell's startup file, renames or deletes
    // the `kimi` of an older Kimi CLI on the search path and writes a region marker from the download domain, which is more than a button should do unannounced.
    // `package.json` says `node >=22.19.0`.
    managedNpm: { package: '@moonshot-ai/kimi-code', binary: 'kimi', minNode: '22.19.0' },
    async latestRelease(fetcher, signal) {
        const response = await fetcher('https://registry.npmjs.org/@moonshot-ai%2fkimi-code/latest', { signal });
        if (!response.ok) throw new Error('Cannot read the Kimi Code release');
        const data: unknown = await response.json();
        if (!data || typeof data !== 'object' || !('version' in data) || typeof data.version !== 'string')
            throw new Error('Invalid Kimi Code release');
        return data.version;
    },
    // `kimi update` (alias `upgrade`, its `--help`: "Upgrade Kimi Code to the latest version") for the copy the person installed. Without `--yes` it asks first, and on a
    // terminal-less run it only prints the command to type and exits 0 (read in `handleUpgrade` of 2.8.1), so the button needs it. The CLI knows how it was installed: a native
    // install replaces itself, an npm global one runs `npm install -g`, any other prints the command and installs nothing. It has no check that changes nothing, so the card's newest release is npm's `latest`.
    updater: { args: ['update', '--yes'] },
    spec: {
        id: 'kimi',
        name: 'Kimi Code',
        programs: ['kimi'],
        // Where the vendor's own installer puts the program (`$HOME/.kimi-code/bin/kimi`), found even before that folder is on the search path of a terminal.
        installDirs: ['.kimi-code/bin'],
        launch: { kind: 'binary', args: ['acp'] },
        withoutQuestionTool: kimiWithoutQuestions,
        // An older Kimi still asks, as a permission request with an answer in each option: allowing it would answer for the person.
        cancelPermissionRequest: ({ toolCall }) => toolCall.title === QUESTION_TOOL,
        login: 'kimi login',
    },
    // `kimi login` is the device-code flow: it prints `Opening browser for Kimi device login: <link>` and `... enter code: <code>` to standard error, opens the browser itself, and
    // ends 0 with `Logged in to <provider>.` or 1 with `Login failed: ...` or `Login cancelled: ...` (read in `runLoginFlow` of 2.8.1; the run itself was not started, since it asks
    // Moonshot's server for a code). Without `--region` it takes the region from the CLI's own signals, which is `mainland-cn` (kimi.com) unless they say otherwise.
    login: { args: ['login'] },
    // The modes of `kimi acp` 2.8.1 (the `mode` option of `session/new`): `default`, `plan`, `auto` and `yolo`. Their descriptions in that answer ("Auto-approve safe operations",
    // "Auto-approve everything") are older than the CLI's own names: its `--help`, its guide and its ACP reference say `yolo` is Ask When Needed (routine edits and commands run on
    // their own, risky actions, sensitive files and questions still ask) and `auto` is Never Ask (everything is decided without asking). The presets follow those; no turn could be run to see
    // which is right, so `strictMode` makes a CLI that offers no such mode refuse to start instead of running on another one. `plan` is left out.
    // Because the two readings of `yolo` disagree, the default stays `ask` (Kimi's `default` mode) until a signed-in session shows what `yolo` does with a risky command.
    permissions: {
        presets: [
            {
                id: 'ask',
                description: 'Asks before editing files or running commands, read-only ones run on their own',
                descriptionMessage: { key: 'daemon_cb38b2052569' },
            },
            {
                id: 'auto',
                description: 'Runs routine edits and commands itself, asks before risky actions',
                descriptionMessage: { key: 'daemon_655406c4ba94' },
            },
            {
                id: 'full',
                description: 'Never asks, and Clowdy allows everything it still asks about',
                descriptionMessage: { key: 'daemon_40dca7cd40ff' },
            },
        ],
        apply: preset =>
            preset === 'ask'
                ? { mode: 'default', strictMode: true, answer: 'ask' }
                : preset === 'auto'
                  ? { mode: 'yolo', strictMode: true, answer: 'ask' }
                  : { mode: 'auto', answer: 'allow' },
    },
};
