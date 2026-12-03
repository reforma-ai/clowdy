import { existsSync } from 'node:fs';

import { chatTitleSetting } from '../engine/acp/catalog';
import { runProgram } from '../process/run';
import { failedRead, modelsOf, openedSession } from './acp-options';
import { RpcError } from './appserver';

import type { AgentModels, AgentUsage, AgentUsageWindow } from '@clowdy/protocol';
import type { ProbeContext, Provider, ProviderRead } from './types';

const SIGN_IN_PROMPT = /sign in/i;

/** `agy acp` answers a session with `-32000 Authentication required` until somebody has signed in (1.5.22). */
const AUTHENTICATION_REQUIRED = -32000;

const slug = (name: string): string =>
    name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');

/**
 * What `agy usage` printed on a signed-in account (1.5.22, 2026-12-02): one tab-separated row per limit, `Gemini Models<TAB>Weekly Limit Remaining<TAB>91%<TAB>2026-12-10T00:45:50Z`, which
 * is the model group, the limit, how much of it is left and when it comes back. Only that one row, for the Starter Quota, was seen, so the first group's rows are the plan's windows (`weekly`
 * is `Week`, as the other agents' are) and a row of another group is scoped to that group; a line that is not four such cells (the header, a notice) is skipped.
 */
export function readAntigravityUsage(output: string): AgentUsageWindow[] {
    const windows: AgentUsageWindow[] = [];
    let primary: string | undefined;

    for (const line of output.split('\n')) {
        const [group, limit, left, resets] = line.split('\t').map(cell => cell.trim());
        const remaining = /^(\d{1,3}(?:\.\d+)?)%$/.exec(left ?? '')?.[1];
        const name = limit?.replace(/\s*limit remaining$/i, '');

        if (!group || !name || remaining === undefined) {
            continue;
        }

        primary ??= group;

        const scoped = group !== primary;
        const resetsAt = Date.parse(resets ?? '');

        windows.push({
            id: `${slug(name)}${scoped ? `:${slug(group)}` : ''}`,
            label: scoped ? group.replace(/\s*models$/i, '') : /^weekly$/i.test(name) ? 'Week' : name,
            kind: scoped ? 'scoped' : 'quota',
            usedPercent: Math.min(100, Math.max(0, Math.round(100 - Number(remaining)))),
            ...(Number.isFinite(resetsAt) && { resetsAt }),
        });
    }

    return windows;
}

/**
 * Whether somebody is signed in to Antigravity, and what is left of the quota, from `agy usage`: it asks Google and makes no conversation and no model call. Signed out it printed
 * `Error: Please sign in to view ...` and exited 1; signed in it printed the rows `readAntigravityUsage` reads and exited 0 (1.5.22, 2026-12-02).
 */
async function readAntigravity(context: ProbeContext): Promise<ProviderRead> {
    const unavailable = (detail: string): AgentUsage => ({ state: 'unavailable', windows: [], detail });
    const run = await runProgram(context.program, ['usage'], {
        env: context.env,
        cwd: context.cwd,
        timeoutMs: 30_000,
        signal: context.signal,
    });

    if (run.error || run.timedOut) {
        const detail = run.timedOut ? 'Antigravity did not answer in time' : 'Could not start Antigravity';

        return { signIn: { status: 'unknown', detail }, usage: unavailable(detail) };
    }

    if (run.code === 0) {
        const windows = readAntigravityUsage(run.stdout);

        return {
            signIn: { status: 'signed-in' },
            usage:
                windows.length > 0
                    ? { state: 'ok', windows, fetchedAt: context.now() }
                    : unavailable('Antigravity did not report its quota'),
        };
    }

    return SIGN_IN_PROMPT.test(`${run.stdout}\n${run.stderr}`)
        ? { signIn: { status: 'signed-out' }, usage: unavailable('Sign in to see the quota') }
        : {
              signIn: { status: 'unknown', detail: 'Antigravity could not read its quota' },
              usage: unavailable('Antigravity could not read its quota'),
          };
}

/**
 * The model of a session `agy acp` opens with no prompt, with the thinking levels it takes. Such a session is saved as an untitled conversation of 416 KB that `agy conversations list` shows
 * (`session/list` does not, and `session/close` keeps it) and an empty folder in `~/.gemini/antigravity-cli/brain`, so the read deletes the conversation it made, by its id, with the CLI's own
 * `agy conversations clean --yes <id>` (run on one made by a read: it deleted that one and no other). The empty folder stays, and the list is read when somebody asks for it and kept for ten minutes.
 */
async function antigravityModels(context: ProbeContext): Promise<AgentModels> {
    try {
        const { sessionId, options } = await openedSession(context, ['acp', '--process-per-session'], 30_000);

        if (sessionId) {
            // Best effort: a conversation that stays is only clutter.
            await runProgram(context.program, ['conversations', 'clean', '--yes', sessionId], {
                env: context.env,
                cwd: context.cwd,
                timeoutMs: 15_000,
                signal: context.signal,
            });
        }

        const models = modelsOf(options);

        return models
            ? { state: 'ok', models, fetchedAt: context.now() }
            : { state: 'error', models: [], detail: 'Antigravity listed no models' };
    } catch (error) {
        return {
            state: 'error',
            models: [],
            detail:
                error instanceof RpcError && error.code === AUTHENTICATION_REQUIRED
                    ? 'Antigravity is not signed in: run agy acp --login in a terminal'
                    : failedRead(error, 'Antigravity'),
        };
    }
}

/**
 * The manifest of the release for this machine, named as the vendor's installer names it (`install.sh`: `darwin_arm64`, `windows_amd64`, `linux_arm64`, `linux_amd64_musl`). On Linux
 * the installer takes the musl one when a musl loader is installed; the daemon's own Bun is glibc, but a server may carry both, so the same file decides here.
 */
export function antigravityPlatform(
    platform: NodeJS.Platform,
    arch: string,
    exists: (path: string) => boolean
): string | undefined {
    const os =
        platform === 'darwin'
            ? 'darwin'
            : platform === 'win32'
              ? 'windows'
              : platform === 'linux'
                ? 'linux'
                : undefined;
    const cpu = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : undefined;
    if (!os || !cpu) return undefined;
    if (os !== 'linux') return `${os}_${cpu}`;

    return exists(`/lib/libc.musl-${arch === 'x64' ? 'x86_64' : 'aarch64'}.so.1`)
        ? `linux_${cpu}_musl`
        : `linux_${cpu}`;
}

/**
 * Antigravity keeps its own conversations and account, independently of Gemini CLI. Measured on 1.5.22 (macOS arm64, 2026-12-02; `.briefback/provider-trial/antigravity.md`), signed in on a
 * Starter Quota account, with real chats through a throwaway daemon and raw ACP runs:
 * - `session/new` reports `model` (one model, `gemini-4-hydrogen`), `thought_level` (low, medium, high, xhigh; high is the default) and `mode` (`default`, `accept-edits`, `auto`, `plan`),
 *   beside legacy `models` that fold the level into the id (`gemini-4-hydrogen-high`), which Clowdy does not use. Its `context` is 1,048,576 tokens.
 * - It names a session itself (`session_info_update` right after the first message, also in `session/list`; see the title switch below), and `/compact` is its own command: the context went from 17,995 to 14,418 tokens.
 * - A permission request has two options, `allow` and `deny` (Clowdy adds "always" itself). `default` asked for a shell command; `accept-edits` edited a file without asking and still asked
 *   for `date`; `auto` ran `date`, `uname -s` and even `rm fruit.txt` with no request. A run cancelled during `sleep 120` ended `cancelled`, and the next message resumed the same session.
 *
 * The sign-in: `agy acp --login` prints a Google link (and tries to open it), then waits for the person to paste the authorization code or the page's address on its standard input
 * (its redirect is a page of Google's, not this machine), so the card runs it with a box for the code on every host (`pasteCode`).
 */
export const antigravity: Provider = {
    // The installer of the CLI page (`curl -fsSL https://antigravity.google/cli/install.sh | bash`; read and run on 2026-12-02 through the install button): it checks the download against the manifest's sha512,
    // copies `agy` to `~/.local/bin` (233 MB) and runs `agy install`, which appended `export PATH="$HOME/.local/bin:$PATH"` under a `# Added by Antigravity CLI installer` line to `~/.bashrc`, `~/.profile` and
    // `~/.bash_profile` (not the zsh files), and keeps a staging folder in `~/.cache/antigravity`.
    installer: { url: 'https://antigravity.google/cli/install.sh', shell: 'bash' },
    // `agy update` ("Checking for updates... ✓ You are already on the latest version.", exit 0, 1.5.22); it has no separate check, so the vendor's list says whether one exists.
    updater: { args: ['update'] },
    login: {
        args: ['acp', '--login'],
        // "Then paste the authorization code, or the full URL of the page you land on, and press Enter:" (1.5.22, 2026-12-02).
        pasteCode: {
            prompt: /paste the authorization code/i,
            hint: 'the code, or the address of the page you land on',
        },
    },
    read: readAntigravity,
    models: antigravityModels,
    freshMs: 10 * 60_000,
    installGuide: 'https://antigravity.google/docs/getting-started?tab=cli',
    updateGuide: 'https://antigravity.google/docs/getting-started?tab=cli',
    async latestRelease(fetcher, signal) {
        const platform = antigravityPlatform(process.platform, process.arch, existsSync);
        if (!platform) throw new Error('The Antigravity release platform is unknown');
        const url = `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${platform}.json`;
        const response = await fetcher(url, { signal });
        if (!response.ok) throw new Error('Cannot read the Antigravity release');
        const data: unknown = await response.json();
        if (!data || typeof data !== 'object' || !('version' in data) || typeof data.version !== 'string')
            throw new Error('Invalid Antigravity release');
        return data.version;
    },
    spec: {
        id: 'antigravity',
        name: 'Antigravity',
        programs: ['agy'],
        installDirs: ['AppData/Local/agy/bin'],
        launch: { kind: 'binary', args: ['acp', '--process-per-session'] },
        // In a terminal: it prints the Google link, then asks for the code the page shows.
        login: 'agy acp --login',
        // `initialize` says `_meta.antigravity.systemPrompt.append`, and a string there is the system prompt: a session opened with it answered a question about it, and one titled itself from the
        // first message ("Secret Word Reveal"), where the prompt put in front of the first message made every title "Clowdy Desktop App Orchestrator Setup". It does not keep it
        // across processes: `session/resume` without the `_meta` answered "none was provided", with it the word. So the engine sends it on every session request.
        systemPromptMeta: text => ({ antigravity: { systemPrompt: { append: text } } }),
        // `/compact` is an advertised command that Antigravity runs itself: a session at 17,995 tokens answered "Context compacted" and reported 14,418.
        compact: '/compact',
        // `session_info_update` carries a title Antigravity gives a session after the first message, and it reads the system prompt too: with Clowdy's in front of the first message the
        // titles were "Clowdy Desktop App Orchestrator Setup", with it as the system prompt "Clowdy Orchestrate Shell Date" for a prompt that ran `date` (a bare prompt got "Run Date Command In
        // Shell"). So the switch is there and off: a chat keeps the first words of its first message until the person turns it on.
        settings: [{ ...chatTitleSetting('Antigravity'), default: false }],
    },
    // The modes of `session/new`, each seen with a real command or edit: `default` asked for a command, `accept-edits` edited a file with no request and asked for `date`, `auto` ran
    // `date`, `uname -s` and `rm fruit.txt` with no request (the CLI's own text says it asks before irreversible actions; a plain `rm` of one file was not one). `plan` is left out.
    permissions: {
        presets: [
            {
                id: 'ask',
                description:
                    'Asks before running commands and editing files; Antigravity rules may allow some without asking',
            },
            {
                id: 'accept-edits',
                description: 'Edits files in the workspace on its own and asks before running commands',
            },
            {
                id: 'auto',
                description: 'Antigravity approves edits and commands it judges safe, and asks about irreversible ones',
            },
            { id: 'full', description: 'Clowdy allows everything the agent asks permission for' },
        ],
        default: 'ask',
        apply: preset => ({
            ...(preset !== 'full' && { mode: preset === 'ask' ? 'default' : preset, strictMode: true }),
            answer: preset === 'full' ? 'allow' : 'ask',
        }),
    },
};
